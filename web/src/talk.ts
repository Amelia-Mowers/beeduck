// What the editor does for a BeeDuck Talk file: colour it, mark what is wrong
// with it, and keep the keys out of sight. A key is in the text (the game finds
// its place by it) but it is the server's to write, so here it is hidden,
// stepped over by the cursor, and left out of anything copied or pasted.
import { EditorState, type Extension, Prec, type Range, StateEffect, StateField } from '@codemirror/state';
import { Decoration, type DecorationSet, EditorView, keymap, ViewPlugin, type ViewUpdate, WidgetType } from '@codemirror/view';
import { expressionIn, parse, readLine, type SpanKind, withoutKeys } from '../../shared/talk.ts';
import { asLiteral, type Data, gameNames, kindOf, literal, toText, type Value } from '../../shared/talk-expr.ts';
import { autocompletion, completionStatus, startCompletion, type Completion, type CompletionContext, type CompletionResult } from '@codemirror/autocomplete';
import type { Problem } from './checks.ts';

const CLASSES: Record<Exclude<SpanKind, 'key'>, string> = {
  comment: 'ts-comment', section: 'ts-type talk-section', speaker: 'ts-function talk-speaker', tag: 'ts-attribute',
  code: 'ts-property talk-code', keyword: 'ts-keyword', target: 'ts-type', markup: 'talk-markup',
};
const marks = new Map<string, Decoration>(Object.entries(CLASSES).map(([kind, cls]) => [kind, Decoration.mark({ class: cls })]));
const hidden = Decoration.replace({});

/** Where people's running games are in this file: the key of the line, and whose game. */
export type GameAt = { key: string; login: string };
export const gamesAt = StateEffect.define<GameAt[]>();
const games = StateField.define<GameAt[]>({
  create: () => [],
  update: (value, tr) => tr.effects.find((effect) => effect.is(gamesAt))?.value ?? value,
});

/**
 * What the editor knows of the project's variables: every one declared, with the value it starts from, and what
 * they hold now where something is playing, which is this person's running game or the preview.
 */
export type World = {
  /** With the data files dialogue names, so what reads one is not taken for the game's. */
  declared: ReadonlyMap<string, Value | Data>;
  /** `seen` is there when the place says which lines it has seen: the keys, and how to say one was seen or was not. */
  values: { where: string; of: ReadonlyMap<string, Value>; set: (name: string, value: Value) => void; seen?: ReadonlySet<string>; see?: (key: string, on: boolean) => void } | null;
  /**
   * What this file can point at: the lines of itself and of the files it imports, by key, with their
   * words and the file they are in ('' for this one); the places a jump can go; and how to go to a line.
   */
  near?: { lines: ReadonlyMap<string, { words: string; path: string }>; targets: readonly string[]; go: (path: string, key: string) => void };
};
export const worldIs = StateEffect.define<World>();
const world = StateField.define<World>({
  create: () => ({ declared: new Map(), values: null }),
  update: (value, tr) => tr.effects.find((effect) => effect.is(worldIs))?.value ?? value,
});

/** A variable's value, as a button that changes it: true and false swap, anything else is typed in place. */
export function valueButton(name: string, value: Value, where: string, set: (value: Value) => void): HTMLElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'talk-value';
  button.textContent = asLiteral(value);
  button.title = `${name} is ${asLiteral(value)} in ${where}. Click to change it there.`;
  button.onmousedown = (event) => event.preventDefault();
  button.onclick = () => {
    if (typeof value === 'boolean') return set(!value);
    const input = document.createElement('input');
    input.className = 'talk-value-input';
    input.value = typeof value === 'string' ? value : toText(value);
    input.size = Math.max(4, input.value.length + 2);
    input.setAttribute('aria-label', `A new value for ${name}`);
    input.spellcheck = false;
    let done = false;
    // Taking the box away makes it lose the caret, which must not close it a second time.
    const close = (): void => { if (!done) { done = true; input.replaceWith(button); } };
    const take = (stay: boolean): void => {
      if (done) return;
      const next = typeof value === 'string' ? input.value : literal(input.value.trim());
      if (next === null || kindOf(next) !== kindOf(value)) {
        // Enter on something that is not a number stays, marked; leaving the box gives up.
        if (!stay) return close();
        input.setAttribute('aria-invalid', 'true');
        input.title = 'A number, as in 12 or 0.5';
        return;
      }
      close();
      set(next);
    };
    input.onkeydown = (event) => {
      event.stopPropagation();
      if (event.key === 'Enter') take(true);
      else if (event.key === 'Escape') close();
    };
    input.onblur = () => take(false);
    button.replaceWith(input);
    input.focus();
    input.select();
  };
  return button;
}

