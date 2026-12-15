// Comments on a file, and the status and owner of its dialogue lines, kept in
// a file of their own beside it: `intro.bdtalk` has `intro.bdtalk.comments`.
// The game never reads it, and the file tree does not list it.
//
// One thing per line, each a JSON object, so two people adding at once never
// write into each other:
//
//   {"thread":"k3f9q2","on":{"key":"b2b2b2"},"by":"mia","at":1765800000000,"text":"Too long?"}
//   {"reply":"k3f9q2","by":"dana","at":1765800100000,"text":"Cut the second half."}
//   {"archive":"k3f9q2","by":"mia","at":1765800200000}
//   {"line":"b2b2b2","status":"final","owner":"dana","final":"Halt! The bridge is closed."}
//
// A thread is on a dialogue line (its key), a row of a table (its first
// cell), words of the text (quoted, with a little of what is around them), or
// the whole file. Nothing is deleted: a thread is archived by adding a line,
// and brought back by taking that line out.
import type { TextEdit } from './board.ts';

export const ENDING = '.comments';
export const isNotes = (path: string): boolean => path.endsWith(ENDING);
export const notesPath = (path: string): string => path + ENDING;
/** The file a comments file is about. */
export const notedPath = (path: string): string => path.slice(0, -ENDING.length);

export type Place = { key: string } | { row: string } | { quote: string; before: string; after: string } | null;
export type Said = { by: string; at: number; text: string };
export type Thread = Said & { id: string; on: Place; replies: Said[]; archived: { by: string; at: number } | null };
export type LineNote = { status: string; owner: string; /** The words the line had when it was given a status that is watched for changes. */ final: string | null };
export type Notes = { threads: Thread[]; lines: Map<string, LineNote>; /** Lines of the file that could not be read. */ unread: number };

export const MAX_TEXT = 4000;
const CONTEXT = 24;
const ID = /^[a-z0-9]{4,16}$/;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): string => (typeof value === 'string' ? value : '');

function placeOf(raw: unknown): Place {
  if (!isObject(raw)) return null;
  if (typeof raw.key === 'string' && raw.key !== '') return { key: raw.key };
  if (typeof raw.row === 'string') return { row: raw.row };
  if (typeof raw.quote === 'string' && raw.quote !== '') return { quote: raw.quote, before: text(raw.before), after: text(raw.after) };
  return null;
}

/** Read a comments file. A line that cannot be read is counted and left alone. */
export function readNotes(source: string | undefined): Notes {
  const threads = new Map<string, Thread>();
  const lines = new Map<string, LineNote>();
  const later: Record<string, unknown>[] = [];
  let unread = 0;
  for (const written of (source ?? '').split('\n')) {
    if (written.trim() === '') continue;
    let raw: unknown;
    try { raw = JSON.parse(written); } catch { unread++; continue; }
    if (!isObject(raw)) { unread++; continue; }
    if (typeof raw.thread === 'string' && ID.test(raw.thread) && !threads.has(raw.thread)) {
      threads.set(raw.thread, { id: raw.thread, on: placeOf(raw.on), by: text(raw.by), at: Number(raw.at) || 0, text: text(raw.text), replies: [], archived: null });
    } else if (typeof raw.reply === 'string' || typeof raw.archive === 'string') later.push(raw);
    else if (typeof raw.line === 'string' && raw.line !== '') lines.set(raw.line, { status: text(raw.status), owner: text(raw.owner), final: typeof raw.final === 'string' ? raw.final : null });
    else unread++;
  }
  // A reply may be written above the thread it answers, when two people's lines met.
  for (const raw of later) {
    const thread = threads.get(text(raw.reply) || text(raw.archive));
    if (!thread) { unread++; continue; }
    if (typeof raw.reply === 'string') thread.replies.push({ by: text(raw.by), at: Number(raw.at) || 0, text: text(raw.text) });
    else thread.archived = { by: text(raw.by), at: Number(raw.at) || 0 };
  }
  for (const thread of threads.values()) thread.replies.sort((a, b) => a.at - b.at);
  return { threads: [...threads.values()], lines, unread };
}

const place = (on: Place): Record<string, unknown> => (on ? { on } : {});
/** One more line at the end of the file. */
function added(source: string, entry: Record<string, unknown>): TextEdit[] {
  return [{ from: source.length, to: source.length, insert: `${source === '' || source.endsWith('\n') ? '' : '\n'}${JSON.stringify(entry)}\n` }];
}
/** The lines of the file with where each is, for taking one out or writing over it. */
function linesOf(source: string): { from: number; to: number; raw: Record<string, unknown> | null }[] {
  const found = [];
  let from = 0;
  for (const written of source.split('\n')) {
    let raw: unknown = null;
    try { raw = JSON.parse(written); } catch { /* not ours to change */ }
    found.push({ from, to: Math.min(source.length, from + written.length + 1), raw: isObject(raw) ? raw : null });
    from += written.length + 1;
  }
  return found;
}

/** A new id for a thread: `pick(n)` gives a whole number below n. */
export function newId(pick: (n: number) => number, taken: ReadonlySet<string> = new Set()): string {
  for (;;) {
    let id = '';
    for (let i = 0; i < 6; i++) id += 'abcdefghjkmnpqrstuvwxyz23456789'[pick(31)];
    if (!taken.has(id)) return id;
  }
}

