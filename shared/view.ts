// A view: a saved question about other files of the project, shown as a table
// or a board. The file is the question, in the words a document's query block
// uses, with one more line saying how to show the answer:
//
//   from data/tasks.csv
//   where owner == "mia"
//   sort priority
//   show title, status, owner
//   as board by status: todo, doing, done
//
// A view holds nothing of its own. A change made in it is written to the file
// the row came from.
import { readCsv, setCell } from './csv.ts';
import { locateJson } from './schema.ts';
import { setIn, type TextEdit } from './board.ts';
import { frontmatter, query, tasksIn, type Answer, type Project, type Row } from './md.ts';
import { parse as parseTalk } from './talk.ts';
import { DEFAULT_STATUSES, notesPath, setLine } from './notes.ts';

export type Shown = { as: 'table' } | { as: 'board'; by: string; lanes: string[] };
export type View = { answer: Answer; shown: Shown; problems: string[] };

/** A new view says nothing yet: the editor asks what it should show. */
export const STARTER = '';

/** Read a view file and answer it. */
export function readView(path: string, text: string, project: Project): View {
  const lines = text.split('\n');
  let shown: Shown = { as: 'table' };
  const problems: string[] = [];
  const rest: string[] = [];
  for (const line of lines) {
    const found = /^\s*as\s+(.*)$/.exec(line);
    if (!found) { rest.push(line); continue; }
    const board = /^board\s+by\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?::\s*(.*))?$/.exec(found[1].trim());
    if (found[1].trim() === 'table') shown = { as: 'table' };
    else if (board) shown = { as: 'board', by: board[1], lanes: (board[2] ?? '').split(',').map((lane) => lane.trim().replace(/^"|"$/g, '')).filter(Boolean) };
    else problems.push('The last line says how to show the answer: "as table", or "as board by status", or "as board by status: todo, doing, done".');
  }
  const answer = query(rest.join('\n'), path, '', project);
  if (shown.as === 'board' && answer.rows.length && !answer.columns.includes(shown.by) && !(answer.fields ?? []).includes(shown.by)) problems.push(`The board is grouped by ${shown.by}, which is not one of the columns shown. Add it to the "show" line.`);
  return { answer, shown, problems: [...problems, ...answer.problems] };
}

/** Which column of an answer a board is grouped by. */
export function laneColumn(view: View): number {
  if (view.shown.as !== 'board') return -1;
  const by = view.shown.by;
  const at = (view.answer.fields ?? []).indexOf(by);
  return at >= 0 ? at : view.answer.columns.indexOf(by);
}

/** The lanes of a board view: the ones it names, then any other value its rows have. */
export function lanesOf(view: View): string[] {
  if (view.shown.as !== 'board') return [];
  const column = laneColumn(view);
  const lanes = [...view.shown.lanes];
  for (const row of view.answer.rows) { const value = row.cells[column] ?? ''; if (!lanes.includes(value)) lanes.push(value); }
  return lanes;
}

export type Written = { path: string; edits: TextEdit[] } | { why: string };

