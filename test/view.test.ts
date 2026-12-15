import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lanesOf, laneColumn, readView, writeBack } from '../shared/view.ts';
import { applyEdits } from '../shared/board.ts';
import type { Project } from '../shared/md.ts';

function projectOf(files: Record<string, string>): Project & { files: Record<string, string> } {
  const format = (path: string) => (path.endsWith('.csv') ? 'csv' : path.endsWith('.json') ? 'json' : path.endsWith('.md') ? 'markdown' : path.endsWith('.view') ? 'view' : '') as ReturnType<Project['format']>;
  return { files, paths: () => Object.keys(files), text: (path) => files[path], format, names: () => new Map() };
}

const FILES = {
  'data/tasks.csv': 'id,title,status,owner,points\ngate,Write the gate,todo,mia,3\npears,"Price the ""pears""",doing,dana,1\nlight,The light,todo,dana,5\n',
  'data/enemies.json': '{\n  "slime": { "health": 30, "boss": false },\n  "bat": { "health": 12 }\n}\n',
  'quests/ferry.md': '---\nstatus: draft\nlevel: 2\ntags: [main]\n---\n# The ferry\n\n- [ ] write the ending\n- [x] name the keeper\n',
  'quests/cave.md': '---\nstatus: final\n---\n# The cave\n',
};

test('view: a saved query is answered as a table or a board, and its lanes are the ones named and then any others', () => {
  const project = projectOf(FILES);
  const table = readView('mine.view', 'from data/tasks.csv\nwhere owner == "dana"\nsort points desc\nshow title, points, points * 2 as double\nas table\n', project);
  assert.deepEqual(table.problems, []);
  assert.deepEqual(table.shown, { as: 'table' });
  assert.deepEqual(table.answer.rows.map((row) => row.cells), [['The light', '5', '10'], ['Price the "pears"', '1', '2']]);
  assert.deepEqual(table.answer.fields, ['title', 'points', null]);

  const board = readView('sprint.view', '// the sprint\nfrom data/tasks.csv\nshow title, owner, status\nas board by status: todo, doing, done\n', project);
  assert.deepEqual(board.problems, []);
  assert.equal(laneColumn(board), 2);
  assert.deepEqual(lanesOf(board), ['todo', 'doing', 'done']);
  assert.deepEqual(lanesOf(readView('v.view', 'from quests\nas board by status', project)), ['final', 'draft']);
  assert.match(readView('v.view', 'from data/tasks.csv\nshow title\nas board by status', project).problems[0], /grouped by status, which is not one of the columns shown/);
  assert.match(readView('v.view', 'from data/tasks.csv\nas pie', project).problems[0], /how to show the answer/);
  assert.match(readView('v.view', '// nothing yet\n', project).problems[0], /starts by saying what to read/);
});

test('view: a change is written to where the row came from, as the smallest edit, or refused in words', () => {
  const project = projectOf({ ...FILES });
  const change = (view: string, pick: (cells: string[]) => boolean, column: string, value: string): string => {
    const read = readView('v.view', view, project);
    const row = read.answer.rows.find((entry) => pick(entry.cells));
    assert.ok(row, 'the row is in the answer');
    const at = read.answer.columns.indexOf(column);
    const written = writeBack(row, (read.answer.fields ?? [])[at] ?? null, value, project);
    if ('why' in written) return written.why;
    project.files[written.path] = applyEdits(project.files[written.path], written.edits);
    return '';
  };
  // A cell of a table: found by the row's first cell, written as CSV writes it.
  assert.equal(change('from data/tasks.csv\nshow title, status', (c) => c[0] === 'The light', 'status', 'doing'), '');
  assert.equal(change('from data/tasks.csv\nshow title, owner', (c) => c[0] === 'Write the gate', 'owner', 'sam, the new one'), '');
  assert.equal(project.files['data/tasks.csv'], 'id,title,status,owner,points\ngate,Write the gate,todo,"sam, the new one",3\npears,"Price the ""pears""",doing,dana,1\nlight,The light,doing,dana,5\n');
  assert.match(change('from data/tasks.csv\nshow title, points * 2 as double', (c) => c[0] === 'The light', 'double', '4'), /worked out from others/);
  assert.match(change('from data/tasks.csv\nshow id, title', (c) => c[0] === 'light', 'id', 'lamp'), /names the row/);
  // A property of a JSON object: a number stays a number, and one that was not there is added.
  assert.equal(change('from data/enemies.json\nshow id, health', (c) => c[0] === 'bat', 'health', '15'), '');
  assert.equal(change('from data/enemies.json\nshow id, boss', (c) => c[0] === 'bat', 'boss', 'true'), '');
  assert.equal(project.files['data/enemies.json'], '{\n  "slime": { "health": 30, "boss": false },\n  "bat": { "health": 15, "boss": true }\n}\n');
  // A property of a document, and a task's tick.
  assert.equal(change('from quests\nshow file, status', (c) => c[0] === 'ferry', 'status', 'final'), '');
  assert.match(change('from quests\nshow file, level', (c) => c[0] === 'cave', 'level', '3'), /has no property named level/);
  assert.equal(change('from tasks\nshow text, done', (c) => c[0] === 'write the ending', 'done', 'true'), '');
  assert.equal(project.files['quests/ferry.md'], '---\nstatus: final\nlevel: 2\ntags: [main]\n---\n# The ferry\n\n- [x] write the ending\n- [x] name the keeper\n');
});
