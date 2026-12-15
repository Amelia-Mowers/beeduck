// BeeDuck Talk: a small dialogue language that can be edited while a game is
// in the middle of a conversation. Every line a player can be on carries a key,
// so the game holds its place by key and not by line number, and an edit above
// it moves nothing.
//
//     ~ gate
//     [k3f9x2] Guard: [#stern] Halt. [#wait=0.5] You have [b]{{player.gold}}[/b] gold.
//     [b7d0rt] - A friend.
//         [c2e1pz] Guard: Then pass, friend.
//         $> guard.trust += 1
//         => inside
//     [x4t8vb] - Leave. => END
//
// Words can have properties written around them, [wavy]so[/wavy], which the
// game is given with the words; the ones that are BBCode it can simply draw.
// A tag after the speaker belongs to the line; a tag further in belongs to
// that point in it. Either can have a value: [#mood=angry].
//
// Keys are written by the server and hidden by the editor; nobody types one.
// What is inside `{{ }}`, after `if` and after `$>` is the game's business:
// this file never reads it, only finds where it starts and ends.
//
// The same code runs in the browser (colouring, problems, hiding keys) and on
// the server (writing keys). The game has its own parser, held to the same
// cases in test/talk-cases.json.

import { Data, dataMisses, evaluate, gameNames, literal, type Value } from './talk-expr.ts';

const LETTERS = 'bcdfghjkmnpqrstvwxz';
const DIGITS = '23456789';
const ALPHABET = LETTERS + DIGITS;
export const KEY_LENGTH = 6;
/** A key wherever it appears: six characters with no vowels, so a key never spells a word. */
const KEY_ANYWHERE = /\[([bcdfghjkmnpqrstvwxz2-9]{6})\]/g;
const KEY_AT_START = /^\[([bcdfghjkmnpqrstvwxz2-9]{6})\] ?/;
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Tags in a line's words that stand alone, with nothing to close. */
const VOID_TAGS = ['br', 'lb', 'rb', 'hr', 'char'];

/** A key has a letter and a digit, which ordinary bracketed text ("[shhhhh]") does not. */
export function validKey(key: string): boolean {
  return key.length === KEY_LENGTH && [...key].every((c) => ALPHABET.includes(c)) && [...key].some((c) => LETTERS.includes(c)) && [...key].some((c) => DIGITS.includes(c));
}

/** A new key. `pick(n)` gives a whole number from 0 up to but not including n, at random. */
export function newKey(pick: (n: number) => number): string {
  for (;;) {
    let key = '';
    for (let i = 0; i < KEY_LENGTH; i++) key += ALPHABET[pick(ALPHABET.length)];
    if (validKey(key)) return key;
  }
}

export type SpanKind = 'key' | 'comment' | 'section' | 'speaker' | 'tag' | 'code' | 'keyword' | 'target' | 'markup';
/** A stretch of a line to colour, in offsets from the start of the text. */
export type Span = { from: number; to: number; kind: SpanKind };
export type Problem = { from: number; to: number; message: string };
/** `section` is a label line (~ name); `region` and `region_end` open and close a section (@name, @end name). */
export type LineKind = 'blank' | 'comment' | 'section' | 'region' | 'region_end' | 'line' | 'choice' | 'jump' | 'if' | 'elif' | 'else' | 'mutation' | 'var' | 'set' | 'data' | 'import' | 'random' | 'once';

/** One line of the file as written. Offsets count from the start of the text. */
export type TalkLine = {
  /** Counted from 0. */
  number: number;
  from: number;
  to: number;
  /** Columns of indentation, a tab counting as four. */
  indent: number;
  kind: LineKind;
  key: string | null;
  /** Where the key and the space after it are; empty (from = to, after the indentation) when there is none. */
  keyFrom: number;
  keyTo: number;
  /** Keys that are not at the start of a line, as after two lines are joined. They mean nothing and are removed. */
  strays: { from: number; to: number }[];
  spans: Span[];
  name?: string;
  speaker?: string;
  text?: string;
  tags?: string[];
  code?: string;
  /** On a var: the value it starts from. */
  value?: Value;
  /** On a set: =, +=, -=, *=, /= or %=. */
  op?: string;
  /** On a choice: the condition for it to be there at all. */
  show?: string;
  target?: string;
  returns?: boolean;
  all?: boolean;
  /** On a choice or a line: marked [once]. */
  once?: boolean;
  /** On a var: declared with temp, so it starts again with each conversation. */
  temp?: boolean;
  /** On a label or a section: marked [entry]. */
  entry?: boolean;
  /** The line began with %: it is one of a group of which one is picked. `code` is the condition for it to be among them. */
  random?: { weight: number; code: string | null };
};

export type Jump = { target: string; returns: boolean; all: boolean; key: string | null; line: number };
/** `code` is the condition for the choice to be allowed; `show` the condition for it to be offered at all. */
export type Choice = { key: string | null; text: string; tags: string[]; code: string | null; show: string | null; body: Node[]; line: number; once?: true };
export type Node =
  | { kind: 'line'; key: string | null; speaker: string; text: string; tags: string[]; choices: Choice[]; line: number; once?: true }
  /** Lines gone through once: the first time the conversation comes to them. */
  | { kind: 'once'; key: string | null; body: Node[]; line: number }
  | { kind: 'choices'; choices: Choice[]; line: number }
  | { kind: 'if'; branches: { code: string | null; body: Node[]; line: number }[]; line: number }
  | { kind: 'mutation'; code: string; line: number }
  | { kind: 'set'; name: string; op: string; code: string; line: number }
  /** A group of which one is picked each time, by weight, from those whose condition holds. */
  | { kind: 'random'; options: { weight: number; code: string | null; body: Node[]; line: number }[]; line: number }
  /** Where a section opens, with the properties its lines get, and where it closes. */
  | { kind: 'open'; name: string; tags: string[]; line: number; entry?: true }
  | { kind: 'close'; name: string; line: number }
  | ({ kind: 'jump' } & Jump);
