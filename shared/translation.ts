// The project's translation table: a CSV file Godot reads as translations, whose
// name ends in .translation.csv. One row for each line and choice of the project's
// dialogue, by its key; one column for each language.
//
//   keys,_file,_speaker,en,fr,_stale
//   speaker/Guard,,,Guard,Garde,
//   k3f9x2,dialogue/gate.bdtalk,Guard,Halt.,Halte.,
//
// The first language column is the one the dialogue is written in: it is filled
// from the dialogue files and not typed in. Columns whose name starts with _ are
// notes Godot leaves out: where the line is, who says it, and in _stale the
// languages whose translation was made for words that have since changed ("gone"
// there says the line is no longer in any dialogue file).
import { readCsv, writeCell } from './csv.ts';
import type { Talk } from './talk.ts';

export const ENDING = '.translation.csv';
export const isTranslation = (path: string): boolean => path.endsWith(ENDING);
/** The key of a speaker's name is this and the name as written. */
export const SPEAKER = 'speaker/';
export const STARTER = 'keys,_file,_speaker,en,_stale\n';
/** A language as Godot names one: en, pt_BR, zh_Hans_CN. */
export const LOCALE = /^[a-z]{2,3}(?:_[A-Za-z0-9]{2,8}){0,3}$/;

export type Entry = { key: string; file: string; speaker: string; texts: Map<string, string>; stale: Set<string>; gone: boolean; notes: Map<string, string> };
export type Table = {
  /** The language the dialogue is written in, and the ones it is translated into. */
  source: string;
  locales: string[];
  /** Other columns of notes, kept as they are. */
  notes: string[];
  entries: Entry[];
  problems: string[];
};

export function readTable(text: string): Table {
  const rows = readCsv(text).map((row) => row.cells.map((cell) => cell.value));
  const header = rows[0] ?? [];
  const problems: string[] = [];
  const languages = header.slice(1).filter((name) => !name.startsWith('_') && !name.startsWith('?'));
  for (const name of languages) if (!LOCALE.test(name)) problems.push(`"${name}" is not a language as Godot names one, such as en, fr or pt_BR. A column of notes starts with _.`);
  if (rows.length > 0 && languages.length === 0) problems.push('The table has no language yet. The first column after keys that does not start with _ is the language the dialogue is written in.');
  const at = (name: string): number => header.indexOf(name, 1);
  const notes = header.slice(1).filter((name) => (name.startsWith('_') || name.startsWith('?')) && !['_file', '_speaker', '_stale'].includes(name));
  const seen = new Set<string>();
  const entries: Entry[] = [];
  for (const cells of rows.slice(1)) {
    const key = cells[0] ?? '';
    if (key === '' && cells.every((cell) => cell === '')) continue;
    if (seen.has(key)) { problems.push(`The key ${key} is in the table twice. The second is left out.`); continue; }
    seen.add(key);
    const marks = (cells[at('_stale')] ?? '').split(/\s+/).filter(Boolean);
    entries.push({
      key, file: at('_file') > 0 ? cells[at('_file')] ?? '' : '', speaker: at('_speaker') > 0 ? cells[at('_speaker')] ?? '' : '',
      texts: new Map(languages.map((name) => [name, cells[at(name)] ?? ''])), stale: new Set(marks.filter((mark) => mark !== 'gone')), gone: marks.includes('gone'),
      notes: new Map(notes.map((name) => [name, cells[at(name)] ?? ''])),
    });
  }
  return { source: languages[0] ?? '', locales: languages.slice(1), notes, entries, problems };
}

export function writeTable(table: Table): string {
  const languages = [table.source, ...table.locales].filter(Boolean);
  const lines = [['keys', '_file', '_speaker', ...languages, ...table.notes, '_stale']];
  for (const entry of table.entries) {
    lines.push([entry.key, entry.file, entry.speaker, ...languages.map((name) => entry.texts.get(name) ?? ''), ...table.notes.map((name) => entry.notes.get(name) ?? ''),
      [...(entry.gone ? ['gone'] : []), ...table.locales.filter((name) => entry.stale.has(name))].join(' ')]);
  }
  return lines.map((cells) => cells.map(writeCell).join(',')).join('\n') + '\n';
}

