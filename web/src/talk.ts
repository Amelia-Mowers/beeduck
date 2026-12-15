// What the editor does for a BeeDuck Talk file: colour it, mark what is wrong
// with it, and keep the keys out of sight. A key is in the text (the game finds
// its place by it) but it is the server's to write, so here it is hidden,
// stepped over by the cursor, and left out of anything copied or pasted.
import { EditorState, type Extension, Prec, type Range, StateEffect, StateField } from '@codemirror/state';
import { Decoration, type DecorationSet, EditorView, keymap, ViewPlugin, type ViewUpdate, WidgetType } from '@codemirror/view';
import { parse, readLine, type SpanKind, withoutKeys } from '../../shared/talk.ts';
import { asLiteral, gameNames, kindOf, literal, toText, type Value } from '../../shared/talk-expr.ts';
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
  declared: ReadonlyMap<string, Value>;
  values: { where: string; of: ReadonlyMap<string, Value>; set: (name: string, value: Value) => void } | null;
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

const needsGame = Decoration.mark({ class: 'talk-game', attributes: { title: 'This asks the game, so the preview cannot work it out. Where the preview should take a side, add: or preview' } });
/** The expression inside a piece of code as it is written in a line: {{ this }}, [if this], [show_if this]. */
const inner = (code: string): string => code.replace(/^\{\{|\}\}$/g, '').replace(/^\[(?:show_if|if)\b|\]$/g, '');

function decorate(view: EditorView): { all: DecorationSet; keys: DecorationSet } {
  const all: Range<Decoration>[] = [];
  const keys: Range<Decoration>[] = [];
  const known = view.state.field(world, false) ?? { declared: new Map<string, Value>(), values: null };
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
        if (span.kind === 'code' && read.kind !== 'mutation' && read.kind !== 'var' && gameNames(inner(line.text.slice(span.from - line.from, span.to - line.from)), known.declared).length > 0) all.push(needsGame.range(span.from, span.to));
      }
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
  return [games, world, plugin, aroundKeys, EditorView.clipboardOutputFilter.of(withoutKeys), EditorView.clipboardInputFilter.of(withoutKeys), EditorState.languageData.of(() => [{ commentTokens: { line: '#' } }])];
}

/** What is wrong with a dialogue file, as the editor's other checks report it. */
export function talkProblems(text: string): Problem[] {
  return parse(text).problems.slice(0, 100).map((problem) => ({ ...problem, to: Math.min(problem.to, text.length), severity: 'error' as const }));
}
