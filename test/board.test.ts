import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addCard, addColumn, applyEdits, cardsIn, columnId, newCardId, orderBetween, readBoard, removeCard, removeColumn, setBoardSort, setCard, setColumn, STARTER, type Card } from '../shared/board.ts';

const read = (text: string) => { const { board, problems } = readBoard(text); assert.ok(board, problems.join('; ')); return board; };

test('board: an order key always fits between its neighbours, however often the same gap is used', () => {
  assert.ok(orderBetween(null, null) > '' );
  const fits = (key: string, after: string | null, before: string | null): boolean => (after === null || key > after) && (before === null || key < before);
  let low = null as string | null, high = null as string | null;
  // Always into the same gap, from either side: the keys stay in order and grow slowly.
  const keys: string[] = [];
  for (let i = 0; i < 300; i++) {
    const key = orderBetween(low, high);
    assert.ok(fits(key, low, high), `${low} < ${key} < ${high}`);
    assert.ok(!key.endsWith('0'));
    keys.push(key);
    if (i % 3 === 0) low = key; else high = key;
  }
  assert.ok(Math.max(...keys.map((key) => key.length)) < 60);
  // Appending and prepending a hundred times.
  let last = null as string | null, first = null as string | null;
  for (let i = 0; i < 100; i++) { const next = orderBetween(last, null); assert.ok(fits(next, last, null), `${last} < ${next}`); last = next; }
  for (let i = 0; i < 100; i++) { const next = orderBetween(null, first); assert.ok(fits(next, null, first), `${next} < ${first}`); first = next; }
  assert.ok(last!.length < 12 && first!.length < 30, `${last} ${first}`);
});

test('board: a change is the smallest edit that says it, and the file reads back as meant', () => {
  let text = STARTER;
  const card = (id: string, title: string, column: string, order: string, more: object = {}): Card => ({ id, title, column, order, ...more });
  text = applyEdits(text, addCard(text, card('c1', 'Write the gate scene', 'todo', 'V')));
  text = applyEdits(text, addCard(text, card('c2', 'Price the "pears"', 'todo', 'k', { owner: 'dana' })));
  assert.equal(text.split('\n').filter((l) => l.includes('"id": "c')).length, 2, 'a card is a line of its own');
  assert.match(text, /\n    \{ "id": "c1", "title": "Write the gate scene", "column": "todo", "order": "V" \},\n    \{ "id": "c2", /);

  // Moving a card changes its column and its key and nothing else in the file.
  const move = setCard(text, 'c1', { column: 'doing', order: 'a' });
  assert.deepEqual(move.map((edit) => [text.slice(edit.from, edit.to), edit.insert]), [['"todo"', '"doing"'], ['"V"', '"a"']]);
  text = applyEdits(text, move);
  // A new property is added at the end of its card; an empty one is taken away with its comma.
  text = applyEdits(text, setCard(text, 'c1', { owner: 'mia', notes: 'See [[harbor]]' }));
  assert.match(text, /"order": "a", "owner": "mia", "notes": "See \[\[harbor\]\]" \}/);
  text = applyEdits(text, setCard(text, 'c1', { owner: '' }));
  assert.match(text, /"order": "a", "notes": "See \[\[harbor\]\]" \}/);
  assert.deepEqual(setCard(text, 'c1', { column: 'doing' }), [], 'saying what is already so changes nothing');

  text = applyEdits(text, addColumn(text, { id: 'review', name: 'In review' }));
  text = applyEdits(text, setColumn(text, 'todo', { name: 'Backlog' }));
  let board = read(text);
  assert.deepEqual(board.columns.map((c) => c.name), ['Backlog', 'Doing', 'Done', 'In review']);
  assert.deepEqual(cardsIn(board, 'todo').map((c) => c.id), ['c2']);
  assert.deepEqual(cardsIn(board, 'doing').map((c) => [c.id, c.notes, c.owner]), [['c1', 'See [[harbor]]', undefined]]);
  assert.equal(columnId(board, 'In review'), 'in-review');
  assert.equal(columnId(board, 'Done'), 'done-2');
  assert.match(newCardId(board), /^c[a-z]{6}$/);

  // A column taken away leaves its cards unsorted, not lost.
  text = applyEdits(text, removeColumn(text, 'doing'));
  board = read(text);
  assert.deepEqual(cardsIn(board, null).map((c) => c.id), ['c1']);
  text = applyEdits(text, removeCard(text, 'c1'));
  text = applyEdits(text, removeCard(text, 'c2'));
  assert.deepEqual(read(text).cards, []);
  JSON.parse(text);
});

test('board: cards are shown by hand, by a property, or by a list of values the board declares', () => {
  const text = JSON.stringify({ version: 1, columns: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B', sort: { by: 'title', desc: true } }], fields: { priority: ['high', 'medium', 'low'] },
    cards: [
      { id: 'x', title: 'Pears', column: 'a', order: 'k', priority: 'low' }, { id: 'y', title: 'apples', column: 'a', order: 'V', priority: 'high' }, { id: 'z', title: 'Figs', column: 'a', order: 'V' },
      { id: 'p', title: 'Alpha', column: 'b', order: 'z' }, { id: 'q', title: 'beta', column: 'b', order: 'a' }, { id: 'lost', title: '?', column: 'doingdone', order: 'a' }, { id: 'x', title: 'twice', column: 'a', order: 'a' },
    ] }, null, 2);
  const { board, problems } = readBoard(text);
  assert.ok(board);
  assert.deepEqual(problems, ['Two cards have the id "x"; only the first is shown.']);
  // By hand: by key, and for equal keys by id, so everyone sees the same order.
  assert.deepEqual(cardsIn(board, 'a').map((c) => c.id), ['y', 'z', 'x']);
  assert.deepEqual(cardsIn(board, 'b').map((c) => c.title), ['beta', 'Alpha'], 'this column has an order of its own');
  assert.deepEqual(cardsIn(board, null).map((c) => c.id), ['lost'], 'a column that is not one of the board\'s');
  const sorted = read(applyEdits(text, setBoardSort(text, { by: 'priority' })));
  assert.deepEqual(cardsIn(sorted, 'a').map((c) => c.id), ['y', 'x', 'z'], 'high before low; a card with no priority last');
  const back = applyEdits(applyEdits(text, setBoardSort(text, { by: 'priority' })), setBoardSort(applyEdits(text, setBoardSort(text, { by: 'priority' })), null));
  assert.deepEqual(JSON.parse(back), JSON.parse(text));
  assert.deepEqual(readBoard('nope').problems.length, 1);
});
