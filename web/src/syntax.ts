// Tree-sitter in CodeMirror 6. One engine for every language: a grammar is a
// compiled parser (.wasm) plus a highlight query (.scm), and nothing here knows
// about any particular language.
//
// The parse tree lives with the editor view. Each change is applied to the
// tree as an edit and the text is re-parsed incrementally, reusing everything
// the edit did not touch. Highlighting queries only the visible lines.
//
// A language embedded in another (a script inside HTML) is handled the way
// Tree-sitter intends: the outer grammar's injection query says which ranges
// belong to which language, and those ranges are parsed with that grammar as a
// layer on top.
import { Edit, Language, Parser, Query, type Tree } from 'web-tree-sitter';
import { Facet, StateEffect, type ChangeSet, type Extension, type Text } from '@codemirror/state';
import { Decoration, type DecorationSet, type EditorView, ViewPlugin, type ViewUpdate } from '@codemirror/view';

export type Grammar = { id: string; language: Language; query: Query; injections: Query | null };
/** An embedded language's parse of its ranges. */
export type Layer = { grammar: Grammar; tree: Tree };
export type Mark = { from: number; to: number; message: string };
/** Reads one of the grammar files by name: `<id>.wasm`, `<id>.scm`, `<id>.injections.scm`, `index.json`, `web-tree-sitter.wasm`. */
export type Reader = (file: string) => Promise<Uint8Array>;

let runtime: Promise<void> | null = null;
const loading = new Map<string, Promise<Grammar>>();
const loaded = new Map<string, Grammar>();
let index: Promise<Set<string>> | null = null;

/** The ids of the grammars there are, so an embedded language is only fetched if it exists. */
function available(read: Reader): Promise<Set<string>> {
  index ??= read('index.json')
    .then((bytes) => new Set((JSON.parse(new TextDecoder().decode(bytes)) as { id: string }[]).map((entry) => entry.id)))
    .catch(() => { index = null; return new Set<string>(); });
  return index;
}

/** Load a grammar once. A failed load is forgotten so it can be tried again. */
export function loadGrammar(id: string, read: Reader): Promise<Grammar> {
  let grammar = loading.get(id);
  if (!grammar) {
    grammar = (async () => {
      runtime ??= read('web-tree-sitter.wasm').then((wasmBinary) => Parser.init({ wasmBinary }));
      await runtime;
      const [wasm, query, injections] = await Promise.all([read(`${id}.wasm`), read(`${id}.scm`), read(`${id}.injections.scm`).catch(() => new Uint8Array())]);
      const language = await Language.load(wasm);
      const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
      let injectionQuery: Query | null = null;
      // Embedded languages are an extra; a query this runtime cannot use is skipped.
      try { if (text(injections).trim()) injectionQuery = new Query(language, text(injections)); } catch { /* highlight the outer language only */ }
      const made: Grammar = { id, language, query: new Query(language, text(query)), injections: injectionQuery };
      loaded.set(id, made);
      return made;
    })();
    grammar.catch(() => {
      loading.delete(id);
      runtime?.catch(() => { runtime = null; });
    });
    loading.set(id, grammar);
  }
  return grammar;
}

// ---- highlighting ---------------------------------------------------------

// Capture name -> CSS class. The longest matching prefix wins, so
// `variable.parameter` can differ from `variable`. Names not listed stay plain.
const CLASSES: Record<string, string> = {
  comment: 'ts-comment',
  string: 'ts-string', 'string.escape': 'ts-constant', 'string.special': 'ts-constant', 'string.special.key': 'ts-property', escape: 'ts-constant', character: 'ts-string',
  number: 'ts-number', float: 'ts-number',
  constant: 'ts-constant', boolean: 'ts-constant', 'variable.builtin': 'ts-constant',
  keyword: 'ts-keyword', conditional: 'ts-keyword', repeat: 'ts-keyword', include: 'ts-keyword', exception: 'ts-keyword',
  function: 'ts-function', method: 'ts-function', constructor: 'ts-function',
  type: 'ts-type', tag: 'ts-type', namespace: 'ts-type', module: 'ts-type',
  attribute: 'ts-attribute', 'tag.attribute': 'ts-attribute',
  property: 'ts-property', field: 'ts-property', label: 'ts-property',
  'variable.parameter': 'ts-parameter', parameter: 'ts-parameter',
  operator: 'ts-operator', punctuation: 'ts-punctuation',
};

function classFor(capture: string): string | null {
  for (let name = capture; ; name = name.slice(0, name.lastIndexOf('.'))) {
    if (Object.hasOwn(CLASSES, name)) return CLASSES[name];
    if (!name.includes('.')) return null;
  }
}

/**
 * What to colour between `from` and `to`. When several patterns capture the
 * same node the last one in the query file wins, as in Tree-sitter's own
 * highlighter, so queries list general rules first and specific ones after.
 */
