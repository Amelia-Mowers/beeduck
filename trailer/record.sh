#!/bin/sh
# Film a trailer script on a virtual screen: trailer/record.sh trailer/proof.ts [output folder]
# TRAILER_SCREEN sets the size of the virtual screen (default 1920x1080).
# Needs nix; it brings the game engine, a browser, a virtual screen and ffmpeg.
set -e
cd "$(dirname "$0")/.."
npm run build >/dev/null
export TRAILER_SCREEN="${TRAILER_SCREEN:-1920x1080}"
exec nix shell github:NixOS/nixpkgs/nixos-unstable#godot_4 nixpkgs#chromium nixpkgs#xvfb-run nixpkgs#ffmpeg-full -c \
  xvfb-run -a -s "-screen 0 ${TRAILER_SCREEN}x24" node "$@"
