// Runs the adapter headless against two grammars: a hand-written Dialogue
// Manager grammar (custom-language case) and Shiki's packaged GDScript grammar
// (real-world case), then checks incremental updates against a fresh pass.
import { readFile } from 'node:fs/promises';
import { EditorState } from '@codemirror/state';
import gdscriptLangs from '@shikijs/langs/gdscript';
import { loadTextMateGrammar, textMateHighlight } from './textmate-adapter.mjs';
import { samples, dialogue } from './samples.mjs';

const onigWasm = (await readFile('node_modules/vscode-oniguruma/release/onig.wasm')).buffer;
const dialogueGrammar = JSON.parse(await readFile('grammars/dialogue.tmLanguage.json', 'utf8'));
const grammars = { 'source.dialogue': dialogueGrammar };
for (const lang of gdscriptLangs) grammars[lang.scopeName] = lang;

function dump(state, field) {
  const out = [];
  const iter = state.field(field).decorations.iter();
  for (; iter.value; iter.next()) out.push(`${iter.from}-${iter.to}:${iter.value.spec.class}`);
  return out;
}

for (const [scopeName, text, edit] of [
  ['source.dialogue', dialogue.repeat(200), { find: 'Hello', insert: '# now a comment ' }],
  ['source.gdscript', samples.gdscript.repeat(200), { find: 'health -= amount', insert: '"""open a multi-line string\n' }],
]) {
  const grammar = await loadTextMateGrammar({ onigWasm, grammars, scopeName });
  const stats = { linesTokenized: 0 };
  const field = textMateHighlight(grammar, stats);
  const t0 = performance.now();
  let state = EditorState.create({ doc: text, extensions: [field] });
  const fullMs = performance.now() - t0;
  const first = dump(state, field);
  console.log(`\n${scopeName}: ${state.doc.lines} lines, ${first.length} tokens, full pass ${fullMs.toFixed(1)} ms`);
  const firstLine = state.doc.line(3);
  console.log('  line 3 tokens:', first.filter((t) => { const from = +t.split('-')[0]; return from >= firstLine.from && from < firstLine.to; })
    .map((t) => { const [range, cls] = t.split(':'); const [a, b] = range.split('-').map(Number); return `${cls}"${state.doc.sliceString(a, b)}"`; }).join(' '));

  // One edit in the middle of the document.
  const at = text.indexOf(edit.find, text.length / 2);
  stats.linesTokenized = 0;
  const t1 = performance.now();
  state = state.update({ changes: { from: at, insert: edit.insert } }).state;
  const editMs = performance.now() - t1;
  const incremental = dump(state, field);
  const check = textMateHighlight(grammar);
  const expected = dump(EditorState.create({ doc: state.doc, extensions: [check] }), check);
  console.log(`  edit ${JSON.stringify(edit.insert)}: re-tokenized ${stats.linesTokenized} of ${state.doc.lines} lines in ${editMs.toFixed(2)} ms; matches fresh pass: ${JSON.stringify(incremental) === JSON.stringify(expected)}`);
}
console.log(`\nadapter size: ${(await readFile('textmate-adapter.mjs', 'utf8')).split('\n').length} lines`);
