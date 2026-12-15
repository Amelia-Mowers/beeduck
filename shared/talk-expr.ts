// The part of a dialogue's expressions that needs no game: the project's
// variables, plain values and the operators between them. The editor's
// preview runs on this, and `set` lines are held to it, so what a writer does
// with variables behaves the same in the browser and in the game. The game
// itself uses Godot's Expression; test/talk-expr-cases.json holds the two to
// the same answers.
//
// Anything else in an expression (`player.gold`, `gate.open()`) is the
// game's. Here it is "unknown", and an answer is unknown only when it truly
// depends on one: `preview or player.has_key()` is true, `gold > 5 and
// player.has_key()` is false while gold is 3.

/** A whole number and a number with a fraction are different things in GDScript: 7 / 2 is 3, 7.0 / 2 is 3.5. */
export type Num = { n: number; int: boolean };
export type Value = boolean | string | Num;
export type Result = { ok: true; value: Value } | { ok: false; why: string };
/**
 * A data file of the project, or a table or list inside one, as dialogue reads it: `data items = "data/items.csv"`
 * and then `items.sword.damage`. Read-only, and the same in the browser as in the game.
 */
export class Data {
  readonly raw: unknown;
  /** How the expression got here, for saying what is missing: items.sword */
  readonly path: string;
  constructor(raw: unknown, path: string) {
    this.raw = raw;
    this.path = path;
  }
}
export type Vars = ReadonlyMap<string, Value | Data>;

/** A CSV cell as the game types it: a whole number, a number, true or false, or the text as written. */
export function cellValue(cell: string): unknown {
  const trimmed = cell.trim();
  if (/^[-+]?\d+$/.test(trimmed) || /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/.test(trimmed)) return Number(trimmed);
  if (trimmed === 'true' || trimmed === 'false') return trimmed === 'true';
  return cell;
}
/**
 * A data file as dialogue reads it. JSON is itself. CSV is its rows by their first cell, each row its cells by
 * the header's names. `cells` is the CSV already split into rows of cells. Null if the text does not read.
 */
export function readData(name: string, format: 'json' | 'csv', text: string, cells?: string[][]): Data | null {
  if (format === 'json') {
    try { return new Data(JSON.parse(text), name); } catch { return null; }
  }
  const table: Record<string, Record<string, unknown>> = {};
  const [header, ...rows] = cells ?? [];
  if (!header) return new Data(table, name);
  for (const row of rows) {
    if (row.length === 1 && row[0] === '') continue;
    table[row[0]] = Object.fromEntries(header.map((column, i) => [column.trim(), cellValue(row[i] ?? '')]));
  }
  return new Data(table, name);
}

export const int = (n: number): Num => ({ n, int: true });
export const float = (n: number): Num => ({ n, int: false });
const isNum = (value: Value): value is Num => typeof value === 'object';
export const truthy = (value: Value): boolean => (isNum(value) ? value.n !== 0 : typeof value === 'string' ? value !== '' : value);
/** A value as Godot's str() writes it, which is how {{ }} puts it into a line. */
export function toText(value: Value): string {
  if (!isNum(value)) return String(value);
  const text = String(value.n);
  return value.int || !Number.isFinite(value.n) || /[.e]/.test(text) ? text : `${text}.0`;
}
export const kindOf = (value: Value): 'number' | 'text' | 'true or false' => (isNum(value) ? 'number' : typeof value === 'string' ? 'text' : 'true or false');
export const same = (a: Value, b: Value): boolean => (isNum(a) && isNum(b) ? a.n === b.n : a === b);

/** A plain value as written after `var name =`: a number, true, false or "text". Null if it is anything else. */
export function literal(text: string): Value | null {
  const code = text.trim();
  if (code === 'true' || code === 'false') return code === 'true';
  if (/^-?\d+$/.test(code)) return int(Number(code));
  if (/^-?\d+\.\d+$/.test(code)) return float(Number(code));
  if (/^"(?:[^"\\]|\\.)*"$/.test(code)) { try { const value: unknown = JSON.parse(code); return typeof value === 'string' ? value : null; } catch { return null; } }
  return null;
}
/** The value as it would be written after `var name =`. */
export const asLiteral = (value: Value): string => (typeof value === 'string' ? JSON.stringify(value) : toText(value));

