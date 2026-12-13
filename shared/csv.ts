// CSV read with the place of every cell kept, so that changing one cell in a
// table changes only that cell's characters in the shared text. Two people
// editing different cells then never collide.

export type Cell = { from: number; to: number; value: string };
export type Row = { from: number; to: number; cells: Cell[] };
/** Replace `remove` characters at `at` with `insert`. */
export type TextEdit = { at: number; remove: number; insert: string };

/** The rows of a CSV text. Blank lines are skipped; the first row is the header. */
export function readCsv(text: string): Row[] {
  const rows: Row[] = [];
  let i = 0;
  while (i <= text.length) {
    const from = i;
    const cells: Cell[] = [];
    for (;;) {
      const cellFrom = i;
      let value = '';
      if (text[i] === '"') {
        i++;
        while (i < text.length && !(text[i] === '"' && text[i + 1] !== '"')) {
          if (text[i] === '"') i++;
          value += text[i++];
        }
        i = Math.min(i + 1, text.length);
        while (i < text.length && text[i] !== ',' && text[i] !== '\n' && text[i] !== '\r') value += text[i++];
      } else {
        while (i < text.length && text[i] !== ',' && text[i] !== '\n' && text[i] !== '\r') i++;
        value = text.slice(cellFrom, i);
      }
      cells.push({ from: cellFrom, to: i, value });
      if (text[i] !== ',') break;
      i++;
    }
    const to = i;
    if (text[i] === '\r') i++;
    if (!(cells.length === 1 && cells[0].value.trim() === '' && cells[0].from === cells[0].to) && !(cells.length === 1 && text.slice(from, to).trim() === '')) rows.push({ from, to, cells });
    if (i >= text.length) break;
    i++; // the line break
  }
  return rows;
}

/** A value as it is written in the file: quoted only when it has to be. */
/** The most cells the table view draws. Past this a file is shown as text, which costs what its size says. */
export const MAX_TABLE_CELLS = 20_000;

/**
 * How many cells a table of these rows has: every row is drawn as wide as the
 * widest, so one long row among many short ones makes a table far larger than
 * the file.
 */
export function tableCells(rows: Row[]): number {
  let width = 1;
  for (const row of rows) if (row.cells.length > width) width = row.cells.length;
  return rows.length * width;
}

export const fitsTable = (rows: Row[]): boolean => tableCells(rows) <= MAX_TABLE_CELLS;

export function writeCell(value: string): string {
  return /[",\n\r]/.test(value) || value !== value.trim() ? `"${value.replaceAll('"', '""')}"` : value;
}

/** The smallest edit turning `before` into `after`, for text starting at `at`. */
function smallest(at: number, before: string, after: string): TextEdit | null {
  if (before === after) return null;
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let end = 0;
  while (end < before.length - start && end < after.length - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
  return { at: at + start, remove: before.length - start - end, insert: after.slice(start, after.length - end) };
}

/** Set one cell. A row shorter than the header gains the cells it lacks. */
export function setCell(text: string, row: number, column: number, value: string): TextEdit | null {
  const rows = readCsv(text);
  // An empty file: the first thing typed starts the header.
  if (!rows.length && row === 0) return value === '' ? null : { at: 0, remove: text.length, insert: ','.repeat(column) + writeCell(value) };
  const found = rows[row];
  if (!found) return null;
  const cell = found.cells[column];
  if (cell) return smallest(cell.from, text.slice(cell.from, cell.to), writeCell(value));
  if (value === '') return null;
  return { at: found.to, remove: 0, insert: ','.repeat(column - found.cells.length + 1) + writeCell(value) };
}

/** A new empty row at the end, as wide as the header. */
export function addRow(text: string): TextEdit {
  const rows = readCsv(text);
  const width = Math.max(1, rows[0]?.cells.length ?? 1);
  const end = rows.at(-1)?.to ?? 0;
  return { at: end, remove: 0, insert: (rows.length ? '\n' : '') + ','.repeat(width - 1) };
}

/** Remove a row and its line break. */
export function removeRow(text: string, row: number): TextEdit | null {
  const rows = readCsv(text);
  const found = rows[row];
  if (!found) return null;
  const next = rows[row + 1];
  if (next) return { at: found.from, remove: next.from - found.from, insert: '' };
  const previous = rows[row - 1];
  return previous ? { at: previous.to, remove: found.to - previous.to, insert: '' } : { at: found.from, remove: found.to - found.from, insert: '' };
}

/** A new column at the right: a name in the header and an empty cell in every row. */
export function addColumn(text: string, name: string): TextEdit[] {
  const rows = readCsv(text);
  if (!rows.length) return [{ at: 0, remove: 0, insert: writeCell(name) }];
  const width = rows[0].cells.length;
  // Last row first, so earlier places are still right when each edit is applied.
  return rows.map((row, index) => ({ at: row.to, remove: 0, insert: ','.repeat(Math.max(1, width - row.cells.length + 1)) + (index === 0 ? writeCell(name) : '') })).reverse();
}

export function applyEdit(text: string, edit: TextEdit): string {
  return text.slice(0, edit.at) + edit.insert + text.slice(edit.at + edit.remove);
}
