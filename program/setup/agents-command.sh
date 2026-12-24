#!/bin/sh
# The command `interfusion` for agents that work here for another computer: it is answered there.
folder=$(cd "$(dirname "$0")/.." && pwd) || exit 1
exec "$folder/node/bin/node" "$folder/current/cli.mjs" --home "$folder" "$@"
