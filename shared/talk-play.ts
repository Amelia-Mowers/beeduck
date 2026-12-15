// A conversation played without a game: the editor's preview. It walks the
// same tree the game walks and reads a line's words the same way, but knows
// only the project's variables. What a line asks of the game it cannot
// answer: a condition that depends on the game counts as false, a value is
// left as written, a $> line is skipped, and each is said, with its line.
import { type Data, evaluate, kindOf, operate, same, toText, truthy, type Value } from './talk-expr.ts';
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
type Program = { nodes: Step[]; keys: Map<string, number>; returns: Map<string, number>; starts: Map<string, number>; first: string };
const properties = (tags: string[]): Record<string, string | true> => Object.fromEntries(tags.map(splitTag).filter(([name]) => name !== ''));

const keyOf = (node: { key: string | null; line: number }): string => node.key ?? `@${node.line}`;

function compile(talk: Talk): Program {
  const program: Program = { nodes: [], keys: new Map(), returns: new Map(), starts: new Map(), first: talk.sections[0]?.name ?? '' };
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
  const body = (nodes: Node[], after: number, section: string): number => {
    let next = after;
    for (const from of [...nodes].reverse()) {
      const id = program.nodes.length;
      const inside = regions.filter((region) => region.from < from.line && from.line < region.to);
      const step: Step = { kind: from.kind, line: from.line, next, section, sections: inside.map((region) => region.name), inherited: inside.flatMap((region) => region.tags) };
      program.nodes.push(step);
      if (from.kind === 'open') program.starts.set(from.name, id);
      if (from.kind === 'line' || from.kind === 'choices') {
        step.speaker = from.kind === 'line' ? from.speaker : '';
        step.text = from.kind === 'line' ? from.text : '';
        step.tags = from.kind === 'line' ? from.tags : [];
        step.choices = from.choices.map((choice) => {
          program.keys.set(keyOf(choice), id);
          return { key: keyOf(choice), text: choice.text, tags: choice.tags, code: choice.code, show: choice.show, line: choice.line, first: body(choice.body, next, section) };
        });
        step.key = from.kind === 'line' ? keyOf(from) : step.choices[0].key;
        program.keys.set(step.key, id);
        // A line that ends a branch of a condition, with choices straight after the condition: the choices are this line's too.
        if (from.kind === 'line' && step.choices.length === 0 && next >= 0 && program.nodes[next].kind === 'choices') {
          step.choices = program.nodes[next].choices;
          step.next = program.nodes[next].next;
        }
      } else if (from.kind === 'if') step.branches = from.branches.map((branch) => ({ code: branch.code, line: branch.line, first: body(branch.body, next, section) }));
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
    program.starts.set(section.name, after);
  }
  return program;
}

/** The project's variables as a preview holds them, with the record that lets a conversation go back. */
export class Memory {
  values = new Map<string, Value>();
  private starts = new Map<string, Value>();
  private journal: [string, Value][] = [];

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
      if (this.values.has(name)) this.values.set(name, old);
    }
  }
  reset(): void { this.journal = []; this.values = new Map(this.starts); }
}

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
  private history: { key: string; stack: string[]; mark: number; carried: string }[] = [];
  /** The key of the line whose words stay up while choices that stand alone are offered. */
  private carried = '';
  private talk: Talk;
  readonly memory: Memory;
  /** The project's data files that dialogue names, to read from. */
  data: ReadonlyMap<string, Data> = new Map();
  /** Everything an expression can name here: the data, and the variables as they are now. */
  private get names(): Map<string, Value | Data> { return new Map<string, Value | Data>([...this.data, ...this.memory.values]); }

  constructor(talk: Talk, memory: Memory) {
    this.talk = talk;
    this.memory = memory;
    this.program = compile(talk);
  }

  get canGoBack(): boolean { return !this.finished && this.history.length >= 2; }
  get labels(): string[] { return this.talk.sections.map((section) => section.name); }

  /** Show the first line of a section: the first one, if none is named. */
  begin(section = this.program.first): void {
    const start = this.program.starts.get(section);
    if (start === undefined) return this.end(this.talk.sections.length === 0 ? 'There is nothing here to play yet.' : `There is no label or section named ${section}.`);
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
    this.program = compile(talk);
    if (this.finished || !this.line) return;
    const id = this.program.keys.get(this.line.key);
    if (id !== undefined) return void this.show(id, false);
    if (!this.back()) this.end('The line this preview was on was deleted.');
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
    const result = evaluate(code, this.names);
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
      const result = evaluate(code, this.names);
      if (!result.ok) this.say(line, `${result.why}. Left as written: {{${code}}}`);
      // What is left as written is made plain text, so its brackets are not read as anything.
      out += text.slice(from, open) + (result.ok ? toText(result.value) : `\\{\\{${code}\\}\\}`);
      from = close + 2;
    }
  }
  private set(step: Step): void {
    const old = this.memory.values.get(step.name);
    if (old === undefined) return this.say(step.line, `There is no variable named "${step.name}". Declare it with: var ${step.name} = 0`);
    const result = evaluate(step.code, this.names);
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
      if (step.kind === 'line' || step.kind === 'choices') {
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
        if (came !== undefined && this.program.nodes[came].target === step.name) { this.stack.pop(); id = this.program.nodes[came].next; }
        else id = step.next;
      } else if (step.kind === 'if') {
        const branch = (step.branches as { code: string | null; line: number; first: number }[]).find((found) => found.code === null || this.truth(found.code, found.line));
        id = branch ? branch.first : step.next;
      } else if (step.target === 'END') {
        if (step.all) this.stack = [];
        id = -1;
      } else if (!this.program.starts.has(step.target)) return this.end(`There is no label or section named ${step.target}.`);
      else {
        if (step.returns) this.stack.push(step.key);
        id = this.program.starts.get(step.target)!;
      }
    }
  }

  /** Show a step. False if there was nothing to show (choices with none on offer). */
  private show(id: number, remember: boolean): boolean {
    const step = this.program.nodes[id];
    const choices: ShownChoice[] = [];
    const firsts: number[] = [];
    for (const choice of step.choices as { key: string; text: string; tags: string[]; code: string | null; show: string | null; line: number; first: number }[]) {
      if (choice.show !== null && !this.truth(choice.show, choice.line)) continue;
      choices.push({ ...readText(this.fill(choice.text, choice.line)), key: choice.key, tags: choice.tags, allowed: choice.code === null || this.truth(choice.code, choice.line) });
      firsts.push(choice.first);
    }
    if (step.choices.length > 0 && !choices.some((choice) => choice.allowed)) this.say(step.choices[0].line, 'None of the choices here can be taken, so the conversation goes on to the line after them.');
    if (step.kind === 'choices' && choices.length === 0) return false;
    this.id = id;
    this.firsts = firsts;
    // Choices standing alone have no words of their own: they show those of the line before, if it is still there.
    const before = step.kind === 'choices' && this.carried !== '' ? this.program.nodes[this.program.keys.get(this.carried) ?? -1] : undefined;
    const words = before?.kind === 'line' ? before : step;
    this.line = { ...readText(this.fill(words.text, words.line)), key: step.key, speaker: readText(this.fill(words.speaker, words.line)).plain, tags: words.tags, properties: properties([...words.inherited, ...words.tags]), choices, label: step.section, sections: step.sections, line: step.line, repeated: words !== step };
    if (remember) {
      this.history.push({ key: step.key, stack: [...this.stack], mark: this.memory.mark(), carried: this.carried });
      if (this.history.length > 500) this.history.shift();
    }
    return true;
  }
}