class ValueWidget extends WidgetType {
  readonly name: string;
  readonly value: Value;
  readonly where: string;
  readonly set: (name: string, value: Value) => void;
  constructor(name: string, value: Value, where: string, set: (name: string, value: Value) => void) {
    super();
    this.name = name;
    this.value = value;
    this.where = where;
    this.set = set;
  }
  eq(other: ValueWidget): boolean { return other.name === this.name && other.where === this.where && asLiteral(other.value) === asLiteral(this.value); }
  toDOM(): HTMLElement {
    const box = document.createElement('span');
    box.className = 'talk-now';
    box.append('now ', valueButton(this.name, this.value, this.where, (value) => this.set(this.name, value)));
    return box;
  }
  ignoreEvent(): boolean { return true; }
}

/** Whether a line has been seen, in the preview or the running game, as a button that says otherwise. */
class SeenWidget extends WidgetType {
  readonly key: string;
  readonly on: boolean;
  readonly where: string;
  readonly see: (key: string, on: boolean) => void;
  constructor(key: string, on: boolean, where: string, see: (key: string, on: boolean) => void) {
    super();
    this.key = key;
    this.on = on;
    this.where = where;
    this.see = see;
  }
  eq(other: SeenWidget): boolean { return other.key === this.key && other.on === this.on && other.where === this.where; }
  toDOM(): HTMLElement {
    const box = document.createElement('span');
    box.className = 'talk-now talk-seen';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'talk-value';
    button.dataset.key = this.key;
    button.setAttribute('aria-pressed', String(this.on));
    button.textContent = this.on ? 'seen' : 'not seen';
    button.title = `${this.on ? 'Seen' : 'Not seen yet'} in ${this.where}. Click to say it ${this.on ? 'has not been' : 'has been'}.`;
    button.addEventListener('mousedown', (event) => event.preventDefault());
    button.addEventListener('click', () => this.see(this.key, !this.on));
    box.append('now ', button);
    return box;
  }
  ignoreEvent(): boolean { return true; }
}

/** The key inside seen("...") shown as the words of the line it is the key of. Click to go there. */
class LineChip extends WidgetType {
  readonly key: string;
  readonly words: string | null;
  readonly path: string;
  readonly go: ((path: string, key: string) => void) | null;
  constructor(key: string, words: string | null, path: string, go: ((path: string, key: string) => void) | null) {
    super();
    this.key = key;
    this.words = words;
    this.path = path;
    this.go = go;
  }
  eq(other: LineChip): boolean { return other.key === this.key && other.words === this.words && other.path === this.path; }
  toDOM(): HTMLElement {
    const chip = document.createElement('span');
    chip.className = this.words === null ? 'talk-chip talk-chip-lost' : 'talk-chip';
    chip.dataset.key = this.key;
    chip.textContent = this.words === null ? this.key : this.words.length > 32 ? `${this.words.slice(0, 31)}…` : this.words || '(an empty line)';
    chip.title = this.words === null ? 'No line of this file, or of a file it imports, has this key' : `${this.path ? `${this.path}: ` : ''}${this.words}\nClick to go to the line`;
    if (this.words !== null && this.go) chip.addEventListener('mousedown', (event) => { event.preventDefault(); this.go!(this.path, this.key); });
    return chip;
  }
  ignoreEvent(): boolean { return true; }
}

