#!/bin/sh
# The clips of a board and of translating on the homepage, from the frames a test takes:
#   mkdir -p /tmp/frames && BEEDUCK_CLIPS=/tmp/frames node --test --test-name-pattern="homepage's pictures" test/browser.test.ts
#   sh web/site/clips/make.sh /tmp/frames
# The pointer and the card in the air are drawn by the test; everything else is the editor.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
cd "$1"
for name in board-night board-day translation-night translation-day; do
  ffmpeg -nostdin -loglevel error -y -f concat -safe 0 -i "$name.txt" -an -vf fps=20,setsar=1 -c:v libvpx-vp9 -row-mt 1 -speed 2 -crf 24 -b:v 0 -pix_fmt yuv420p "$here/$name.webm"
  ffmpeg -nostdin -loglevel error -y -f concat -safe 0 -i "$name.txt" -an -vf fps=20,setsar=1 -c:v libx264 -preset slow -crf 23 -pix_fmt yuv420p -movflags +faststart "$here/$name.mp4"
  ffmpeg -nostdin -loglevel error -y -i "$name-0.jpg" -q:v 4 "$here/$name.jpg"
done