export const startThread = (source: string, id: string, on: Place, said: Said): TextEdit[] => added(source, { thread: id, ...place(on), by: said.by, at: said.at, text: said.text.slice(0, MAX_TEXT) });
export const reply = (source: string, id: string, said: Said): TextEdit[] => added(source, { reply: id, by: said.by, at: said.at, text: said.text.slice(0, MAX_TEXT) });
/** Archive a thread, or bring it back. */
export function archive(source: string, id: string, on: boolean, who: { by: string; at: number }): TextEdit[] {
  const marks = linesOf(source).filter((line) => line.raw?.archive === id);
  if (on) return marks.length ? [] : added(source, { archive: id, by: who.by, at: who.at });
  return marks.map((line) => ({ from: line.from, to: line.to, insert: '' }));
}

/**
 * Give a dialogue line a status or an owner. A line with neither has no entry:
 * that is what the default status means. `words` are the line's words now,
 * remembered when `watch` says this status is one to be told about changes to.
 */
export function setLine(source: string, key: string, change: { status?: string; owner?: string }, words: string, isDefault: (status: string) => boolean, watch: (status: string) => boolean): TextEdit[] {
  const old = linesOf(source).filter((line) => line.raw?.line === key);
  const before = readNotes(source).lines.get(key) ?? { status: '', owner: '', final: null };
  const status = change.status ?? before.status;
  const owner = change.owner ?? before.owner;
  const plain = status === '' || isDefault(status);
  // Saying the status again says the words are right as they are now.
  const final = plain || !watch(status) ? null : change.status !== undefined ? words : before.final;
  const entry = plain && owner === '' ? null : { line: key, ...(plain ? {} : { status }), ...(owner ? { owner } : {}), ...(final !== null ? { final } : {}) };
  const written = entry ? `${JSON.stringify(entry)}\n` : '';
  if (old.length === 0) return entry ? added(source, entry) : [];
  return old.map((line, i) => ({ from: line.from, to: line.to, insert: i === 0 ? written : '' }));
}

/** Words of a text to hang a comment on, with a little of what is on either side to find them again. */
export function quoteAt(source: string, from: number, to: number): Place {
  if (to <= from) return null;
  return { quote: source.slice(from, to).slice(0, 400), before: source.slice(Math.max(0, from - CONTEXT), from), after: source.slice(Math.min(source.length, from + 400, to), Math.min(source.length, from + 400, to) + CONTEXT) };
}

/** Where quoted words are now: where they stand with the same words around them, or else the only place they stand at all. */
export function findQuote(source: string, on: { quote: string; before: string; after: string }): { from: number; to: number } | null {
  const whole = source.indexOf(on.before + on.quote + on.after);
  if (whole >= 0) return { from: whole + on.before.length, to: whole + on.before.length + on.quote.length };
  let best = -1, score = -1, count = 0;
  for (let at = source.indexOf(on.quote); at >= 0; at = source.indexOf(on.quote, at + 1)) {
    count++;
    let same = 0;
    while (same < on.before.length && at - 1 - same >= 0 && source[at - 1 - same] === on.before[on.before.length - 1 - same]) same++;
    let ahead = 0;
    while (ahead < on.after.length && source[at + on.quote.length + ahead] === on.after[ahead]) ahead++;
    if (same + ahead > score) { score = same + ahead; best = at; }
  }
  // Said in several places and none of them looks like where it was: better lost than on the wrong words.
  if (best < 0 || (count > 1 && score === 0)) return null;
  return { from: best, to: best + on.quote.length };
}

/** The people a comment names, as in "@dana can you check". */
export const mentions = (said: string): string[] => [...new Set([...said.matchAll(/(^|[^A-Za-z0-9_@-])@([A-Za-z0-9][A-Za-z0-9_-]{0,38})/g)].map((found) => found[2].toLowerCase()))];

// ---- the statuses a line can have ---------------------------------------------------

export type Status = { id: string; name: string; color: string; /** Told when the words change after a line is given this status. */ watch?: boolean };
export type Statuses = { list: Status[]; default: string };
export const COLORS = ['red', 'orange', 'yellow', 'green', 'blue', 'purple', 'grey'];
export const DEFAULT_STATUSES: Statuses = { list: [
  { id: 'outline', name: 'Outline', color: 'red' },
  { id: 'draft', name: 'Draft', color: 'orange' },
  { id: 'final', name: 'Final', color: 'green', watch: true },
], default: 'draft' };

/** The project's statuses as stored, or the usual three. */
export function cleanStatuses(raw: unknown): Statuses {
  if (!isObject(raw) || !Array.isArray(raw.list)) return DEFAULT_STATUSES;
  const list: Status[] = [];
  for (const entry of raw.list.slice(0, 12)) {
    if (!isObject(entry) || typeof entry.id !== 'string' || !/^[a-z0-9_-]{1,24}$/.test(entry.id) || list.some((status) => status.id === entry.id)) continue;
    list.push({ id: entry.id, name: text(entry.name).slice(0, 24) || entry.id, color: COLORS.includes(text(entry.color)) ? text(entry.color) : 'grey', ...(entry.watch === true ? { watch: true } : {}) });
  }
  if (list.length === 0) return DEFAULT_STATUSES;
  return { list, default: list.some((status) => status.id === raw.default) ? String(raw.default) : list[0].id };
}

/** What a line's stripe shows: its status, and whether its words have changed since it was given it. */
export function stateOfLine(note: LineNote | undefined, words: string, statuses: Statuses): { status: Status; owner: string; changed: boolean } {
  const status = statuses.list.find((entry) => entry.id === note?.status) ?? statuses.list.find((entry) => entry.id === statuses.default)!;
  return { status, owner: note?.owner ?? '', changed: Boolean(status.watch && note && note.final !== null && note.final !== words) };
}
