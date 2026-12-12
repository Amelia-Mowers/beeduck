// Quick test 5: do mainstream Tree-sitter grammars load through the wasm
// runtime (the same one a browser uses) with no build step of our own?
import { readFile } from 'node:fs/promises';
import { Parser, Language, Query } from 'web-tree-sitter';
import { samples, broken } from './samples.mjs';

const grammars = {
  json: ['node_modules/tree-sitter-json/tree-sitter-json.wasm', 'node_modules/tree-sitter-json/queries/highlights.scm', 'npm prebuilt'],
  javascript: ['node_modules/tree-sitter-javascript/tree-sitter-javascript.wasm', 'node_modules/tree-sitter-javascript/queries/highlights.scm', 'npm prebuilt'],
  yaml: ['node_modules/@tree-sitter-grammars/tree-sitter-yaml/tree-sitter-yaml.wasm', 'node_modules/@tree-sitter-grammars/tree-sitter-yaml/queries/highlights.scm', 'npm prebuilt'],
  gdscript: ['grammars/tree-sitter-gdscript.wasm', null, 'built here: tree-sitter build --wasm'],
};

function countErrors(node) {
  let n = node.isError || node.isMissing ? 1 : 0;
  for (const child of node.children) n += countErrors(child);
  return n;
}

await Parser.init();
for (const [name, [wasm, queryPath, origin]] of Object.entries(grammars)) {
  const t0 = performance.now();
  const language = await Language.load(await readFile(wasm));
  const loadMs = performance.now() - t0;
  const parser = new Parser();
  parser.setLanguage(language);
  const tree = parser.parse(samples[name]);
  let captures = 'no query file in package';
  if (queryPath) {
    try {
      const query = new Query(language, await readFile(queryPath, 'utf8'));
      captures = `${query.captures(tree.rootNode).length} highlight captures`;
    } catch (e) {
      captures = `query failed: ${e.message.split('\n')[0]}`;
    }
  }
  console.log(`${name.padEnd(11)} ${origin.padEnd(38)} abi ${language.abiVersion}  load ${loadMs.toFixed(1)} ms  root=${tree.rootNode.type}  errors=${countErrors(tree.rootNode)}  ${captures}`);
  if (broken[name]) {
    const bad = parser.parse(broken[name]);
    console.log(`${''.padEnd(11)} broken sample -> errors=${countErrors(bad.rootNode)}${countErrors(bad.rootNode) ? '' : '  <- grammar accepts what the compiler rejects'}`);
  }
  // Incremental re-parse after an edit, as the editor would do per keystroke.
  const edited = samples[name].replace('30', '300');
  if (edited !== samples[name]) {
    const at = samples[name].indexOf('30');
    const pos = (i, s) => { const pre = s.slice(0, i).split('\n'); return { row: pre.length - 1, column: pre.at(-1).length }; };
    tree.edit({ startIndex: at, oldEndIndex: at + 2, newEndIndex: at + 3, startPosition: pos(at, samples[name]), oldEndPosition: pos(at + 2, samples[name]), newEndPosition: pos(at + 3, edited) });
    const t1 = performance.now();
    const next = parser.parse(edited, tree);
    console.log(`${''.padEnd(11)} incremental re-parse ${(performance.now() - t1).toFixed(2)} ms, errors=${countErrors(next.rootNode)}`);
  }
}