/** `entry`: marked [entry], as a place the game starts conversations from. */
export type Section = { name: string; line: number; body: Node[]; entry?: true };
/** A variable a file declares: `var gold = 10`. Variables belong to the whole project. */
export type Var = { name: string; value: Value; line: number; temp?: true };
/** A data file a dialogue file names, to read from: `data items = "data/items.csv"`. Like a variable, the name is the whole project's. */
export type DataName = { name: string; path: string; line: number };
/** Another dialogue file this one imports: `import "market.bdtalk" as market`. */
export type Import = { name: string; path: string; line: number };
export type Talk = { sections: Section[]; vars: Var[]; data: DataName[]; imports: Import[]; problems: Problem[]; lines: TalkLine[]; text: string;
  /** The keys this file asks about with seen("..."): only these, and [once] choices, are kept track of. */
  watched: string[] };

/** Read one line. `from` is where it starts in the whole text. */
export function readLine(raw: string, number: number, from: number, problems: Problem[] = []): TalkLine {
  const line = readWhole(raw, number, from, problems);
  if (line.random && line.kind !== 'line' && line.kind !== 'jump' && line.kind !== 'random') problems.push({ from: line.keyTo, to: Math.max(line.to, line.keyTo + 1), message: 'After % comes a line, a jump, or nothing, with what it stands for indented under it' });
  return line;
}
function readWhole(raw: string, number: number, from: number, problems: Problem[]): TalkLine {
  const indentText = /^[ \t]*/.exec(raw)![0];
  let indent = 0;
  for (const c of indentText) indent += c === '\t' ? 4 : 1;
  const afterIndent = from + indentText.length;
  const rest = raw.slice(indentText.length);
  const keyed = KEY_AT_START.exec(rest);
  const key = keyed && validKey(keyed[1]) ? keyed[1] : null;
  const keyLength = key ? keyed![0].length : 0;
  let bodyFrom = afterIndent + keyLength;
  let body = rest.slice(keyLength).replace(/\s+$/, '');
  const line: TalkLine = { number, from, to: from + raw.length, indent, kind: 'blank', key, keyFrom: afterIndent, keyTo: bodyFrom, strays: [], spans: [] };
  if (key) line.spans.push({ from: afterIndent, to: bodyFrom, kind: 'key' });
  for (const found of rest.slice(keyLength).matchAll(KEY_ANYWHERE)) {
    if (!validKey(found[1])) continue;
    const at = bodyFrom + found.index;
    line.strays.push({ from: at, to: at + found[0].length + (raw[at - from + found[0].length] === ' ' ? 1 : 0) });
  }
  const span = (start: number, length: number, kind: SpanKind): void => { if (length > 0) line.spans.push({ from: bodyFrom + start, to: bodyFrom + start + length, kind }); };
  const problem = (message: string, start = 0, length = body.length): void => { problems.push({ from: bodyFrom + start, to: bodyFrom + start + Math.max(length, 1), message }); };
  /**
   * Read the words of a line or a choice: colour each value, property and tag, and say what is
   * wrong. A value is {{ }}. A property is written around words, [wavy]so[/wavy] or [color=red]...[/color],
   * and is handed to the game with them; the game draws the ones that are BBCode and decides what
   * the rest mean. A tag, [#wait=0.5], belongs to its point in the line. A backslash makes the next
   * character plain text.
   */
  const words = (text: string, start: number): void => {
    const open: string[] = [];
    const openedAt: number[] = [];
    for (let i = 0; i < text.length;) {
      const c = text[i];
      if (c === '\\') { span(start + i, 2, 'markup'); i += 2; continue; }
      if (c === '{' && text[i + 1] === '{') {
        const end = text.indexOf('}}', i + 2);
        if (end < 0) { problem('This {{ is never closed with }}', start + i, 2); return; }
        span(start + i, end + 2 - i, 'code');
        i = end + 2;
        continue;
      }
      if (c === '[') {
        const close = text.indexOf(']', i);
        const inner = close > 0 ? text.slice(i + 1, close) : '';
        const found = close > 0 && !inner.includes('[') ? /^(\/?)([A-Za-z_][A-Za-z0-9_]*)(?:[= ].*)?$/.exec(inner) : null;
        const length = close + 1 - i;
        if (found && !VOID_TAGS.includes(found[2])) {
          const name = found[2];
          if (found[1] !== '/') { open.push(name); openedAt.push(i); }
          else if (!open.includes(name)) problem(`[/${name}] closes nothing: there is no [${name}] before it`, start + i, length);
          else if (open[open.length - 1] !== name) {
            problem(`[/${name}] comes before [/${open[open.length - 1]}]: close [${open[open.length - 1]}] first`, start + i, length);
            openedAt.splice(open.indexOf(name), 1);
            open.splice(open.indexOf(name), 1);
          } else { open.pop(); openedAt.pop(); }
        }
        if (found || inner.startsWith('#')) {
          // A value inside the brackets keeps its own colour.
          const value = inner.indexOf('{{');
          if (value < 0) span(start + i, length, found ? 'markup' : 'tag');
          i = close + 1;
          continue;
        }
      }
      i++;
    }
    for (const [at, name] of open.entries()) problem(`[${name}] is never closed with [/${name}]. For a real square bracket, write \\[${name}]`, start + openedAt[at], name.length + 2);
  };

  // One of a group of which one is picked: %, %3 for three times the chance, and a condition for it to be among them.
  const chance = /^%(\d*)(?![^\s[])\s*(?:\[if(?:\s+([^\]]*))?\]\s*)?/.exec(body);
  if (chance) {
    span(0, 1 + chance[1].length, 'keyword');
    const at = chance[0].indexOf('[');
    if (at >= 0) span(at, chance[0].trimEnd().length - at, 'code');
    line.random = { weight: chance[1] === '' ? 1 : Number(chance[1]), code: at >= 0 ? (chance[2] ?? '').trim() : null };
    if (line.random.weight < 1) problem('The number after % is how many times the chance it has: 1 or more', 0, 1 + chance[1].length);
    if (line.random.code === '') problem('This [if] has no condition in it', at, chance[0].trimEnd().length - at);
    bodyFrom += chance[0].length;
    body = body.slice(chance[0].length);
    if (body === '') { line.kind = 'random'; return line; }
  }
  if (body === '') {
    // A line emptied of its text is still that line while it has its key: someone is rewriting it.
    if (key) Object.assign(line, { kind: 'line', speaker: '', tags: [], text: '' });
    return line;
  }
  let found: RegExpExecArray | null;
  if (body.startsWith('#')) {
    line.kind = 'comment';
    span(0, body.length, 'comment');
  } else if (body.startsWith('~')) {
    line.kind = 'section';
    // [entry] after the name: a place the game starts conversations from.
    const marked = /\s*\[entry\]$/.exec(body);
    if (marked) line.entry = true;
    line.name = body.slice(1, marked ? marked.index : undefined).trim();
    span(0, marked ? marked.index : body.length, 'section');
    if (marked) span(body.length - 7, 7, 'keyword');
    if (!NAME.test(line.name)) problem(line.name === '' ? 'A label needs a name after the ~' : 'A label name is letters, digits and _ only, and does not start with a digit');
    else if (line.name === 'END') problem('END is how a conversation ends, so a label cannot have that name');
  } else if ((found = /^@end(?:\s+(.*))?$/.exec(body))) {
    // The end of a section: closed by name, so a missing or misspelt one is found.
    line.kind = 'region_end';
    line.name = (found[1] ?? '').trim();
    span(0, body.length, 'section');
    if (!NAME.test(line.name)) problem(line.name === '' ? 'Say which section ends here: @end and its name' : 'A section name is letters, digits and _ only, and does not start with a digit');
  } else if ((found = /^@([^\s[]*)\s*(.*)$/.exec(body))) {
    // A section: a stretch of the file with properties every line in it gets, written like a line's tags.
    line.kind = 'region';
    line.name = found[1];
    line.tags = [];
    span(0, 1 + found[1].length, 'section');
    let rest = found[2];
    let at = body.length - rest.length;
    let tagged: RegExpExecArray | null;
    while ((tagged = /^\[(#[^\]]*|entry)\]\s*/.exec(rest))) {
      if (tagged[1] === 'entry') line.entry = true;
      else for (const tag of tagged[1].split(',')) { const name = tag.trim().replace(/^#/, ''); if (name) line.tags.push(name); }
      span(at, tagged[0].trimEnd().length, tagged[1] === 'entry' ? 'keyword' : 'tag');
      at += tagged[0].length;
      rest = rest.slice(tagged[0].length);
    }
    if (!NAME.test(line.name)) problem(line.name === '' ? 'A section needs a name after the @' : 'A section name is letters, digits and _ only, and does not start with a digit');
    else if (line.name === 'END' || line.name === 'end') problem(`${line.name} is taken, so a section cannot have that name`);
    else if (rest !== '') problem('After a section\'s name come its properties and nothing else, as in: @cellar [#location=cellar, #dark]', at, rest.length);
  } else if ((found = /^=>(<?)\s*(.*)$/.exec(body))) {
    line.kind = 'jump';
    jump(found[2], found[1] === '<', 0, body.length - found[2].length, body.length - found[2].length);
  } else if ((found = /^(if|elif)(?:\s+(.*))?$/.exec(body))) {
    line.kind = found[1] as 'if' | 'elif';
    line.code = (found[2] ?? '').trim();
    span(0, found[1].length, 'keyword');
    span(body.length - line.code.length, line.code.length, 'code');
    if (line.code === '') problem(`This ${found[1]} has no condition after it`);
  } else if (body === 'once') {
    // The lines indented under it are gone through once, and passed over after that.
    line.kind = 'once';
    span(0, 4, 'keyword');
  } else if (body === 'else') {
    line.kind = 'else';
    span(0, 4, 'keyword');
  } else if ((found = /^\$>\s*(.*)$/.exec(body))) {
    line.kind = 'mutation';
    line.code = found[1];
    span(0, 2, 'keyword');
    span(body.length - found[1].length, found[1].length, 'code');
    if (line.code === '') problem('This $> has nothing after it to do');
  } else if ((found = /^(?:var|(temp))\s+([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)\s*(.*)$/.exec(body))) {
    // A variable of the project, and the plain value it starts from. A temp one goes back to it whenever a conversation starts.
    line.kind = 'var';
    if (found[1]) line.temp = true;
    found = Object.assign([found[0], found[2], found[3]], { index: 0, input: body }) as unknown as RegExpExecArray;
    line.name = found[1];
    line.code = found[2];
    span(0, line.temp ? 4 : 3, 'keyword');
    span(body.indexOf(found[1], 3), found[1].length, 'target');
    span(body.length - found[2].length, found[2].length, 'code');
    const value = literal(found[2]);
    if (found[1] === 'preview') problem('"preview" is taken: it is true in the editor\'s preview and false in the game');
    else if (value === null) problem('A variable starts from a plain value: a number, true, false or "text"', body.length - found[2].length, found[2].length);
    else line.value = value;
  } else if ((found = /^import\s+("(?:[^"\\]|\\.)*"?|\S+(?=\s+as\s))\s*(?:(as)\b\s*(.*))?$/.exec(body))) {
    // Another dialogue file of the project, under a name: its labels are then jumped to as name/label.
    line.kind = 'import';
    span(0, 6, 'keyword');
    span(body.indexOf(found[1], 6), found[1].length, 'code');
    const path = literal(found[1]);
    const name = (found[3] ?? '').trim();
    if (found[2]) span(body.indexOf(' as', 6 + found[1].length) + 1, 2, 'keyword');
    if (name !== '') span(body.length - name.length, name.length, 'target');
    if (typeof path !== 'string' || path === '') problem('An import names a dialogue file of the project, in quotes: import "market.bdtalk" as market', body.indexOf(found[1], 6), found[1].length);
    else if (!NAME.test(name)) problem(name === '' ? `Say what to call it: import "${path}" as market` : 'The name after "as" is letters, digits and _ only, and does not start with a digit');
    else if (name === 'END') problem('END is how a conversation ends, so a file cannot be imported under that name');
    else { line.code = path; line.name = name; }
  } else if ((found = /^data\s+([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)\s*(.*)$/.exec(body))) {
    // A name for one of the project's data files, which dialogue can then read and not change.
    line.kind = 'data';
    line.name = found[1];
    span(0, 4, 'keyword');
    span(body.indexOf(found[1], 4), found[1].length, 'target');
    span(body.length - found[2].length, found[2].length, 'code');
    const path = literal(found[2]);
    if (found[1] === 'preview') problem('"preview" is taken: it is true in the editor\'s preview and false in the game');
    else if (typeof path !== 'string' || path === '') problem('A data name is given a JSON or CSV file of the project, in quotes: data items = "data/items.csv"', body.length - found[2].length, found[2].length);
    else line.code = path;
  } else if ((found = /^set\s+([A-Za-z_][A-Za-z0-9_]*)\s*(=(?!=)|[-+*/%]=)\s*(.*)$/.exec(body))) {
    // A change to a variable. Unlike $>, it can be undone, and the preview can do it too.
    line.kind = 'set';
    line.name = found[1];
    line.op = found[2];
    line.code = found[3];
    span(0, 3, 'keyword');
    span(body.indexOf(found[1], 3), found[1].length, 'target');
    span(body.length - found[3].length, found[3].length, 'code');
    if (line.code === '') problem('This set has no value after it');
  } else if (body === '-' || body.startsWith('- ')) {
    line.kind = 'choice';
    span(0, 1, 'keyword');
    let text = body.slice(1);
    // The line ends with a jump, conditions, or both, in either order.
    // [if ...] says when a choice may be taken; [show_if ...] says when it is there at all.
    for (;;) {
      if ((found = /\s*\[once\]\s*$/.exec(text))) {
        // [once]: offered until it has been taken.
        line.once = true;
        span(1 + found.index + found[0].indexOf('['), 6, 'keyword');
      } else if ((found = /\s*\[(if|show_if)(?:\s+([^\]]*))?\]\s*$/.exec(text))) {
        const code = (found[2] ?? '').trim();
        if (found[1] === 'if') line.code = code; else line.show = code;
        span(1 + found.index + found[0].indexOf('['), found[0].trimEnd().length - found[0].indexOf('['), 'code');
        if (code === '') problem(`This [${found[1]}] has no condition in it`, 1 + found.index);
      } else if (line.target === undefined && (found = /\s=>(<?)\s*(\S*)\s*$/.exec(text))) {
        const written = found[0].trimEnd().length;
        jump(found[2], found[1] === '<', 1 + found.index + 1, written - 1 - found[2].length, 1 + found.index + written - found[2].length);
      } else break;
      text = text.slice(0, found.index);
    }
    words(text, 1);
    // Tags before the text are the choice's own: [#evil] Kill him.
    line.tags = [];
    text = text.trimStart();
    while ((found = /^\[#([^\]]*)\]\s*/.exec(text))) {
      for (const tag of found[1].split(',')) { const name = tag.trim().replace(/^#/, ''); if (name) line.tags.push(name); }
      text = text.slice(found[0].length);
    }
    line.text = text.trim();
    if (line.text === '') problem('A choice needs some text for the player to pick');
  } else {
    line.kind = 'line';
    // A backslash first lets a line begin with what would otherwise be read as something else:
    // \if only... And nothing after it is a speaker: \Remember: the gate closes at dusk.
    const plain = body.startsWith('\\');
    // Unless what follows the backslash is one of the things a backslash makes plain anywhere: \[b] is those three characters.
    let text = plain && !'[]{}\\'.includes(body[1] ?? ' ') ? body.slice(1) : body;
    let at = body.length - text.length;
    line.speaker = '';
    // A speaker can be a value, or have one in it: {{player.name}}: Hello.
    if (!plain && (found = /^((?:[^:[\]{}]|\{\{[^}]*\}\}){1,60}):(?:\s+|$)/.exec(text))) {
      line.speaker = found[1].trim();
      span(at, found[1].length + 1, 'speaker');
      at += found[0].length;
      text = text.slice(found[0].length);
    }
    line.tags = [];
    while ((found = /^\[#([^\]]*)\]\s*/.exec(text))) {
      for (const tag of found[1].split(',')) { const name = tag.trim().replace(/^#/, ''); if (name) line.tags.push(name); }
      span(at, found[0].trimEnd().length, 'tag');
      at += found[0].length;
      text = text.slice(found[0].length);
    }
    // [once] at the end: said the first time the conversation comes to it, and passed over after that.
    const marked = /\s*\[once\]$/.exec(text);
    if (marked) { line.once = true; span(at + marked.index + marked[0].indexOf('['), 6, 'keyword'); text = text.slice(0, marked.index); }
    line.text = text;
    words(text, at);
  }
  return line;

  function jump(target: string, returns: boolean, arrowAt: number, arrowLength: number, targetAt: number): void {
    span(arrowAt, arrowLength > 0 ? Math.min(arrowLength, returns ? 3 : 2) : 0, 'keyword');
    span(targetAt, target.length, 'target');
    line.returns = returns;
    line.all = target === 'END!';
    line.target = line.all ? 'END' : target;
    if (target === '') problem('This jump does not say where to', arrowAt, 3);
    else if (line.target !== 'END' && !TARGET.test(target)) problem('A jump goes to a label or a section by its name: letters, digits and _. Into an imported file it is name/label', targetAt, target.length);
    else if (returns && line.target === 'END') problem('=>< comes back afterwards, so it cannot go to END', arrowAt, 3);
  }
}

/** Read a whole file: its sections as a tree, each line as written, and what is wrong with it. */
/** What a jump can name: a label or section of this file, or one of an imported file as name/label. */
const TARGET = /^[A-Za-z_][A-Za-z0-9_]*(?:\/[A-Za-z_][A-Za-z0-9_]*)?$/;

/** Every seen("key") written in a file, with where the key is. */
function seenIn(lines: TalkLine[], text: string): { key: string; from: number; to: number }[] {
  const found: { key: string; from: number; to: number }[] = [];
  for (const line of lines) {
    if (line.kind === 'comment' || line.kind === 'blank') continue;
    for (const call of text.slice(line.from, line.to).matchAll(/\bseen\(\s*"([^"]*)"\s*\)/g)) {
      const from = line.from + call.index + call[0].indexOf('"') + 1;
      found.push({ key: call[1], from, to: from + call[1].length });
    }
  }
  return found;
}

/** The labels and sections of a file marked [entry]: where the game starts its conversations. */
export function entriesOf(talk: Talk): string[] {
  return talk.sections.flatMap((section) => [...(section.entry ? [section.name] : []), ...section.body.flatMap((node) => node.kind === 'open' && node.entry ? [node.name] : [])]);
}

/** The names a file's labels and sections can be jumped to by. */
export function labelsOf(talk: Talk): Set<string> {
  const names = new Set<string>();
  for (const section of talk.sections) {
    if (section.name !== '') names.add(section.name);
    for (const node of section.body) if (node.kind === 'open') names.add(node.name);
  }
  return names;
}

/**
 * What is wrong with a file's imports, which takes reading the files they name:
 * `load` gives another dialogue file of the project, parsed, or null if there is none.
 */
export function importProblems(talk: Talk, path: string, load: (path: string) => Talk | null): Problem[] {
  const problems: Problem[] = [];
  const found = new Map<string, Talk | null>();
  for (const entry of talk.imports) {
    const line = talk.lines[entry.line];
    const span = line.spans.find((candidate) => candidate.kind === 'code') ?? { from: line.keyTo, to: line.to };
    const other = entry.path === path ? null : load(entry.path);
    found.set(entry.name, other);
    if (entry.path === path) problems.push({ from: span.from, to: span.to, message: 'A file does not import itself: its own labels are jumped to by name alone.' });
    else if (!other) problems.push({ from: span.from, to: span.to, message: `There is no dialogue file at ${entry.path} in this project. An import gives the file's whole path.` });
  }
  for (const line of talk.lines) {
    if (line.target === undefined || !line.target.includes('/')) continue;
    const [file, label] = line.target.split('/');
    const other = found.get(file);
    if (!other || labelsOf(other).has(label)) continue;
    const span = line.spans.findLast((candidate) => candidate.kind === 'target')!;
    problems.push({ from: span.from, to: span.to, message: `${talk.imports.find((entry) => entry.name === file)!.path} has no label or section named ${label}` });
  }
  // seen("key") asks about a line of this file or of a file it imports.
  const near = new Set([talk, ...found.values()].flatMap((file) => file ? keysIn(file.text) : []));
  for (const asked of seenIn(talk.lines, talk.text)) {
    if (!near.has(asked.key)) problems.push({ from: asked.from, to: Math.max(asked.to, asked.from + 1), message: `No line of this file, or of a file it imports, has the key ${asked.key}.` });
  }
  return problems;
}

export function parse(text: string): Talk {
  const problems: Problem[] = [];
  const lines: TalkLine[] = [];
  let from = 0;
  for (const [number, raw] of text.split('\n').entries()) {
    lines.push(readLine(raw.endsWith('\r') ? raw.slice(0, -1) : raw, number, from, problems));
    from += raw.length + 1;
  }

  const sections: Section[] = [];
  // Lines before the first section are the start of the conversation: a section with no name.
  let section: Section | null = null;
  /** The blocks the current line is inside, outermost first, each with the indentation of its lines. */
  let open: { indent: number; body: Node[] }[] = [];
  /** A choice or condition just read, whose indented lines (if any) come next. */
  let awaiting: Node[] | null = null;
  /** Jumps written at the end of a choice's line, added to the choice once its indented lines are read. */
  const inlineJumps: [Choice, Jump][] = [];
  const at = (line: TalkLine, message: string): void => { problems.push({ from: line.keyTo, to: Math.max(line.to, line.keyTo + 1), message }); };

  const vars: Var[] = [];
  const data: DataName[] = [];
  const imports: Import[] = [];
  /** Every section opened, and the ones not closed yet, outermost first. */
  const regions: { name: string; line: number }[] = [];
  const unclosed: string[] = [];
  /** Whether an empty line came just before this one: it ends a group of % lines. */
  let gap = false;
  for (const line of lines) {
    if (line.kind === 'blank') gap = true;
    if (line.kind === 'blank' || line.kind === 'comment') continue;
    const afterGap = gap;
    gap = false;
    if (line.kind === 'var') {
      // Wherever it is written, a variable is declared for the whole project: it is not a step of the conversation.
      if (vars.some((other) => other.name === line.name)) at(line, `There is already a variable named ${line.name}`);
      else if (data.some((other) => other.name === line.name)) at(line, `${line.name} already names a data file`);
      else if (line.value !== undefined) vars.push({ name: line.name!, value: line.value, line: line.number, ...(line.temp ? { temp: true } : {}) });
      continue;
    }
    if (line.kind === 'import') {
      // Not a step of the conversation either: it says which other files this one may jump into and whose variables it reads.
      if (line.name === undefined || line.code === undefined) continue;
      if (imports.some((other) => other.name === line.name)) at(line, `Something is already imported as ${line.name}`);
      else if (imports.some((other) => other.path === line.code)) at(line, `${line.code} is already imported, as ${imports.find((other) => other.path === line.code)!.name}`);
      else imports.push({ name: line.name, path: line.code, line: line.number });
      continue;
    }
    if (line.kind === 'data') {
      // Like a variable, declared for the whole project wherever it is written.
      if (data.some((other) => other.name === line.name)) at(line, `${line.name} already names a data file`);
      else if (vars.some((other) => other.name === line.name)) at(line, `There is already a variable named ${line.name}`);
      else if (line.code !== undefined) data.push({ name: line.name!, path: line.code, line: line.number });
      continue;
    }
    if (line.kind === 'section') {
      if (line.indent > 0) at(line, 'A label starts at the left edge, with no indentation');
      section = { name: line.name ?? '', line: line.number, body: [], ...(line.entry ? { entry: true } : {}) };
      sections.push(section);
      open = [{ indent: 0, body: section.body }];
      awaiting = null;
      continue;
    }
    if (!section) {
      section = { name: '', line: line.number, body: [] };
      sections.push(section);
      open = [{ indent: line.indent, body: section.body }];
    }
    if (line.kind === 'region' || line.kind === 'region_end') {
      // Sections are marked at the left edge, like labels, so one never cuts a choice or a condition in two.
      const name = line.name ?? '';
      if (line.indent > 0) { at(line, 'A section opens and closes at the left edge, with no indentation'); continue; }
      if (!NAME.test(name) || name === 'END' || name === 'end') continue;
      open = [open[0]];
      awaiting = null;
      if (line.kind === 'region') {
        if (regions.some((other) => other.name === name)) { at(line, `There is already a section named ${name}`); continue; }
        regions.push({ name, line: line.number });
        unclosed.push(name);
        section.body.push({ kind: 'open', name, tags: line.tags ?? [], line: line.number, ...(line.entry ? { entry: true } : {}) });
      } else if (!unclosed.includes(name)) at(line, `@end ${name} closes nothing: there is no @${name} open above it`);
      else {
        const inner = unclosed[unclosed.length - 1];
        if (inner !== name) at(line, `@end ${name} comes before @end ${inner}: close ${inner} first`);
        unclosed.splice(unclosed.lastIndexOf(name), 1);
        section.body.push({ kind: 'close', name, line: line.number });
      }
      continue;
    }
    let top = open[open.length - 1];
    if (line.indent > top.indent) {
      if (awaiting) open.push(top = { indent: line.indent, body: awaiting });
      else at(line, 'This line is indented, but the line above it is not a choice or a condition, so nothing can go under it');
    } else {
      while (open.length > 1 && line.indent < top.indent) top = (open.pop(), open[open.length - 1]);
      if (line.indent !== top.indent) at(line, 'This line does not line up with any line above it');
    }
    awaiting = null;
    let body = top.body;
    const last = body[body.length - 1];
    if (line.random) {
      // % lines one after another are one group; an empty line starts another.
      const group = last?.kind === 'random' && !afterGap ? last : { kind: 'random' as const, options: [], line: line.number };
      if (group !== last) body.push(group);
      const option = { weight: Math.max(line.random.weight, 1), code: line.random.code, body: [] as Node[], line: line.number };
      group.options.push(option);
      if (line.kind === 'random') { awaiting = option.body; continue; }
      if (line.kind !== 'line' && line.kind !== 'jump') continue;
      body = option.body;
    }
    switch (line.kind) {
      case 'line':
        body.push({ kind: 'line', key: line.key, speaker: line.speaker ?? '', text: line.text ?? '', tags: line.tags ?? [], choices: [], line: line.number, ...(line.once ? { once: true } : {}) });
        break;
      case 'choice': {
        const choice: Choice = { key: line.key, text: line.text ?? '', tags: line.tags ?? [], code: line.code ?? null, show: line.show ?? null, body: [], line: line.number, ...(line.once ? { once: true } : {}) };
        // Choices belong to the line before them. With no line there, they stand on their own.
        if (last?.kind === 'line' || last?.kind === 'choices') last.choices.push(choice);
        else body.push({ kind: 'choices', choices: [choice], line: line.number });
        awaiting = choice.body;
        // A jump written on the choice's own line happens after anything indented under it.
        if (line.target !== undefined) inlineJumps.push([choice, { target: line.target, returns: Boolean(line.returns), all: Boolean(line.all), key: line.returns ? line.key : null, line: line.number }]);
        break;
      }
      case 'jump':
        body.push({ kind: 'jump', target: line.target ?? '', returns: Boolean(line.returns), all: Boolean(line.all), key: line.returns ? line.key : null, line: line.number });
        break;
      case 'mutation':
        body.push({ kind: 'mutation', code: line.code ?? '', line: line.number });
        break;
      case 'set':
        body.push({ kind: 'set', name: line.name ?? '', op: line.op ?? '=', code: line.code ?? '', line: line.number });
        break;
      case 'once': {
        const block = { kind: 'once' as const, key: line.key, body: [] as Node[], line: line.number };
        body.push(block);
        awaiting = block.body;
        break;
      }
      case 'if': {
        const branch = { code: line.code ?? '', body: [] as Node[], line: line.number };
        body.push({ kind: 'if', branches: [branch], line: line.number });
        awaiting = branch.body;
        break;
      }
      case 'elif': case 'else': {
        if (last?.kind !== 'if' || last.branches[last.branches.length - 1].code === null) {
          at(line, `This ${line.kind} has no if before it at the same indentation`);
          break;
        }
        const branch = { code: line.kind === 'else' ? null : line.code ?? '', body: [] as Node[], line: line.number };
        last.branches.push(branch);
        awaiting = branch.body;
        break;
      }
    }
  }
  for (const [choice, jump] of inlineJumps) choice.body.push({ kind: 'jump', ...jump });

  for (const name of unclosed) at(lines[regions.find((found) => found.name === name)!.line], `@${name} is never closed: write @end ${name} where the section ends`);
  const names = new Set<string>();
  for (const found of sections) {
    if (found.name !== '' && names.has(found.name)) at(lines[found.line], `There is already a label named ${found.name}`);
    names.add(found.name);
  }
  // Labels and sections are jumped to by name, so they share their names.
  for (const found of regions) {
    if (names.has(found.name)) at(lines[found.line], `There is already a label named ${found.name}, and a jump could not tell the two apart`);
    names.add(found.name);
  }
  for (const line of lines) {
    if (line.target === undefined || line.target === '' || line.target === 'END' || !TARGET.test(line.target) || names.has(line.target)) continue;
    const span = line.spans.findLast((candidate) => candidate.kind === 'target')!;
    // Into another file: the file must be imported here. Whether it has the label takes reading it (importProblems).
    if (line.target.includes('/')) {
      const file = line.target.slice(0, line.target.indexOf('/'));
      if (!imports.some((found) => found.name === file)) problems.push({ from: span.from, to: span.to, message: `Nothing is imported as ${file}. At the top of the file: import "${file}.bdtalk" as ${file}` });
      continue;
    }
    problems.push({ from: span.from, to: span.to, message: `There is no label or section named ${line.target} in this file` });
  }
  problems.sort((a, b) => a.from - b.from);
  const watched = [...new Set(seenIn(lines, text).map((found) => found.key))];
  return { sections, vars, data, imports, problems, lines, text, watched };
}

/** Whether a line of this kind is something a conversation can be stopped on or come back to, and so carries a key. */
export function wantsKey(line: TalkLine): boolean {
  return line.kind === 'line' || line.kind === 'choice' || line.kind === 'once' || (line.kind === 'jump' && line.returns === true);
}

export type Edit = { from: number; to: number; insert: string };

/**
 * The changes that make every key in a file right: a key on each line that
 * needs one, none anywhere else, and none that `taken` says is in use
 * already. A key that stays is reported to `taken` as in use, so the second
 * of two lines with one key is the one that gets a new key. Edits come back
 * in order and do not overlap.
 */
export function keyEdits(text: string, taken: Set<string>, make: () => string, mayKeep: (key: string) => boolean = () => true): Edit[] {
  const edits: Edit[] = [];
  const fresh = (): string => {
    for (;;) { const key = make(); if (!taken.has(key)) { taken.add(key); return key; } }
  };
  let from = 0;
  for (const [number, raw] of text.split('\n').entries()) {
    const line = readLine(raw.endsWith('\r') ? raw.slice(0, -1) : raw, number, from);
    from += raw.length + 1;
    const usable = (key: string | null): key is string => key !== null && !taken.has(key) && mayKeep(key);
    const strays = line.strays;
    if (line.key && !wantsKey(line)) {
      edits.push({ from: line.keyFrom, to: line.keyTo, insert: '' });
    } else {
      if (line.key && usable(line.key)) taken.add(line.key);
      else if (line.key) edits.push({ from: line.keyFrom, to: line.keyTo, insert: `[${fresh()}] ` });
      else if (wantsKey(line)) {
        const first = strays.length > 0 ? text.slice(strays[0].from + 1, strays[0].from + 1 + KEY_LENGTH) : null;
        // Typing in front of a key, or joining two lines, leaves a key in the middle: the line keeps it.
        const kept = usable(first) ? first : null;
        if (kept) taken.add(kept);
        edits.push({ from: line.keyFrom, to: line.keyFrom, insert: `[${kept ?? fresh()}] ` });
      }
    }
    for (const stray of strays) edits.push({ from: stray.from, to: stray.to, insert: '' });
  }
  return edits;
}

/** Every key in a file that sits where a key belongs. */
export function keysIn(text: string): string[] {
  const keys: string[] = [];
  let from = 0;
  for (const [number, raw] of text.split('\n').entries()) {
    const line = readLine(raw, number, from);
    from += raw.length + 1;
    if (line.key) keys.push(line.key);
  }
  return keys;
}

export function applyEdits(text: string, edits: Edit[]): string {
  let out = '';
  let at = 0;
  for (const edit of edits) { out += text.slice(at, edit.from) + edit.insert; at = edit.to; }
  return out + text.slice(at);
}

/**
 * Text with every key taken out, for what is copied out of the editor and
 * what is pasted into it: a pasted line is a new line and gets a key of its
 * own, or a player who was on the original would be carried to the copy.
 */
export function withoutKeys(text: string): string {
  return text.split('\n').map((raw) => raw.replace(/^([ \t]*)\[([bcdfghjkmnpqrstvwxz2-9]{6})\] ?/, (whole, indent: string, key: string) => (validKey(key) ? indent : whole))
    .replace(KEY_ANYWHERE, (whole, key: string) => (validKey(key) ? '' : whole))).join('\n');
}

/** The expression inside a piece of code as it is written in a line: {{ this }}, [if this], [show_if this]. */
export const expressionIn = (code: string): string => code.replace(/^\{\{|\}\}$/g, '').replace(/^\[(?:show_if|if)\b|\]$/g, '');

/** A data file named by the project's dialogue: the file, the dialogue file that names it, and what it holds (null, with why, if it cannot be read). */
export type NamedData = { path: string; from: string; value: Data | null; why?: string };

/**
 * What is wrong with how a file uses variables and data, which takes knowing the whole project's:
 * `declared` is every variable of the project with the file that declares it, `named` every data name.
 */
export function variableProblems(talk: Talk, path: string, declared: ReadonlyMap<string, { value: Value; path: string }>, named: ReadonlyMap<string, NamedData> = new Map()): Problem[] {
  const problems: Problem[] = [];
  // A file reads and changes what it declares and what the files it imports declare. Names are still one per project.
  const near = new Set([path, ...talk.imports.map((entry) => entry.path)]);
  const far = new Map<string, string>();
  for (const [name, found] of declared) if (!near.has(found.path)) far.set(name, found.path);
  for (const [name, found] of named) if (!near.has(found.from)) far.set(name, found.from);
  const unreachable = (name: string): string => `${name} is declared in ${far.get(name)}, which this file does not import. At the top of the file: import "${far.get(name)}" as ${(far.get(name)!.split('/').pop() ?? '').replace(/\.[^.]*$/, '').replace(/[^A-Za-z0-9_]/g, '_') || 'other'}`;
  const starts = new Map<string, Value | Data>([...declared].map(([name, found]) => [name, found.value]));
  // Data that could not be read is still a name the project knows: only what is asked of it cannot be checked.
  const unread = new Set<string>();
  for (const [name, found] of named) { if (found.value) starts.set(name, found.value); else unread.add(name); }
  const at = (line: TalkLine, message: string): void => { problems.push({ from: line.keyTo, to: Math.max(line.to, line.keyTo + 1), message }); };
  for (const line of talk.lines) {
    const name = line.name ?? '';
    if (line.kind === 'var' && declared.has(name) && declared.get(name)!.path !== path) at(line, `${name} is already declared in ${declared.get(name)!.path}. A variable belongs to the whole project, so it is declared once.`);
    else if (line.kind === 'var' && named.has(name)) at(line, `${name} already names a data file, in ${named.get(name)!.from}`);
    else if (line.kind === 'data' && line.code !== undefined) {
      const found = named.get(name);
      if (declared.has(name)) at(line, `There is already a variable named ${name}, in ${declared.get(name)!.path}`);
      else if (found && found.from !== path) at(line, `${name} already names a data file, in ${found.from}. A name belongs to the whole project, so it is given once.`);
      else if (found && !found.value) at(line, found.why ?? `${line.code} could not be read`);
    } else if (line.kind === 'set') {
      if (far.has(name)) at(line, `${unreachable(name)}.`);
      else if (named.has(name)) at(line, `${name} is the project's data, which dialogue reads and does not change. Edit ${named.get(name)!.path} to change it.`);
      else if (!declared.has(name)) at(line, `There is no variable named ${name}. Declare it with: var ${name} = 0`);
      const games = gameNames(line.code ?? '', starts).filter((game) => !unread.has(game));
      const read = evaluate(line.code ?? '', starts);
      if (games.length > 0) at(line, `A set line works with variables and data only, and "${games[0]}" is neither. To change the game, use $>.`);
      else if (!read.ok && /not expected|missing|never closed|cannot read|needs an "else"/.test(read.why)) at(line, read.why);
    } else if (line.kind === 'mutation') {
      const set = /^([A-Za-z_][A-Za-z0-9_]*)\b[^=]*?(?:=(?!=)|[-+*/%]=)/.exec(line.code ?? '');
      const whole = /^([A-Za-z_][A-Za-z0-9_]*)\s*(?:=(?!=)|[-+*/%]=)/.exec(line.code ?? '');
      if (whole && declared.has(whole[1])) at(line, `${whole[1]} is a variable: change it with "set ${line.code}", so the change can be undone.`);
      else if (set && named.has(set[1])) at(line, `${set[1]} is the project's data, which dialogue reads and does not change. Edit ${named.get(set[1])!.path} to change it.`);
    }
    // Anything asked of the data that is not in it: a row or a column that does not exist.
    if (line.kind === 'var' || line.kind === 'data' || line.kind === 'import') continue;
    for (const span of line.spans) {
      if (span.kind !== 'code') continue;
      const used = new Set(gameNames(expressionIn(talk.text.slice(span.from, span.to)), new Map<string, Value | Data>([...starts].filter(([name]) => !far.has(name)))));
      for (const name of far.keys()) if (used.has(name) && !(line.kind === 'set' && name === line.name)) problems.push({ from: span.from, to: span.to, message: `${unreachable(name)}.` });
      for (const miss of dataMisses(expressionIn(talk.text.slice(span.from, span.to)), starts)) problems.push({ from: span.from, to: span.to, message: `${miss}.` });
    }
  }
  return problems;
}
