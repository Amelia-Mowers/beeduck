# GDScript grammar

The parser is [tree-sitter-gdscript](https://github.com/PrestonKnopp/tree-sitter-gdscript)
6.1.0 (MIT, see `LICENSE`), compiled unchanged from its npm package by
`build.sh`. It is kept here because that package publishes the parser's source
but no compiled `.wasm`, and the site build should not need a C compiler.

`highlights.scm` is BeeDuck's own: the package has no highlight query. It
names things the way the other grammars' queries do, so GDScript takes the same
colours.

To move to a newer grammar: `web/grammars/gdscript/build.sh <version>`, change
the version above, and run `node --test test/syntax.test.ts`, which fails if
the query names a node the new grammar no longer has.
