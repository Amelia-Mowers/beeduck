#!/bin/sh
# Film every take of the trailer: trailer/film.sh [output folder] [take ...]
set -e
cd "$(dirname "$0")"
out="${1:-trailer/out}"; [ $# -gt 0 ] && shift
TRAILER_SCREEN=2560x900 ./record.sh trailer/takes.ts "$out" "$@"
TRAILER_SCREEN=2240x1600 ./record.sh trailer/takes.ts "$out" "$@"
