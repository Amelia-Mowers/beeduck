// A table view of a CSV file. It is another way of typing into the same shared
// text as the code view: each change touches only the characters of one cell.
import * as Y from 'yjs';
import { addColumn, addRow, fitsTable, readCsv, removeRow, setCell, type TextEdit } from '../../shared/csv.ts';
import type { Awareness } from 'y-protocols/awareness';
import { h, icon, put } from './ui.ts';
import { colorFor } from '../../shared/presence.ts';

export type Grid = { destroy: () => void; /** Look again at what is wrong with the cells, as when the schema changed. */ refresh: () => void };
type Mark = { from: number; to: number; message: string };

const isNumber = (value: string): boolean => value.trim() !== '' && Number.isFinite(Number(value));

/** Who is where: the shared presence of the project, and the file this table shows. */
export type Presence = { awareness: Awareness; path: string };
type Place = { path: string; row: number; column: number };

export function mountGrid(parent: HTMLElement, text: Y.Text, readOnly = false, presence?: Presence, tooLarge: () => void = () => {}, problems: (text: string) => Mark[] = () => []): Grid {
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

  /** Mark the cells the project's schema objects to, each with what is wrong on hover and for screen readers. */
  function showProblems(rows: ReturnType<typeof readCsv>): void {
    for (const marked of table.querySelectorAll<HTMLInputElement>('input.invalid')) {
      marked.classList.remove('invalid');
      marked.removeAttribute('title');
      marked.removeAttribute('aria-invalid');
    }
    for (const mark of problems(text.toString())) {
      const row = rows.findIndex((entry) => mark.from >= entry.from && mark.from <= entry.to);
      if (row < 0) continue;
      const column = Math.max(0, rows[row].cells.findIndex((cell) => mark.from >= cell.from && mark.from <= cell.to));
      const field = input(row, column);
      if (!field) continue;
      field.classList.add('invalid');
      field.setAttribute('aria-invalid', 'true');
      field.title = field.title ? `${field.title}\n${mark.message}` : mark.message;
    }
  }

  /** Tell the others which cell this person is in, or that they have left the table. */
  function stand(place: { row: number; column: number } | null): void {
    presence?.awareness.setLocalStateField('cell', place && { path: presence.path, ...place });
  }
  table.addEventListener('focusin', (event) => {
    const field = event.target as HTMLElement;
    if (field instanceof HTMLInputElement && field.dataset.row) stand({ row: Number(field.dataset.row), column: Number(field.dataset.column) });
  });
  table.addEventListener('focusout', (event) => { if (!table.contains(event.relatedTarget as Node | null)) stand(null); });

  /** Mark the cells other people are in, each in that person's colour with their name. */
  function showOthers(): void {
    for (const marked of table.querySelectorAll('.peer')) {
      marked.classList.remove('peer');
      marked.querySelector('.peer-name')?.remove();
    }
    if (!presence) return;
    for (const [clientId, state] of presence.awareness.getStates()) {
      const cell = state.cell as Place | null | undefined;
      const user = state.user as { name?: unknown } | undefined;
      if (clientId === presence.awareness.clientID || !cell || cell.path !== presence.path || typeof user?.name !== 'string') continue;
      const holder = input(Number(cell.row), Number(cell.column))?.parentElement;
      if (!holder || holder.classList.contains('peer')) continue;
      holder.classList.add('peer');
      // The colour is worked out here from the name, never taken from what the other side sent.
      holder.style.setProperty('--peer', colorFor(user.name));
      holder.append(h('span', { class: 'peer-name' }, user.name));
    }
  }
  presence?.awareness.on('change', showOthers);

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
    // Someone's edit can make the table too large to draw: hand over to the text view before building anything.
    if (!fitsTable(rows)) return tooLarge();
    let width = 1;
    for (const row of rows) if (row.cells.length > width) width = row.cells.length;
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
    showProblems(rows);
    showOthers();
  }

  text.observe(render);
  render();
  showOthers();
  put(parent, wrap);
  return { refresh: () => showProblems(readCsv(text.toString())), destroy: () => { text.unobserve(render); presence?.awareness.off('change', showOthers); stand(null); undo.destroy(); wrap.remove(); } };
}
