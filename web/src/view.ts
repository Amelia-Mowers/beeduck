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

  // ---- a view with no question yet: choose what it shows ------------------------------

  const NAMED = /^[A-Za-z_][A-Za-z0-9_]*$/;
  const chosen = { from: '', left: new Set<string>(), as: 'table' as 'table' | 'board', by: '' };
  const setupBox = h('div', { class: 'view-setup' });
  /** Whether the file says nothing yet: empty, or only notes to the reader. */
  const unwritten = (): boolean => host.text().split('\n').every((line) => line.trim() === '' || line.trim().startsWith('//'));

  function drawSetup(): void {
    const paths = host.project.paths().filter((path) => path !== host.path).sort();
    const folders = [...new Set(paths.filter((path) => host.project.format(path) === 'markdown').map((path) => path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''))];
    const sources: [string, string][] = [
      ...paths.filter((path) => host.project.format(path) === 'csv' || host.project.format(path) === 'json').map((path): [string, string] => [path, path]),
      ...folders.map((folder): [string, string] => folder === '' ? ['documents', 'Documents at the top of the project and below'] : [`documents in ${folder}`, `Documents in ${folder}`]),
      ...(folders.length > 0 ? [['tasks', 'Tasks: the checklist items in documents'] as [string, string]] : []),
      ...(paths.some((path) => host.project.format(path) === 'talk') ? [['lines', 'Lines: every line of dialogue, with its status and owner'] as [string, string]] : []),
    ];
    if (chosen.from !== '' && !sources.some(([from]) => from === chosen.from)) chosen.from = '';
    const found = chosen.from === '' ? null : readView(host.path, `from ${chosen.from}`, host.project);
    const columns = found?.answer.columns ?? [];
    const lanes = columns.filter((column) => NAMED.test(column));
    if (chosen.as === 'board' && !lanes.includes(chosen.by)) chosen.by = lanes.find((column) => /^(status|state|column|stage)$/i.test(column)) ?? lanes[lanes.length - 1] ?? '';

    const source = h('select', { 'aria-label': 'Source' }, h('option', { value: '' }, sources.length > 0 ? 'Choose what to read…' : 'This project has no table, data file or document yet'),
      ...sources.map(([from, label]) => h('option', { value: from, selected: from === chosen.from ? '' : undefined }, label)));
    source.addEventListener('change', () => { chosen.from = source.value; chosen.left.clear(); chosen.by = ''; drawSetup(); });

    const kind = (as: 'table' | 'board', label: string): HTMLElement => {
      const button = h('button', { type: 'button', class: 'chip', 'aria-pressed': String(chosen.as === as) }, label);
      button.addEventListener('click', () => { chosen.as = as; drawSetup(); });
      return button;
    };
    const by = h('select', { 'aria-label': 'A lane for each' }, ...lanes.map((column) => h('option', { value: column, selected: column === chosen.by ? '' : undefined }, column)));
    by.addEventListener('change', () => { chosen.by = by.value; });

    const make = h('button', { type: 'button', class: 'primary' }, 'Make the view');
    make.addEventListener('click', () => {
      if (!found) return;
      const shown = columns.filter((column) => !chosen.left.has(column));
      const lines = [`from ${chosen.from}`];
      if (shown.length < columns.length) lines.push(`show ${shown.filter((column) => NAMED.test(column)).join(', ')}`);
      if (chosen.as === 'board' && chosen.by !== '') {
        // The values the rows have now are the lanes, so one stays when its last card is moved out.
        const at = columns.indexOf(chosen.by);
        const values = [...new Set(found.answer.rows.map((row) => row.cells[at] ?? '').filter((value) => value !== '' && !/[,"]/.test(value)))];
        lines.push(`as board by ${chosen.by}${values.length > 0 ? `: ${values.join(', ')}` : ''}`);
      } else lines.push('as table');
      host.write(host.path, [{ from: 0, to: host.text().length, insert: `${lines.join('\n')}\n` }]);
      draw();
    });

    put(setupBox,
      h('h2', {}, 'What should this view show?'),
      h('p', { class: 'note' }, 'A view holds nothing itself: it shows rows of another file, and what you change in it is written there.'),
      h('label', { class: 'view-field' }, h('span', {}, 'Read from'), source),
      found && found.answer.problems.length > 0 && h('p', { class: 'board-problem', role: 'alert' }, found.answer.problems[0]),
      columns.length > 0 && h('fieldset', { class: 'view-field' }, h('legend', {}, 'Show'),
        ...columns.map((column) => {
          const box = h('input', { type: 'checkbox', checked: chosen.left.has(column) ? undefined : '', disabled: NAMED.test(column) ? undefined : '' });
          box.addEventListener('change', () => { if (box.checked) chosen.left.delete(column); else chosen.left.add(column); });
          return h('label', { class: 'view-check', title: NAMED.test(column) ? undefined : 'A column whose name is not one word is shown when every column is' }, box, ' ', column);
        })),
      columns.length > 0 && h('div', { class: 'view-field' }, h('span', {}, 'As'), h('span', { class: 'kind-pick' }, kind('table', 'A table'), kind('board', 'A board'))),
      columns.length > 0 && chosen.as === 'board' && (lanes.length > 0 ? h('label', { class: 'view-field' }, h('span', {}, 'A lane for each'), by) : h('p', { class: 'note' }, 'A board needs a column whose name is one word to make lanes from.')),
      columns.length > 0 && h('p', {}, make),
      h('p', { class: 'note' }, 'The question this writes can be changed, filtered and sorted under Text, above.'));
  }

  function draw(): void {
    // What is being typed into a cell is not thrown away by someone else's change: the answer is drawn again after.
    if (root.querySelector('input, select') && root.contains(document.activeElement) && document.activeElement?.matches('input, select')) { waiting = true; return; }
    waiting = false;
    if (!host.readOnly && unwritten()) { if (setupBox.parentElement !== root) put(root, setupBox); drawSetup(); return; }
    const view = readView(host.path, host.text(), host.project);
    const scroll = root.querySelector('.board-lanes, .view-scroll');
    const left = scroll?.scrollLeft ?? 0, top = scroll?.scrollTop ?? 0;
    put(root,
      ...view.problems.map((problem) => h('p', { class: 'board-problem', role: 'alert' }, problem)),
      view.answer.columns.length === 0 ? h('div', { class: 'board-empty' }, h('h2', {}, 'Nothing to show yet'), h('p', {}, host.readOnly ? 'A view is a question about other files, and this one has not been written yet.' : 'A view is a question about other files. Choose Text, above, to write it.'))
        : view.shown.as === 'board' ? board(view) : table(view),
      view.answer.columns.length > 0 && view.answer.rows.length === 0 && h('p', { class: 'note view-note' }, 'No rows.'),
      view.answer.footer.length > 0 && h('p', { class: 'note view-note' }, view.answer.footer.join(' · ')));
    const again = root.querySelector('.board-lanes, .view-scroll');
    if (again) { again.scrollLeft = left; again.scrollTop = top; }
  }
  draw();
  return { destroy() { root.remove(); }, refresh: draw };
}
