// Quick test 4: a TextMate grammar adapter for CodeMirror 6.
// vscode-textmate tokenizes one line at a time and hands back a rule stack to
// carry into the next line. The adapter keeps one stack per line in a
// StateField, re-tokenizes from the first edited line, and stops as soon as a
// line's end stack matches what it was before the edit.
import { StateField } from '@codemirror/state';
import { Decoration, EditorView } from '@codemirror/view';
import textmate from 'vscode-textmate';
import oniguruma from 'vscode-oniguruma';

const { Registry, INITIAL } = textmate;

// TextMate scope prefix -> CSS class. Longest matching prefix wins.
const SCOPE_CLASSES = [
  ['comment', 'tm-comment'], ['string', 'tm-string'], ['constant.numeric', 'tm-number'],
  ['constant', 'tm-constant'], ['keyword', 'tm-keyword'], ['storage', 'tm-keyword'],
  ['entity.name.function', 'tm-function'], ['entity.name.tag', 'tm-tag'],
  ['entity.name', 'tm-name'], ['support', 'tm-function'], ['variable', 'tm-variable'],
  ['punctuation', 'tm-punctuation'],
];

function classFor(scopes) {
  for (let i = scopes.length - 1; i >= 0; i--) {
    let best = null;
    for (const [prefix, cls] of SCOPE_CLASSES) {
      if ((scopes[i] === prefix || scopes[i].startsWith(prefix + '.')) && (!best || prefix.length > best[0].length)) best = [prefix, cls];
    }
    if (best) return best[1];
  }
  return null;
}

const marks = new Map();
const mark = (cls) => marks.get(cls) ?? marks.set(cls, Decoration.mark({ class: cls })).get(cls);

/** Load a grammar. `grammars` maps scope name -> parsed tmLanguage JSON. */
export async function loadTextMateGrammar({ onigWasm, grammars, scopeName }) {
  await oniguruma.loadWASM(onigWasm);
  const registry = new Registry({
    onigLib: Promise.resolve({
      createOnigScanner: (patterns) => new oniguruma.OnigScanner(patterns),
      createOnigString: (s) => new oniguruma.OnigString(s),
    }),
    loadGrammar: async (scope) => grammars[scope] ?? null,
  });
  return registry.loadGrammar(scopeName);
}

/** A CodeMirror 6 extension that highlights with the given grammar. */
export function textMateHighlight(grammar, stats = { linesTokenized: 0 }) {
  function tokenize(doc, fromLine, stacks, stopAt) {
    // stopAt(lineNumber, stack) -> true when the rest of the document is unchanged.
    const ranges = [];
    let stack = fromLine > 1 ? stacks[fromLine - 2] : INITIAL;
    let line = fromLine;
    for (; line <= doc.lines; line++) {
      const { from, text } = doc.line(line);
      const result = grammar.tokenizeLine(text, stack);
      stats.linesTokenized++;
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

  return StateField.define({
    create(state) {
      const stacks = [];
      const { ranges } = tokenize(state.doc, 1, stacks);
      return { stacks, decorations: Decoration.set(ranges) };
    },
    update(value, tr) {
      if (!tr.docChanged) return value;
      const doc = tr.state.doc;
      let firstLine = Infinity, lastLine = 0;
      tr.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
        firstLine = Math.min(firstLine, doc.lineAt(fromB).number);
        lastLine = Math.max(lastLine, doc.lineAt(toB).number);
      });
      const delta = doc.lines - tr.startState.doc.lines;
      const old = value.stacks;
      const stacks = old.slice(0, firstLine - 1);
      const { ranges, nextLine } = tokenize(doc, firstLine, stacks,
        (line, stack) => line >= lastLine && old[line - 1 - delta] && stack.equals(old[line - 1 - delta]));
      for (let line = nextLine; line <= doc.lines; line++) stacks[line - 1] = old[line - 1 - delta];
      const from = doc.line(firstLine).from;
      const to = nextLine > doc.lines ? doc.length : doc.line(nextLine).from;
      const decorations = value.decorations.map(tr.changes).update({
        filterFrom: from, filterTo: to, filter: (a, b) => a >= to && b > to, add: ranges, sort: true,
      });
      return { stacks, decorations };
    },
    provide: (field) => EditorView.decorations.from(field, (value) => value.decorations),
  });
}

export const textMateTheme = EditorView.baseTheme({
  '.tm-comment': { color: '#6a737d', fontStyle: 'italic' },
  '.tm-string': { color: '#0a7f4f' },
  '.tm-number, .tm-constant': { color: '#b35900' },
  '.tm-keyword': { color: '#b3262f' },
  '.tm-function, .tm-tag': { color: '#6f42c1' },
  '.tm-name': { color: '#005cc5', fontWeight: '600' },
  '.tm-variable': { color: '#8a5a00' },
  '.tm-punctuation': { color: '#57606a' },
});
