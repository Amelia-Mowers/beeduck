// A conversation played without a game: the editor's preview. It walks the
// same tree the game walks and reads a line's words the same way, but knows
// only the project's variables. What a line asks of the game it cannot
// answer: a condition that depends on the game counts as false, a value is
// left as written, a $> line is skipped, and each is said, with its line.
import { type Data, evaluate, gameNames, kindOf, operate, same, toText, truthy, type Value } from './talk-expr.ts';
import type { Node, Talk } from './talk.ts';

export type Part = { text: string; properties: Record<string, string | true> };
export type Mark = { at: number; name: string; value: string | true };
export type Words = { plain: string; parts: Part[]; marks: Mark[] };
export type ShownChoice = Words & { key: string; tags: string[]; allowed: boolean };
/** `repeated`: the words were on screen already, and only the choices under them are new. */
export type Shown = Words & {
  key: string; speaker: string; tags: string[]; choices: ShownChoice[]; line: number; repeated: boolean;
  /** The label the line is under, and the sections it is in, outermost first. */
  label: string; sections: string[];
  /** The properties of those sections, the innermost winning, and then the line's own tags. */
  properties: Record<string, string | true>;
};
/** Something the preview could not do as the game would, or did not do at all. `skipped` is a $> line passed over. */
export type Said = { line: number; message: string; skipped?: boolean };

const VOID_TAGS = ['br', 'lb', 'rb', 'hr', 'char'];
const splitTag = (tag: string): [string, string | true] => {
  const equals = tag.indexOf('=');
  return equals < 0 ? [tag.trim(), true] : [tag.slice(0, equals).trim(), tag.slice(equals + 1).trim()];
};