type Token = { kind: 'num' | 'str' | 'name' | 'op' | 'end'; text: string; value?: Value };
const WORDS = new Set(['and', 'or', 'not', 'if', 'else', 'in', 'true', 'false']);

function tokens(code: string): Token[] | string {
  const out: Token[] = [];
  for (let i = 0; i < code.length;) {
    const rest = code.slice(i);
    let found: RegExpExecArray | null;
    if ((found = /^\s+/.exec(rest))) { i += found[0].length; continue; }
    if ((found = /^\d+\.\d+(?:[eE][-+]?\d+)?|^\d+[eE][-+]?\d+/.exec(rest))) out.push({ kind: 'num', text: found[0], value: float(Number(found[0])) });
    else if ((found = /^\d+/.exec(rest))) out.push({ kind: 'num', text: found[0], value: int(Number(found[0])) });
    else if ((found = /^"((?:[^"\\]|\\.)*)"|^'((?:[^'\\]|\\.)*)'/.exec(rest))) {
      const inner = (found[1] ?? found[2]).replace(/\\(.)/g, (_, c: string) => (c === 'n' ? '\n' : c === 't' ? '\t' : c));
      out.push({ kind: 'str', text: found[0], value: inner });
    } else if ((found = /^[A-Za-z_][A-Za-z0-9_]*/.exec(rest))) out.push({ kind: WORDS.has(found[0]) ? 'op' : 'name', text: found[0] });
    else if ((found = /^(?:==|!=|<=|>=|&&|\|\||[-+*/%<>()[\].,!])/.exec(rest))) out.push({ kind: 'op', text: found[0] === '&&' ? 'and' : found[0] === '||' ? 'or' : found[0] === '!' ? 'not' : found[0] });
    else return `The preview cannot read "${rest[0]}" here`;
    i += found[0].length;
  }
  out.push({ kind: 'end', text: '' });
  return out;
}

/** What one part of an expression came to: a value, or the reason there is none. `game` says the reason is that it is the game's to know. */
type Part = { value: Value } | { why: string; game: boolean; table?: Data };
const known = (part: Part): part is { value: Value } => 'value' in part;
const fail = (why: string): Part => ({ why, game: false });

const FUNCTIONS: Record<string, (args: Value[]) => Value | Error> = {
  str: (args) => args.map(toText).join(''),
  int: ([a]) => (a === undefined ? new Error('int() needs a value') : isNum(a) ? int(Math.trunc(a.n)) : typeof a === 'boolean' ? int(a ? 1 : 0) : /^\s*-?\d+/.test(a) ? int(parseInt(a, 10)) : int(0)),
  float: ([a]) => (a === undefined ? new Error('float() needs a value') : isNum(a) ? float(a.n) : typeof a === 'boolean' ? float(a ? 1 : 0) : float(Number.parseFloat(a) || 0)),
  abs: ([a]) => (a !== undefined && isNum(a) ? { n: Math.abs(a.n), int: a.int } : new Error('abs() needs a number')),
  min: (args) => (args.length > 0 && args.every(isNum) ? args.reduce((a, b) => (b.n < a.n ? b : a)) : new Error('min() needs numbers')),
  max: (args) => (args.length > 0 && args.every(isNum) ? args.reduce((a, b) => (b.n > a.n ? b : a)) : new Error('max() needs numbers')),
};

/** One operation on two values, as GDScript does it: set and the operators share this. */
export function operate(op: string, a: Value, b: Value): Value | Error {
  if (op === '+' && typeof a === 'string' && typeof b === 'string') return a + b;
  if (isNum(a) && isNum(b)) {
    const whole = a.int && b.int;
    switch (op) {
      case '+': return { n: a.n + b.n, int: whole };
      case '-': return { n: a.n - b.n, int: whole };
      case '*': return { n: a.n * b.n, int: whole };
      case '/': return b.n === 0 && whole ? new Error('Division by zero') : { n: whole ? Math.trunc(a.n / b.n) : a.n / b.n, int: whole };
      case '%': return !whole ? new Error('% works on whole numbers') : b.n === 0 ? new Error('Division by zero') : int(a.n % b.n);
    }
  }
  return new Error(`${op} does not work between ${kindOf(a)} and ${kindOf(b)}`);
}

