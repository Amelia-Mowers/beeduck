// Browser version of quick tests 4 and 5: both wasm runtimes and their
// grammars are fetched as static files; esbuild only bundles the JS.
import { EditorView, basicSetup } from 'codemirror';
import { Parser, Language } from 'web-tree-sitter';
import { loadTextMateGrammar, textMateHighlight, textMateTheme } from './textmate-adapter.mjs';
import { samples, dialogue } from './samples.mjs';

const report = [];
const log = (line) => { report.push(line); document.querySelector('#report').textContent = report.join('\n'); };

try {
  // TextMate
  const onigWasm = await (await fetch('node_modules/vscode-oniguruma/release/onig.wasm')).arrayBuffer();
  const dialogueGrammar = await (await fetch('grammars/dialogue.tmLanguage.json')).json();
  const grammar = await loadTextMateGrammar({ onigWasm, grammars: { 'source.dialogue': dialogueGrammar }, scopeName: 'source.dialogue' });
  new EditorView({ doc: dialogue, parent: document.querySelector('#dialogue'), extensions: [basicSetup, textMateHighlight(grammar), textMateTheme] });
  log(`textmate: ${document.querySelectorAll('#dialogue [class*="tm-"]').length} highlighted spans in the DOM`);

  // Tree-sitter
  await Parser.init({ locateFile: (name) => `node_modules/web-tree-sitter/${name}` });
  for (const [name, url] of [
    ['json', 'node_modules/tree-sitter-json/tree-sitter-json.wasm'],
    ['javascript', 'node_modules/tree-sitter-javascript/tree-sitter-javascript.wasm'],
    ['yaml', 'node_modules/@tree-sitter-grammars/tree-sitter-yaml/tree-sitter-yaml.wasm'],
    ['gdscript', 'grammars/tree-sitter-gdscript.wasm'],
  ]) {
    const t0 = performance.now();
    const language = await Language.load(url);
    const parser = new Parser();
    parser.setLanguage(language);
    const tree = parser.parse(samples[name]);
    log(`tree-sitter ${name}: loaded in ${(performance.now() - t0).toFixed(1)} ms, root=${tree.rootNode.type}, hasError=${tree.rootNode.hasError}`);
    if (name === 'gdscript') {
      const status = document.createElement('div');
      const update = (text) => { status.textContent = `Tree-sitter: ${parser.parse(text).rootNode.hasError ? 'syntax error' : 'well-formed'}`; };
      new EditorView({ doc: samples.gdscript, parent: document.querySelector('#gdscript'), extensions: [basicSetup, EditorView.updateListener.of((u) => { if (u.docChanged) update(u.state.doc.toString()); })] });
      document.querySelector('#gdscript').append(status);
      update(samples.gdscript);
    }
  }
  log('DONE ok');
} catch (error) {
  log(`DONE failed: ${error.stack ?? error}`);
}
