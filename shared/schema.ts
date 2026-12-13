// Schema checks: is the data the right shape and range? A schema is a JSON
// Schema file kept in the project, and a file type names the one its files are
// checked against. This is the common core of JSON Schema, written here so the
// editor needs no library for it and every problem can point at the exact
// characters at fault. Keywords it does not know are reported on the schema
// file itself and otherwise ignored.
import { readCsv } from './csv.ts';

export type Problem = { from: number; to: number; message: string; severity: 'error' | 'warning' };

/** A parsed value that remembers where in the text it came from. */
export type Located = { from: number; to: number } & (
  | { kind: 'object'; entries: { key: string; from: number; to: number; value: Located }[] }
  | { kind: 'array'; items: Located[] }
  | { kind: 'value'; value: string | number | boolean | null });

/** Parse JSON, keeping positions. The text must already be known to be valid JSON. */
export function locateJson(text: string): Located {
  let at = 0;
  const space = (): void => { while (at < text.length && ' \t\n\r'.includes(text[at])) at++; };
  const string = (): string => {
    const from = at++;
    while (text[at] !== '"') at += text[at] === '\\' ? 2 : 1;
    return JSON.parse(text.slice(from, ++at)) as string;
  };
  const value = (): Located => {
    space();
    const from = at;
    if (text[at] === '{') {
      at++;
      const entries: { key: string; from: number; to: number; value: Located }[] = [];
      for (space(); text[at] !== '}'; space()) {
        if (text[at] === ',') { at++; continue; }
        const keyFrom = at;
        const key = string();
        const keyTo = at;
        space();
        at++; // the colon
        entries.push({ key, from: keyFrom, to: keyTo, value: value() });
      }
      return { kind: 'object', from, to: ++at, entries };
    }
    if (text[at] === '[') {
      at++;
      const items: Located[] = [];
      for (space(); text[at] !== ']'; space()) {
        if (text[at] === ',') { at++; continue; }
        items.push(value());
      }
      return { kind: 'array', from, to: ++at, items };
    }
    if (text[at] === '"') return { kind: 'value', from, value: string(), to: at };
    while (at < text.length && !',]} \t\n\r'.includes(text[at])) at++;
    return { kind: 'value', from, to: at, value: JSON.parse(text.slice(from, at)) as number | boolean | null };
  };
  return value();
}

/** A cell as a game reads it: whole numbers, decimals and true/false become values, the rest stays text. */
export function csvValue(cell: string): string | number | boolean {
  const trimmed = cell.trim();
  if (/^[+-]?\d+$/.test(trimmed) || /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(trimmed)) return Number(trimmed);
  if (trimmed === 'true' || trimmed === 'false') return trimmed === 'true';
  return cell;
}

/** A CSV file as a schema sees it: a list of rows, each an object keyed by the header row. */
export function locateCsv(text: string): Located {
  const rows = readCsv(text);
  const header = rows[0]?.cells.map((cell) => cell.value) ?? [];
  return {
    kind: 'array', from: 0, to: text.length,
    items: rows.slice(1).map((row): Located => ({
      kind: 'object', from: row.from, to: Math.max(row.to, row.from + 1),
      entries: row.cells.slice(0, header.length).map((cell, column) => ({
        key: header[column], from: cell.from, to: Math.max(cell.to, cell.from + 1),
        value: { kind: 'value', from: cell.from, to: Math.max(cell.to, cell.from + 1), value: csvValue(cell.value) },
      })),
    })),
  };
}

const plain = (node: Located): unknown =>
  node.kind === 'value' ? node.value
    : node.kind === 'array' ? node.items.map(plain)
      : Object.fromEntries(node.entries.map((entry) => [entry.key, plain(entry.value)]));

type Schema = Record<string, unknown>;
const isSchema = (value: unknown): value is Schema => typeof value === 'object' && value !== null && !Array.isArray(value);

const TYPES = ['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'];
/** Keywords that say something about the schema and nothing about the data. */
const NOTES = ['$schema', '$id', '$comment', 'title', 'description', 'default', 'examples', 'deprecated', '$defs', 'definitions'];
const CHECKED = ['$ref', 'type', 'enum', 'const', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf', 'minLength', 'maxLength', 'pattern',
  'items', 'minItems', 'maxItems', 'uniqueItems', 'properties', 'required', 'additionalProperties', 'patternProperties', 'minProperties', 'maxProperties', 'anyOf', 'oneOf', 'allOf', 'not'];

function typeOf(node: Located): string {
  if (node.kind !== 'value') return node.kind;
  if (node.value === null) return 'null';
  return typeof node.value;
}

