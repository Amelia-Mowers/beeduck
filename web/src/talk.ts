// What the editor does for a BeeDuck Talk file: colour it, mark what is wrong
// with it, and keep the keys out of sight. A key is in the text (the game finds
// its place by it) but it is the server's to write, so here it is hidden,
// stepped over by the cursor, and left out of anything copied or pasted.
import { EditorState, type Extension, Prec, type Range, StateEffect, StateField } from '@codemirror/state';
import { Decoration, type DecorationSet, EditorView, keymap, ViewPlugin, type ViewUpdate } from '@codemirror/view';
import { parse, readLine, type SpanKind, withoutKeys } from '../../shared/talk.ts';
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

function decorate(view: EditorView): { all: DecorationSet; keys: DecorationSet } {
  const all: Range<Decoration>[] = [];
  const keys: Range<Decoration>[] = [];
  for (const { from, to } of view.visibleRanges) {
    for (let at = from; at <= to;) {
      const line = view.state.doc.lineAt(at);
      const read = readLine(line.text, line.number - 1, line.from);
      const here = read.key ? view.state.field(games, false)?.filter((game) => game.key === read.key).map((game) => game.login) ?? [] : [];
      if (here.length > 0) all.push(Decoration.line({ class: 'talk-here', attributes: { 'data-game': `▶ ${here.join(', ')}`, title: `${here.join(', ')}: the running game is on this line` } }).range(line.from));
      for (const span of read.spans) {
        if (span.kind === 'key') { all.push(hidden.range(span.from, span.to)); keys.push(hidden.range(span.from, span.to)); }
        else all.push(marks.get(span.kind)!.range(span.from, span.to));
      }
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
    if (update.docChanged || update.viewportChanged || update.transactions.some((tr) => tr.effects.some((effect) => effect.is(gamesAt)))) this.sets = decorate(update.view);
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
  return [games, plugin, aroundKeys, EditorView.clipboardOutputFilter.of(withoutKeys), EditorView.clipboardInputFilter.of(withoutKeys), EditorState.languageData.of(() => [{ commentTokens: { line: '#' } }])];
}

/** What is wrong with a dialogue file, as the editor's other checks report it. */
export function talkProblems(text: string): Problem[] {
  return parse(text).problems.slice(0, 100).map((problem) => ({ ...problem, to: Math.min(problem.to, text.length), severity: 'error' as const }));
}