export function highlights(grammar: Grammar, tree: Tree, from: number, to: number): { from: number; to: number; cls: string }[] {
  const winners = new Map<string, { from: number; to: number; cls: string | null; pattern: number }>();
  for (const { node, name, patternIndex } of grammar.query.captures(tree.rootNode, { startIndex: from, endIndex: to })) {
    if (name.startsWith('_') || node.endIndex <= node.startIndex) continue;
    const key = `${node.startIndex}:${node.endIndex}`;
    const current = winners.get(key);
    if (!current || patternIndex >= current.pattern) winners.set(key, { from: node.startIndex, to: node.endIndex, cls: classFor(name), pattern: patternIndex });
  }
  const ranges: { from: number; to: number; cls: string }[] = [];
  for (const { from: start, to: end, cls } of winners.values()) if (cls) ranges.push({ from: start, to: end, cls });
  return ranges.sort((a, b) => a.from - b.from || b.to - a.to);
}

// ---- embedded languages ---------------------------------------------------

/**
 * Parse the ranges the grammar's injection query assigns to other languages.
 * `lookup` returns a loaded grammar for a language name, or undefined; names
 * it could not resolve are returned in `missing` so they can be loaded.
 * One level deep: a language embedded in an embedded language is not followed.
 */
export function embedded(grammar: Grammar, tree: Tree, text: string, parser: Parser, lookup: (name: string) => Grammar | undefined): { layers: Layer[]; missing: string[] } {
  const layers: Layer[] = [];
  const missing = new Set<string>();
  if (!grammar.injections) return { layers, missing: [] };
  const ranges = new Map<string, { startIndex: number; endIndex: number; startPosition: { row: number; column: number }; endPosition: { row: number; column: number } }[]>();
  for (const match of grammar.injections.matches(tree.rootNode)) {
    let name = match.setProperties?.['injection.language'] ?? null;
    for (const capture of match.captures) if (capture.name === 'injection.language') name = capture.node.text;
    if (!name || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(name)) continue;
    for (const { name: captureName, node } of match.captures) {
      if (captureName !== 'injection.content' || node.endIndex <= node.startIndex) continue;
      let list = ranges.get(name);
      if (!list) ranges.set(name, list = []);
      list.push({ startIndex: node.startIndex, endIndex: node.endIndex, startPosition: node.startPosition, endPosition: node.endPosition });
    }
  }
  for (const [name, list] of ranges) {
    const inner = lookup(name);
    if (!inner) {
      missing.add(name);
      continue;
    }
    list.sort((a, b) => a.startIndex - b.startIndex);
    const includedRanges = list.filter((range, i) => i === 0 || range.startIndex >= list[i - 1].endIndex);
    parser.setLanguage(inner.language);
    const innerTree = parser.parse(text, null, { includedRanges });
    if (innerTree) layers.push({ grammar: inner, tree: innerTree });
  }
  return { layers, missing: [...missing] };
}

// ---- errors ---------------------------------------------------------------

/** Places where the text does not fit the grammar. */
export function syntaxErrors(tree: Tree, limit = 50): Mark[] {
  const found: Mark[] = [];
  if (!tree.rootNode.hasError) return found;
  const cursor = tree.walk();
  const visit = (): void => {
    do {
      const node = cursor.currentNode;
      if (node.isMissing) found.push({ from: node.startIndex, to: node.endIndex, message: `Something is missing here: ${node.type}` });
      else if (node.isError) found.push({ from: node.startIndex, to: node.endIndex, message: 'This does not fit the syntax' });
      else if (node.hasError && cursor.gotoFirstChild()) {
        visit();
        cursor.gotoParent();
      }
    } while (found.length < limit && cursor.gotoNextSibling());
  };
  visit();
  cursor.delete();
  return found;
}

// ---- incremental parsing --------------------------------------------------

const point = (doc: Text, at: number): { row: number; column: number } => {
  const line = doc.lineAt(at);
  return { row: line.number - 1, column: at - line.from };
};

/** Tell the tree what changed, so the next parse can reuse the rest. */
export function editTree(tree: Tree, changes: ChangeSet, before: Text, after: Text): void {
  // Changes come in document order. Once the earlier ones are applied,
  // everything before this one is already in its final place, so its start is
  // read from the new document and its old end is worked out from there.
  changes.iterChanges((fromA, toA, fromB, toB) => {
    const start = point(after, fromB);
    const oldStartLine = before.lineAt(fromA);
    const oldEndLine = before.lineAt(toA);
    const rows = oldEndLine.number - oldStartLine.number;
    tree.edit(new Edit({
      startIndex: fromB, oldEndIndex: fromB + (toA - fromA), newEndIndex: toB,
      startPosition: start,
      oldEndPosition: { row: start.row + rows, column: rows === 0 ? start.column + (toA - fromA) : toA - oldEndLine.from },
      newEndPosition: point(after, toB),
    }));
  });
}

