// The Tree-sitter grammars the editor ships. A grammar is two files: the
// compiled parser (.wasm) and its highlight query (.scm). Every one but
// GDScript comes unchanged from an npm package that publishes both. To add
// such a language, add a line.
//
// `local: true` reads the files from web/grammars/ instead: GDScript's package
// publishes neither file, so its parser is compiled from the unchanged source
// and its query is written here. See web/grammars/gdscript/README.md.
//
// `injections` is the package's query for other languages embedded in this
// one (a script inside HTML); the editor follows it when it has that language.
//
// Query files are joined in the order given. When two patterns match the same
// node the later one wins, so a language that extends another lists its own
// file last.
export const PACKAGED = [
  { id: 'json', name: 'JSON', wasm: 'tree-sitter-json/tree-sitter-json.wasm', queries: ['tree-sitter-json/queries/highlights.scm'] },
  { id: 'yaml', name: 'YAML', wasm: '@tree-sitter-grammars/tree-sitter-yaml/tree-sitter-yaml.wasm', queries: ['@tree-sitter-grammars/tree-sitter-yaml/queries/highlights.scm'] },
  { id: 'toml', name: 'TOML', wasm: '@tree-sitter-grammars/tree-sitter-toml/tree-sitter-toml.wasm', queries: ['@tree-sitter-grammars/tree-sitter-toml/queries/highlights.scm'] },
  { id: 'lua', name: 'Lua', wasm: '@tree-sitter-grammars/tree-sitter-lua/tree-sitter-lua.wasm', queries: ['@tree-sitter-grammars/tree-sitter-lua/queries/highlights.scm'], injections: ['@tree-sitter-grammars/tree-sitter-lua/queries/injections.scm'] },
  { id: 'python', name: 'Python', wasm: 'tree-sitter-python/tree-sitter-python.wasm', queries: ['tree-sitter-python/queries/highlights.scm'] },
  { id: 'javascript', name: 'JavaScript', wasm: 'tree-sitter-javascript/tree-sitter-javascript.wasm', queries: ['tree-sitter-javascript/queries/highlights.scm'], injections: ['tree-sitter-javascript/queries/injections.scm'] },
  { id: 'typescript', name: 'TypeScript', wasm: 'tree-sitter-typescript/tree-sitter-typescript.wasm', queries: ['tree-sitter-javascript/queries/highlights.scm', 'tree-sitter-typescript/queries/highlights.scm'], injections: ['tree-sitter-javascript/queries/injections.scm'] },
  { id: 'csharp', name: 'C#', wasm: 'tree-sitter-c-sharp/tree-sitter-c_sharp.wasm', queries: ['tree-sitter-c-sharp/queries/highlights.scm'] },
  { id: 'html', name: 'HTML', wasm: 'tree-sitter-html/tree-sitter-html.wasm', queries: ['tree-sitter-html/queries/highlights.scm'], injections: ['tree-sitter-html/queries/injections.scm'] },
  { id: 'gdscript', name: 'GDScript', local: true, wasm: 'gdscript/tree-sitter-gdscript.wasm', queries: ['gdscript/highlights.scm'] },
  { id: 'css', name: 'CSS', wasm: 'tree-sitter-css/tree-sitter-css.wasm', queries: ['tree-sitter-css/queries/highlights.scm'] },
];
