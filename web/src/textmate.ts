// TextMate grammars as CodeMirror 6 highlighting. vscode-textmate tokenizes a
// line at a time and returns a rule stack to carry into the next line. This
// keeps one stack per line, re-tokenizes from the first edited line, and stops
// once a line's end stack matches what it was before the edit.
import { StateField, type Extension, type Range, type Text } from '@codemirror/state';
import { Decoration, type DecorationSet, EditorView } from '@codemirror/view';
import { INITIAL, Registry, type IGrammar, type IRawGrammar, type StateStack } from 'vscode-textmate';
import { loadWASM, OnigScanner, OnigString } from 'vscode-oniguruma';

// TextMate scope prefix -> CSS class. The longest matching prefix wins.
const SCOPE_CLASSES: [string, string][] = [
  ['comment', 'tm-comment'], ['string', 'tm-string'], ['constant.numeric', 'tm-number'],
  ['constant', 'tm-constant'], ['keyword', 'tm-keyword'], ['storage', 'tm-keyword'],
  ['entity.name.function', 'tm-function'], ['entity.name.tag', 'tm-tag'],
  ['entity.name', 'tm-name'], ['support', 'tm-function'], ['variable', 'tm-variable'],
  ['punctuation', 'tm-punctuation'],
];

function classFor(scopes: string[]): string | null {
  for (let i = scopes.length - 1; i >= 0; i--) {
    let best: [string, string] | null = null;
    for (const entry of SCOPE_CLASSES) {
      const [prefix] = entry;
      if ((scopes[i] === prefix || scopes[i].startsWith(prefix + '.')) && (!best || prefix.length > best[0].length)) best = entry;
    }
    if (best) return best[1];
  }
  return null;
}

const marks = new Map<string, Decoration>();
function mark(cls: string): Decoration {
  let decoration = marks.get(cls);
  if (!decoration) marks.set(cls, decoration = Decoration.mark({ class: cls }));
  return decoration;
}

let onig: Promise<void> | null = null;

/** Load a grammar. `grammars` maps scope name -> parsed tmLanguage JSON. */
export async function loadTextMateGrammar(onigWasmUrl: string, grammars: Record<string, IRawGrammar>, scopeName: string): Promise<IGrammar> {
  onig ??= fetch(onigWasmUrl).then((res) => res.arrayBuffer()).then((wasm) => loadWASM(wasm));
  await onig;
  const registry = new Registry({
    onigLib: Promise.resolve({
      createOnigScanner: (patterns: string[]) => new OnigScanner(patterns),
      createOnigString: (text: string) => new OnigString(text),
    }),
    loadGrammar: async (scope) => grammars[scope] ?? null,
  });
  const grammar = await registry.loadGrammar(scopeName);
  if (!grammar) throw new Error(`No grammar for ${scopeName}`);
  return grammar;
}

type Highlighted = { stacks: StateStack[]; decorations: DecorationSet };

export function textMateHighlight(grammar: IGrammar): Extension {
  function tokenize(doc: Text, fromLine: number, stacks: StateStack[], stopAt?: (line: number, stack: StateStack) => boolean) {
    const ranges: Range<Decoration>[] = [];
    let stack = fromLine > 1 ? stacks[fromLine - 2] : INITIAL;
    let line = fromLine;
    for (; line <= doc.lines; line++) {
      const { from, text } = doc.line(line);
      const result = grammar.tokenizeLine(text, stack);
      for (const token of result.tokens) {
        const cls = classFor(token.scopes);
        const end = Math.min(token.endIndex, text.length);
        if (cls && end > token.startIndex) ranges.push(mark(cls).range(from + token.startIndex, from + end));
      }
      stack = result.ruleStack;
      const done = stopAt?.(line, stack);
      stacks[line - 1] = stack;
      if (done) { line++; break; }
    }
    return { ranges, nextLine: line };
  }

  const field = StateField.define<Highlighted>({
    create(state) {
      const stacks: StateStack[] = [];
      const { ranges } = tokenize(state.doc, 1, stacks);
      return { stacks, decorations: Decoration.set(ranges) };
    },
    update(value, tr) {
      if (!tr.docChanged) return value;
      const doc = tr.state.doc;
      let firstLine = Infinity, lastLine = 0;
      tr.changes.iterChangedRanges((_fromA, _toA, fromB, toB) => {
        firstLine = Math.min(firstLine, doc.lineAt(fromB).number);
        lastLine = Math.max(lastLine, doc.lineAt(toB).number);
      });
      const delta = doc.lines - tr.startState.doc.lines;
      const old = value.stacks;
      const stacks = old.slice(0, firstLine - 1);
      const { ranges, nextLine } = tokenize(doc, firstLine, stacks, (line, stack) => {
        const before = old[line - 1 - delta];
        return line >= lastLine && before !== undefined && stack.equals(before);
      });
      for (let line = nextLine; line <= doc.lines; line++) stacks[line - 1] = old[line - 1 - delta];
      const from = doc.line(firstLine).from;
      const to = nextLine > doc.lines ? doc.length : doc.line(nextLine).from;
      const decorations = value.decorations.map(tr.changes).update({
        filterFrom: from, filterTo: to, filter: (a, b) => a >= to && b > to, add: ranges, sort: true,
      });
      return { stacks, decorations };
    },
    provide: (f) => EditorView.decorations.from(f, (value) => value.decorations),
  });
  return field;
}
