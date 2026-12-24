# What the tries share. `home <words...>` asks the home, `ok` ends the try when something is not so.
set -u
RELEASE=$(cd "$1" && pwd)
HERE=$(cd "$(dirname "$0")" && pwd)
export INTERFUSION_PORTAL_RELEASES="$RELEASE"
HOMES=$(mktemp -d)
PORT=45151
# An invitation to nowhere: it reads like a real one, and nobody knows its secret.
MADE_UP=ip1_WyJtYWRldXAiLCJtYWRldXAiLCJzcGFjZT1zZWFsZWQsYWNjZXNzPWZ1bGwtYWNjZXNzLHdob3NlPW1pbmUiLCJIb21lIiwiQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQSIsIjEyNy4wLjAuMTo5Il0
part() { printf '\n== %s\n' "$*"; }
ok() { # ok <what> <command...>
  what=$1
  shift
  if "$@"; then printf 'ok    %s\n' "$what"; else
    printf 'NOT   %s\n' "$what"
    tail -n 40 "$HOMES/home.log" 2>/dev/null
    tail -n 40 "$HOME/.interfusion-portal-space/setup.log" 2>/dev/null
    exit 1
  fi
}
until_so() { # until_so <seconds> <command...>
  left=$1
  shift
  while ! "$@" >/dev/null 2>&1; do
    left=$((left - 1))
    [ "$left" -gt 0 ] || return 1
    sleep 1
  done
}
home() { "$PROGRAM/bin/interfusion-portal" --home "$HOMES/home" "$@"; }
start_home() {
  "$PROGRAM/bin/interfusion-portal" --home "$HOMES/home" --link-port "$PORT" serve >>"$HOMES/home.log" 2>&1 &
  HOME_PID=$!
  ok "home answers" until_so 30 test -f "$HOMES/home/holder.json"
}
words_of() { "$PROGRAM/node/bin/node" -e 'process.stdout.write(JSON.parse(require("node:fs").readFileSync(0, "utf8")).words)'; }
says() { printf '%s' "$1" | grep -q "$2"; }
project() {
  mkdir -p "$HOMES/project"
  (cd "$HOMES/project" && git init --quiet && echo one >one.txt && git add . && git commit --quiet -m first)
}