/** A line's words, its values already filled in: the words alone, each run of them with its properties, and the tags in between. */
export function readText(source: string): Words {
  const marks: Mark[] = [];
  const parts: Part[] = [];
  const open: [string, string | true][] = [];
  let plain = '';
  let run = '';
  const endRun = (): void => { if (run !== '') parts.push({ text: run, properties: Object.fromEntries(open) }); run = ''; };
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    let word = c;
    if (c === '\\' && i + 1 < source.length && '[]{}\\n'.includes(source[i + 1])) {
      word = source[i + 1] === 'n' ? '\n' : source[i + 1];
      i++;
    } else if (c === '[') {
      const close = source.indexOf(']', i);
      const inner = close > 0 ? source.slice(i + 1, close) : '';
      const found = close > 0 && !inner.includes('[') ? /^(\/?)([A-Za-z_][A-Za-z0-9_]*)(?:[= ](.*))?$/.exec(inner) : null;
      if (inner.startsWith('#')) {
        for (const tag of inner.slice(1).split(',')) {
          const [name, value] = splitTag(tag.trim().replace(/^#/, ''));
          if (name !== '') marks.push({ at: plain.length, name, value });
        }
        i = close;
        if (plain.endsWith(' ') && source[i + 1] === ' ') i++;
        continue;
      }
      if (found) {
        const name = found[2];
        if (found[1] === '/') {
          const at = open.findLastIndex((tag) => tag[0] === name);
          if (at >= 0) { endRun(); open.splice(at, 1); }
          i = close;
          continue;
        }
        if (!VOID_TAGS.includes(name)) {
          endRun();
          open.push([name, found[3] ?? true]);
          i = close;
          continue;
        }
        i = close;
        if (name === 'hr' || name === 'char') continue;
        word = name === 'br' ? '\n' : name === 'lb' ? '[' : ']';
      }
    }
    run += word;
    plain += word;
  }
  endRun();
  return { plain, parts, marks };
}

type Step = { kind: Node['kind'] | 'choices'; line: number; next: number; section: string } & Record<string, any>;
/** `starts` is by file and name (see `place`); `imports` is, for each file, the files it imports by the names it gives them. */
type Program = { nodes: Step[]; keys: Map<string, number>; returns: Map<string, number>; starts: Map<string, number>; first: string; imports: Map<string, Map<string, string>>; scope: Map<string, Set<string>>; temps: string[] };
/** Gives another dialogue file of the project, parsed, or null if there is none. */
export type Load = (path: string) => Talk | null;
const place = (file: string, name: string): string => `${file}\n${name}`;
const properties = (tags: string[]): Record<string, string | true> => Object.fromEntries(tags.map(splitTag).filter(([name]) => name !== ''));


/**
 * A file and every file it imports, directly or through another, as one program. Each file is in it once,
 * however many import it, so two files may import each other.
 */
function compile(talk: Talk, path = '', load: Load = () => null): Program {
  const program: Program = { nodes: [], keys: new Map(), returns: new Map(), starts: new Map(), first: talk.sections[0]?.name ?? '', imports: new Map(), scope: new Map(), temps: [] };
  const files: [string, Talk][] = [[path, talk]];
  for (let i = 0; i < files.length; i++) {
    const [file, read] = files[i];
    program.imports.set(file, new Map(read.imports.map((entry) => [entry.name, entry.path])));
    for (const entry of read.imports) {
      if (files.some(([seen]) => seen === entry.path)) continue;
      const other = load(entry.path);
      if (other) files.push([entry.path, other]);
    }
  }
  program.temps = files.flatMap(([, read]) => read.vars.filter((found) => found.temp).map((found) => found.name));
  // What a file can name: the variables and data it declares, and those of the files it imports itself.
  const declares = new Map(files.map(([file, read]) => [file, [...read.vars, ...read.data].map((found) => found.name)]));
  for (const [file, read] of files) program.scope.set(file, new Set([...declares.get(file)!, ...read.imports.flatMap((entry) => declares.get(entry.path) ?? [])]));
  // The file being played last, so that a key is its own line's before it is anyone else's.
  for (const [file, read] of files.toReversed()) compileFile(program, read, file, file === path);
  return program;
}
function compileFile(program: Program, talk: Talk, file: string, root: boolean): void {
  // A line with no key yet is known by where it is, which only says which line within its own file.
  const keyOf = (node: { key: string | null; line: number }): string => node.key ?? (root ? `@${node.line}` : `${file}@${node.line}`);
  // Sections: each from the line that opens it to the line that closes it, outer ones first.
  const regions: { name: string; tags: string[]; from: number; to: number }[] = [];
  const unclosed: typeof regions = [];
  for (const from of talk.sections.flatMap((label) => label.body)) {
    if (from.kind === 'open') { regions.push({ name: from.name, tags: from.tags, from: from.line, to: Infinity }); unclosed.push(regions[regions.length - 1]); }
    else if (from.kind === 'close') {
      const at = unclosed.findLastIndex((region) => region.name === from.name);
      if (at >= 0) unclosed.splice(at, 1)[0].to = from.line;
    }
  }
  /** The keys of the once blocks the step being made is inside, outermost first. */
  const within: string[] = [];
  const body = (nodes: Node[], after: number, section: string): number => {
    let next = after;
    for (const from of [...nodes].reverse()) {
      const id = program.nodes.length;
      const inside = regions.filter((region) => region.from < from.line && from.line < region.to);
      const step: Step = { kind: from.kind, line: from.line, next, section, file, within: [...within], sections: inside.map((region) => region.name), inherited: inside.flatMap((region) => region.tags) };
      program.nodes.push(step);
      if (from.kind === 'open') program.starts.set(place(file, from.name), id);
      if (from.kind === 'line' || from.kind === 'choices') {
        step.speaker = from.kind === 'line' ? from.speaker : '';
        step.text = from.kind === 'line' ? from.text : '';
        step.tags = from.kind === 'line' ? from.tags : [];
        step.once = from.kind === 'line' && from.once === true;
        step.choices = from.choices.map((choice) => {
          program.keys.set(keyOf(choice), id);
          return { key: keyOf(choice), text: choice.text, tags: choice.tags, code: choice.code, show: choice.show, once: choice.once === true, line: choice.line, first: body(choice.body, next, section) };
        });
        step.key = from.kind === 'line' ? keyOf(from) : step.choices[0].key;
        program.keys.set(step.key, id);
        // A line that ends a branch of a condition, with choices straight after the condition: the choices are this line's too.
        if (from.kind === 'line' && step.choices.length === 0 && next >= 0 && program.nodes[next].kind === 'choices') {
          step.choices = program.nodes[next].choices;
          step.next = program.nodes[next].next;
        }
      } else if (from.kind === 'if') step.branches = from.branches.map((branch) => ({ code: branch.code, line: branch.line, first: body(branch.body, next, section) }));
      else if (from.kind === 'once') {
        step.key = keyOf(from);
        within.push(step.key);
        step.first = body(from.body, next, section);
        within.pop();
      } else if (from.kind === 'random') step.options = from.options.map((option) => {
        // A % line marked [once] leaves the group when it has been said.
        const only = option.body.length === 1 ? option.body[0] : null;
        return { weight: option.weight, code: option.code, line: option.line, spent: only && (only.kind === 'once' || (only.kind === 'line' && only.once)) ? keyOf(only) : null, first: body(option.body, next, section) };
      });
      else if (from.kind === 'jump') {
        Object.assign(step, { target: from.target, returns: from.returns, all: from.all, key: keyOf(from) });
        if (from.returns) program.returns.set(step.key, id);
      } else Object.assign(step, from);
      next = id;
    }
    return next;
  };
  // A section is a marker, not a room: a conversation that reaches the end of one walks on into the next.
  let after = -1;
  for (const section of [...talk.sections].reverse()) {
    after = body(section.body, after, section.name);
    program.starts.set(place(file, section.name), after);
  }
}

/** The project's variables as a preview holds them, with the record that lets a conversation go back. */
export class Memory {
  values = new Map<string, Value>();
  private starts = new Map<string, Value>();
  private journal: [string, Value][] = [];
  /** The keys of lines shown and choices taken, among those something asks about. */
  seen = new Set<string>();
  /** The keys the project's dialogue asks about with seen("..."). */
  watched: ReadonlySet<string> = new Set();
  /** A line was shown or a choice taken. Kept only if something asks (or `always`: a [once] choice). */
  see(key: string, always = false): void {
    if (this.seen.has(key) || !(always || this.watched.has(key))) return;
    this.seen.add(key);
    this.journal.push([`@seen:${key}`, false]);
  }
  /** Say by hand that a line was seen, or was not: from the editor. Going back takes it back. */
  setSeen(key: string, on: boolean): void {
    if (this.seen.has(key) === on) return;
    this.journal.push([`@seen:${key}`, !on]);
    if (on) this.seen.add(key); else this.seen.delete(key);
  }

  /** Every variable the project declares, with the value it starts from. New ones start there at once. */
  declare(starts: ReadonlyMap<string, Value>): void {
    for (const [name, start] of starts) {
      const before = this.starts.get(name);
      if (!this.values.has(name) || (before !== undefined && same(this.values.get(name)!, before) && !same(before, start))) this.values.set(name, start);
    }
    for (const name of [...this.values.keys()]) if (!starts.has(name)) this.values.delete(name);
    this.starts = new Map(starts);
  }
  /** Why a value cannot go into a variable, or null if it can. */
  refusal(name: string, value: Value): string | null {
    const start = this.starts.get(name);
    if (start === undefined) return `There is no variable named "${name}". Declare it with: var ${name} = 0`;
    return kindOf(start) === kindOf(value) ? null : `"${name}" holds ${kindOf(start) === 'number' ? 'a number' : kindOf(start)}, and ${toText(value)} is not that.`;
  }
  set(name: string, value: Value): void {
    const old = this.values.get(name);
    if (old === undefined || same(old, value)) return;
    this.journal.push([name, old]);
    this.values.set(name, value);
  }
  mark(): number { return this.journal.length; }
  undoTo(mark: number): void {
    while (this.journal.length > mark) {
      const [name, old] = this.journal.pop()!;
      if (name.startsWith('@seen:')) { if (old === true) this.seen.add(name.slice(6)); else this.seen.delete(name.slice(6)); }
      else if (this.values.has(name)) this.values.set(name, old);
    }
  }
  reset(): void { this.journal = []; this.values = new Map(this.starts); this.seen.clear(); }
  /** Another memory that holds the same, to try things in without touching this one. */
  copy(): Memory {
    const other = new Memory();
    other.starts = new Map(this.starts);
    other.watched = this.watched;
    other.put(this.values, this.seen);
    return other;
  }
  /** Hold exactly this, with nothing to take back. */
  put(values: ReadonlyMap<string, Value>, seen: ReadonlySet<string>): void {
    this.journal = [];
    this.values = new Map(values);
    this.seen = new Set(seen);
  }
  /** Put these back to what they start from: the temp variables, when a conversation starts. */
  restart(names: string[]): void { for (const name of names) if (this.starts.has(name)) this.set(name, this.starts.get(name)!); }
}

/** Where a conversation is and what it holds. */
export type Snap = { id: number; stack: string[]; carried: string; values: Map<string, Value>; seen: Set<string> };

export class Play {
  line: Shown | null = null;
  finished = false;
  /** Why it ended, when something went wrong. */
  reason = '';
  /** What the preview could not do as the game would, since it began. */
  said: Said[] = [];
  private program: Program;
  private id = -1;
  private stack: string[] = [];
  private firsts: number[] = [];
  private onces: boolean[] = [];
  private history: { key: string; stack: string[]; mark: number; carried: string }[] = [];
  /** The key of the line whose words stay up while choices that stand alone are offered. */
  private carried = '';
  private talk: Talk;
  private path: string;
  private load: Load;
  readonly memory: Memory;
  /** What picks among % lines: a number from 0 up to, not including, 1. */
  chance: () => number = Math.random;
  /** While a route is walked: which of the % lines that could be said is, by its place among them, in place of chance. */
  pick: ((count: number) => number) | null = null;
  /** While a route is walked, and after: what a condition that needs the game counts as, in place of false. */
  assume: ((code: string) => boolean | undefined) | null = null;
  /** The words of a line, a choice (by its key) or a speaker (by speaker/Name) in another language, when the preview plays in one: null for as written. */
  words: ((key: string) => string | undefined) | null = null;
  private worded(key: string, written: string): string { return this.words?.(key) || written; }
  /** The project's data files that dialogue names, to read from. */
  data: ReadonlyMap<string, Data> = new Map();
  /** Everything an expression can name here: the data, and the variables as they are now. */
  private get names(): Map<string, Value | Data> {
    const scope = this.program.scope.get(this.file);
    return new Map<string, Value | Data>([...this.data, ...this.memory.values].filter(([name]) => !scope || scope.has(name)));
  }
  private wasSeen = (key: string): boolean => this.memory.seen.has(key);
  /** The file the step being run is written in. */
  private file = '';

  /** `path` is the file's own, and `load` gives the files it imports: without them a file plays alone. */
  constructor(talk: Talk, memory: Memory, path = '', load: Load = () => null) {
    this.talk = talk;
    this.memory = memory;
    this.path = path;
    this.load = load;
    this.program = compile(talk, path, load);
  }
  /** Where a jump written in a file goes: the step, or why there is none. */
  private aim(file: string, target: string): number | string {
    const slash = target.indexOf('/');
    const said = file || 'this dialogue';
    if (slash < 0) return this.program.starts.get(place(file, target)) ?? `There is no label or section named ${target} in ${said}.`;
    const name = target.slice(0, slash);
    const other = this.program.imports.get(file)?.get(name);
    if (other === undefined) return `Nothing is imported as ${name} in ${said}.`;
    if (!this.program.imports.has(other)) return `${said} imports ${other}, and the project has no dialogue file there.`;
    return this.program.starts.get(place(other, target.slice(slash + 1))) ?? `There is no label or section named ${target.slice(slash + 1)} in ${other}.`;
  }

  get canGoBack(): boolean { return !this.finished && this.history.length >= 2; }
  get labels(): string[] { return this.talk.sections.map((section) => section.name); }

  /** Show the first line of a section: the first one, if none is named. */
  begin(section = this.program.first, values: ReadonlyMap<string, Value> = new Map()): void {
    // A new conversation: its temp variables start again, and then the values given for this one go in.
    this.finished = false;
    this.reason = '';
    this.stack = [];
    this.carried = '';
    this.memory.restart(this.program.temps);
    for (const [name, value] of values) if (this.memory.refusal(name, value) === null) this.memory.set(name, value);
    // No name is the start of the file.
    const start = this.aim(this.path, section === '' ? this.program.first : section);
    if (typeof start === 'string') return this.end(this.talk.sections.length === 0 ? 'There is nothing here to play yet.' : start);
    this.go(start);
  }
  /** Go on. False if the line has a choice that can be taken, or it is over. */
  advance(): boolean {
    if (this.finished || !this.line || this.line.choices.some((choice) => choice.allowed)) return false;
    this.leave();
    this.go(this.program.nodes[this.id].next);
    return true;
  }
  choose(index: number): boolean {
    if (this.finished || !this.line?.choices[index]?.allowed) return false;
    this.leave();
    this.memory.see(this.line.choices[index].key, this.onces[index]);
    this.go(this.firsts[index]);
    return true;
  }
  /** Straight to a line, by its key. Nothing in between runs. */
  jumpTo(key: string): boolean {
    const id = this.program.keys.get(key);
    if (id === undefined) return false;
    this.leave();
    this.finished = false;
    this.reason = '';
    this.carried = '';
    this.stack = [];
    this.show(id, true);
    return true;
  }
  /** Leaving the line on screen: going back to it puts the variables back as they are now. */
  private leave(): void {
    if (this.history.length > 0) this.history[this.history.length - 1].mark = this.memory.mark();
  }
  /** Back to the line shown before, with the variables as they were when the conversation left it. */
  back(): boolean {
    if (!this.canGoBack) return false;
    const here = this.history.pop()!;
    while (this.history.length > 1 && !this.program.keys.has(this.history[this.history.length - 1].key)) this.history.pop();
    const to = this.history[this.history.length - 1];
    if (!this.program.keys.has(to.key)) { this.history.push(here); return false; }
    this.memory.undoTo(to.mark);
    this.stack = [...to.stack];
    this.carried = to.carried;
    this.show(this.program.keys.get(to.key)!, false);
    return true;
  }
  /** The file was edited: take the new text and keep the place. */
  adopt(talk: Talk): void {
    this.talk = talk;
    this.program = compile(talk, this.path, this.load);
    if (this.finished || !this.line) return;
    const id = this.program.keys.get(this.line.key);
    if (id !== undefined) return void this.show(id, false);
    if (!this.back()) this.end('The line this preview was on was deleted.');
  }
  /** A place to look for ways from: on the line with a key, holding what is given, inside the jump-and-returns given by their keys. */
  placeAt(key: string, values: ReadonlyMap<string, Value>, seen: ReadonlySet<string>, stack: readonly string[] = []): Snap | null {
    const id = this.program.keys.get(key);
    return id === undefined ? null : { id, stack: stack.filter((jump) => this.program.returns.has(jump)), carried: '', values: new Map(values), seen: new Set(seen) };
  }
  /** Whether the line on screen is the one with this key, or holds the choice with it. */
  isOn(key: string): boolean { return !this.finished && this.id >= 0 && this.program.keys.get(key) === this.id; }
  /** Where the conversation is and everything it holds, to come back to. */
  snapshot(): Snap { return { id: this.id, stack: [...this.stack], carried: this.carried, values: new Map(this.memory.values), seen: new Set(this.memory.seen) }; }
  /** Back to a snapshot, with no lines to go back through. */
  restore(snap: Snap): void {
    this.memory.put(snap.values, snap.seen);
    this.history = [];
    this.stack = [...snap.stack];
    this.carried = snap.carried;
    this.finished = false;
    this.reason = '';
    if (snap.id >= 0) this.show(snap.id, true); else this.end('');
  }
  /**
   * Walk a route found by waysTo (talk-walk.ts), a line at a time as a person would, so each can be
   * gone back through. False if the conversation would not go that way.
   */
  follow(way: { start: { section: string; picks: number[]; keep?: boolean } | null; acts: { choose?: string; picks: number[] }[]; assumed: ReadonlyMap<string, boolean> }): boolean {
    const scripted = (picks: number[]): ((count: number) => number) => { let at = 0; return () => picks[at++] ?? 0; };
    const taken = (code: string): boolean | undefined => way.assumed.get(code);
    try {
      if (way.start) { if (!way.start.keep) this.memory.reset(); this.pick = scripted(way.start.picks); this.assume = taken; this.begin(way.start.section); }
      this.assume = taken;
      for (const act of way.acts) {
        this.pick = scripted(act.picks);
        const index = act.choose === undefined ? -1 : this.line?.choices.findIndex((choice) => choice.key === act.choose) ?? -1;
        if (act.choose === undefined ? !this.advance() : !this.choose(index)) return false;
      }
      return true;
    } finally { this.pick = null; }
  }
  /** Show the line again: a variable was changed by hand. */
  refresh(): void { if (!this.finished && this.line && this.id >= 0) this.show(this.id, false); }

  private end(reason: string): void {
    this.finished = true;
    this.reason = reason;
    this.line = null;
    this.id = -1;
  }
  private say(line: number, message: string, skipped = false): void {
    if (!this.said.some((said) => said.line === line && said.message === message)) this.said.push({ line, message, ...(skipped ? { skipped } : {}) });
  }
  private truth(code: string, line: number): boolean {
    const result = evaluate(code, this.names, undefined, this.wasSeen);
    // On a route, a condition only the game can answer is taken the way the route says.
    if (!result.ok && this.assume && gameNames(code, this.names).length > 0) {
      const taken = this.assume(code);
      if (taken !== undefined) { this.say(line, `Taken as ${taken} on the way here, since only the game can say: ${code}`); return taken; }
    }
    if (!result.ok) this.say(line, `${result.why}. Counted as false: ${code}`);
    return result.ok && truthy(result.value);
  }
  private fill(text: string, line: number): string {
    let out = '';
    let from = 0;
    for (;;) {
      let open = text.indexOf('{{', from);
      while (open > 0 && text[open - 1] === '\\') open = text.indexOf('{{', open + 2);
      const close = open < 0 ? -1 : text.indexOf('}}', open + 2);
      if (close < 0) return out + text.slice(from);
      const code = text.slice(open + 2, close).trim();
      const result = evaluate(code, this.names, undefined, this.wasSeen);
      if (!result.ok) this.say(line, `${result.why}. Left as written: {{${code}}}`);
      // What is left as written is made plain text, so its brackets are not read as anything.
      out += text.slice(from, open) + (result.ok ? toText(result.value) : `\\{\\{${code}\\}\\}`);
      from = close + 2;
    }
  }
  private set(step: Step): void {
    const old = this.names.has(step.name) ? this.memory.values.get(step.name) : undefined;
    if (old === undefined && this.memory.values.has(step.name)) return this.say(step.line, `"${step.name}" is declared in a file this one does not import.`);
    if (old === undefined) return this.say(step.line, `There is no variable named "${step.name}". Declare it with: var ${step.name} = 0`);
    const result = evaluate(step.code, this.names, undefined, this.wasSeen);
    if (!result.ok) return this.say(step.line, `${result.why}. Not done: set ${step.name} ${step.op} ${step.code}`);
    const value = step.op === '=' ? result.value : operate(step.op[0], old, result.value);
    if (value instanceof Error) return this.say(step.line, `${value.message}.`);
    const why = this.memory.refusal(step.name, value);
    if (why) return this.say(step.line, why);
    this.memory.set(step.name, value);
  }

  private go(start: number): void {
    let id = start;
    for (let steps = 0; !this.finished; steps++) {
      if (steps > 10_000) return this.end('This conversation goes round and round without ever showing a line.');
      if (id < 0) {
        // The end of the file, or => END: back to whoever jumped here meaning to return, or the end.
        id = -1;
        while (this.stack.length > 0 && id < 0) {
          const back = this.program.returns.get(this.stack.pop()!);
          if (back !== undefined) id = this.program.nodes[back].next;
        }
        if (id < 0) { if (this.stack.length === 0) return this.end(''); }
        continue;
      }
      const step = this.program.nodes[id];
      this.file = step.file;
      if (step.kind === 'once') {
        // Gone through the first time, and passed over after that.
        if (this.memory.seen.has(step.key)) id = step.next;
        else { this.memory.see(step.key, true); id = step.first; }
      } else if (step.kind === 'line' && step.once && this.memory.seen.has(step.key)) id = step.next;
      else if (step.kind === 'line' || step.kind === 'choices') {
        if (step.kind === 'line') this.carried = '';
        else if (this.line && !this.line.repeated) this.carried = this.line.key;
        if (this.show(id, true)) return;
        id = step.next;
      } else if (step.kind === 'mutation') {
        this.say(step.line, `$> ${step.code}`, true);
        id = step.next;
      } else if (step.kind === 'set') {
        this.set(step);
        id = step.next;
      } else if (step.kind === 'open') id = step.next;
      else if (step.kind === 'close') {
        // The end of a section that was jumped to with =>< : back to the line after that jump.
        const came = this.program.returns.get(this.stack[this.stack.length - 1] ?? '');
        if (came !== undefined && this.aim(this.program.nodes[came].file, this.program.nodes[came].target) === this.program.starts.get(place(step.file, step.name))) { this.stack.pop(); id = this.program.nodes[came].next; }
        else id = step.next;
      } else if (step.kind === 'random') {
        // One of those whose condition holds, each with as much of the chance as its weight.
        const among = (step.options as { weight: number; code: string | null; line: number; spent: string | null; first: number }[]).filter((option) => !(option.spent !== null && this.memory.seen.has(option.spent)) && (option.code === null || this.truth(option.code, option.line)));
        let left = this.chance() * among.reduce((sum, option) => sum + option.weight, 0);
        id = (this.pick && among.length > 1 ? among[Math.min(Math.max(0, this.pick(among.length)), among.length - 1)] : among.find((option) => (left -= option.weight) < 0) ?? among[among.length - 1])?.first ?? step.next;
      } else if (step.kind === 'if') {
        const branch = (step.branches as { code: string | null; line: number; first: number }[]).find((found) => found.code === null || this.truth(found.code, found.line));
        id = branch ? branch.first : step.next;
      } else if (step.target === 'END') {
        if (step.all) this.stack = [];
        id = -1;
      } else {
        const to = this.aim(step.file, step.target);
        if (typeof to === 'string') return this.end(to);
        if (step.returns) this.stack.push(step.key);
        id = to;
      }
    }
  }

  /** Show a step. False if there was nothing to show (choices with none on offer). */
  private show(id: number, remember: boolean): boolean {
    const step = this.program.nodes[id];
    this.file = step.file;
    const choices: ShownChoice[] = [];
    const firsts: number[] = [];
    const onces: boolean[] = [];
    for (const choice of step.choices as { key: string; text: string; tags: string[]; code: string | null; show: string | null; once: boolean; line: number; first: number }[]) {
      if (choice.once && this.memory.seen.has(choice.key)) continue;
      if (choice.show !== null && !this.truth(choice.show, choice.line)) continue;
      onces.push(choice.once);
      choices.push({ ...readText(this.fill(this.worded(choice.key, choice.text), choice.line)), key: choice.key, tags: choice.tags, allowed: choice.code === null || this.truth(choice.code, choice.line) });
      firsts.push(choice.first);
    }
    if (step.choices.length > 0 && !choices.some((choice) => choice.allowed)) this.say(step.choices[0].line, 'None of the choices here can be taken, so the conversation goes on to the line after them.');
    if (step.kind === 'choices' && choices.length === 0) return false;
    this.id = id;
    this.firsts = firsts;
    this.onces = onces;
    // Choices standing alone have no words of their own: they show those of the line before, if it is still there.
    const before = step.kind === 'choices' && this.carried !== '' ? this.program.nodes[this.program.keys.get(this.carried) ?? -1] : undefined;
    const words = before?.kind === 'line' ? before : step;
    this.line = { ...readText(this.fill(this.worded(words.key, words.text), words.line)), key: step.key, speaker: readText(this.fill(words.speaker === '' ? '' : this.worded(`speaker/${words.speaker}`, words.speaker), words.line)).plain, tags: words.tags, properties: properties([...words.inherited, ...words.tags]), choices, label: step.section, sections: step.sections, line: step.line, repeated: words !== step };
    // Being inside a once block, however the conversation got there, is having gone through it.
    for (const key of step.within as string[]) this.memory.see(key, true);
    if (remember) {
      if (step.kind === 'line') this.memory.see(step.key, step.once);
      this.history.push({ key: step.key, stack: [...this.stack], mark: this.memory.mark(), carried: this.carried });
      if (this.history.length > 500) this.history.shift();
    }
    return true;
  }
}
