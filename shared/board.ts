// A board: columns of cards, kept whole in one JSON file. Everything about
// the board is in the file; nothing is remembered anywhere else.
//
//   { "version": 1,
//     "columns": [ { "id": "todo", "name": "To do" }, ... ],
//     "fields": { "priority": ["high", "medium", "low"] },
//     "sort": { "by": "priority" },
//     "cards": [ { "id": "c1", "title": "...", "column": "todo", "order": "V", "owner": "mia", "notes": "..." }, ... ] }
//
// The file is shared text, so a change is made as the smallest edit that says
// it: moving a card rewrites its "column" and "order" and touches nothing
// else. A card never moves in the file. Order within a column is a key that
// sorts between its neighbours', so putting a card somewhere writes one key.
import { locateJson, type Located } from './schema.ts';

export type Column = { id: string; name: string; sort?: Sort };
export type Sort = { by: string; desc?: boolean };
export type Card = { id: string; title: string; column: string; order: string; [field: string]: unknown };
export type Board = { version: number; columns: Column[]; fields: Record<string, string[]>; sort: Sort | null; cards: Card[] };
export type TextEdit = { from: number; to: number; insert: string };

export const STARTER = `{
  "version": 1,
  "columns": [
    { "id": "todo", "name": "To do" },
    { "id": "doing", "name": "Doing" },
    { "id": "done", "name": "Done" }
  ],
  "cards": [
  ]
}
`;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Read a board. What is wrong with the file is said in words; a board that can be shown is still returned with it. */
export function readBoard(text: string): { board: Board | null; problems: string[] } {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return { board: null, problems: ['This is not JSON. Open it as Text to see where it goes wrong.'] }; }
  if (!isObject(raw)) return { board: null, problems: ['A board is an object with "columns" and "cards".'] };
  const problems: string[] = [];
  if (typeof raw.version === 'number' && raw.version > 1) problems.push(`This board was written by a newer BeeDuck (version ${raw.version}); some of it may not show.`);
  const columns: Column[] = [];
  for (const entry of Array.isArray(raw.columns) ? raw.columns : []) {
    if (!isObject(entry) || typeof entry.id !== 'string' || entry.id === '') { problems.push('A column needs an "id".'); continue; }
    if (columns.some((column) => column.id === entry.id)) { problems.push(`Two columns have the id "${entry.id}".`); continue; }
    columns.push({ id: entry.id, name: typeof entry.name === 'string' && entry.name !== '' ? entry.name : entry.id, ...(isObject(entry.sort) && typeof entry.sort.by === 'string' ? { sort: { by: entry.sort.by, desc: entry.sort.desc === true } } : {}) });
  }
  if (!Array.isArray(raw.columns)) problems.push('A board needs "columns": a list.');
  const cards: Card[] = [];
  const seen = new Set<string>();
  for (const entry of Array.isArray(raw.cards) ? raw.cards : []) {
    if (!isObject(entry) || typeof entry.id !== 'string' || entry.id === '') { problems.push('A card needs an "id".'); continue; }
    if (seen.has(entry.id)) { problems.push(`Two cards have the id "${entry.id}"; only the first is shown.`); continue; }
    seen.add(entry.id);
    cards.push({ ...entry, id: entry.id, title: typeof entry.title === 'string' ? entry.title : '', column: typeof entry.column === 'string' ? entry.column : '', order: typeof entry.order === 'string' ? entry.order : '' });
  }
  if (!Array.isArray(raw.cards)) problems.push('A board needs "cards": a list.');
  const fields: Record<string, string[]> = {};
  if (isObject(raw.fields)) for (const [name, values] of Object.entries(raw.fields)) if (Array.isArray(values)) fields[name] = values.filter((value): value is string => typeof value === 'string');
  const sort = isObject(raw.sort) && typeof raw.sort.by === 'string' ? { by: raw.sort.by, desc: raw.sort.desc === true } : null;
  return { board: { version: typeof raw.version === 'number' ? raw.version : 1, columns, fields, sort, cards }, problems };
}

/** The order a column is shown in: its own, else the board's, else as arranged by hand. */
export function sortOf(board: Board, columnId: string): Sort | null {
  return board.columns.find((column) => column.id === columnId)?.sort ?? board.sort;
}

/**
 * A column's cards, in the order they are shown. `columnId` null gives the cards
 * whose column is not one of the board's. Whatever the order, two cards that
 * tie are told apart by their order keys and then their ids, so every reader
 * sees the same thing.
 */
