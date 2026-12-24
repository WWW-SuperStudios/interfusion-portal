#!/bin/sh
# The command `interfusion-portal`, wherever a link to it stands.
self=$0
while [ -L "$self" ]; do
  to=$(readlink "$self")
  case "$to" in /*) self=$to ;; *) self=$(dirname "$self")/$to ;; esac
done
folder=$(cd "$(dirname "$self")/.." && pwd) || exit 1
exec "$folder/node/bin/node" "$folder/current/main.mjs" "$@"
