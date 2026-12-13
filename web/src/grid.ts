// A table view of a CSV file. It is another way of typing into the same shared
// text as the code view: each change touches only the characters of one cell.
import * as Y from 'yjs';
import { addColumn, addRow, readCsv, removeRow, setCell, type TextEdit } from '../../shared/csv.ts';
import { h, icon, put } from './ui.ts';

export type Grid = { destroy: () => void };

const isNumber = (value: string): boolean => value.trim() !== '' && Number.isFinite(Number(value));

export function mountGrid(parent: HTMLElement, text: Y.Text, readOnly = false): Grid {
  const origin = {};
  const undo = new Y.UndoManager(text, { trackedOrigins: new Set([origin]) });
  const table = h('table', { class: 'grid' });
  const wrap = h('div', { class: 'grid-wrap' }, table,
    !readOnly && h('div', { class: 'grid-actions' },
      h('button', { type: 'button', onclick: () => { apply([addRow(text.toString())], true); focusCell(readCsv(text.toString()).length - 1, 0); } }, icon('plus'), 'Add row'),
      h('button', { type: 'button', onclick: () => {
        const width = readCsv(text.toString())[0]?.cells.length ?? 0;
        apply(addColumn(text.toString(), `column_${width + 1}`), true);
        const header = focusCell(0, width);
        header?.select();
      } }, icon('plus'), 'Add column')));
  let shape = '';

  /** `step` makes the change its own undo step, not part of the typing around it. */
  function apply(edits: (TextEdit | null)[], step = false): void {
    if (step) undo.stopCapturing();
    text.doc!.transact(() => {
      for (const edit of edits) {
        if (!edit) continue;
        if (edit.remove) text.delete(edit.at, edit.remove);
        if (edit.insert) text.insert(edit.at, edit.insert);
      }
    }, origin);
    if (step) undo.stopCapturing();
  }

  function input(row: number, column: number): HTMLInputElement | null {
    return table.querySelector<HTMLInputElement>(`input[data-row="${row}"][data-column="${column}"]`);
  }

  function focusCell(row: number, column: number): HTMLInputElement | null {
    const found = input(row, column);
    found?.focus();
    return found;
  }

  function render(): void {
    const rows = readCsv(text.toString());
    const width = Math.max(1, ...rows.map((row) => row.cells.length));
    const next = `${rows.length}x${width}`;
    if (next !== shape) {
      const active = document.activeElement instanceof HTMLInputElement && table.contains(document.activeElement) ? document.activeElement : null;
      const held = active && { row: Number(active.dataset.row), column: Number(active.dataset.column), start: active.selectionStart, end: active.selectionEnd };
      shape = next;
      const cell = (row: number, column: number): HTMLInputElement => h('input', {
        'data-row': String(row), 'data-column': String(column), readOnly, spellcheck: 'false', autocomplete: 'off', autocapitalize: 'off',
        'aria-label': row === 0 ? `Column ${column + 1} name` : `Row ${row}, ${rows[0]?.cells[column]?.value || `column ${column + 1}`}`,
        oninput: (event: Event) => apply([setCell(text.toString(), row, column, (event.target as HTMLInputElement).value)]),
        onkeydown: (event: KeyboardEvent) => {
          const mod = event.ctrlKey || event.metaKey;
          if (mod && event.key.toLowerCase() === 'z') { event.preventDefault(); if (event.shiftKey) undo.redo(); else undo.undo(); }
          else if (mod && event.key.toLowerCase() === 'y') { event.preventDefault(); undo.redo(); }
          else if (event.key === 'Enter' || event.key === 'ArrowDown') { event.preventDefault(); focusCell(row + 1, column)?.select(); }
          else if (event.key === 'ArrowUp') { event.preventDefault(); focusCell(row - 1, column)?.select(); }
        },
      });
      put(table,
        h('thead', {}, h('tr', {}, ...Array.from({ length: width }, (_, column) => h('th', {}, cell(0, column))), h('th', { class: 'grid-end' }))),
        h('tbody', {}, ...rows.slice(1).map((_, index) => h('tr', {},
          ...Array.from({ length: width }, (_, column) => h('td', {}, cell(index + 1, column))),
          h('td', { class: 'grid-end' }, !readOnly && h('button', { type: 'button', class: 'quiet', title: 'Remove this row', 'aria-label': `Remove row ${index + 1}`, onclick: () => apply([removeRow(text.toString(), index + 1)], true) }, icon('close')))))));
      if (held) {
        const again = input(Math.min(held.row, rows.length - 1), Math.min(held.column, width - 1));
        again?.focus();
      }
    }
    rows.forEach((row, r) => {
      for (let column = 0; column < width; column++) {
        const field = input(r, column);
        if (!field) continue;
        const value = row.cells[column]?.value ?? '';
        if (field.value !== value) {
          const start = field.selectionStart;
          const end = field.selectionEnd;
          field.value = value;
          if (field === document.activeElement) field.setSelectionRange(Math.min(start ?? value.length, value.length), Math.min(end ?? value.length, value.length));
        }
        field.classList.toggle('number', r > 0 && isNumber(value));
        field.classList.toggle('missing', !row.cells[column]);
      }
    });
  }

  text.observe(render);
  render();
  put(parent, wrap);
  return { destroy: () => { text.unobserve(render); undo.destroy(); wrap.remove(); } };
}
