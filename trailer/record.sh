#!/bin/sh
# Film a trailer script on a virtual screen: trailer/record.sh trailer/proof.ts [output folder]
# Needs nix; it brings the game engine, a browser, a virtual screen and ffmpeg.
set -e
cd "$(dirname "$0")/.."
npm run build >/dev/null
exec nix shell nixpkgs#godot_4 nixpkgs#chromium nixpkgs#xvfb-run nixpkgs#ffmpeg-full -c \
  xvfb-run -a -s "-screen 0 1920x1080x24" node "$@"
