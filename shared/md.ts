// Markdown documents of a project: their properties, what they link to, their
// headings and tasks, the values they show, and the queries they hold. Plain
// functions over text, the same in the browser and in tests; the editor draws
// what these find.
import { Data, evaluate, float, int, toText, truthy, readData, type Result, type Value } from './talk-expr.ts';
import { readCsv, type TextEdit } from './csv.ts';
import { parse as parseTalk } from './talk.ts';
import { DEFAULT_STATUSES, notesPath, readNotes, stateOfLine, type Statuses } from './notes.ts';

export type Span = { from: number; to: number };
export type Problem = Span & { message: string };

// ---- what is code, and so is not read ---------------------------------------

export type Fence = Span & { info: string; bodyFrom: number; bodyTo: number };

/** The fenced code blocks of a document. `info` is the word after the opening fence. */
export function fencesIn(text: string): Fence[] {
  const fences: Fence[] = [];
  let open: { from: number; mark: string; info: string; bodyFrom: number } | null = null;
  let at = 0;
  for (const line of text.split('\n')) {
    const end = at + line.length;
    const found = /^ {0,3}(`{3,}|~{3,})\s*([^`\s]*)/.exec(line);
    if (open) {
      if (found && found[1][0] === open.mark[0] && found[1].length >= open.mark.length && line.trim() === found[1]) {
        fences.push({ from: open.from, to: end, info: open.info, bodyFrom: open.bodyFrom, bodyTo: Math.max(open.bodyFrom, at - 1) });
        open = null;
      }
    } else if (found) open = { from: at, mark: found[1], info: found[2], bodyFrom: Math.min(text.length, end + 1) };
    at = end + 1;
  }
  if (open) fences.push({ from: open.from, to: text.length, info: open.info, bodyFrom: open.bodyFrom, bodyTo: text.length });
  return fences;
}

/** Every stretch that is code: fenced blocks and `inline code`. Nothing in them is a link, a tag or a value. */
export function codeSpans(text: string): Span[] {
  const spans: Span[] = fencesIn(text).map(({ from, to }) => ({ from, to }));
  let fence = 0;
  for (const found of text.matchAll(/(`+)(?:(?!\1)[^\n])+?\1(?!`)/g)) {
    while (fence < spans.length && spans[fence].to <= found.index) fence++;
    if (fence < spans.length && spans[fence].from <= found.index && spans[fence].to > found.index) continue;
    spans.push({ from: found.index, to: found.index + found[0].length });
  }
  return spans.sort((a, b) => a.from - b.from);
}

const inside = (spans: Span[], at: number): boolean => spans.some((span) => span.from <= at && at < span.to);

// ---- properties -----------------------------------------------------------

export type Property = Span & {
  name: string;
  /** The value as an expression reads it; null for a link or a list. */
  value: Value | null;
  /** The file a `[[link]]` value names, as written. */
  link: string | null;
  list: string[] | null;
  raw: string;
};
export type Front = { end: number; properties: Property[]; problems: Problem[] };

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function plain(raw: string): Value {
  const text = raw.trim();
  if (/^[-+]?\d+$/.test(text)) return int(Number(text));
  if (/^[-+]?(?:\d+\.\d*|\.\d+)$/.test(text)) return float(Number(text));
  if (text === 'true' || text === 'false') return text === 'true';
  const quoted = /^"((?:[^"\\]|\\.)*)"$/.exec(text) ?? /^'([^']*)'$/.exec(text);
  return quoted ? quoted[1].replace(/\\(.)/g, '$1') : text;
}

/**
 * The properties block at the top of a document: `---`, lines of `name: value`,
 * `---`. A value is a number, true or false, text, a `[[link]]`, or a list
 * (`[a, b]`, or `- a` lines under the name). `end` is where the document proper starts; 0 with no block.
 */
export function frontmatter(text: string): Front {
  const none: Front = { end: 0, properties: [], problems: [] };
  if (!/^---[ \t]*\r?\n/.test(text)) return none;
  const lines = text.split('\n');
  let at = lines[0].length + 1;
  const properties: Property[] = [];
  const problems: Problem[] = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].replace(/\r$/, '');
    const from = at;
    at += lines[i].length + 1;
    if (/^---[ \t]*$/.test(line)) return { end: Math.min(at, text.length), properties, problems };
    if (line.trim() === '' || /^\s*#/.test(line)) continue;
    const item = /^\s+-\s+(.*)$/.exec(line);
    const last = properties[properties.length - 1];
    if (item && last && last.list && last.raw === '') {
      last.list.push(String(plain(item[1])));
      last.to = from + line.length;
      continue;
    }
    const found = /^([^:\s][^:]*?)\s*:(?:\s+(.*)|\s*)$/.exec(line);
    if (!found) {
      problems.push({ from, to: from + line.length, message: 'A property is written "name: value", one to a line.' });
      continue;
    }
    const [, name, rest = ''] = found;
    const raw = rest.trim();
    const property: Property = { from, to: from + line.length, name, raw, value: null, link: null, list: null };
    const linked = /^"?\[\[([^\[\]|]+?)(?:\|[^\[\]]*)?\]\]"?$/.exec(raw);
    const listed = /^\[(.*)\]$/.exec(raw);
    if (linked) property.link = linked[1].trim();
    else if (listed) property.list = listed[1].split(',').map((entry) => String(plain(entry))).filter((entry) => entry !== '');
    else if (raw === '') property.list = [];
    else property.value = plain(raw);
    if (properties.some((other) => other.name === name)) problems.push({ from, to: from + name.length, message: `There is already a property named ${name}.` });
    properties.push(property);
  }
  // Never closed: it is not a properties block, only a line of dashes.
  return none;
}

