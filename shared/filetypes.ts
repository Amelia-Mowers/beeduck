// File types: what a file *is*, decided by the project and not by its name.
// A type says which grammar highlights the file, whether its contents are data
// a game can read as properties (and in which format). The same code runs on the server and in the
// browser, so both agree on what every file is.

/**
 * `talk` is BeeDuck Talk, the dialogue language: not data, but the server and the game both read it.
 * `markdown` is a document: the editor draws it, links it and fills in its values.
 */
export type DataFormat = '' | 'json' | 'csv' | 'talk' | 'markdown' | 'board' | 'view';

export type FileType = {
  /** Stable id, used by per-file choices. */
  id: string;
  name: string;
  /** Glob patterns. One without a slash is matched against the file name alone. */
  patterns: string[];
  /** Id of a Tree-sitter grammar the editor has, or '' for none. */
  grammar: string;
  /** How the contents are stored, if they are data. */
  format: DataFormat;
  /** Path of a JSON Schema file in the project that data files of this type are checked against. */
  schema?: string;
};

export type Settings = {
  types: FileType[];
  /** Per-file choices that override the patterns: path -> type id. */
  overrides: Record<string, string>;
};

/** What a file is when nothing matches it. */
export const PLAIN: FileType = { id: '', name: 'Plain text', patterns: [], grammar: '', format: '' };

const type = (id: string, name: string, patterns: string[], grammar: string, format: DataFormat): FileType =>
  ({ id, name, patterns, grammar, format });

/**
 * Files the engine loads itself from the game's folder: a running game never
 * takes these from the project, whatever their type. The addon holds the same list.
 */
export const ENGINE_FILES = ['cs', 'gdshader', 'gdshaderinc', 'tscn', 'scn', 'tres', 'res', 'gdextension'];

/** Whether a game in development takes this file from the project as it changes. Every file is, but the engine's own. */
export function takenLive(path: string): boolean {
  const name = path.slice(path.lastIndexOf('/') + 1);
  return !ENGINE_FILES.includes(name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '');
}

/** What a new project starts with. */
export const DEFAULT_TYPES: FileType[] = [
  type('json', 'JSON', ['*.json'], 'json', 'json'),
  type('csv', 'CSV', ['*.csv'], '', 'csv'),
  type('yaml', 'YAML', ['*.yaml', '*.yml'], 'yaml', ''),
  type('toml', 'TOML', ['*.toml'], 'toml', ''),
  type('markdown', 'Markdown', ['*.md'], '', 'markdown'),
  type('board', 'Board', ['*.board'], 'json', 'board'),
  type('view', 'View', ['*.view'], '', 'view'),
  type('text', 'Text', ['*.txt'], '', ''),
  type('talk', 'BeeDuck Talk', ['*.bdtalk'], '', 'talk'),
  type('gdscript', 'GDScript', ['*.gd'], 'gdscript', ''),
  type('csharp', 'C#', ['*.cs'], 'csharp', ''),
  type('lua', 'Lua', ['*.lua'], 'lua', ''),
  type('python', 'Python', ['*.py'], 'python', ''),
  type('javascript', 'JavaScript', ['*.js', '*.mjs'], 'javascript', ''),
  type('typescript', 'TypeScript', ['*.ts'], 'typescript', ''),
  type('html', 'HTML', ['*.html'], 'html', ''),
  type('css', 'CSS', ['*.css'], 'css', ''),
];

const TALK = DEFAULT_TYPES.find((candidate) => candidate.id === 'talk')!;

export const MAX_TYPES = 64;
const ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const GRAMMAR = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export function validPattern(pattern: unknown): pattern is string {
  return typeof pattern === 'string' && pattern.length > 0 && pattern.length <= 100 && !/[\u0000-\u001f\\]/.test(pattern) && pattern.trim() === pattern;
}

/** The same rule as for any file path in a project. */
export function validSchemaPath(path: string): boolean {
  return path.length <= 200 && !/[\u0000-\u001f\\]/.test(path) && path.split('/').every((part) => part !== '' && part !== '.' && part !== '..' && part.trim() === part);
}

