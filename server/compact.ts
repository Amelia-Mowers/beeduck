// History is kept whole for a day, then thinned: one state an hour for a
// month, one a day after that. Nothing a reader can ask for by name is lost:
// the current version, every snapshot, and what a last-good reader is served.
//
// A project version is a point in time; a row of file_versions is the text a
// file was given at one. The state at a version is, for each file, its newest
// row at or before it. So thinning is choosing which versions stay askable,
// and dropping every row that none of them reads.
import { transaction, type Db } from './db.ts';
import { goodProjectVersion } from './reports.ts';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
export const KEEP_ALL_MS = DAY;
export const KEEP_HOURLY_MS = 30 * DAY;

export type Compacted = { rows: number; versions: number };

/** Thin one project's history as of `now`. Safe to run at any time, and to run again. */
export function compact(db: Db, projectId: string, now = Date.now()): Compacted {
  const versions = db.prepare('SELECT version, authors, created_at FROM versions WHERE project_id = ? AND created_at <= ? ORDER BY version')
    .all(projectId, now - KEEP_ALL_MS) as { version: number; authors: string; created_at: number }[];
  if (versions.length < 2) return { rows: 0, versions: 0 };
  const newestOld = versions[versions.length - 1].version;

  // The versions that stay askable among the old ones: the last of each hour, or of each day further back.
  const kept = new Set<number>([newestOld]);
  const lastOf = new Map<string, number>();
  for (const { version, created_at } of versions) {
    const hourly = now - created_at < KEEP_HOURLY_MS;
    lastOf.set(`${hourly ? 'h' : 'd'}${Math.floor(created_at / (hourly ? HOUR : DAY))}`, version);
  }
  for (const version of lastOf.values()) kept.add(version);
  for (const { version } of db.prepare('SELECT version FROM snapshots WHERE project_id = ?').all(projectId) as { version: number }[]) kept.add(version);
  const current = (db.prepare('SELECT version FROM projects WHERE id = ?').get(projectId) as { version: number } | undefined)?.version ?? 0;
  const good = goodProjectVersion(db, projectId, current);
  if (good !== null) kept.add(good);
  const askable = [...kept].filter((version) => version <= newestOld).sort((a, b) => a - b);
  /** Whether some askable version reads a row written at `from` and replaced at `until`. */
  const read = (from: number, until: number): boolean => {
    let low = 0, high = askable.length;
    while (low < high) { const mid = (low + high) >> 1; if (askable[mid] < from) low = mid + 1; else high = mid; }
    return low < askable.length && askable[low] < until;
  };

  // A file's text that passed a game's check is what a last-good reader may still be served: the newest such stays.
  const passed = new Map<string, number>();
  for (const row of db.prepare(`
    SELECT path, MAX(file_version) AS version FROM reports r WHERE project_id = ? AND ok = 1
      AND NOT EXISTS (SELECT 1 FROM reports later WHERE later.project_id = r.project_id AND later.path = r.path AND later.file_version = r.file_version AND later.ok = 0 AND later.created_at > r.created_at)
    GROUP BY path`).all(projectId) as { path: string; version: number }[]) passed.set(row.path, row.version);

  const rows = db.prepare('SELECT path, version FROM file_versions WHERE project_id = ? AND version <= ? ORDER BY path, version').all(projectId, newestOld) as { path: string; version: number }[];
  const dropRows: { path: string; version: number }[] = [];
  rows.forEach((row, i) => {
    const next = rows[i + 1];
    const until = next && next.path === row.path ? next.version : Infinity;
    if (!read(row.version, until) && passed.get(row.path) !== row.version) dropRows.push(row);
  });
  const settings = (db.prepare('SELECT version FROM settings_versions WHERE project_id = ? AND version <= ? ORDER BY version').all(projectId, newestOld) as { version: number }[]).map((row) => row.version);
  const dropSettings = settings.filter((version, i) => !read(version, settings[i + 1] ?? Infinity));
  if (dropRows.length === 0 && dropSettings.length === 0) return { rows: 0, versions: 0 };

  let droppedVersions = 0;
  transaction(db, () => {
    const dropRow = db.prepare('DELETE FROM file_versions WHERE project_id = ? AND path = ? AND version = ?');
    const dropReports = db.prepare('DELETE FROM reports WHERE project_id = ? AND path = ? AND file_version = ?');
    for (const { path, version } of dropRows) { dropRow.run(projectId, path, version); dropReports.run(projectId, path, version); }
    const dropSetting = db.prepare('DELETE FROM settings_versions WHERE project_id = ? AND version = ?');
    for (const version of dropSettings) dropSetting.run(projectId, version);

    // A version nothing was written at any more is gone. Who made it is remembered with the next one that stays.
    const used = new Set<number>([
      ...(db.prepare('SELECT DISTINCT version FROM file_versions WHERE project_id = ? AND version <= ?').all(projectId, newestOld) as { version: number }[]).map((row) => row.version),
      ...(db.prepare('SELECT version FROM settings_versions WHERE project_id = ? AND version <= ?').all(projectId, newestOld) as { version: number }[]).map((row) => row.version),
    ]);
    const dropVersion = db.prepare('DELETE FROM versions WHERE project_id = ? AND version = ?');
    const dropRuns = db.prepare('DELETE FROM report_runs WHERE project_id = ? AND version = ?');
    const setAuthors = db.prepare('UPDATE versions SET authors = ? WHERE project_id = ? AND version = ?');
    let carried = new Set<string>();
    for (const { version, authors } of versions) {
      const names: string[] = JSON.parse(authors);
      if (!used.has(version) && !kept.has(version)) {
        for (const name of names) carried.add(name);
        dropVersion.run(projectId, version);
        dropRuns.run(projectId, version);
        droppedVersions++;
      } else if (carried.size > 0) {
        const all = [...new Set([...names, ...carried])].sort();
        if (all.length !== names.length) setAuthors.run(JSON.stringify(all), projectId, version);
        carried = new Set();
      }
    }
  });
  return { rows: dropRows.length, versions: droppedVersions };
}
