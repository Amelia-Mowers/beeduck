import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addColumn, addRow, applyEdit, fitsTable, MAX_TABLE_CELLS, readCsv, removeRow, setCell, tableCells, writeCell, type Row, type TextEdit } from '../shared/csv.ts';

const SAMPLE = 'id,name,damage\nsword,Sword,7\nmaul,"Maul, ""the big one""",12.5\n';
const values = (text: string): string[][] => readCsv(text).map((row) => row.cells.map((cell) => cell.value));
const after = (text: string, edits: (TextEdit | null)[]): string => edits.reduce((now, edit) => (edit ? applyEdit(now, edit) : now), text);

test('csv: cells are read with quotes undone and their place kept', () => {
  assert.deepEqual(values(SAMPLE), [['id', 'name', 'damage'], ['sword', 'Sword', '7'], ['maul', 'Maul, "the big one"', '12.5']]);
  const cell = readCsv(SAMPLE)[2].cells[1];
  assert.equal(SAMPLE.slice(cell.from, cell.to), '"Maul, ""the big one"""');
  assert.deepEqual(values('a,b\r\n\r\n1,2'), [['a', 'b'], ['1', '2']]);
  assert.deepEqual(values(''), []);
});

test('csv: changing a cell touches only that cell', () => {
  const edit = setCell(SAMPLE, 1, 2, '70');
  assert.deepEqual(edit, { at: SAMPLE.indexOf('7\n') + 1, remove: 0, insert: '0' });
  assert.equal(after(SAMPLE, [edit]), SAMPLE.replace('Sword,7', 'Sword,70'));
  assert.equal(setCell(SAMPLE, 1, 2, '7'), null);
  assert.equal(after(SAMPLE, [setCell(SAMPLE, 1, 1, 'Sword, long')]), SAMPLE.replace('Sword,7', '"Sword, long",7'));
  assert.equal(writeCell(' padded'), '" padded"');
});

test('csv: a short row gains the cells it lacks', () => {
  assert.equal(after('a,b,c\n1\n', [setCell('a,b,c\n1\n', 1, 2, 'x')]), 'a,b,c\n1,,x\n');
  assert.equal(setCell('a,b,c\n1\n', 1, 2, ''), null);
  assert.equal(after('', [setCell('', 0, 0, 'id')]), 'id');
});

test('csv: rows and columns are added and removed', () => {
  assert.equal(after(SAMPLE, [addRow(SAMPLE)]), SAMPLE.trimEnd() + '\n,,\n');
  assert.equal(after('a,b', [addRow('a,b')]), 'a,b\n,');
  assert.equal(after(SAMPLE, [removeRow(SAMPLE, 1)]), 'id,name,damage\nmaul,"Maul, ""the big one""",12.5\n');
  assert.equal(after('a\n1\n2', [removeRow('a\n1\n2', 2)]), 'a\n1');
  assert.deepEqual(values(after(SAMPLE, addColumn(SAMPLE, 'weight'))), [['id', 'name', 'damage', 'weight'], ['sword', 'Sword', '7', ''], ['maul', 'Maul, "the big one"', '12.5', '']]);
  assert.deepEqual(values(after('a,b\n1\n', addColumn('a,b\n1\n', 'c'))), [['a', 'b', 'c'], ['1', '', '']]);
});

test('csv: any cell survives being written and read back', () => {
  let seed = 7;
  const random = (): number => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const letters = ['a', 'b', ',', '"', ' ', '\n', '1', '.'];
  let text = 'k,v\nx,y\nz,w';
  for (let round = 0; round < 300; round++) {
    const value = Array.from({ length: Math.floor(random() * 6) }, () => letters[Math.floor(random() * letters.length)]).join('');
    const row = Math.floor(random() * 3);
    const column = Math.floor(random() * 2);
    text = after(text, [setCell(text, row, column, value)]);
    const read = values(text);
    assert.equal(read.length, 3, JSON.stringify(text));
    assert.equal(read[row][column], value, JSON.stringify(text));
  }
});

test('csv: a table is drawn only up to a number of cells, counted as it would be drawn', () => {
  // Rows are made by hand: the point is the count, not parsing or building anything large.
  const rows = (count: number, width: number): Row[] => Array.from({ length: count }, () => ({ from: 0, to: 0, cells: { length: width } as Row['cells'] }));
  assert.equal(tableCells(readCsv('a,b,c\n1,2,3\n')), 6);
  assert.equal(tableCells([]), 0);
  assert.equal(fitsTable(rows(MAX_TABLE_CELLS / 4, 4)), true, 'exactly the limit fits');
  assert.equal(fitsTable(rows(MAX_TABLE_CELLS / 4 + 1, 4)), false, 'one row more does not');
  // A ragged file: small in bytes, huge as a rectangle, because every row is drawn as wide as the widest.
  const ragged = [...rows(5_000, 1), ...rows(1, 5_000)];
  assert.equal(tableCells(ragged), 5_001 * 5_000);
  assert.equal(fitsTable(ragged), false);
  assert.equal(fitsTable(readCsv(`${','.repeat(MAX_TABLE_CELLS)}\n`)), false);
  assert.equal(fitsTable(readCsv(`${','.repeat(MAX_TABLE_CELLS - 1)}\n`)), true);
});