// ---- the editor extension -------------------------------------------------

type Setup = { grammar: Grammar; read: Reader };
const setupOf = Facet.define<Setup, Setup | null>({ combine: (values) => values[0] ?? null });
/** An embedded language finished loading: parse its ranges and repaint. */
const languageArrived = StateEffect.define<null>();
const marks = new Map<string, Decoration>();
const mark = (cls: string): Decoration => {
  let decoration = marks.get(cls);
  if (!decoration) marks.set(cls, decoration = Decoration.mark({ class: cls }));
  return decoration;
};

class SyntaxView {
  decorations: DecorationSet = Decoration.none;
  private setup: Setup | null = null;
  private parser: Parser | null = null;
  private innerParser: Parser | null = null;
  private tree: Tree | null = null;
  private layers: Layer[] = [];
  private wanted = new Set<string>();
  private alive = true;

  constructor(view: EditorView) {
    this.start(view);
  }

  private start(view: EditorView): void {
    this.stop();
    this.setup = view.state.facet(setupOf);
    if (this.setup) {
      this.parser = new Parser();
      this.parser.setLanguage(this.setup.grammar.language);
      this.innerParser = new Parser();
      this.tree = this.parser.parse(view.state.doc.toString());
      this.embed(view);
    }
    this.paint(view);
  }

  private stop(): void {
    for (const layer of this.layers) layer.tree.delete();
    this.layers = [];
    this.tree?.delete();
    this.parser?.delete();
    this.innerParser?.delete();
    this.tree = this.parser = this.innerParser = null;
  }

  /** Parse embedded languages, and fetch any that are available but not loaded yet. */
  private embed(view: EditorView): void {
    for (const layer of this.layers) layer.tree.delete();
    this.layers = [];
    if (!this.setup?.grammar.injections || !this.tree || !this.innerParser) return;
    const { layers, missing } = embedded(this.setup.grammar, this.tree, view.state.doc.toString(), this.innerParser, (name) => loaded.get(name));
    this.layers = layers;
    const { read } = this.setup;
    for (const name of missing) {
      if (this.wanted.has(name)) continue;
      this.wanted.add(name);
      void available(read).then((ids) => (ids.has(name) ? loadGrammar(name, read) : null)).then((grammar) => {
        if (grammar && this.alive) view.dispatch({ effects: languageArrived.of(null) });
      }, () => { /* the outer language still highlights */ });
    }
  }

  update(update: ViewUpdate): void {
    if (update.state.facet(setupOf) !== this.setup) return this.start(update.view);
    const arrived = update.transactions.some((tr) => tr.effects.some((effect) => effect.is(languageArrived)));
    if (update.docChanged && this.tree && this.parser) {
      editTree(this.tree, update.changes, update.startState.doc, update.state.doc);
      const next = this.parser.parse(update.state.doc.toString(), this.tree);
      if (next) {
        this.tree.delete();
        this.tree = next;
      }
    }
    if (update.docChanged || arrived) this.embed(update.view);
    if (update.docChanged || update.viewportChanged || arrived) this.paint(update.view);
  }

  private paint(view: EditorView): void {
    if (!this.setup || !this.tree) {
      this.decorations = Decoration.none;
      return;
    }
    const ranges = [];
    for (const visible of view.visibleRanges) {
      for (const { grammar, tree } of [{ grammar: this.setup.grammar, tree: this.tree }, ...this.layers]) {
        for (const { from, to, cls } of highlights(grammar, tree, visible.from, visible.to)) {
          ranges.push(mark(cls).range(Math.max(from, visible.from), Math.min(to, visible.to)));
        }
      }
    }
    this.decorations = Decoration.set(ranges.filter((range) => range.to > range.from), true);
  }

  errors(): Mark[] {
    if (!this.tree) return [];
    return [...syntaxErrors(this.tree), ...this.layers.flatMap((layer) => syntaxErrors(layer.tree))].sort((a, b) => a.from - b.from);
  }

  destroy(): void {
    this.alive = false;
    this.stop();
  }
}

const syntaxPlugin = ViewPlugin.fromClass(SyntaxView, { decorations: (plugin) => plugin.decorations });

/** Highlight with this grammar and keep its parse tree for error marks. */
export function syntax(grammar: Grammar, read: Reader): Extension {
  return [setupOf.of({ grammar, read }), syntaxPlugin];
}

/** Syntax errors in the view's current text, or none when it has no grammar. */
export function syntaxErrorsIn(view: EditorView): Mark[] {
  return view.plugin(syntaxPlugin)?.errors() ?? [];
}