/** Offer the lines seen("") can ask about, and the places a jump can go, as they are typed. */
function complete(context: CompletionContext): CompletionResult | null {
  const near = context.state.field(world, false)?.near;
  if (!near) return null;
  const line = context.state.doc.lineAt(context.pos);
  const before = line.text.slice(0, context.pos - line.from);
  const asked = /\bseen\(\s*"?([^")]*)$/.exec(before);
  if (asked) {
    const from = context.pos - asked[1].length;
    const quoted = asked[0].includes('"');
    const options: Completion[] = [...near.lines].map(([key, found]) => ({
      label: found.words || '(an empty line)',
      detail: found.path || undefined,
      // The key goes in, with its quotes and the bracket that closes it, wherever those are already.
      apply: (view: EditorView, _completion: Completion, start: number, end: number) => {
        const rest = view.state.sliceDoc(end, end + 2);
        const insert = `${quoted ? '' : '"'}${key}${rest.startsWith('"') ? '' : '"'}${rest === '")' || rest.startsWith(')') ? '' : ')'}`;
        view.dispatch({ changes: { from: start, to: end, insert }, selection: { anchor: start + insert.length + (rest === '")' ? 2 : rest.startsWith(')') || rest.startsWith('"') ? 1 : 0) }, userEvent: 'input.complete' });
      },
    }));
    return { from, options, validFor: /^[^")]*$/ };
  }
  const jump = /=>(<?)\s*([A-Za-z0-9_/]*)$/.exec(before);
  if (jump && (context.explicit || jump[2] !== '' || /=><?\s+$/.test(before))) {
    return { from: context.pos - jump[2].length, options: [...near.targets, ...(jump[1] ? [] : ['END'])].map((label) => ({ label })), validFor: /^[A-Za-z0-9_/]*$/ };
  }
  return null;
}

const needsGame = Decoration.mark({ class: 'talk-game', attributes: { title: 'This asks the game, so the preview cannot work it out. Where the preview should take a side, add: or preview' } });

function decorate(view: EditorView): { all: DecorationSet; keys: DecorationSet } {
  const all: Range<Decoration>[] = [];
  const keys: Range<Decoration>[] = [];
  const known = view.state.field(world, false) ?? { declared: new Map<string, Value | Data>(), values: null };
  for (const { from, to } of view.visibleRanges) {
    for (let at = from; at <= to;) {
      const line = view.state.doc.lineAt(at);
      const read = readLine(line.text, line.number - 1, line.from);
      const here = read.key ? view.state.field(games, false)?.filter((game) => game.key === read.key).map((game) => game.login) ?? [] : [];
      if (here.length > 0) all.push(Decoration.line({ class: 'talk-here', attributes: { 'data-game': `▶ ${here.join(', ')}`, title: `${here.join(', ')}: the running game is on this line` } }).range(line.from));
      for (const span of read.spans) {
        if (span.kind === 'key') { all.push(hidden.range(span.from, span.to)); keys.push(hidden.range(span.from, span.to)); }
        else all.push(marks.get(span.kind)!.range(span.from, span.to));
        // A $> line is all the game's, and says so by itself. Anywhere else, what reaches into the game is marked.
        if (span.kind === 'code' && read.kind !== 'mutation' && read.kind !== 'var' && read.kind !== 'data' && read.kind !== 'import' && gameNames(expressionIn(line.text.slice(span.from - line.from, span.to - line.from)), known.declared).length > 0) all.push(needsGame.range(span.from, span.to));
      }
      // The key in seen("...") reads as the words of its line.
      if (read.kind !== 'comment' && known.near) {
        for (const asked of line.text.matchAll(/\bseen\(\s*"([^"]+)"\s*\)/g)) {
          const start = line.from + asked.index + asked[0].indexOf('"') + 1;
          const found = known.near.lines.get(asked[1]);
          const chip = Decoration.replace({ widget: new LineChip(asked[1], found ? found.words : null, found?.path ?? '', known.near.go) }).range(start, start + asked[1].length);
          all.push(chip);
          keys.push(chip);
          // What is asked about says what the answer is now, and can be told otherwise.
          if (known.values?.seen && known.values.see && found) all.push(Decoration.widget({ widget: new SeenWidget(asked[1], known.values.seen.has(asked[1]), known.values.where, known.values.see), side: 1 }).range(line.from + asked.index + asked[0].length));
        }
      }
      // A line, a choice or a block marked once says whether it has been gone through.
      if (read.key && (read.once || read.kind === 'once') && known.values?.seen && known.values.see) all.push(Decoration.widget({ widget: new SeenWidget(read.key, known.values.seen.has(read.key), known.values.where, known.values.see), side: 1 }).range(line.to));
      const now = read.kind === 'var' && read.name ? known.values?.of.get(read.name) : undefined;
      if (now !== undefined) all.push(Decoration.widget({ widget: new ValueWidget(read.name!, now, known.values!.where, known.values!.set), side: 1 }).range(line.to));
      at = line.to + 1;
    }
  }
  return { all: Decoration.set(all, true), keys: Decoration.set(keys, true) };
}

/** True for a line that is a key and nothing else. */
function emptyKeyed(text: string): boolean {
  const read = readLine(text, 0, 0);
  return read.key !== null && text.slice(read.keyTo).trim() === '';
}

const plugin = ViewPlugin.fromClass(class {
  sets: { all: DecorationSet; keys: DecorationSet };
  constructor(view: EditorView) { this.sets = decorate(view); }
  update(update: ViewUpdate): void {
    if (update.docChanged || update.viewportChanged || update.transactions.some((tr) => tr.effects.some((effect) => effect.is(gamesAt) || effect.is(worldIs)))) this.sets = decorate(update.view);
    if (update.selectionSet || update.docChanged) this.left(update);
    // The server writes a key into a line as it is typed, and takes it out again when the line turns out to be a jump.
    // Either closes a list of lines or labels that is open, so it is opened again.
    if (update.docChanged && update.view.hasFocus && completionStatus(update.state) === null && update.transactions.some((tr) => tr.docChanged && !tr.isUserEvent('input') && !tr.isUserEvent('delete') && !tr.isUserEvent('undo') && !tr.isUserEvent('redo'))) {
      const head = update.state.selection.main.head;
      const line = update.state.doc.lineAt(head);
      const before = line.text.slice(0, head - line.from);
      if (/\bseen\(\s*"[^")]+$/.test(before) || /=><?\s*[A-Za-z0-9_/]+$/.test(before)) setTimeout(() => { if (update.view.hasFocus && completionStatus(update.view.state) === null) startCompletion(update.view); }, 0);
    }
  }
  /**
   * A line emptied of its text keeps its key while the cursor is on it, so it can be
   * rewritten in place. Once the cursor leaves an empty line, the line is gone: its key goes.
   */
  left(update: ViewUpdate): void {
    const { state, view } = update;
    if (state.readOnly) return;
    const was = state.doc.lineAt(update.changes.mapPos(update.startState.selection.main.head));
    if (was.number === state.doc.lineAt(state.selection.main.head).number || !emptyKeyed(was.text)) return;
    const at = was.from;
    setTimeout(() => {
      if (at > view.state.doc.length) return;
      const line = view.state.doc.lineAt(at);
      if (line.number === view.state.doc.lineAt(view.state.selection.main.head).number || !emptyKeyed(line.text)) return;
      const read = readLine(line.text, 0, line.from);
      view.dispatch({ changes: { from: read.keyFrom, to: read.keyTo } });
    }, 0);
  }
}, {
  decorations: (value) => value.sets.all,
  provide: (self) => EditorView.atomicRanges.of((view) => view.plugin(self)?.sets.keys ?? Decoration.none),
});

