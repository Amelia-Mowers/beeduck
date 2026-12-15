// A view file drawn: the answer to its question as a table or a board. What
// is changed here is written to the file each row came from (shared/view.ts).
import { h, iconButton, put, toast } from './ui.ts';
import { laneColumn, lanesOf, readView, writeBack, type View } from '../../shared/view.ts';
import type { Project, Row } from '../../shared/md.ts';
import type { TextEdit } from '../../shared/board.ts';

export type ViewHost = {
  path: string;
  project: Project;
  /** The view file's own text, as it is now. */
  text(): string;
  open(path: string, anchor: string): void;
  /** Make edits to a file of the project. */
  write(path: string, edits: TextEdit[]): void;
  readOnly: boolean;
};

export function mountView(parent: HTMLElement, host: ViewHost): { destroy(): void; refresh(): void } {
  const root = h('div', { class: 'view', tabindex: '-1' });
  parent.append(root);
  let dragged: Row | null = null;
  let waiting = false;

  const change = (view: View, row: Row, column: number, value: string): void => {
    const written = writeBack(row, (view.answer.fields ?? [])[column] ?? null, value, host.project);
    if ('why' in written) return void toast(written.why, { error: true });
    host.write(written.path, written.edits);
  };
  const writable = (view: View, column: number): boolean => !host.readOnly && ((view.answer.fields ?? [])[column] ?? null) !== null;

  function table(view: View): HTMLElement {
    const { answer } = view;
    return h('div', { class: 'view-scroll' }, h('table', { class: 'md-table view-table' },
      h('thead', {}, h('tr', {}, ...answer.columns.map((column, i) => h('th', { title: writable(view, i) ? undefined : 'Worked out, or read-only' }, column)), h('th', { class: 'view-go' }))),
      h('tbody', {}, ...answer.rows.map((row) => h('tr', {},
        ...row.cells.map((cell, i) => {
          const box = h('td', { class: writable(view, i) ? 'view-cell' : 'view-cell fixed' }, cell);
          if (!writable(view, i)) return box;
          box.addEventListener('click', () => {
            if (box.querySelector('input')) return;
            const input = h('input', { class: 'md-cell-input', value: cell, 'aria-label': answer.columns[i], spellcheck: 'false' });
            let done = false;
            const finish = (keep: boolean): void => {
              if (done) return;
              done = true;
              const value = input.value;
              box.replaceChildren(keep ? value : cell);
              if (keep && value !== cell) change(view, row, i, value);
              draw();
            };
            input.addEventListener('blur', () => finish(true));
            input.addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); finish(true); } else if (event.key === 'Escape') { event.stopPropagation(); finish(false); } });
            box.replaceChildren(input);
            input.focus();
            input.select();
          });
          return box;
        }),
        h('td', { class: 'view-go' }, iconButton('chevron', `Open ${row.path}`, () => host.open(row.path, row.anchor))))))));
  }

  function board(view: View): HTMLElement {
    const { answer } = view;
    const by = laneColumn(view);
    const title = answer.columns.findIndex((_, i) => i !== by);
    const canMove = by >= 0 && writable(view, by);
    return h('div', { class: 'board-lanes' }, ...lanesOf(view).map((lane) => {
      const rows = answer.rows.filter((row) => (row.cells[by] ?? '') === lane);
      const box = h('section', { class: 'board-lane', 'data-lane': lane, 'aria-label': lane || 'None' },
        h('header', {}, h('h3', {}, lane || '(none)'), h('span', { class: 'board-count' }, String(rows.length))),
        h('div', { class: 'board-cards' }, ...rows.map((row) => {
          const card = h('article', { class: 'board-card', tabindex: '0', draggable: canMove ? 'true' : undefined, title: `Open ${row.path}` },
            h('h4', {}, row.cells[title] || '(nothing)'),
            ...answer.columns.map((column, i) => i !== by && i !== title && row.cells[i] !== '' && h('div', { class: 'view-line' }, h('span', {}, column), ' ', row.cells[i])));
          card.addEventListener('click', () => host.open(row.path, row.anchor));
          card.addEventListener('keydown', (event) => { if (event.key === 'Enter') host.open(row.path, row.anchor); });
          card.addEventListener('dragstart', (event) => { dragged = row; event.dataTransfer?.setData('text/plain', row.anchor); requestAnimationFrame(() => card.classList.add('dragging')); });
          card.addEventListener('dragend', () => { dragged = null; card.classList.remove('dragging'); root.querySelectorAll('.drop-end').forEach((marked) => marked.classList.remove('drop-end')); });
          return card;
        })));
      if (canMove) {
        box.addEventListener('dragover', (event) => { if (!dragged) return; event.preventDefault(); root.querySelectorAll('.drop-end').forEach((marked) => marked.classList.remove('drop-end')); box.querySelector('.board-cards')?.classList.add('drop-end'); });
        box.addEventListener('drop', (event) => { event.preventDefault(); const row = dragged; if (row && (row.cells[by] ?? '') !== lane) change(view, row, by, lane); });
      }
      return box;
    }));
  }

  function draw(): void {
    // What is being typed into a cell is not thrown away by someone else's change: the answer is drawn again after.
    if (root.querySelector('input') && root.contains(document.activeElement) && document.activeElement?.matches('input')) { waiting = true; return; }
    waiting = false;
    const view = readView(host.path, host.text(), host.project);
    const scroll = root.querySelector('.board-lanes, .view-scroll');
    const left = scroll?.scrollLeft ?? 0, top = scroll?.scrollTop ?? 0;
    put(root,
      ...view.problems.map((problem) => h('p', { class: 'board-problem', role: 'alert' }, problem)),
      view.answer.columns.length === 0 ? h('div', { class: 'board-empty' }, h('h2', {}, 'Nothing to show yet'), h('p', {}, 'A view is a question about other files. Choose Text, above, to write it.'))
        : view.shown.as === 'board' ? board(view) : table(view),
      view.answer.columns.length > 0 && view.answer.rows.length === 0 && h('p', { class: 'note view-note' }, 'No rows.'),
      view.answer.footer.length > 0 && h('p', { class: 'note view-note' }, view.answer.footer.join(' · ')));
    const again = root.querySelector('.board-lanes, .view-scroll');
    if (again) { again.scrollLeft = left; again.scrollTop = top; }
  }
  draw();
  return { destroy() { root.remove(); }, refresh: draw };
}
