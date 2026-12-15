// Old history is thinned without changing anything a reader can ask for.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/node-db.ts';
import { filesAt, type Db } from '../server/db.ts';
import { compact } from '../server/compact.ts';
import { goodFileVersion } from '../server/reports.ts';

const MINUTE = 60 * 1000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 15, 12);

function project(): { db: Db; write: (at: number, files: Record<string, string | null>, author?: string) => number; count: (table: string) => number } {
  const db = openDb(':memory:');
  db.prepare('INSERT INTO users (provider, provider_id, login, created_at) VALUES (?, ?, ?, ?)').run('dev', '1', 'mia', 0);
  db.prepare('INSERT INTO projects (id, name, owner_id, created_at) VALUES (?, ?, ?, ?)').run('p', 'P', 1, 0);
  let version = 0;
  return {
    db,
    write(at, files, author = 'mia') {
      version++;
      db.prepare('UPDATE projects SET version = ? WHERE id = ?').run(version, 'p');
      db.prepare('INSERT INTO versions (project_id, version, authors, created_at) VALUES (?, ?, ?, ?)').run('p', version, JSON.stringify([author]), at);
      for (const [path, content] of Object.entries(files)) db.prepare('INSERT INTO file_versions (project_id, version, path, content) VALUES (?, ?, ?, ?)').run('p', version, path, content);
      return version;
    },
    count: (table) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE project_id = ?`).get('p') as { n: number }).n,
  };
}

test('compact: a day is kept whole, a month by the hour, the rest by the day, and every kept state reads as before', () => {
  const { db, write, count } = project();
  // Forty days ago: an afternoon of typing, a save every two minutes, in two files; one file is deleted on the way.
  const old = NOW - 40 * DAY;
  const versions: number[] = [];
  for (let i = 0; i < 90; i++) versions.push(write(old + i * 2 * MINUTE, i % 3 === 0 ? { 'a.txt': `a${i}`, 'b.txt': `b${i}` } : { 'a.txt': `a${i}` }, i % 2 ? 'dana' : 'mia'));
  versions.push(write(old + 3 * HOUR + MINUTE, { 'b.txt': null }));
  // Three days ago: another hour of it.
  const recent = NOW - 3 * DAY;
  for (let i = 0; i < 30; i++) versions.push(write(recent + i * 2 * MINUTE, { 'a.txt': `r${i}` }));
  // Today: untouched by thinning.
  const today: number[] = [];
  for (let i = 0; i < 10; i++) today.push(write(NOW - HOUR + i * MINUTE, { 'a.txt': `t${i}`, 'c.txt': `c${i}` }));
  const current = today[today.length - 1];

  // The states that must survive: the last of each day forty days back, the last of each hour three days back, all of today.
  const lastOf = (list: { version: number; at: number }[], size: number): number[] => [...new Map(list.map((entry) => [Math.floor(entry.at / size), entry.version])).values()];
  const all = db.prepare('SELECT version, created_at AS at FROM versions WHERE project_id = ? ORDER BY version').all('p') as { version: number; at: number }[];
  const askable = [...lastOf(all.filter((v) => v.at < NOW - 30 * DAY), DAY), ...lastOf(all.filter((v) => v.at >= NOW - 30 * DAY && v.at <= NOW - DAY), HOUR), ...today];
  const before = new Map(askable.map((version) => [version, [...filesAt(db, 'p', version)].sort()]));
  const rowsBefore = count('file_versions');

  const done = compact(db, 'p', NOW);
  assert.ok(done.rows > 100, `rows were dropped (${done.rows})`);
  assert.equal(count('file_versions'), rowsBefore - done.rows);
  for (const [version, files] of before) assert.deepEqual([...filesAt(db, 'p', version)].sort(), files, `version ${version} reads as it did`);
  assert.deepEqual([...filesAt(db, 'p', current)].sort(), [['a.txt', 't9'], ['c.txt', 'c9']]);
  // Forty days back is one state; three days back is one an hour.
  const left = (db.prepare('SELECT version FROM versions WHERE project_id = ? ORDER BY version').all('p') as { version: number }[]).map((row) => row.version);
  assert.ok(left.filter((version) => version <= 91).length <= 3, 'the old afternoon is a state or two');
  assert.equal(left.filter((version) => today.includes(version)).length, 10, 'today is whole');
  // Whoever typed in a dropped version is named on the one that stands for it.
  const oldest = db.prepare('SELECT authors FROM versions WHERE project_id = ? ORDER BY version LIMIT 1').get('p') as { authors: string };
  assert.deepEqual(JSON.parse(oldest.authors), ['dana', 'mia']);
  // Doing it again changes nothing.
  assert.deepEqual(compact(db, 'p', NOW), { rows: 0, versions: 0 });
});

test('compact: a snapshot and the text a game last passed are never dropped', () => {
  const { db, write } = project();
  const old = NOW - 10 * DAY;
  let pinned = 0, passed = 0;
  for (let i = 0; i < 20; i++) {
    const version = write(old + i * MINUTE, { 'talk.bdtalk': `line ${i}` });
    if (i === 4) pinned = version;
    if (i === 9) passed = version;
  }
  db.prepare('INSERT INTO snapshots (project_id, name, version, created_at) VALUES (?, ?, ?, ?)').run('p', 'demo', pinned, old);
  db.prepare('INSERT INTO reports (project_id, path, file_version, reporter, ok, diagnostics, labels, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('p', 'talk.bdtalk', passed, 1, 1, '[]', '{}', old);
  for (const bad of [15, 20]) db.prepare('INSERT INTO reports (project_id, path, file_version, reporter, ok, diagnostics, labels, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('p', 'talk.bdtalk', bad, 1, 0, '[]', '{}', old);
  assert.equal(goodFileVersion(db, 'p', 'talk.bdtalk', 20), passed);

  compact(db, 'p', NOW);
  assert.deepEqual([...filesAt(db, 'p', pinned)], [['talk.bdtalk', 'line 4']]);
  assert.equal(goodFileVersion(db, 'p', 'talk.bdtalk', 20), passed, 'a last-good reader is served the same text');
  const left = (db.prepare('SELECT version FROM file_versions WHERE project_id = ? ORDER BY version').all('p') as { version: number }[]).map((row) => row.version);
  assert.deepEqual(left, [pinned, passed, 20]);
});