/** The one change that turns a text into another. */
export function change(before: string, after: string): { from: number; to: number; insert: string }[] {
  if (before === after) return [];
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let end = 0;
  while (end < before.length - start && end < after.length - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
  return [{ from: start, to: before.length - end, insert: after.slice(start, after.length - end) }];
}

export type Gathered = { table: Table; added: number; changed: number; gone: number; back: number };

/**
 * Bring the table up to date with the dialogue: a row for every line and choice that has a key and
 * words, in the order of the files. Words that changed mark their translations stale; a line no
 * longer anywhere is kept, marked gone, at the end, so its translations are not lost to a mistake.
 */
export function gather(table: Table, dialogues: { path: string; talk: Talk }[]): Gathered {
  const source = table.source || 'en';
  const old = new Map(table.entries.map((entry) => [entry.key, entry]));
  const entries: Entry[] = [];
  const taken = new Set<string>();
  let added = 0, changed = 0, back = 0;
  // Who speaks comes first: a row for each name, translated once and used on every line of theirs.
  const names = new Set<string>();
  for (const { talk } of dialogues) for (const line of talk.lines) if (line.kind === 'line' && line.speaker) names.add(line.speaker);
  for (const name of [...names].sort()) {
    const key = SPEAKER + name;
    taken.add(key);
    const before = old.get(key);
    if (!before) added++; else if (before.gone) back++;
    entries.push(before ? { ...before, gone: false, texts: new Map([...before.texts, [source, name]]) } : { key, file: '', speaker: '', texts: new Map([[source, name]]), stale: new Set(), gone: false, notes: new Map() });
  }
  for (const { path, talk } of [...dialogues].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    for (const line of talk.lines) {
      if ((line.kind !== 'line' && line.kind !== 'choice') || !line.key || !(line.text ?? '').trim() || taken.has(line.key)) continue;
      taken.add(line.key);
      const words = line.text ?? '';
      const before = old.get(line.key);
      if (!before) { added++; entries.push({ key: line.key, file: path, speaker: line.speaker ?? '', texts: new Map([[source, words]]), stale: new Set(), gone: false, notes: new Map() }); continue; }
      const moved = before.texts.get(source) !== words;
      if (moved) changed++;
      if (before.gone) back++;
      entries.push({ ...before, file: path, speaker: line.speaker ?? '', gone: false, texts: new Map([...before.texts, [source, words]]),
        stale: moved ? new Set([...before.stale, ...table.locales.filter((name) => (before.texts.get(name) ?? '') !== '')]) : before.stale });
    }
  }
  let gone = 0;
  for (const entry of table.entries) {
    if (taken.has(entry.key)) continue;
    if (!entry.gone) gone++;
    entries.push({ ...entry, gone: true });
  }
  return { table: { ...table, source, entries }, added, changed, gone, back };
}

/** Type a translation: it is no longer stale. An empty one is not a translation. */
export function setText(table: Table, key: string, locale: string, value: string): Table {
  return { ...table, entries: table.entries.map((entry) => entry.key !== key ? entry : { ...entry, texts: new Map([...entry.texts, [locale, value]]), stale: new Set([...entry.stale].filter((name) => name !== locale)) }) };
}
/** Say a translation still holds for the words as they are now. */
export function settle(table: Table, key: string, locale: string): Table {
  return { ...table, entries: table.entries.map((entry) => entry.key !== key ? entry : { ...entry, stale: new Set([...entry.stale].filter((name) => name !== locale)) }) };
}
export function addLocale(table: Table, locale: string): Table | string {
  if (!LOCALE.test(locale)) return 'A language is named as Godot names it: en, fr, pt_BR.';
  if (locale === table.source || table.locales.includes(locale)) return `The table already has ${locale}.`;
  return table.source === '' ? { ...table, source: locale } : { ...table, locales: [...table.locales, locale] };
}
export const dropGone = (table: Table): Table => ({ ...table, entries: table.entries.filter((entry) => !entry.gone) });

export type State = 'done' | 'missing' | 'stale' | 'gone';
export function stateOf(entry: Entry, locale: string): State {
  return entry.gone ? 'gone' : (entry.texts.get(locale) ?? '') === '' ? 'missing' : entry.stale.has(locale) ? 'stale' : 'done';
}
export function counts(table: Table, locale: string): Record<State, number> {
  const found: Record<State, number> = { done: 0, missing: 0, stale: 0, gone: 0 };
  for (const entry of table.entries) found[stateOf(entry, locale)]++;
  return found;
}