export function cardsIn(board: Board, columnId: string | null): Card[] {
  const known = new Set(board.columns.map((column) => column.id));
  const cards = board.cards.filter((card) => (columnId === null ? !known.has(card.column) : card.column === columnId));
  const byHand = (a: Card, b: Card): number => (a.order < b.order ? -1 : a.order > b.order ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const sort = columnId === null ? null : sortOf(board, columnId);
  if (!sort) return cards.sort(byHand);
  const listed = board.fields[sort.by];
  const rank = (card: Card): number | string => {
    const value = card[sort.by];
    if (listed) { const at = listed.indexOf(String(value ?? '')); return at < 0 ? listed.length : at; }
    return typeof value === 'number' ? value : String(value ?? '').toLowerCase();
  };
  const empty = (card: Card): boolean => card[sort.by] === undefined || card[sort.by] === '';
  return cards.sort((a, b) => {
    // A card without the value goes last, whichever way the rest run.
    if (empty(a) !== empty(b)) return empty(a) ? 1 : -1;
    const x = rank(a), y = rank(b);
    const way = typeof x === 'number' && typeof y === 'number' ? x - y : String(x) < String(y) ? -1 : String(x) > String(y) ? 1 : 0;
    return (sort.desc ? -way : way) || byHand(a, b);
  });
}

const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

/**
 * An order key that sorts after `after` and before `before`: either may be
 * missing, for the ends. Keys are compared as plain text. One is never longer
 * than it has to be, and never ends in the lowest digit, so there is always
 * room before it.
 */
export function orderBetween(after: string | null, before: string | null): string {
  const low = after ?? '';
  let high = before !== null && before > low ? before : null;
  let key = '';
  for (let i = 0; i < 64; i++) {
    const from = i < low.length ? Math.max(0, DIGITS.indexOf(low[i])) : 0;
    const to = high !== null ? (i < high.length ? Math.max(0, DIGITS.indexOf(high[i])) : 0) : DIGITS.length;
    if (to - from > 1) {
      // Between two cards, the middle. At an end, one step on, so a long run of cards added at the bottom keeps short keys.
      if (after !== null && before !== null) return key + DIGITS[(from + to) >> 1];
      if (after === null && before === null) return key + DIGITS[DIGITS.length >> 1];
      if (after !== null) return key + DIGITS[from + 1];
      return key + DIGITS[high === null ? DIGITS.length - 1 : to - 1];
    }
    key += DIGITS[from];
    if (to !== from) high = null; // from here on, anything above the rest of `low` will do
  }
  return `${key}V`;
}

/** A short id no card of the board has. */
export function newCardId(board: Board, random: () => number = Math.random): string {
  const taken = new Set(board.cards.map((card) => card.id));
  for (;;) {
    let id = 'c';
    for (let i = 0; i < 6; i++) id += DIGITS[10 + Math.floor(random() * 26) + 26];
    if (!taken.has(id)) return id;
  }
}

// ---- edits ----------------------------------------------------------------------------

export type ObjectAt = Extract<Located, { kind: 'object' }>;
type ArrayAt = Extract<Located, { kind: 'array' }>;

function parts(text: string): { root: ObjectAt; list: (name: string) => ArrayAt | null } | null {
  try { JSON.parse(text); } catch { return null; }
  const root = locateJson(text);
  if (root.kind !== 'object') return null;
  return { root, list: (name) => { const found = root.entries.find((entry) => entry.key === name)?.value; return found?.kind === 'array' ? found : null; } };
}

function itemWithId(list: ArrayAt | null, id: string): ObjectAt | null {
  for (const item of list?.items ?? []) {
    if (item.kind !== 'object') continue;
    const own = item.entries.find((entry) => entry.key === 'id')?.value;
    if (own?.kind === 'value' && own.value === id) return item;
  }
  return null;
}

/** Give one property of an object a value, or take it away with `undefined`, changing nothing else of the text. */
export function setIn(text: string, object: ObjectAt, field: string, value: unknown): TextEdit[] {
  const at = object.entries.findIndex((entry) => entry.key === field);
  if (at >= 0) {
    const entry = object.entries[at];
    if (value !== undefined) return JSON.stringify(value) === text.slice(entry.value.from, entry.value.to) ? [] : [{ from: entry.value.from, to: entry.value.to, insert: JSON.stringify(value) }];
    // Taken away with the comma that goes with it: the one before, or for the first property the one after.
    if (at > 0) return [{ from: object.entries[at - 1].value.to, to: entry.value.to, insert: '' }];
    const next = object.entries[1];
    return [{ from: entry.from, to: next ? next.from : entry.value.to, insert: '' }];
  }
  if (value === undefined) return [];
  const last = object.entries[object.entries.length - 1];
  const written = `${JSON.stringify(field)}: ${JSON.stringify(value)}`;
  return last ? [{ from: last.value.to, to: last.value.to, insert: `, ${written}` }] : [{ from: object.from + 1, to: object.from + 1, insert: ` ${written} ` }];
}

/** Add an item to a list as a line of its own, so two people adding at once write different lines. */
function addTo(text: string, list: ArrayAt, written: string): TextEdit[] {
  const last = list.items[list.items.length - 1];
  const lineStart = text.lastIndexOf('\n', list.from) + 1;
  const indent = `${/^[ \t]*/.exec(text.slice(lineStart))![0]}  `;
  if (last) return [{ from: last.to, to: last.to, insert: `,\n${indent}${written}` }];
  return [{ from: list.from + 1, to: list.to - 1, insert: `\n${indent}${written}\n${indent.slice(2)}` }];
}

function removeFrom(list: ArrayAt, item: Located): TextEdit[] {
  const at = list.items.indexOf(item);
  if (at > 0) return [{ from: list.items[at - 1].to, to: item.to, insert: '' }];
  const next = list.items[1];
  return [{ from: item.from, to: next ? next.from : item.to, insert: '' }];
}

const line = (value: Record<string, unknown>): string => `{ ${Object.entries(value).filter(([, v]) => v !== undefined).map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(', ')} }`;

/** The edits that change some properties of a card. A value of `undefined` or '' takes the property away, except for a title. */
export function setCard(text: string, cardId: string, changes: Record<string, unknown>): TextEdit[] {
  const card = itemWithId(parts(text)?.list('cards') ?? null, cardId);
  if (!card) return [];
  // Each is worked out against the text as it stands; they touch different properties, so they do not overlap.
  const edits: TextEdit[] = [];
  let added: TextEdit | null = null;
  for (const [field, given] of Object.entries(changes)) {
    const value = given === '' && field !== 'title' ? undefined : given;
    const made = setIn(text, card, field, value);
    // Properties that are new all go in at the same place, so they are one insertion, in the order given.
    if (made.length === 1 && made[0].from === made[0].to && !card.entries.some((entry) => entry.key === field)) {
      if (added) added.insert += made[0].insert; else edits.push(added = { ...made[0] });
    } else edits.push(...made);
  }
  return edits;
}

export function addCard(text: string, card: Card): TextEdit[] {
  const found = parts(text);
  if (!found) return [];
  const list = found.list('cards');
  if (list) return addTo(text, list, line(card));
  return setIn(text, found.root, 'cards', []).map((edit) => ({ ...edit, insert: edit.insert.replace(/\[\]$/, `[\n    ${line(card)}\n  ]`) }));
}

export function removeCard(text: string, cardId: string): TextEdit[] {
  const list = parts(text)?.list('cards') ?? null;
  const card = itemWithId(list, cardId);
  return list && card ? removeFrom(list, card) : [];
}

export function addColumn(text: string, column: Column): TextEdit[] {
  const list = parts(text)?.list('columns');
  return list ? addTo(text, list, line({ id: column.id, name: column.name })) : [];
}

export function setColumn(text: string, columnId: string, changes: Record<string, unknown>): TextEdit[] {
  const column = itemWithId(parts(text)?.list('columns') ?? null, columnId);
  return column ? Object.entries(changes).flatMap(([field, value]) => setIn(text, column, field, value)) : [];
}

/** Take a column away. Its cards are not touched: they show as unsorted until someone moves them. */
export function removeColumn(text: string, columnId: string): TextEdit[] {
  const list = parts(text)?.list('columns') ?? null;
  const column = itemWithId(list, columnId);
  return list && column ? removeFrom(list, column) : [];
}

/** How the whole board is ordered: `null` for by hand. */
export function setBoardSort(text: string, sort: Sort | null): TextEdit[] {
  const found = parts(text);
  return found ? setIn(text, found.root, 'sort', sort ?? undefined) : [];
}

/** Apply edits to a text. They are positions in the text as it was, and must not overlap. */
export function applyEdits(text: string, edits: TextEdit[]): string {
  let out = text;
  for (const edit of [...edits].sort((a, b) => b.from - a.from)) out = out.slice(0, edit.from) + edit.insert + out.slice(edit.to);
  return out;
}

/** A column id made from its name, that no column of the board has. */
export function columnId(board: Board, name: string): string {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'column';
  let id = base;
  for (let n = 2; board.columns.some((column) => column.id === id); n++) id = `${base}-${n}`;
  return id;
}
