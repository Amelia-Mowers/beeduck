// Compile reports: what a game engine said about a version of a file, and the
// "last known good" versions worked out from them.
//
// A report never changes content. It is attached to the version of the file's
// text it was made against, so it stays true however the project moves on, and
// the worst a false report can do is show a wrong error marker or hold a
// last-good reader on an older version.
import { type Db, transaction, validPath } from './db.ts';

/** One problem, in the Language Server Protocol's diagnostic shape (lines and characters count from 0). */
export type Diagnostic = {
  range: { start: { line: number; character: number }; end: { line: number; character: number } };
  severity: 1 | 2 | 3 | 4;
  message: string;
  source?: string;
};
export type Labels = Record<string, string | boolean>;
export type FileReport = { version: number; ok: boolean; diagnostics: Diagnostic[]; labels: Labels; created_at: number };

export const MAX_REPORT_FILES = 500;
const MAX_DIAGNOSTICS = 50;
const LABELS = ['commit', 'dirty', 'engine', 'plugin', 'source'];

export class ReportError extends Error {}

const count = (value: unknown, max = 1_000_000): number => (Number.isInteger(value) && (value as number) >= 0 ? Math.min(value as number, max) : 0);

function cleanDiagnostic(value: unknown): Diagnostic | null {
  if (typeof value !== 'object' || value === null) return null;
  const raw = value as Record<string, any>;
  if (typeof raw.message !== 'string' || raw.message === '') return null;
  const start = { line: count(raw.range?.start?.line), character: count(raw.range?.start?.character) };
  const end = { line: Math.max(start.line, count(raw.range?.end?.line)), character: count(raw.range?.end?.character) };
  const severity = [1, 2, 3, 4].includes(raw.severity) ? raw.severity : 1;
  const diagnostic: Diagnostic = { range: { start, end }, severity, message: raw.message.slice(0, 500) };
  if (typeof raw.source === 'string' && raw.source !== '') diagnostic.source = raw.source.slice(0, 60);
  return diagnostic;
}

function cleanLabels(value: unknown): Labels {
  const labels: Labels = {};
  if (typeof value !== 'object' || value === null) return labels;
  for (const key of LABELS) {
    const label = (value as Record<string, unknown>)[key];
    if (typeof label === 'boolean') labels[key] = label;
    else if (typeof label === 'string' && label !== '') labels[key] = label.slice(0, 100);
  }
  return labels;
}

/** The version in which the file's text at `version` was written, or null if the file did not exist then. */
export function contentVersion(db: Db, projectId: string, path: string, version: number): number | null {
  const row = db.prepare(`
    SELECT version, content IS NULL AS deleted FROM file_versions
    WHERE project_id = ? AND path = ? AND version <= ?
    ORDER BY version DESC LIMIT 1`).get(projectId, path, version) as { version: number; deleted: number } | undefined;
  return row && !row.deleted ? row.version : null;
}

/**
 * Store a report: `{ version, labels?, files: [{ path, ok, diagnostics? }] }`.
 * `reporter` is the token that sent it; a newer report from the same reporter
 * about the same text replaces the older one. Returns how many files were recorded.
 */
