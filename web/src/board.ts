// A board file drawn as columns of cards. Every change made here is written
// into the file's text as the smallest edit that says it (see shared/board.ts),
// so two people working the same board change different characters.
import * as Y from 'yjs';
import { h, icon, iconButton, put, toast } from './ui.ts';
import { addCard, addColumn, cardsIn, columnId, newCardId, orderBetween, readBoard, removeCard, removeColumn, setBoardSort, setCard, setColumn, sortOf, type Board, type Card, type TextEdit } from '../../shared/board.ts';
import { render, type Page } from './md-render.ts';

export type BoardView = { destroy(): void; refresh(): void };
export type BoardHost = { page: Page; people: string[] };

export function mountBoard(parent: HTMLElement, text: Y.Text, readOnly: boolean, host: BoardHost): BoardView {
  const root = h('div', { class: 'board', tabindex: '-1' });
  parent.append(root);
  const undo = new Y.UndoManager(text);
  /** The card whose details are open, and what has been typed there and not yet written. */
  let editing: { id: string; form: HTMLElement } | null = null;
  let naming: string | null = null; // the column whose name is being typed
  let dragged: string | null = null;

  const apply = (edits: TextEdit[]): void => {
    if (readOnly || edits.length === 0) return;
    text.doc!.transact(() => {
      for (const edit of [...edits].sort((a, b) => b.from - a.from)) {
        if (edit.to > edit.from) text.delete(edit.from, edit.to - edit.from);
        if (edit.insert) text.insert(edit.from, edit.insert);
      }
    }, undo);
  };
  const now = (): string => text.toString();

  /** Put a card in a column, before the card `beforeId` or at the end. In a column that orders itself, only the column changes. */
  function place(board: Board, cardId: string, column: string, beforeId: string | null): void {
    const card = board.cards.find((entry) => entry.id === cardId);
    if (!card) return;
    const sorted = sortOf(board, column);
    if (sorted && card.column === column) return void toast(`This column is ordered by ${sorted.by}. Change the order above the board to arrange cards by hand.`);
    // By hand order, whatever is shown: the keys are kept right for when the board goes back to it.
    const others = cardsIn({ ...board, sort: null, columns: board.columns.map(({ sort: _sort, ...rest }) => rest) }, column).filter((entry) => entry.id !== cardId);
    const at = sorted || beforeId === null ? others.length : Math.max(0, others.findIndex((entry) => entry.id === beforeId));
    const after = others[at - 1]?.order ?? null, before = others[at]?.order ?? null;
    if (card.column === column && (others[at - 1]?.order ?? '') <= card.order && (before === null || card.order < before) && cardsIn(board, column).findIndex((entry) => entry.id === cardId) === at) return;
    apply(setCard(now(), cardId, { column, order: orderBetween(after, before) }));
  }

  function cardForm(board: Board, card: Card): HTMLElement {
    const field = (label: string, control: HTMLElement): HTMLElement => h('label', { class: 'board-field' }, h('span', {}, label), control);
    const title = h('input', { value: card.title, 'aria-label': 'Title', class: 'board-title-input', spellcheck: 'true' });
    const owner = h('input', { value: typeof card.owner === 'string' ? card.owner : '', list: 'board-people', autocomplete: 'off', spellcheck: 'false' });
    const tags = h('input', { value: Array.isArray(card.tags) ? card.tags.join(', ') : '', placeholder: 'art, level-2', autocomplete: 'off', spellcheck: 'false' });
    const notes = h('textarea', { rows: '4', placeholder: 'Notes. Markdown, with [[links]] into the project.' });
    notes.value = typeof card.notes === 'string' ? card.notes : '';
    const column = h('select', {}, ...board.columns.map((entry) => h('option', { value: entry.id, selected: entry.id === card.column }, entry.name)), !board.columns.some((entry) => entry.id === card.column) && h('option', { value: card.column, selected: true }, 'Unsorted'));
    const listed = Object.entries(board.fields).map(([name, values]) => {
      const pick = h('select', {}, h('option', { value: '' }, '—'), ...values.map((value) => h('option', { value, selected: card[name] === value }, value)));
      return { name, pick };
    });
    const save = (): void => {
      const board = readBoard(now()).board;
      if (!board) return;
      const changes: Record<string, unknown> = { title: title.value.trim(), owner: owner.value.trim(), notes: notes.value.trim() };
      const list = tags.value.split(',').map((tag) => tag.trim().replace(/^#/, '')).filter(Boolean);
      changes.tags = list.length ? list : undefined;
      for (const { name, pick } of listed) changes[name] = pick.value;
      editing = null;
      apply(setCard(now(), card.id, changes));
      if (column.value !== card.column) place(readBoard(now()).board ?? board, card.id, column.value, null);
      draw();
    };
    const form = h('form', { class: 'board-card editing', 'data-card': card.id },
      title,
      h('div', { class: 'board-fields' }, field('Column', column), field('Owner', owner), ...listed.map(({ name, pick }) => field(name[0].toUpperCase() + name.slice(1), pick)), field('Tags', tags)),
      field('Notes', notes),
      h('div', { class: 'board-form-actions' },
        h('button', { type: 'submit', class: 'primary' }, 'Done'),
        h('button', { type: 'button', onclick: () => { editing = null; draw(); } }, 'Cancel'),
        h('span', { class: 'spacer' }),
        h('button', { type: 'button', class: 'danger', onclick: () => {
          const before = now();
          editing = null;
          apply(removeCard(before, card.id));
          draw();
          toast(`Deleted "${card.title || 'the card'}".`, { action: { label: 'Undo', run: () => { undo.undo(); } } });
        } }, 'Delete card')));
    form.addEventListener('submit', (event) => { event.preventDefault(); save(); });
    form.addEventListener('keydown', (event) => { if (event.key === 'Escape') { event.stopPropagation(); editing = null; draw(); root.focus(); } });
    return form;
  }

  function cardFace(board: Board, card: Card): HTMLElement {
    const face = h('article', { class: 'board-card', 'data-card': card.id, tabindex: '0', draggable: readOnly ? undefined : 'true' },
      h('h4', {}, card.title || 'Untitled'),
      typeof card.notes === 'string' && card.notes !== '' && (() => { const notes = render(card.notes as string, host.page); notes.classList.add('board-notes'); return notes; })(),
      h('div', { class: 'board-meta' },
        ...Object.keys(board.fields).filter((name) => typeof card[name] === 'string' && card[name] !== '').map((name) => h('span', { class: `chip board-value board-value-${board.fields[name].indexOf(card[name] as string)}`, title: name }, card[name] as string)),
        ...(Array.isArray(card.tags) ? card.tags : []).map((tag) => h('span', { class: 'chip' }, `#${String(tag)}`)),
        h('span', { class: 'spacer' }),
        typeof card.owner === 'string' && card.owner !== '' && h('span', { class: 'board-owner', title: `Owner: ${card.owner}` }, card.owner)));
    const openDetails = (): void => {
      if (readOnly) return;
      editing = { id: card.id, form: cardForm(board, card) };
      draw();
      editing.form.querySelector('input')?.focus();
    };
    face.addEventListener('click', (event) => { if (!(event.target as HTMLElement).closest('a')) openDetails(); });
    face.addEventListener('keydown', (event) => { if (event.key === 'Enter' && event.target === face) { event.preventDefault(); openDetails(); } });
    face.addEventListener('dragstart', (event) => { dragged = card.id; event.dataTransfer?.setData('text/plain', card.id); if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move'; requestAnimationFrame(() => face.classList.add('dragging')); });
    face.addEventListener('dragend', () => { dragged = null; face.classList.remove('dragging'); root.querySelectorAll('.drop-before, .drop-end').forEach((marked) => marked.classList.remove('drop-before', 'drop-end')); });
    return face;
  }

  function lane(board: Board, id: string | null, name: string): HTMLElement {
    const cards = cardsIn(board, id);
    const list = h('div', { class: 'board-cards' }, ...cards.map((card) => (editing?.id === card.id ? editing.form : cardFace(board, card))));
    const sorted = id === null ? null : sortOf(board, id);
    const title = id !== null && naming === id
      ? (() => {
        const input = h('input', { value: name, 'aria-label': 'Column name', class: 'board-lane-input' });
        const done = (keep: boolean): void => { if (naming !== id) return; naming = null; if (keep && input.value.trim() && input.value.trim() !== name) apply(setColumn(now(), id, { name: input.value.trim() })); draw(); };
        input.addEventListener('keydown', (event) => { if (event.key === 'Enter') done(true); else if (event.key === 'Escape') { event.stopPropagation(); done(false); } });
        input.addEventListener('blur', () => done(true));
        requestAnimationFrame(() => { input.focus(); input.select(); });
        return input;
      })()
      : h('h3', { title: readOnly || id === null ? undefined : 'Click to rename', onclick: () => { if (!readOnly && id !== null) { naming = id; draw(); } } }, name);
    const box = h('section', { class: `board-lane${id === null ? ' unsorted' : ''}`, 'data-column': id ?? '', 'aria-label': name },
      h('header', {}, title, h('span', { class: 'board-count' }, String(cards.length)),
        h('span', { class: 'spacer' }),
        !readOnly && id !== null && cards.length === 0 && iconButton('trash', `Remove the column ${name}`, () => apply(removeColumn(now(), id)))),
      id === null && h('p', { class: 'note' }, 'These cards name a column the board does not have. Drag each to where it belongs.'),
      list,
      !readOnly && id !== null && h('button', { type: 'button', class: 'board-add', onclick: () => {
        const fresh = readBoard(now()).board;
        if (!fresh) return;
        const last = cardsIn({ ...fresh, sort: null, columns: fresh.columns.map(({ sort: _sort, ...rest }) => rest) }, id).at(-1);
        const card: Card = { id: newCardId(fresh), title: '', column: id, order: orderBetween(last?.order ?? null, null) };
        apply(addCard(now(), card));
        const made = readBoard(now()).board;
        if (made) { editing = { id: card.id, form: cardForm(made, card) }; draw(); editing.form.querySelector('input')?.focus(); }
      } }, icon('plus'), 'Add a card'));
    if (!readOnly && id !== null) {
      // Where a dragged card would land: before the card under the pointer's upper half, else at the end.
      const target = (event: DragEvent): string | null => {
        for (const face of list.querySelectorAll<HTMLElement>('.board-card:not(.dragging)')) {
          const rect = face.getBoundingClientRect();
          if (event.clientY < rect.top + rect.height / 2) return face.dataset.card ?? null;
        }
        return null;
      };
      box.addEventListener('dragover', (event) => {
        if (!dragged) return;
        event.preventDefault();
        root.querySelectorAll('.drop-before, .drop-end').forEach((marked) => marked.classList.remove('drop-before', 'drop-end'));
        const before = sorted ? null : target(event);
        if (before) list.querySelector(`[data-card="${CSS.escape(before)}"]`)?.classList.add('drop-before'); else list.classList.add('drop-end');
      });
      box.addEventListener('drop', (event) => {
        event.preventDefault();
        const fresh = readBoard(now()).board;
        const id2 = dragged ?? event.dataTransfer?.getData('text/plain');
        if (fresh && id2) place(fresh, id2, id, sorted ? null : target(event));
      });
    }
    return box;
  }

  function draw(): void {
    const { board, problems } = readBoard(now());
    if (!board) return put(root, h('div', { class: 'board-empty' }, h('h2', {}, 'This board cannot be shown'), ...problems.map((problem) => h('p', {}, problem))));
    if (editing && !board.cards.some((card) => card.id === editing!.id)) editing = null;
    const scroll = root.querySelector('.board-lanes')?.scrollLeft ?? 0;
    const order = h('select', { 'aria-label': 'Order of the cards', disabled: readOnly },
      h('option', { value: '' }, 'By hand'),
      ...['title', 'owner', ...Object.keys(board.fields)].flatMap((name) => [
        h('option', { value: name, selected: board.sort?.by === name && !board.sort.desc }, `By ${name}`),
        ...(board.fields[name] ? [] : [h('option', { value: `${name} desc`, selected: board.sort?.by === name && !!board.sort.desc }, `By ${name}, Z to A`)]),
      ]));
    order.addEventListener('change', () => apply(setBoardSort(now(), order.value === '' ? null : { by: order.value.replace(/ desc$/, ''), ...(order.value.endsWith(' desc') ? { desc: true } : {}) })));
    const unsorted = cardsIn(board, null).length > 0;
    put(root,
      h('datalist', { id: 'board-people' }, ...host.people.map((login) => h('option', { value: login }))),
      h('div', { class: 'board-bar' },
        h('label', { class: 'board-order' }, 'Order ', order),
        h('span', { class: 'spacer' }),
        !readOnly && h('button', { type: 'button', class: 'quiet', onclick: () => {
          const fresh = readBoard(now()).board;
          if (!fresh) return;
          const id = columnId(fresh, 'New column');
          apply(addColumn(now(), { id, name: 'New column' }));
          naming = id;
          draw();
        } }, icon('plus'), 'Add a column')),
      ...problems.map((problem) => h('p', { class: 'board-problem', role: 'alert' }, problem)),
      h('div', { class: 'board-lanes' }, ...(unsorted ? [lane(board, null, 'Unsorted')] : []), ...board.columns.map((column) => lane(board, column.id, column.name))));
    const lanes = root.querySelector('.board-lanes');
    if (lanes) lanes.scrollLeft = scroll;
  }

  // Someone else's change redraws the board; what is being typed in an open card is kept, since its form is.
  let queued = false;
  const changed = (): void => { if (queued) return; queued = true; requestAnimationFrame(() => { queued = false; const held = document.activeElement; draw(); if (held instanceof HTMLElement && root.contains(held)) held.focus(); }); };
  text.observe(changed);
  root.addEventListener('keydown', (event) => {
    if (readOnly || !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'z' || (event.target as HTMLElement).matches('input, textarea')) return;
    event.preventDefault();
    if (event.shiftKey) undo.redo(); else undo.undo();
  });
  draw();
  return { destroy() { text.unobserve(changed); undo.destroy(); root.remove(); }, refresh: draw };
}