// ---- links ------------------------------------------------------------------

export type Link = Span & {
  /** The file named, as written; '' for a link within the same document. */
  target: string;
  /** What follows `#`: a heading, a dialogue key or label, a row of a table. */
  anchor: string;
  /** The words shown in place of the target, if any were given. */
  alias: string;
  embed: boolean;
  /** `[[target]]` as against `[words](target)`. */
  wiki: boolean;
  /** Properties handed to an embedded document: `![[card | item=maul]]`. */
  args: Record<string, string>;
  /** Where the target and anchor are written, for rewriting them. */
  targetFrom: number;
  targetTo: number;
};

const decode = (text: string): string => { try { return decodeURIComponent(text); } catch { return text; } };

/** Every link to something in the project: `[[file]]`, `[[file#place|words]]`, `![[file]]`, `[words](file.md)`. Web addresses are not these. */
export function linksIn(text: string): Link[] {
  const code = codeSpans(text);
  const links: Link[] = [];
  for (const found of text.matchAll(/(!?)\[\[([^\[\]\n|#]*)(?:#([^\[\]\n|]*))?(?:\|([^\[\]\n]*))?\]\]/g)) {
    if (inside(code, found.index)) continue;
    const [whole, bang, target, anchor = '', rest = ''] = found;
    const args: Record<string, string> = {};
    const pairs = rest.split(',').map((pair) => /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(pair));
    const given = bang === '!' && rest.trim() !== '' && pairs.every(Boolean);
    if (given) for (const pair of pairs) args[pair![1]] = pair![2];
    const targetFrom = found.index + bang.length + 2 + (target.length - target.trimStart().length);
    links.push({ from: found.index, to: found.index + whole.length, target: target.trim(), anchor: anchor.trim(), alias: given ? '' : rest.trim(), embed: bang === '!', wiki: true, args,
      targetFrom, targetTo: found[3] === undefined ? targetFrom + target.trim().length : targetFrom + target.trimStart().length + 1 + found[3].length });
  }
  for (const found of text.matchAll(/(!?)\[([^\]\n]*)\]\(\s*(<[^>\n]*>|[^)\s]*)(?:\s+"[^"\n]*")?\s*\)/g)) {
    if (inside(code, found.index) || links.some((link) => link.from <= found.index && found.index < link.to)) continue;
    const [whole, bang, words, written] = found;
    const address = written.replace(/^<|>$/g, '');
    if (address === '' || /^[a-z][a-z0-9+.-]*:/i.test(address) || address.startsWith('//')) continue;
    const hash = address.indexOf('#');
    const targetFrom = found.index + whole.indexOf('](') + 2 + (whole.slice(whole.indexOf('](') + 2).length - whole.slice(whole.indexOf('](') + 2).trimStart().length) + (written.startsWith('<') ? 1 : 0);
    links.push({ from: found.index, to: found.index + whole.length, target: decode(hash < 0 ? address : address.slice(0, hash)), anchor: hash < 0 ? '' : decode(address.slice(hash + 1)),
      alias: words, embed: bang === '!', wiki: false, args: {}, targetFrom, targetTo: targetFrom + address.length });
  }
  return links.sort((a, b) => a.from - b.from);
}

const folderOf = (path: string): string => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');
const nameOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1);
const bare = (path: string): string => path.replace(/\.md$/i, '');

/** A path written relative to a folder, as one from the project's top; null if it climbs out. */
function normal(folder: string, written: string): string | null {
  const parts = written.startsWith('/') ? [] : folder.split('/').filter(Boolean);
  for (const part of written.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') { if (!parts.length) return null; parts.pop(); } else parts.push(part);
  }
  return parts.join('/');
}

/**
 * The files a link could mean. `[[name]]` finds a file by its whole path or by
 * its name alone, wherever it is, with or without `.md` (and, failing that,
 * a file of another kind without its ending). `[words](path)` is a
 * path from the linking file's folder. Exactly one file is a good link; none is
 * broken; several is a name that needs more of its path.
 */
export function candidates(link: { target: string; wiki: boolean }, from: string, paths: Iterable<string>): string[] {
  if (link.target === '') return [from];
  const all = [...paths];
  if (!link.wiki) {
    const path = normal(folderOf(from), link.target);
    if (path === null) return [];
    return all.includes(path) ? [path] : all.includes(`${path}.md`) ? [`${path}.md`] : [];
  }
  const target = link.target.replace(/^\/+/, '');
  for (const exact of [target, `${target}.md`]) if (all.includes(exact)) return [exact];
  const lower = target.toLowerCase();
  const found = all.filter((path) => { const p = path.toLowerCase(); return p === lower || p === `${lower}.md` || p.endsWith(`/${lower}`) || p.endsWith(`/${lower}.md`); });
  if (found.length) return found.sort((a, b) => a.length - b.length || a.localeCompare(b));
  // Last, a file of another kind by its name without the ending: [[intro]] for dialogue/intro.bdtalk.
  const stem = (path: string): string => { const name = path.slice(path.lastIndexOf('/') + 1); return name.includes('.') ? path.slice(0, path.lastIndexOf('.')).toLowerCase() : path.toLowerCase(); };
  return all.filter((path) => stem(path) === lower || stem(path).endsWith(`/${lower}`)).sort((a, b) => a.length - b.length || a.localeCompare(b));
}

export function resolve(link: { target: string; wiki: boolean }, from: string, paths: Iterable<string>): string | null {
  const found = candidates(link, from, paths);
  return found.length === 1 ? found[0] : null;
}

/** How to write a wiki link to a file so that it means only that file: its name alone where that is enough. */
export function wikiName(path: string, paths: Iterable<string>): string {
  const short = bare(nameOf(path));
  const found = candidates({ target: short, wiki: true }, '', paths);
  return found.length === 1 && found[0] === path ? short : bare(path);
}

// ---- headings, tags, tasks ----------------------------------------------------

export type Heading = Span & { level: number; text: string };

export function headingsIn(text: string): Heading[] {
  const fences = fencesIn(text);
  const start = frontmatter(text).end;
  const headings: Heading[] = [];
  for (const found of text.matchAll(/^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/gm)) {
    if (found.index < start || inside(fences, found.index)) continue;
    headings.push({ from: found.index, to: found.index + found[0].length, level: found[1].length, text: found[2].trim() });
  }
  return headings;
}

export type Task = Span & { done: boolean; text: string; /** Where the space or x between the brackets is. */ mark: number };

export function tasksIn(text: string): Task[] {
  const fences = fencesIn(text);
  const tasks: Task[] = [];
  for (const found of text.matchAll(/^([ \t]*(?:[-*+]|\d+[.)])[ \t]+\[)([ xX])\][ \t]+(.*)$/gm)) {
    if (inside(fences, found.index)) continue;
    tasks.push({ from: found.index, to: found.index + found[0].length, done: found[2] !== ' ', text: found[3].trim(), mark: found.index + found[1].length });
  }
  return tasks;
}

export type Tag = Span & { name: string };

/** `#tags` in the words of a document (not headings, not code, not the middle of a word or an address). */
export function tagsIn(text: string): Tag[] {
  const code = codeSpans(text);
  const links = linksIn(text);
  const start = frontmatter(text).end;
  const tags: Tag[] = [];
  for (const found of text.matchAll(/(^|[\s(])#([A-Za-z][\w/-]*)/gm)) {
    const from = found.index + found[1].length;
    if (from < start || inside(code, from) || inside(links, from)) continue;
    tags.push({ from, to: from + 1 + found[2].length, name: found[2] });
  }
  return tags;
}

/** Every tag of a document: those in its words and those in its `tags` property. */
export function tagsOf(text: string): string[] {
  const listed = frontmatter(text).properties.find((property) => property.name === 'tags');
  const named = listed?.list ?? (typeof listed?.value === 'string' ? listed.value.split(/[\s,]+/) : []);
  return [...new Set([...named.map((name) => name.replace(/^#/, '')), ...tagsIn(text).map((tag) => tag.name)].filter(Boolean))];
}

// ---- places inside a file that a link can name ---------------------------------

export type Format = '' | 'json' | 'csv' | 'talk' | 'markdown' | 'board' | 'view';
export type Place = { name: string; at: number; kind: 'heading' | 'line' | 'label' | 'row' | 'key' };

const sameHeading = (a: string, b: string): boolean => a.trim().toLowerCase().replace(/\s+/g, ' ') === b.trim().toLowerCase().replace(/\s+/g, ' ');

/** What `#…` can name in a file: a document's headings, a dialogue's line keys and labels, a table's rows, a JSON file's top names. */
export function placesIn(text: string, format: Format): Place[] {
  if (format === 'markdown') return headingsIn(text).map((heading) => ({ name: heading.text, at: heading.from, kind: 'heading' as const }));
  if (format === 'talk') {
    const places: Place[] = [];
    for (const found of text.matchAll(/^[ \t]*(?:-[ \t]+)?\[([a-z0-9]{6})\]|^[~@][ \t]*([A-Za-z_][A-Za-z0-9_]*)/gm)) {
      if (found[2] === 'end') continue;
      places.push(found[1] ? { name: found[1], at: found.index, kind: 'line' } : { name: found[2], at: found.index, kind: 'label' });
    }
    return places;
  }
  if (format === 'csv') return readCsv(text).slice(1).filter((row) => row.cells[0]?.value).map((row) => ({ name: row.cells[0].value, at: row.from, kind: 'row' as const }));
  if (format === 'json') {
    const places: Place[] = [];
    let depth = 0;
    for (const found of text.matchAll(/"((?:[^"\\]|\\.)*)"\s*(:?)|[{}\[\]]/g)) {
      if (found[0] === '{' || found[0] === '[') depth++;
      else if (found[0] === '}' || found[0] === ']') depth--;
      else if (depth === 1 && found[2] === ':') places.push({ name: found[1], at: found.index, kind: 'key' });
    }
    return places;
  }
  return [];
}

export function placeOf(text: string, format: Format, anchor: string): Place | null {
  return placesIn(text, format).find((place) => (place.kind === 'heading' ? sameHeading(place.name, anchor) : place.name === anchor)) ?? null;
}

// ---- a project, as documents see it ---------------------------------------------

export type Project = {
  paths(): string[];
  text(path: string): string | undefined;
  format(path: string): Format;
  /** The project's variables at their starting values, and the data files dialogue has named. */
  names(): ReadonlyMap<string, Value | Data>;  /** The statuses a dialogue line can have, when the project has its own. */
  statuses?(): Statuses;
};

export type LinkProblem = Problem & { link: Link };

/** Links of a document that lead nowhere, or to more than one place. */
export function linkProblems(path: string, text: string, project: Project): LinkProblem[] {
  const paths = project.paths();
  const problems: LinkProblem[] = [];
  for (const link of linksIn(text)) {
    const found = candidates(link, path, paths);
    // A picture or other file elsewhere on the web is not ours to check; only what looks like a path in the project is.
    if (found.length === 0) {
      problems.push({ from: link.from, to: link.to, link, message: `There is no file named ${link.target} in this project.` });
    } else if (found.length > 1) {
      problems.push({ from: link.from, to: link.to, link, message: `${link.target} could be ${found.slice(0, 3).join(' or ')}${found.length > 3 ? ', or others' : ''}. Write more of its path.` });
    } else if (link.anchor !== '' && !link.anchor.startsWith('^')) {
      const target = project.text(found[0]) ?? '';
      if (!placeOf(target, project.format(found[0]), link.anchor)) {
        const what = { markdown: 'heading', talk: 'line key or label', csv: 'row', json: 'name at the top', board: 'place', view: 'place', '': 'place' }[project.format(found[0])];
        problems.push({ from: link.from, to: link.to, link, message: `${found[0]} has no ${what} "${link.anchor}".` });
      }
    }
  }
  return problems;
}

export type Backlink = { path: string; from: number; to: number; line: string; anchor: string };

/** Every place in the project's documents that links to a file. */
export function backlinks(target: string, project: Project): Backlink[] {
  const paths = project.paths();
  const found: Backlink[] = [];
  for (const path of paths) {
    if (project.format(path) !== 'markdown') continue;
    const text = project.text(path) ?? '';
    if (path === target && !text.includes('[[') && !text.includes('](')) continue;
    for (const link of linksIn(text)) {
      if (link.target === '' || resolve(link, path, paths) !== target) continue;
      const start = text.lastIndexOf('\n', link.from - 1) + 1;
      const end = text.indexOf('\n', link.to);
      found.push({ path, from: link.from, to: link.to, anchor: link.anchor, line: text.slice(start, end < 0 ? text.length : end).trim() });
    }
  }
  return found;
}

/** The written form of a path from one file's folder to another file. */
function relative(from: string, to: string): string {
  const here = folderOf(from).split('/').filter(Boolean);
  const there = to.split('/');
  let same = 0;
  while (same < here.length && same < there.length - 1 && here[same] === there[same]) same++;
  return [...here.slice(same).map(() => '..'), ...there.slice(same)].join('/');
}

/**
 * The edits that keep a document's links pointing at the same files after
 * some are renamed. `path` is the document's own path before; `renames` maps
 * old paths to new; `before` is every path as it was. A link is rewritten in
 * the form it was written in: a name stays a name where that still means one file.
 */
export function retarget(path: string, text: string, renames: ReadonlyMap<string, string>, before: string[]): TextEdit[] {
  const after = before.map((old) => renames.get(old) ?? old);
  const moved = renames.get(path) ?? path;
  const edits: TextEdit[] = [];
  for (const link of linksIn(text)) {
    if (link.target === '') continue;
    const old = resolve(link, path, before);
    if (old === null) continue;
    const now = renames.get(old) ?? old;
    // A link written without the file's ending stays without it.
    const ending = (p: string): string => { const name = nameOf(p); return name.includes('.') ? name.slice(name.lastIndexOf('.')) : ''; };
    const ended = ending(old) === '' || link.target.toLowerCase().endsWith(ending(old).toLowerCase());
    const short = (p: string): string => (ended || ending(p) === '' ? p : p.slice(0, -ending(p).length));
    let written: string;
    if (link.wiki) {
      if (now === old && resolve(link, moved, after) === now) continue;
      const whole = link.target.includes('/') && candidates({ target: nameOf(link.target), wiki: true }, '', before).length === 1 && bare(link.target) !== bare(nameOf(link.target));
      const name = whole ? now : (() => { const alone = nameOf(now); const found = candidates({ target: short(alone), wiki: true }, '', after); return found.length === 1 && found[0] === now ? alone : now; })();
      written = short(name);
    } else {
      if (now === old && moved === path) continue;
      written = (link.target.startsWith('/') ? `/${short(now)}` : short(relative(moved, now))).split('/').map((part) => encodeURIComponent(part).replace(/%2B/gi, '+')).join('/');
    }
    const hash = text.slice(link.targetFrom, link.targetTo).indexOf('#');
    const end = hash < 0 ? link.targetTo : link.targetFrom + hash;
    if (text.slice(link.targetFrom, end) !== written) edits.push({ at: link.targetFrom, remove: end - link.targetFrom, insert: written });
  }
  return edits;
}

// ---- values ---------------------------------------------------------------------

/** Something read out of a file or handed to a document, as an expression can use it. */
function toNamed(raw: unknown, path: string): Value | Data | null {
  if (typeof raw === 'number') return Number.isInteger(raw) ? int(raw) : float(raw);
  if (typeof raw === 'string' || typeof raw === 'boolean') return raw;
  if (raw === null || raw === undefined) return null;
  return new Data(raw, path);
}

/** A data file of the project as expressions read it; null if it is not data or does not parse. */
export function dataOf(path: string, name: string, project: Project): Data | null {
  const format = project.format(path);
  const text = project.text(path);
  if (text === undefined || (format !== 'json' && format !== 'csv')) return null;
  return readData(name, format, text, format === 'csv' ? readCsv(text).map((row) => row.cells.map((cell) => cell.value)) : undefined);
}

/**
 * The names a document's expressions can use: its own properties first (a
 * property that links to a data file is that file's data), then the project's
 * variables and data. `given` are properties handed in by whoever embeds the document.
 */
export function namesFor(path: string, text: string, project: Project, given: Record<string, string> = {}): Map<string, Value | Data> {
  const names = new Map<string, Value | Data>(project.names());
  const paths = project.paths();
  for (const property of frontmatter(text).properties) {
    if (!NAME.test(property.name)) continue;
    if (property.link !== null) {
      const target = resolve({ target: property.link, wiki: true }, path, paths);
      const data = target === null ? null : dataOf(target, property.name, project);
      if (data) names.set(property.name, data); else names.delete(property.name);
    } else if (property.list) names.set(property.name, new Data(property.list, property.name));
    else if (property.value !== null) names.set(property.name, property.value);
  }
  for (const [name, raw] of Object.entries(given)) names.set(name, plain(raw));
  return names;
}

export type Expression = Span & { code: string };

/** Every `{{ value }}` in the words of a document. */
export function expressionsIn(text: string): Expression[] {
  const code = codeSpans(text);
  const start = frontmatter(text).end;
  const found: Expression[] = [];
  for (const match of text.matchAll(/\{\{((?:(?!\}\})[^\n])*)\}\}/g)) {
    if (match.index < start || inside(code, match.index)) continue;
    found.push({ from: match.index, to: match.index + match[0].length, code: match[1].trim() });
  }
  return found;
}

/** What a `{{ value }}` shows. A whole table is not a value: one thing out of it is. */
export function show(code: string, names: ReadonlyMap<string, Value | Data>): Result {
  if (code === '') return { ok: false, why: 'There is nothing between the brackets.' };
  return evaluate(code, names);
}

// ---- queries --------------------------------------------------------------------

export type Row = { cells: string[]; /** The file, and the place in it, this row came from. */ path: string; anchor: string };
export type Answer = { columns: string[]; rows: Row[]; footer: string[]; problems: string[]; /** For each column, the name it has where it came from, when it is shown as it is there and not worked out. */ fields?: (string | null)[] };

type Record_ = { names: Map<string, Value | Data>; path: string; anchor: string; columns: string[] };

/** Split on commas that are not inside brackets or quotes. */
function parts(text: string): string[] {
  const out: string[] = [];
  let depth = 0, quote = '', start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) { if (c === '\\') i++; else if (c === quote) quote = ''; } else if (c === '"' || c === "'") quote = c;
    else if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth--;
    else if (c === ',' && depth === 0) { out.push(text.slice(start, i)); start = i + 1; }
  }
  out.push(text.slice(start));
  return out.map((part) => part.trim()).filter(Boolean);
}

function records(source: string, path: string, project: Project, problems: string[]): Record_[] {
  const paths = project.paths();
  const documents = (folder: string): string[] => paths.filter((p) => project.format(p) === 'markdown' && (folder === '' || p.startsWith(`${folder}/`))).sort();
  const within = /^(tasks|documents)(?:\s+in\s+(.+))?$/.exec(source);
  const folderNamed = (written: string): string | null => {
    const folder = written.replace(/^"|"$/g, '').replace(/^\[\[|\]\]$/g, '').replace(/^\/+|\/+$/g, '');
    if (folder !== '' && !paths.some((p) => p.startsWith(`${folder}/`))) { problems.push(`There is no folder named ${folder} in this project.`); return null; }
    return folder;
  };
  const ofDocument = (p: string): Map<string, Value | Data> => {
    const text = project.text(p) ?? '';
    const names = new Map<string, Value | Data>();
    for (const property of frontmatter(text).properties) {
      if (!NAME.test(property.name)) continue;
      if (property.list) names.set(property.name, new Data(property.list, property.name));
      else if (property.link !== null) names.set(property.name, property.link);
      else if (property.value !== null) names.set(property.name, property.value);
    }
    names.set('file', bare(nameOf(p)));
    names.set('path', p);
    names.set('tags', new Data(tagsOf(text), 'tags'));
    return names;
  };
  if (within?.[1] === 'documents' || source.startsWith('#')) {
    const tag = source.startsWith('#') ? source.slice(1).trim() : '';
    const folder = within?.[2] ? folderNamed(within[2]) : '';
    if (folder === null) return [];
    return documents(folder).filter((p) => p !== path && (tag === '' || tagsOf(project.text(p) ?? '').includes(tag))).map((p) => {
      const names = ofDocument(p);
      return { names, path: p, anchor: '', columns: [...names.keys()].filter((name) => name !== 'path' && name !== 'tags') };
    });
  }
  const lines = /^lines(?:\s+in\s+(.+))?$/.exec(source);
  if (lines) {
    // Every line and choice of the project's dialogue, with what is noted about it beside the file.
    const folder = lines[1] ? folderNamed(lines[1]) : '';
    if (folder === null) return [];
    const statuses = project.statuses?.() ?? DEFAULT_STATUSES;
    return paths.filter((p) => project.format(p) === 'talk' && (folder === '' || p.startsWith(`${folder}/`))).sort().flatMap((p) => {
      const notes = readNotes(project.text(notesPath(p)));
      const open = new Map<string, number>();
      for (const thread of notes.threads) if (!thread.archived && thread.on && 'key' in thread.on) open.set(thread.on.key, (open.get(thread.on.key) ?? 0) + 1);
      return parseTalk(project.text(p) ?? '').lines.filter((line) => (line.kind === 'line' || line.kind === 'choice') && line.key && (line.text ?? '').trim() !== '').map((line) => {
        const words = line.text ?? '';
        const state = stateOfLine(notes.lines.get(line.key!), words, statuses);
        return {
          names: new Map<string, Value | Data>([['text', words], ['speaker', line.speaker ?? ''], ['kind', line.kind], ['status', state.status.id], ['owner', state.owner], ['changed', state.changed],
            ['words', int(words.trim().split(/\s+/).filter(Boolean).length)], ['comments', int(open.get(line.key!) ?? 0)], ['file', nameOf(p).replace(/\.[^.]+$/, '')], ['path', p], ['key', line.key!]]),
          path: p, anchor: line.key!, columns: ['speaker', 'text', 'status', 'owner', 'file'],
        };
      });
    });
  }
  if (within?.[1] === 'tasks') {
    const folder = within[2] ? folderNamed(within[2]) : '';
    if (folder === null) return [];
    return documents(folder).flatMap((p) => tasksIn(project.text(p) ?? '').map((task) => ({
      names: new Map<string, Value | Data>([['text', task.text], ['done', task.done], ['file', bare(nameOf(p))], ['path', p]]), path: p, anchor: `@${task.from}`, columns: ['text', 'done', 'file'],
    })));
  }
  const written = source.replace(/^"|"$/g, '').replace(/^\[\[|\]\]$/g, '');
  const found = candidates({ target: written, wiki: true }, path, paths);
  if (found.length !== 1) {
    // Not one file: a folder of documents, perhaps.
    const folder = written.replace(/^\/+|\/+$/g, '');
    if (found.length === 0 && folder !== '' && paths.some((p) => p.startsWith(`${folder}/`))) return records(`documents in ${folder}`, path, project, problems);
    problems.push(found.length ? `${written} could be ${found.slice(0, 3).join(' or ')}. Write more of its path.` : `There is no file or folder named ${written} in this project.`);
    return [];
  }
  const data = dataOf(found[0], 'row', project);
  if (!data) { problems.push(`${found[0]} is not a JSON or CSV file that reads, so it has no rows.`); return []; }
  const format = project.format(found[0]);
  const entries: [string, unknown][] = Array.isArray(data.raw) ? data.raw.map((entry, i): [string, unknown] => [String(i), entry]) : Object.entries(data.raw as Record<string, unknown>);
  const first = format === 'csv' ? (readCsv(project.text(found[0]) ?? '')[0]?.cells[0]?.value.trim() || 'id') : 'id';
  return entries.filter(([, entry]) => typeof entry === 'object' && entry !== null && !Array.isArray(entry)).map(([key, entry]) => {
    const names = new Map<string, Value | Data>();
    const columns: string[] = [];
    for (const [column, raw] of Object.entries(entry as Record<string, unknown>)) {
      const value = toNamed(raw, column);
      if (NAME.test(column) && value !== null) { names.set(column, value); columns.push(column); }
    }
    if (!names.has(first) && NAME.test(first)) { names.set(first, Array.isArray(data.raw) ? int(Number(key)) : key); columns.unshift(first); }
    if (!names.has('id')) names.set('id', key);
    return { names, path: found[0], anchor: Array.isArray(data.raw) ? '' : key, columns };
  });
}

const told = (value: Value | Data | undefined): string => (value === undefined ? '' : value instanceof Data ? (Array.isArray(value.raw) ? value.raw.map(String).join(', ') : '…') : toText(value));

/**
 * Answer a query block. One instruction to a line:
 *
 *   from data/items.csv          a table's rows; or a folder's documents, `documents`, `#tag`, `tasks`, `tasks in folder`
 *   where damage > 10            keep the rows where this is true
 *   sort damage desc             order them
 *   show name, damage * 2 as double
 *   limit 5
 *   count                        a last row: how many; `sum damage`, `average damage`, `min`, `max`
 *
 * A row's columns are names in its expressions, over the document's own names.
 */
export function query(code: string, path: string, text: string, project: Project, given: Record<string, string> = {}): Answer {
  const problems: string[] = [];
  const base = namesFor(path, text, project, given);
  let rows: Record_[] | null = null;
  let shown: { code: string; title: string }[] | null = null;
  const totals: { kind: string; code: string }[] = [];
  let limit = Infinity;
  const steps: ((rows: Record_[]) => Record_[])[] = [];
  const over = (row: Record_): Map<string, Value | Data> => new Map([...base, ...row.names]);
  for (const line of code.split('\n').map((l) => l.trim()).filter((l) => l !== '' && !l.startsWith('//'))) {
    const [, word, rest = ''] = /^(\S+)\s*(.*)$/.exec(line)!;
    if (word === 'from') {
      if (rows) problems.push('A query reads from one place: there is a second "from".');
      else rows = records(rest.trim(), path, project, problems);
    } else if (word === 'where') {
      steps.push((all) => all.filter((row) => {
        const result = evaluate(rest, over(row));
        if (!result.ok) { if (!problems.includes(`where: ${result.why}`)) problems.push(`where: ${result.why}`); return false; }
        return truthy(result.value);
      }));
    } else if (word === 'sort') {
      const down = /\s+desc$/i.test(rest);
      const by = rest.replace(/\s+(asc|desc)$/i, '');
      steps.push((all) => {
        const keyed = all.map((row) => { const result = evaluate(by, over(row)); if (!result.ok && !problems.includes(`sort: ${result.why}`)) problems.push(`sort: ${result.why}`); return { row, key: result.ok ? result.value : null }; });
        const order = (a: Value | null, b: Value | null): number => {
          if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
          if (typeof a === 'object' && typeof b === 'object') return a.n - b.n;
          return toText(a).localeCompare(toText(b), undefined, { numeric: true });
        };
        return keyed.sort((a, b) => (a.key === null || b.key === null ? order(a.key, b.key) : down ? order(b.key, a.key) : order(a.key, b.key))).map((entry) => entry.row);
      });
    } else if (word === 'show') {
      shown = parts(rest).map((part) => { const named = /^(.*?)\s+as\s+("[^"]*"|[^\s"]+)$/.exec(part); return named ? { code: named[1], title: named[2].replace(/^"|"$/g, '') } : { code: part, title: part }; });
    } else if (word === 'limit') {
      if (/^\d+$/.test(rest)) limit = Number(rest); else problems.push('limit is followed by a whole number, as in "limit 5".');
    } else if (['count', 'sum', 'average', 'min', 'max'].includes(word)) {
      if (word !== 'count' && rest === '') problems.push(`${word} is followed by what to add up, as in "${word} damage".`); else totals.push({ kind: word, code: rest });
    } else problems.push(`A query line starts with from, where, sort, show, limit, count, sum, average, min or max, not "${word}".`);
  }
  if (!rows) return { columns: [], rows: [], footer: [], problems: problems.length ? problems : ['A query starts by saying what to read, as in "from data/items.csv".'] };
  for (const step of steps) rows = step(rows);
  const columns = shown ? shown.map((column) => column.title) : [...new Set(rows.flatMap((row) => row.columns))];
  const footer: string[] = [];
  for (const total of totals) {
    if (total.kind === 'count') { footer.push(`${rows.length} ${rows.length === 1 ? 'row' : 'rows'}`); continue; }
    const numbers: number[] = [];
    for (const row of rows) {
      const result = evaluate(total.code, over(row));
      if (result.ok && typeof result.value === 'object') numbers.push(result.value.n);
      else { const why = `${total.kind}: ${result.ok ? `${total.code} is not a number in every row` : result.why}`; if (!problems.includes(why)) problems.push(why); }
    }
    if (!numbers.length) continue;
    const answer = total.kind === 'sum' ? numbers.reduce((a, b) => a + b, 0) : total.kind === 'average' ? numbers.reduce((a, b) => a + b, 0) / numbers.length : total.kind === 'min' ? Math.min(...numbers) : Math.max(...numbers);
    footer.push(`${total.kind} of ${total.code}: ${toText(Number.isInteger(answer) ? int(answer) : float(Math.round(answer * 100) / 100))}`);
  }
  const out: Row[] = rows.slice(0, limit).map((row) => ({
    path: row.path, anchor: row.anchor,
    cells: shown
      ? shown.map((column) => { const result = evaluate(column.code, over(row)); if (!result.ok) { const why = `show: ${result.why}`; if (!problems.includes(why)) problems.push(why); return ''; } return toText(result.value); })
      : columns.map((column) => told(row.names.get(column))),
  }));
  return { columns, rows: out, footer, problems, fields: shown ? shown.map((column) => (NAME.test(column.code.trim()) ? column.code.trim() : null)) : columns };
}

// ---- the same value kept in two places --------------------------------------------

/**
 * A name that is both a column of a table and a property of documents is a
 * value with two homes, and they will drift. Finds the properties of one
 * document that a data file of the project also has as a column.
 */
export function twoHomes(path: string, text: string, project: Project): Problem[] {
  const front = frontmatter(text);
  if (!front.properties.length) return [];
  const columns = new Map<string, string>();
  for (const other of project.paths()) {
    if (project.format(other) !== 'csv') continue;
    const header = readCsv(project.text(other) ?? '')[0];
    for (const cell of header?.cells.slice(1) ?? []) if (!columns.has(cell.value.trim())) columns.set(cell.value.trim(), other);
  }
  // Only where the document is about a row of that table: it has a property that names one.
  const problems: Problem[] = [];
  for (const property of front.properties) {
    const table = columns.get(property.name);
    if (!table || property.value === null) continue;
    const rows = new Set(readCsv(project.text(table) ?? '').slice(1).map((row) => row.cells[0]?.value));
    if (!front.properties.some((other) => typeof other.value === 'string' && rows.has(other.value))) continue;
    problems.push({ from: property.from, to: property.from + property.name.length, message: `${property.name} is also a column of ${table}. Keep it in one place, and show the table's value here with {{ }}.` });
  }
  return problems;
}

// ---- finding things -----------------------------------------------------------------

export type Found = { path: string; at: number; line: number; text: string; /** Where in `text` the match is. */ from: number; to: number };

/**
 * Lines of the project's files that hold some words, whatever the letters' case.
 * `#name` finds a tag, in the words of documents and in their `tags` property.
 */
export function search(words: string, project: Project, limit = 300): Found[] {
  const wanted = words.trim().toLowerCase();
  if (wanted === '') return [];
  const found: Found[] = [];
  const tag = /^#[a-z][\w/-]*$/i.test(wanted) ? wanted.slice(1) : null;
  for (const path of project.paths().sort()) {
    const text = project.text(path) ?? '';
    if (tag !== null) {
      if (project.format(path) !== 'markdown') continue;
      const lineAt = (at: number): Found => {
        const start = text.lastIndexOf('\n', at - 1) + 1;
        const end = text.indexOf('\n', at);
        const line = text.slice(start, end < 0 ? text.length : end);
        return { path, at, line: text.slice(0, at).split('\n').length, text: line, from: at - start, to: Math.min(line.length, at - start + tag.length + 1) };
      };
      const listed = frontmatter(text).properties.find((property) => property.name === 'tags');
      if (listed && (listed.list ?? String(listed.value ?? '').split(/[\s,]+/)).some((name) => name.replace(/^#/, '').toLowerCase() === tag)) found.push({ ...lineAt(listed.from), from: 0, to: 0 });
      for (const entry of tagsIn(text)) if (entry.name.toLowerCase() === tag) found.push(lineAt(entry.from));
    } else {
      const lower = text.toLowerCase();
      for (let at = lower.indexOf(wanted); at >= 0 && found.length < limit; at = lower.indexOf(wanted, at + wanted.length)) {
        const start = text.lastIndexOf('\n', at - 1) + 1;
        const end = text.indexOf('\n', at);
        found.push({ path, at, line: text.slice(0, at).split('\n').length, text: text.slice(start, end < 0 ? text.length : end), from: at - start, to: at - start + wanted.length });
      }
    }
    if (found.length >= limit) break;
  }
  return found;
}
