# Quick tests

The five quick tests from the design notes ("Open questions and quick tests"),
run on 2026-12-11 with Godot 4.6.3, Dialogue Manager 4.2.0 (commit cade9fe),
web-tree-sitter 0.27.2, vscode-textmate 9.4.1 and CodeMirror 6.

## Results

| # | Question | Answer |
| --- | --- | --- |
| 1 | How does Dialogue Manager assign line IDs, and do they survive edits above? | Raw IDs are the zero-based line index as a string, so they shift with any edit above. `[ID:...]` static IDs survive: `DialogueManager.static_id_to_line_id()` finds the line in the recompiled resource and the conversation continues from it. |
| 2 | Does the compiler run in headless Godot? | Yes. `DMCompiler.compile_string()` runs under `--headless` and returns errors with line, column and code. |
| 3 | Does GDScript's type checker accept dynamic properties on the relay resource? | Yes. `r.health` on a variable typed as the relay class compiles and reads through `_get()`. |
| 4 | How much work is a TextMate adapter for CodeMirror 6? | Small. `web/textmate-adapter.mjs` is 114 lines on top of vscode-textmate and vscode-oniguruma, incremental included. |
| 5 | Do mainstream Tree-sitter grammars load in the browser without a painful build? | Yes. JSON, JavaScript and YAML ship a prebuilt `.wasm` on npm. GDScript does not, and one `tree-sitter build --wasm` command produced it in about 10 seconds. |

## Details worth carrying into the design

1. **Line IDs.** Resuming by raw ID after an insert lands on the wrong line
   (ID 2 went from "Second line." to "A brand new line."). Resuming needs static
   IDs in the text. A deleted static ID resolves to an empty string, which is
   the hook for a fallback. Dialogue Manager's own `DialogueLine` serialization
   does not work for resources made with `create_resource_from_text()`.
2. **Headless compile.** The first run needs `godot --headless --import` to
   build the class cache. A 2000-line script compiled in about 1 second, so
   live validation should be debounced. Error line numbers are one-based here;
   `create_resource_from_text()` asserts on errors, so the plugin should call
   `DMCompiler.compile_string()` and check `errors` itself.
3. **Relay resource.** Typed, untyped, `get()` and `[]` access all work, and a
   value changed in the backing dictionary shows through an existing instance.
   A missing key returns `null` silently, so the loud debug error has to be
   written. Not checked: whether the editor shows an unsafe-access warning.
4. **TextMate.** The adapter keeps one rule stack per line, re-tokenizes from
   the edited line and stops when a line's end state is unchanged. One-line
   edit: 1 of 2001 lines. Opening a multi-line string: 797 of 1602 lines in
   7 ms. Left to do: tokenize only the viewport plus a background pass, and map
   scopes to CodeMirror highlight tags so themes apply.
5. **Tree-sitter.** The runtime is a 211 KB wasm; grammars are 6 to 412 KB.
   Two gaps: highlight queries are not shipped with every grammar (GDScript's
   npm package has none), and the GDScript grammar accepted a function with a
   missing colon, which the engine rejects. That supports using the engine as
   the judge. The CLI downloads a 114 MB wasi-sdk on the first wasm build.

## Running

```sh
# Tests 1-3 (Godot)
godot --headless --path spikes/godot --import
godot --headless --path spikes/godot

# Tests 4-5 (Node, then a browser)
cd spikes/web && npm install
npm run test:tree-sitter
npm run test:textmate
npm run build && npm run serve   # http://127.0.0.1:8377/
```

`spikes/godot/addons/dialogue_manager` is a copy of the upstream addon (MIT).
`spikes/web/grammars/tree-sitter-gdscript.wasm` was built from the
`tree-sitter-gdscript` npm package; `dialogue.tmLanguage.json` is a rough
grammar written for this test.
