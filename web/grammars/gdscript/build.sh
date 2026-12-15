#!/bin/sh
# Compile the GDScript grammar to WebAssembly from its unchanged npm source.
#   web/grammars/gdscript/build.sh [version]
# Needs nix; it brings the Tree-sitter tool and the compiler.
set -e
here="$(cd "$(dirname "$0")" && pwd)"
version="${1:-6.1.0}"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
curl -sL "https://registry.npmjs.org/tree-sitter-gdscript/-/tree-sitter-gdscript-$version.tgz" | tar xz -C "$work"
cd "$work/package"
EM_CACHE="$work/emcache" nix shell nixpkgs#tree-sitter nixpkgs#emscripten -c tree-sitter build --wasm -o "$here/tree-sitter-gdscript.wasm" .
echo "built tree-sitter-gdscript.wasm from tree-sitter-gdscript $version"
