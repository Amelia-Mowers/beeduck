#!/bin/sh
# Cut the filmed takes into trailer.mp4: trailer/edit.sh [folder holding the takes]
set -e
cd "$(dirname "$0")/.."
npm run build >/dev/null
exec nix shell nixpkgs#chromium nixpkgs#ffmpeg-full -c node trailer/edit.ts "$@"