/** The line the cursor is on and where its key is, when there is one cursor and nothing selected. */
function keyAtCursor(view: EditorView): { at: number; line: { from: number; to: number }; keyFrom: number; keyTo: number } | null {
  const range = view.state.selection.main;
  if (view.state.selection.ranges.length !== 1 || !range.empty || view.state.readOnly) return null;
  const line = view.state.doc.lineAt(range.head);
  const read = readLine(line.text, line.number - 1, line.from);
  return read.key ? { at: range.head, line, keyFrom: read.keyFrom, keyTo: read.keyTo } : null;
}

/**
 * Deleting next to a hidden key would delete the key, which shows nothing on
 * screen and costs the line its place in every running game. These do what
 * the key press looks like it should instead; the server tidies the keys.
 */
const aroundKeys = Prec.high(keymap.of([
  {
    key: 'Backspace',
    run: (view) => {
      const found = keyAtCursor(view);
      if (!found || found.at < found.keyFrom || found.at > found.keyTo) return false;
      // At the start of a line's text: take indentation off first, then join it to the line above.
      const indent = found.keyFrom - found.line.from;
      const from = indent > 0 ? found.keyFrom - (indent % 4 || 4) : found.line.from - 1;
      if (from < 0) return true;
      view.dispatch({ changes: { from, to: found.keyFrom }, selection: { anchor: found.keyTo - (found.keyFrom - from) }, scrollIntoView: true, userEvent: 'delete.backward' });
      return true;
    },
  },
  {
    key: 'Enter',
    run: (view) => {
      const found = keyAtCursor(view);
      // At the start of a line's text: the new line goes above, and the line keeps its key.
      if (!found || found.at < found.keyFrom || found.at > found.keyTo || found.keyTo >= found.line.to) return false;
      const insert = '\n' + view.state.doc.sliceString(found.line.from, found.keyFrom);
      view.dispatch({ changes: { from: found.keyFrom, insert }, selection: { anchor: found.keyTo + insert.length }, scrollIntoView: true, userEvent: 'input' });
      return true;
    },
  },
  {
    key: 'Delete',
    run: (view) => {
      const found = keyAtCursor(view);
      if (!found || found.at < found.keyFrom || found.at >= found.keyTo) return false;
      // In front of the key: delete the first character of the text, not the key.
      if (found.keyTo >= found.line.to) return false;
      view.dispatch({ changes: { from: found.keyTo, to: found.keyTo + 1 }, userEvent: 'delete.forward' });
      return true;
    },
  },
]));

/** Colours, hidden keys, and a clipboard that carries no keys either way. */
export function talk(): Extension {
  return [games, world, plugin, aroundKeys, autocompletion({ override: [complete], activateOnTyping: true, icons: false }), EditorView.clipboardOutputFilter.of(withoutKeys), EditorView.clipboardInputFilter.of(withoutKeys), EditorState.languageData.of(() => [{ commentTokens: { line: '#' } }])];
}

/** What is wrong with a dialogue file, as the editor's other checks report it. */
export function talkProblems(text: string): Problem[] {
  return parse(text).problems.slice(0, 100).map((problem) => ({ ...problem, to: Math.min(problem.to, text.length), severity: 'error' as const }));
}