export function recordReport(db: Db, projectId: string, currentVersion: number, reporter: number, body: Record<string, unknown>): number {
  const version = body.version;
  if (!Number.isInteger(version) || (version as number) < 1 || (version as number) > currentVersion) throw new ReportError('"version" must be a version of this project');
  if (!Array.isArray(body.files) || body.files.length > MAX_REPORT_FILES) throw new ReportError(`"files" must be a list of at most ${MAX_REPORT_FILES}`);
  const labels = JSON.stringify(cleanLabels(body.labels));
  const now = Date.now();
  let recorded = 0;
  let allOk = true;
  transaction(db, () => {
    const insert = db.prepare(`
      INSERT INTO reports (project_id, path, file_version, reporter, ok, diagnostics, labels, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (project_id, path, file_version, reporter) DO UPDATE SET ok = excluded.ok, diagnostics = excluded.diagnostics, labels = excluded.labels, created_at = excluded.created_at`);
    for (const entry of body.files as unknown[]) {
      if (typeof entry !== 'object' || entry === null) continue;
      const file = entry as Record<string, unknown>;
      if (!validPath(file.path) || typeof file.ok !== 'boolean') continue;
      const fileVersion = contentVersion(db, projectId, file.path, version as number);
      if (fileVersion === null) continue; // about a file that is not in that version
      const diagnostics = (Array.isArray(file.diagnostics) ? file.diagnostics : []).slice(0, MAX_DIAGNOSTICS).map(cleanDiagnostic).filter((d) => d !== null);
      insert.run(projectId, file.path, fileVersion, reporter, file.ok ? 1 : 0, JSON.stringify(diagnostics), labels, now);
      recorded++;
      allOk &&= file.ok;
    }
    if (recorded > 0) {
      db.prepare(`
        INSERT INTO report_runs (project_id, version, reporter, ok, created_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (project_id, version, reporter) DO UPDATE SET ok = excluded.ok, created_at = excluded.created_at`)
        .run(projectId, version as number, reporter, allOk ? 1 : 0, now);
    }
  });
  return recorded;
}

type Row = { file_version: number; ok: number; diagnostics: string; labels: string; created_at: number };

/** The newest report about each version of a file's text. When reporters disagree, the latest report stands. */
function verdicts(db: Db, projectId: string, path: string): Map<number, Row> {
  const rows = db.prepare(`
    SELECT file_version, ok, diagnostics, labels, created_at FROM reports
    WHERE project_id = ? AND path = ? ORDER BY created_at, rowid`).all(projectId, path) as Row[];
  return new Map(rows.map((row) => [row.file_version, row]));
}

const asReport = (row: Row): FileReport => ({ version: row.file_version, ok: row.ok === 1, diagnostics: JSON.parse(row.diagnostics), labels: JSON.parse(row.labels), created_at: row.created_at });

/**
 * The version of a file a last-good reader should get, as of `upTo`, or null
 * if the file does not exist then. In order of preference: the newest text
 * that passed; the newest text nobody reported on (unknown beats known bad);
 * the newest text. A file nobody has ever reported on is simply its newest text.
 */
export function goodFileVersion(db: Db, projectId: string, path: string, upTo: number): number | null {
  const newest = contentVersion(db, projectId, path, upTo);
  if (newest === null) return null;
  const reports = verdicts(db, projectId, path);
  if (reports.size === 0) return newest;
  const versions = (db.prepare(`
    SELECT version FROM file_versions WHERE project_id = ? AND path = ? AND version <= ? AND content IS NOT NULL
    ORDER BY version DESC LIMIT 200`).all(projectId, path, upTo) as { version: number }[]).map((row) => row.version);
  return versions.find((version) => reports.get(version)?.ok === 1) ?? versions.find((version) => !reports.has(version)) ?? newest;
}

/** The newest project version whose latest report passed every file in it, or null if none has. */
export function goodProjectVersion(db: Db, projectId: string, upTo: number): number | null {
  const rows = db.prepare(`
    SELECT version, ok FROM report_runs WHERE project_id = ? AND version <= ?
    ORDER BY version DESC, created_at DESC, rowid DESC`).all(projectId, upTo) as { version: number; ok: number }[];
  let seen = -1;
  for (const row of rows) {
    if (row.version === seen) continue; // only the latest report about each version counts
    seen = row.version;
    if (row.ok === 1) return row.version;
  }
  return null;
}

/** What the editor shows for a file: the report on its current text, if any, and the last text that passed. */
export function fileStatus(db: Db, projectId: string, path: string, upTo: number): { current: number | null; report: FileReport | null; lastGood: number | null } {
  const current = contentVersion(db, projectId, path, upTo);
  const reports = verdicts(db, projectId, path);
  const row = current === null ? undefined : reports.get(current);
  let lastGood: number | null = null;
  for (const [version, verdict] of reports) if (verdict.ok === 1 && version <= upTo && (lastGood === null || version > lastGood)) lastGood = version;
  return { current, report: row ? asReport(row) : null, lastGood };
}