/** A value as the file it goes into would write it: a number stays a number where there was one. */
function typed(value: string, before: unknown): unknown {
  if (typeof before === 'number' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  if ((typeof before === 'boolean' || before === undefined) && /^(true|false)$/.test(value.trim())) return value.trim() === 'true';
  if (before === undefined && /^-?\d+(\.\d+)?$/.test(value.trim())) return Number(value);
  return value;
}

/**
 * The edits that give one field of the thing a row came from a new value:
 * a cell of a table, a property of a JSON object or of a document, or a
 * task's tick. Says why not when the row is not something that can be written.
 */
export function writeBack(row: Row, field: string | null, value: string, project: Project): Written {
  if (field === null) return { why: 'This column is worked out from others, so it is changed by changing them.' };
  const text = project.text(row.path);
  if (text === undefined) return { why: `${row.path} is no longer in the project.` };
  const format = project.format(row.path);
  if (format === 'csv') {
    const rows = readCsv(text);
    const column = (rows[0]?.cells ?? []).findIndex((cell) => cell.value.trim() === field);
    if (column < 0) return { why: `${row.path} has no column named ${field}.` };
    // A row is found by what it was read as: its first cell, or failing that its place in the table.
    let at = rows.findIndex((entry, i) => i > 0 && entry.cells[0]?.value.trim() === row.anchor);
    if (at < 0 && /^\d+$/.test(row.anchor)) at = Number(row.anchor) + 1;
    if (at < 1 || !rows[at]) return { why: `${row.path} no longer has the row ${row.anchor}.` };
    if (column === 0) return { why: `${field} is what names the row; change it in ${row.path}.` };
    const edit = setCell(text, at, column, value);
    return { path: row.path, edits: edit ? [{ from: edit.at, to: edit.at + edit.remove, insert: edit.insert }] : [] };
  }
  if (format === 'json') {
    let root;
    try { JSON.parse(text); root = locateJson(text); } catch { return { why: `${row.path} is not JSON that reads at the moment.` }; }
    const found = root.kind === 'object' ? root.entries.find((entry) => entry.key === row.anchor)?.value : root.kind === 'array' ? root.items[Number(row.anchor)] : undefined;
    if (!found || found.kind !== 'object') return { why: `${row.path} no longer has ${row.anchor}.` };
    const before = found.entries.find((entry) => entry.key === field)?.value;
    return { path: row.path, edits: setIn(text, found, field, typed(value, before?.kind === 'value' ? before.value : before ? null : undefined)) };
  }
  if (format === 'talk') {
    // What is noted about a line is kept beside its file, so that is what is written.
    if (field !== 'status' && field !== 'owner') return { why: `${field} is the dialogue itself; change it in ${row.path}.` };
    const line = parseTalk(text).lines.find((entry) => entry.key === row.anchor);
    if (!line) return { why: `${row.path} no longer has that line.` };
    const statuses = project.statuses?.() ?? DEFAULT_STATUSES;
    const wanted = value.trim();
    const status = statuses.list.find((entry) => entry.id === wanted || entry.name.toLowerCase() === wanted.toLowerCase());
    if (field === 'status' && !status) return { why: `A line's status is one of: ${statuses.list.map((entry) => entry.id).join(', ')}.` };
    const beside = notesPath(row.path);
    const edits = setLine(project.text(beside) ?? '', row.anchor, field === 'status' ? { status: status!.id } : { owner: wanted.replace(/^@/, '') }, line.text ?? '',
      (id) => id === statuses.default, (id) => statuses.list.some((entry) => entry.id === id && entry.watch));
    return { path: beside, edits };
  }
  if (format === 'markdown' && row.anchor.startsWith('@')) {
    if (field !== 'done') return { why: 'Of a task, only whether it is done can be changed here.' };
    const task = tasksIn(text).find((entry) => entry.from === Number(row.anchor.slice(1)));
    if (!task) return { why: 'That task has moved. Look again.' };
    const done = /^(true|yes|x|done)$/i.test(value.trim());
    return { path: row.path, edits: done === task.done ? [] : [{ from: task.mark, to: task.mark + 1, insert: done ? 'x' : ' ' }] };
  }
  if (format === 'markdown') {
    const front = frontmatter(text);
    const property = front.properties.find((entry) => entry.name === field);
    if (!property) return { why: `${row.path} has no property named ${field}. Add it at the top of the document.` };
    if (property.list || property.link !== null) return { why: `${field} is a list or a link in ${row.path}; change it there.` };
    const written = /^-?\d+(\.\d+)?$|^(true|false)$/.test(value.trim()) || /^[\w .,'()/+-]*$/.test(value) ? value.trim() : JSON.stringify(value);
    return { path: row.path, edits: [{ from: property.from, to: property.to, insert: `${field}: ${written}` }] };
  }
  return { why: `${row.path} is not a file a view can write to.` };
}