const WORDS: Record<string, string> = { object: 'an object', array: 'a list', string: 'text', number: 'a number', integer: 'a whole number', boolean: 'true or false', null: 'empty (null)' };
const show = (value: unknown): string => { const text = JSON.stringify(value) ?? String(value); return text.length > 40 ? `${text.slice(0, 37)}…` : text; };

function pattern(source: string): RegExp | null {
  try { return new RegExp(source, 'u'); } catch { return null; }
}

/**
 * Check a located value against a schema. `rows` says the top level is the
 * rows of a table, so problems are named "row 3, damage" and not "[2].damage".
 */
export function validate(root: Located, schema: unknown, options: { rows?: boolean; limit?: number } = {}): Problem[] {
  const out: Problem[] = [];
  const limit = options.limit ?? 100;
  const name = (path: (string | number)[]): string => {
    if (!path.length) return 'This file';
    let text = '';
    path.forEach((piece, depth) => {
      if (typeof piece === 'number') text += options.rows && depth === 0 ? `Row ${piece + 1}` : `[${piece}]`;
      else text += text === '' ? piece : /^Row \d+$/.test(text) ? `, ${piece}` : `.${piece}`;
    });
    return text;
  };

  /** Returns the problems of `node` against `schema` without recording them, for anyOf and friends. */
  const problemsOf = (node: Located, sub: unknown, path: (string | number)[]): Problem[] => {
    const found: Problem[] = [];
    check(node, sub, path, found, 0);
    return found;
  };

  function check(node: Located, sub: unknown, path: (string | number)[], into: Problem[], depth: number): void {
    if (into.length >= limit || sub === true || depth > 64) return;
    const say = (message: string, at: { from: number; to: number } = node): void => {
      if (into.length < limit) into.push({ from: at.from, to: Math.max(at.to, at.from + 1), severity: 'error', message });
    };
    if (sub === false) return say(`${name(path)} is not allowed here`);
    if (!isSchema(sub)) return;

    if (typeof sub.$ref === 'string') {
      const target = sub.$ref === '#' ? schema : /^#\/(\$defs|definitions)\/([^/]+)$/.exec(sub.$ref);
      const found = target === schema ? schema : target && isSchema(schema) && isSchema((schema as Schema)[(target as RegExpExecArray)[1]]) ? ((schema as Schema)[(target as RegExpExecArray)[1]] as Schema)[decodeURIComponent((target as RegExpExecArray)[2])] : undefined;
      if (found !== undefined) check(node, found, path, into, depth + 1);
    }

    const kind = typeOf(node);
    if (sub.type !== undefined) {
      const wanted = (Array.isArray(sub.type) ? sub.type : [sub.type]).filter((entry): entry is string => typeof entry === 'string');
      const fits = wanted.some((want) => want === kind || (want === 'integer' && kind === 'number' && Number.isInteger((node as { value: number }).value)));
      if (wanted.length && !fits) return say(`${name(path)} must be ${wanted.map((want) => WORDS[want] ?? want).join(' or ')}, but it is ${kind === 'number' && wanted.includes('integer') ? 'not whole' : WORDS[kind]}`);
    }
    if (Array.isArray(sub.enum) && !sub.enum.some((option) => JSON.stringify(option) === JSON.stringify(plain(node)))) {
      say(`${name(path)} must be one of ${sub.enum.slice(0, 12).map(show).join(', ')}${sub.enum.length > 12 ? ', …' : ''}, but it is ${show(plain(node))}`);
    }
    if ('const' in sub && JSON.stringify(sub.const) !== JSON.stringify(plain(node))) say(`${name(path)} must be ${show(sub.const)}`);

    if (node.kind === 'value' && typeof node.value === 'number') {
      const n = node.value;
      if (typeof sub.minimum === 'number' && n < sub.minimum) say(`${name(path)} must be at least ${sub.minimum}, but it is ${n}`);
      if (typeof sub.maximum === 'number' && n > sub.maximum) say(`${name(path)} must be at most ${sub.maximum}, but it is ${n}`);
      if (typeof sub.exclusiveMinimum === 'number' && n <= sub.exclusiveMinimum) say(`${name(path)} must be more than ${sub.exclusiveMinimum}, but it is ${n}`);
      if (typeof sub.exclusiveMaximum === 'number' && n >= sub.exclusiveMaximum) say(`${name(path)} must be less than ${sub.exclusiveMaximum}, but it is ${n}`);
      if (typeof sub.multipleOf === 'number' && sub.multipleOf > 0 && Math.abs(n / sub.multipleOf - Math.round(n / sub.multipleOf)) > 1e-9) say(`${name(path)} must be a multiple of ${sub.multipleOf}, but it is ${n}`);
    }
    if (node.kind === 'value' && typeof node.value === 'string') {
      const length = [...node.value].length;
      if (typeof sub.minLength === 'number' && length < sub.minLength) say(sub.minLength === 1 ? `${name(path)} must not be empty` : `${name(path)} must be at least ${sub.minLength} characters long`);
      if (typeof sub.maxLength === 'number' && length > sub.maxLength) say(`${name(path)} must be at most ${sub.maxLength} characters long, but it is ${length}`);
      if (typeof sub.pattern === 'string' && pattern(sub.pattern)?.test(node.value) === false) say(`${name(path)} does not match the pattern ${sub.pattern}`);
    }
    if (node.kind === 'array') {
      if (typeof sub.minItems === 'number' && node.items.length < sub.minItems) say(`${name(path)} must have at least ${sub.minItems} ${sub.minItems === 1 ? 'entry' : 'entries'}, but it has ${node.items.length}`, { from: node.from, to: node.from + 1 });
      if (typeof sub.maxItems === 'number' && node.items.length > sub.maxItems) say(`${name(path)} must have at most ${sub.maxItems} ${sub.maxItems === 1 ? 'entry' : 'entries'}, but it has ${node.items.length}`, { from: node.from, to: node.from + 1 });
      if (sub.uniqueItems === true) {
        const seen = new Set<string>();
        node.items.forEach((item, index) => {
          const key = JSON.stringify(plain(item));
          if (seen.has(key)) say(`${name([...path, index])} is the same as an earlier entry; entries must all differ`, item);
          seen.add(key);
        });
      }
      if (sub.items !== undefined) node.items.forEach((item, index) => check(item, sub.items, [...path, index], into, depth + 1));
    }
    if (node.kind === 'object') {
      const properties = isSchema(sub.properties) ? sub.properties : {};
      const patterns = isSchema(sub.patternProperties) ? Object.entries(sub.patternProperties).map(([source, rule]) => [pattern(source), rule] as const) : [];
      if (Array.isArray(sub.required)) {
        for (const key of sub.required) {
          if (typeof key === 'string' && !node.entries.some((entry) => entry.key === key)) say(`${name(path)} has no ${show(key)}, which is required`, { from: node.from, to: node.from + 1 });
        }
      }
      if (typeof sub.minProperties === 'number' && node.entries.length < sub.minProperties) say(`${name(path)} must have at least ${sub.minProperties} propert${sub.minProperties === 1 ? 'y' : 'ies'}`, { from: node.from, to: node.from + 1 });
      if (typeof sub.maxProperties === 'number' && node.entries.length > sub.maxProperties) say(`${name(path)} must have at most ${sub.maxProperties} propert${sub.maxProperties === 1 ? 'y' : 'ies'}`, { from: node.from, to: node.from + 1 });
      for (const entry of node.entries) {
        let known = false;
        if (Object.hasOwn(properties, entry.key)) { known = true; check(entry.value, properties[entry.key], [...path, entry.key], into, depth + 1); }
        for (const [regex, rule] of patterns) if (regex?.test(entry.key)) { known = true; check(entry.value, rule, [...path, entry.key], into, depth + 1); }
        if (!known && sub.additionalProperties !== undefined) {
          if (sub.additionalProperties === false) say(`${name(path)} has ${show(entry.key)}, which the schema does not list`, entry);
          else check(entry.value, sub.additionalProperties, [...path, entry.key], into, depth + 1);
        }
      }
    }

    if (Array.isArray(sub.allOf)) for (const part of sub.allOf) check(node, part, path, into, depth + 1);
    if (Array.isArray(sub.anyOf) && sub.anyOf.length) {
      const tries = sub.anyOf.map((part) => problemsOf(node, part, path));
      if (!tries.some((found) => found.length === 0)) {
        // One form to try: its own problems say more than "none fit". Several: say so, and name the nearest miss.
        const nearest = tries.reduce((best, found) => (found.length < best.length ? found : best));
        say(tries.length === 1 ? nearest[0].message : `${name(path)} fits none of the ${tries.length} forms the schema allows (nearest: ${nearest[0].message})`, nearest[0]);
      }
    }
    if (Array.isArray(sub.oneOf) && sub.oneOf.length) {
      const fitting = sub.oneOf.filter((part) => problemsOf(node, part, path).length === 0).length;
      if (fitting === 0) say(`${name(path)} fits none of the ${sub.oneOf.length} forms the schema allows`);
      if (fitting > 1) say(`${name(path)} fits ${fitting} of the forms the schema allows, and must fit exactly one`);
    }
    if (sub.not !== undefined && problemsOf(node, sub.not, path).length === 0) say(`${name(path)} is a value the schema rules out`);
  }

  check(root, schema, [], out, 0);
  return out;
}

