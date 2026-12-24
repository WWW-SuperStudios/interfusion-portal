#!/bin/sh
# Starts Portal in this folder. A new program that ends twice before home spoke with it is left
# again for the one before. Portal itself is in current/, and its older ones in programs/.
set -u
cd "$(dirname "$0")" || exit 1
if [ -f trial ]; then
  tries=0
  if [ -f tries ]; then tries=$(cat tries); fi
  if [ "$tries" -ge 2 ]; then
    basename "$(readlink current)" >went-back
    ln -sfn "programs/$(head -n 1 trial)" current
    rm -f trial tries
    echo "[portal] the new Portal did not hold, so the one before starts" >&2
  else
    echo $((tries + 1)) >tries
  fi
fi
exec ./node/bin/node current/main.mjs serve --home "$PWD" "$@"