/** A usable type from untrusted input, or null. */
export function cleanType(value: unknown): FileType | null {
  if (typeof value !== 'object' || value === null) return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.id !== 'string' || !ID.test(raw.id)) return null;
  if (typeof raw.name !== 'string' || raw.name.trim() === '' || raw.name.length > 40) return null;
  if (!Array.isArray(raw.patterns) || raw.patterns.length > 16 || !raw.patterns.every(validPattern)) return null;
  const grammar = typeof raw.grammar === 'string' && GRAMMAR.test(raw.grammar) ? raw.grammar : '';
  const format: DataFormat = raw.format === 'json' || raw.format === 'csv' || raw.format === 'talk' || raw.format === 'markdown' || raw.format === 'board' || raw.format === 'view' ? raw.format : '';
  const cleaned: FileType = { id: raw.id, name: raw.name.trim(), patterns: [...raw.patterns], grammar, format };
  // A schema is another file of the project, named by its path. Only data can be checked against one.
  if ((format === 'json' || format === 'csv') && typeof raw.schema === 'string' && raw.schema !== '' && validSchemaPath(raw.schema)) cleaned.schema = raw.schema;
  return cleaned;
}

/** The type table from untrusted input. Anything unusable falls back to the defaults. */
export function cleanTypes(value: unknown): FileType[] {
  if (!Array.isArray(value) || value.length > MAX_TYPES) return DEFAULT_TYPES;
  const seen = new Set<string>();
  const types: FileType[] = [];
  for (const entry of value) {
    const cleaned = cleanType(entry);
    if (!cleaned || seen.has(cleaned.id)) return DEFAULT_TYPES;
    seen.add(cleaned.id);
    // GDScript had no grammar until December 2026, so a table saved before then says "none" for it without anyone having chosen that.
    if (cleaned.id === 'gdscript' && cleaned.grammar === '') cleaned.grammar = 'gdscript';
    // Likewise Markdown was plain text until it became a kind of its own.
    if (cleaned.id === 'markdown' && cleaned.format === '') cleaned.format = 'markdown';
    types.push(cleaned);
  }
  // Boards came later than most saved tables: a table that says nothing about them gets the usual kind.
  for (const later of ['board', 'view']) if (!seen.has(later) && types.length < MAX_TYPES && !types.some((entry) => entry.patterns.includes(`*.${later}`))) types.push(DEFAULT_TYPES.find((entry) => entry.id === later)!);
  return types;
}

const compiled = new Map<string, RegExp>();
function regexFor(pattern: string): RegExp {
  let regex = compiled.get(pattern);
  if (!regex) {
    let source = '';
    for (let i = 0; i < pattern.length; i++) {
      const c = pattern[i];
      if (c === '*' && pattern[i + 1] === '*') {
        source += '.*';
        i++;
        if (pattern[i + 1] === '/') i++; // "**/" also matches no folder at all
      } else if (c === '*') source += '[^/]*';
      else if (c === '?') source += '[^/]';
      else source += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
    compiled.set(pattern, regex = new RegExp(`^${source}$`));
  }
  return regex;
}

/** `*.json` matches any file of that name; `enemies/*.txt` matches the whole path. */
export function matches(pattern: string, path: string): boolean {
  const subject = pattern.includes('/') ? path : path.slice(path.lastIndexOf('/') + 1);
  return regexFor(pattern).test(subject);
}

/** What a file is: its own choice if it has one, else the first type whose pattern matches. */
export function typeFor(path: string, settings: Settings): FileType {
  const chosen = settings.overrides[path];
  if (chosen !== undefined) {
    const found = settings.types.find((candidate) => candidate.id === chosen);
    if (found) return found;
  }
  // A project whose type table was written before BeeDuck Talk existed still knows a .bdtalk file for what it is.
  return settings.types.find((candidate) => candidate.patterns.some((pattern) => matches(pattern, path))) ?? (path.endsWith('.bdtalk') ? TALK : PLAIN);
}