/** Problems with a schema file itself: keywords this checker does not apply, and values it cannot use. */
export function schemaProblems(root: Located): Problem[] {
  const out: Problem[] = [];
  const warn = (at: { from: number; to: number }, message: string): void => { if (out.length < 100) out.push({ from: at.from, to: at.to, severity: 'warning', message }); };
  const walk = (node: Located, depth: number): void => {
    if (depth > 64) return;
    if (node.kind === 'value') {
      if (typeof node.value !== 'boolean') warn(node, 'A schema is an object of rules, or true (anything) or false (nothing)');
      return;
    }
    if (node.kind === 'array') return warn(node, 'A schema is an object of rules, not a list');
    for (const entry of node.entries) {
      const value = entry.value;
      const each = (): void => { if (value.kind === 'array') value.items.forEach((item) => walk(item, depth + 1)); else warn(value, `"${entry.key}" takes a list of schemas`); };
      const named = (): void => { if (value.kind === 'object') value.entries.forEach((inner) => walk(inner.value, depth + 1)); else warn(value, `"${entry.key}" takes an object of schemas by name`); };
      const number = (): void => { if (!(value.kind === 'value' && typeof value.value === 'number')) warn(value, `"${entry.key}" takes a number`); };
      if (NOTES.includes(entry.key)) { if (entry.key === '$defs' || entry.key === 'definitions') named(); continue; }
      if (!CHECKED.includes(entry.key)) { warn(entry, `BeeDuck does not check "${entry.key}". It is ignored.`); continue; }
      switch (entry.key) {
        case 'type': {
          const names = value.kind === 'array' ? value.items : [value];
          for (const item of names) if (!(item.kind === 'value' && typeof item.value === 'string' && TYPES.includes(item.value))) warn(item, `A type is one of ${TYPES.join(', ')}`);
          break;
        }
        case '$ref':
          if (!(value.kind === 'value' && typeof value.value === 'string' && /^#$|^#\/(\$defs|definitions)\/[^/]+$/.test(value.value))) warn(value, 'BeeDuck follows references inside this file only, written "#/$defs/name"');
          break;
        case 'pattern':
          if (!(value.kind === 'value' && typeof value.value === 'string' && pattern(value.value))) warn(value, 'This pattern is not a valid regular expression, so it is ignored');
          break;
        case 'properties': named(); break;
        case 'patternProperties':
          named();
          if (value.kind === 'object') for (const inner of value.entries) if (!pattern(inner.key)) warn(inner, 'This pattern is not a valid regular expression, so it is ignored');
          break;
        case 'anyOf': case 'oneOf': case 'allOf': each(); break;
        case 'items': case 'not': case 'additionalProperties': walk(value, depth + 1); break;
        case 'required':
          if (!(value.kind === 'array' && value.items.every((item) => item.kind === 'value' && typeof item.value === 'string'))) warn(value, '"required" takes a list of property names');
          break;
        case 'enum': if (value.kind !== 'array') warn(value, '"enum" takes a list of allowed values'); break;
        case 'uniqueItems': if (!(value.kind === 'value' && typeof value.value === 'boolean')) warn(value, '"uniqueItems" takes true or false'); break;
        case 'const': break;
        default: number();
      }
    }
  };
  walk(root, 0);
  return out;
}

/**
 * Everything a schema says is wrong with a data file. `schemaText` is the
 * schema file's text, or null when the file the type names does not exist.
 * The data text must already have passed the strict check for its format.
 */
export function schemaCheck(format: 'json' | 'csv', text: string, schemaPath: string, schemaText: string | null): Problem[] {
  if (text.trim() === '') return [];
  const note = (message: string): Problem[] => [{ from: 0, to: Math.min(1, text.length), severity: 'warning', message }];
  if (schemaText === null) return note(`This file's type is checked against ${schemaPath}, which does not exist in the project. Nothing was checked.`);
  let schema: unknown;
  try { schema = JSON.parse(schemaText); } catch { return note(`The schema ${schemaPath} is not valid JSON, so this file was not checked against it.`); }
  if (!isSchema(schema) && typeof schema !== 'boolean') return note(`The schema ${schemaPath} is not a schema, so this file was not checked against it.`);
  return validate(format === 'csv' ? locateCsv(text) : locateJson(text), schema, { rows: format === 'csv' });
}