/**
 * The value of an expression, from the variables alone. `preview` is true here and false in the game.
 * Fails, with the reason, when the answer depends on something only the game knows.
 */
/** `seen` says whether the line with a key has been shown, for seen("key"): without it, that is the game's to know. */
export function evaluate(code: string, vars: Vars, misses?: string[], seen?: (key: string) => boolean): Result {
  const read = tokens(code);
  /** Something asked of the project's data that is not in it: said, and kept for the editor to mark. */
  const miss = (why: string): Part => { misses?.push(why); return fail(why); };
  /** One thing out of the data: a plain value, or the table or list it is. A number with no fraction is whole. */
  const out = (raw: unknown, path: string): Part | Data => {
    if (typeof raw === 'number') return { value: Number.isInteger(raw) ? int(raw) : float(raw) };
    if (typeof raw === 'string' || typeof raw === 'boolean') return { value: raw };
    if (raw === null || raw === undefined) return fail(`${path} is empty`);
    return new Data(raw, path);
  };
  const entry = (data: Data, key: Value): Part | Data => {
    const shown = isNum(key) ? toText(key) : JSON.stringify(key);
    if (Array.isArray(data.raw)) {
      if (!isNum(key) || !key.int) return fail(`${data.path} is a list, read by position: ${data.path}[0]`);
      const at = key.n < 0 ? data.raw.length + key.n : key.n;
      return at >= 0 && at < data.raw.length ? out(data.raw[at], `${data.path}[${shown}]`) : miss(`${data.path} has ${data.raw.length} in it, so there is no ${data.path}[${shown}]`);
    }
    if (typeof key !== 'string') return fail(`${data.path} is read by name, as in ${data.path}["name"]`);
    const record = data.raw as Record<string, unknown>;
    return Object.hasOwn(record, key) ? out(record[key], /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) ? `${data.path}.${key}` : `${data.path}[${shown}]`) : miss(`${data.path} has no ${shown}`);
  };
  const has = (data: Data, key: Value): boolean => (Array.isArray(data.raw) ? data.raw.some((item) => { const found = out(item, ''); return !(found instanceof Data) && known(found) && same(found.value, key); }) : typeof key === 'string' && Object.hasOwn(data.raw as object, key));
  const whole = (data: Data): Part => ({ why: `${data.path} is a whole ${Array.isArray(data.raw) ? 'list' : 'table'} here: name one value in it, as in ${data.path}${Array.isArray(data.raw) ? '[0]' : '.name'}`, game: false, table: data });
  if (typeof read === 'string') return { ok: false, why: read };
  let at = 0;
  const peek = (): Token => read[at];
  const take = (text: string): boolean => (peek().kind === 'op' && peek().text === text ? (at++, true) : false);

  const ternary = (): Part => {
    const then = or();
    if (!take('if')) return then;
    const condition = or();
    if (!take('else')) return fail('This "if" inside a value needs an "else"');
    const otherwise = ternary();
    if (known(condition)) return truthy(condition.value) ? then : otherwise;
    return known(then) && known(otherwise) && same(then.value, otherwise.value) ? then : condition;
  };
  const or = (): Part => {
    let left = and();
    while (take('or')) {
      const right = and();
      // True as soon as either side is, whatever the other is.
      if ((known(left) && truthy(left.value)) || (known(right) && truthy(right.value))) left = { value: true };
      else left = !known(left) ? left : !known(right) ? right : { value: false };
    }
    return left;
  };
  const and = (): Part => {
    let left = not();
    while (take('and')) {
      const right = not();
      if ((known(left) && !truthy(left.value)) || (known(right) && !truthy(right.value))) left = { value: false };
      else left = !known(left) ? left : !known(right) ? right : { value: true };
    }
    return left;
  };
  const not = (): Part => {
    if (!take('not')) return comparison();
    const inner = not();
    return known(inner) ? { value: !truthy(inner.value) } : inner;
  };
  const comparison = (): Part => {
    let left = sum();
    for (;;) {
      const op = peek();
      if (op.kind !== 'op' || !['==', '!=', '<', '>', '<=', '>=', 'in'].includes(op.text)) return left;
      at++;
      const right = sum();
      if (!known(left)) continue;
      // Is it one of the names in a table of the project's data, or one of the things in a list?
      if (op.text === 'in' && 'table' in right && right.table) { left = { value: has(right.table, left.value) }; continue; }
      if (!known(right)) { left = right; continue; }
      const a = left.value, b = right.value;
      if (op.text === 'in') left = typeof a === 'string' && typeof b === 'string' ? { value: b.includes(a) } : fail('"in" works here between two pieces of text');
      else if (op.text === '==' || op.text === '!=') left = { value: same(a, b) === (op.text === '==') };
      else if (kindOf(a) !== kindOf(b) || typeof a === 'boolean') left = fail(`${op.text} does not work between ${kindOf(a)} and ${kindOf(b)}`);
      else {
        const [x, y] = isNum(a) && isNum(b) ? [a.n, b.n] : [a as string, b as string];
        left = { value: op.text === '<' ? x < y : op.text === '>' ? x > y : op.text === '<=' ? x <= y : x >= y };
      }
    }
  };
  const binary = (next: () => Part, ops: string[]) => (): Part => {
    let left = next();
    for (;;) {
      const op = peek();
      if (op.kind !== 'op' || !ops.includes(op.text)) return left;
      at++;
      const right = next();
      if (!known(left)) continue;
      if (!known(right)) { left = right; continue; }
      const value = operate(op.text, left.value, right.value);
      left = value instanceof Error ? fail(value.message) : { value };
    }
  };
  const unary = (): Part => {
    if (!take('-')) return postfix();
    const inner = unary();
    return !known(inner) ? inner : isNum(inner.value) ? { value: { n: -inner.value.n, int: inner.value.int } } : fail(`- does not work on ${kindOf(inner.value)}`);
  };
  const product = binary(unary, ['*', '/', '%']);
  const sum = binary(product, ['+', '-']);
  /** What is between brackets, read and thrown away: the game's business. */
  const skip = (open: string, close: string): boolean => {
    for (let depth = 1; depth > 0;) {
      const token = read[at++];
      if (token.kind === 'end') return false;
      if (token.kind === 'op' && token.text === open) depth++;
      if (token.kind === 'op' && token.text === close) depth--;
    }
    return true;
  };
  const postfix = (): Part => {
    const token = read[at];
    if (token.kind !== 'end') at++;
    let part: Part;
    if (token.kind === 'num' || token.kind === 'str') part = { value: token.value! };
    else if (token.kind === 'op' && (token.text === 'true' || token.text === 'false')) part = { value: token.text === 'true' };
    else if (token.kind === 'op' && token.text === '(') {
      part = ternary();
      if (!take(')')) return fail('A ( is never closed');
    } else if (token.kind === 'name') {
      const name = token.text;
      if (peek().kind === 'op' && peek().text === '(' && name === 'seen') {
        at++;
        const key = ternary();
        if (!take(')')) return fail('A ( is never closed');
        if (!known(key) || typeof key.value !== 'string') part = fail('seen() takes the key of a line, in quotes');
        else part = seen ? { value: seen(key.value) } : { why: 'What has been seen is the game\'s to know, so this cannot be told here', game: true };
      } else if (peek().kind === 'op' && peek().text === '(' && Object.hasOwn(FUNCTIONS, name)) {
        at++;
        const args: Part[] = [];
        if (!take(')')) {
          do args.push(ternary()); while (take(','));
          if (!take(')')) return fail('A ( is never closed');
        }
        const unknown = args.find((arg) => !known(arg));
        if (unknown) part = unknown;
        else {
          const value = FUNCTIONS[name](args.map((arg) => (arg as { value: Value }).value));
          part = value instanceof Error ? fail(value.message) : { value };
        }
      } else if (name === 'preview') part = { value: true };
      else if (vars.get(name) instanceof Data) return reach(vars.get(name) as Data);
      else if (vars.has(name)) part = { value: vars.get(name) as Value };
      else part = { why: `"${name}" is the game's to know, so the preview cannot tell`, game: true };
    } else return fail(token.kind === 'end' ? 'Something is missing at the end' : `"${token.text}" is not expected here`);
    // What follows a name with a dot, a call or an index is the game's, unless it was a plain value.
    for (;;) {
      const next = peek();
      if (next.kind !== 'op' || !['.', '(', '['].includes(next.text)) return part;
      at++;
      if (next.text === '.') { if (peek().kind !== 'name') return fail('A name is expected after the dot'); at++; } else if (!skip(next.text, next.text === '(' ? ')' : ']')) return fail(`A ${next.text} is never closed`);
      if (known(part)) part = { why: 'The preview knows plain values only: this reaches inside one', game: true };
    }
  };

  /** Into the project's data: .name, ["name"], [0], and .get(), .has() and .size() as a Dictionary or Array has them. */
  const reach = (from: Data): Part => {
    let here: Part | Data = from;
    for (;;) {
      const next = peek();
      if (next.kind !== 'op' || !['.', '['].includes(next.text)) return here instanceof Data ? whole(here) : here;
      at++;
      let key: Part;
      let method = '';
      const args: Part[] = [];
      if (next.text === '[') {
        key = ternary();
        if (!take(']')) return fail('A [ is never closed');
      } else {
        const named = read[at];
        if (named.kind !== 'name') return fail('A name is expected after the dot');
        at++;
        key = { value: named.text };
        if (take('(')) {
          method = named.text;
          if (!take(')')) {
            do args.push(ternary()); while (take(','));
            if (!take(')')) return fail('A ( is never closed');
          }
        }
      }
      if (!(here instanceof Data)) {
        // Past a plain value there is nothing to reach into, unless something failed on the way.
        if (known(here)) here = fail('A plain value has nothing inside it to read');
        continue;
      }
      if (method !== '') {
        const unknown = args.find((arg) => !known(arg));
        const given = args.map((arg) => (arg as { value: Value }).value);
        if (unknown && !(method === 'get' && args.length === 2 && known(args[0]))) here = unknown;
        else if (method === 'size' && args.length === 0) here = { value: int(Array.isArray(here.raw) ? here.raw.length : Object.keys(here.raw as object).length) };
        else if (method === 'has' && args.length === 1) here = { value: has(here, given[0]) };
        else if (method === 'get' && (args.length === 1 || args.length === 2) && !Array.isArray(here.raw)) {
          const found: boolean = typeof given[0] === 'string' && Object.hasOwn(here.raw as object, given[0]);
          here = found || args.length === 1 ? entry(here, given[0]) : args[1];
        } else here = fail(`The preview reads data with .get(), .has() and .size(): it does not know .${method}() with ${args.length} in the brackets`);
      } else here = known(key) ? entry(here, key.value) : key;
    }
  };

  const result = ternary();
  if (peek().kind !== 'end') return { ok: false, why: `"${peek().text}" is not expected here` };
  return known(result) ? { ok: true, value: result.value } : { ok: false, why: result.why };
}

/** What an expression asks of the project's data that is not in it: a row or a column that does not exist. */
export function dataMisses(code: string, vars: Vars): string[] {
  const misses: string[] = [];
  evaluate(code, vars, misses);
  return [...new Set(misses)];
}

/** The names an expression starts from that are not variables: what it asks of the game. */
export function gameNames(code: string, vars: Vars): string[] {
  const read = tokens(code);
  if (typeof read === 'string') return [];
  const names = new Set<string>();
  read.forEach((token, i) => {
    const after = read[i + 1], before = read[i - 1];
    if (token.kind !== 'name' || (before?.kind === 'op' && before.text === '.')) return;
    if (vars.has(token.text) || token.text === 'preview') return;
    if ((Object.hasOwn(FUNCTIONS, token.text) || token.text === 'seen') && after?.kind === 'op' && after.text === '(') return;
    names.add(token.text);
  });
  return [...names];
}
