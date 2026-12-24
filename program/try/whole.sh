#!/bin/sh
# Tries Portal on a Linux that is only for this: `sh whole.sh <folder of a release>`. This computer is
# the helper, and a second Portal in a folder of its own is the home. It ends with nothing left.
. "$(dirname "$0")/parts.sh"
PROGRAM="$HOME/.interfusion-portal"
NAME=$(uname -n)
# Home and helper are one computer here, so home gives the helper another name than its own.
HELPER="$NAME 2"
git config --global user.name >/dev/null || git config --global user.name Maya
git config --global user.email >/dev/null || git config --global user.email maya@example.com

part "A dry run changes nothing"
before=$(ls -A "$HOME")
said=$(sh "$RELEASE/portal.sh" --dry-run --space whole --mine "$MADE_UP")
ok "it shows its steps" says "$said" "interfusion-portal service on"
ok "nothing is new" test "$before" = "$(ls -A "$HOME")"

part "Set up, with a made-up Claude"
mkdir -p "$HOME/.local/bin"
cp "$HERE/fixtures/made-up-claude.mjs" "$HOME/.local/bin/"
printf '#!/bin/sh\nexec "$HOME/.interfusion-portal/node/bin/node" "$HOME/.local/bin/made-up-claude.mjs" "$@"\n' >"$HOME/.local/bin/claude"
printf '#!/bin/sh\nexit 1\n' >"$HOME/.local/bin/codex"
chmod +x "$HOME/.local/bin/claude" "$HOME/.local/bin/codex"
ok "the script goes through" sh "$RELEASE/portal.sh" --space whole --mine --yes
ok "it starts with the computer" systemctl --user is-active interfusion-portal

part "Join"
start_home
invitation=$(home invite --whose mine --whole --access full-access --at "127.0.0.1:$PORT" --json | words_of)
sh "$RELEASE/portal.sh" --yes "$invitation" >"$HOMES/join.log" 2>&1 &
joining=$!
ok "home says yes" until_so 60 home accept "$NAME"
wait "$joining" || { cat "$HOMES/join.log"; ok "it joined" false; }
ok "the same line again does no harm" sh "$RELEASE/portal.sh" --yes "$invitation"
ok "home sees its room" until_so 60 sh -c "'$PROGRAM/bin/interfusion-portal' --home '$HOMES/home' list | grep free"
ok "nothing of the setup is left over" sh -c '! ls -d "$HOME"/.interfusion-portal-space/calls "$HOME"/.interfusion-portal-space/knock 2>/dev/null'
ok "a used invitation is refused" sh -c "! '$PROGRAM/bin/interfusion-portal' --home '$HOMES/other' join --yes '$invitation' 2>/dev/null"

part "Work"
ok "a command" test "$(home run "$HELPER" 'echo hello')" = hello
echo sent >"$HOMES/sent.txt"
ok "a file there" home send "$HELPER" "$HOMES/sent.txt" "$HOMES/there.txt"
ok "and back" home get "$HELPER" "$HOMES/there.txt" "$HOMES/back.txt"
ok "it is the same" cmp "$HOMES/sent.txt" "$HOMES/back.txt"
project
cd "$HOMES/project" || exit 1
ok "a task" home start "$HELPER" Write about owls
ok "its commit is here, on a branch" sh -c "git log --all --format=%s | grep -q 'Made up: Write about owls'"
run=$(home start "$HELPER" --quiet --json Do this slowly | sed -n 's/^  "id": "\(.*\)",$/\1/p' | head -n 1)
ok "it has begun" until_so 30 grep -q "Do this slowly" "$HOMES/home/runs/$run.jsonl"
systemctl --user restart interfusion-portal
ok "it goes on after a restart there" home follow "$run"
kill "$HOME_PID"
wait "$HOME_PID" 2>/dev/null
start_home
ok "home comes back" until_so 60 sh -c "'$PROGRAM/bin/interfusion-portal' --home '$HOMES/home' list | grep free"
home rest "$HELPER"
ok "it takes no work when it rests" sh -c "! '$PROGRAM/bin/interfusion-portal' --home '$HOMES/home' start '$HELPER' nothing 2>/dev/null"
home rest "$HELPER" --end

part "What the owner says holds"
ok "hours are set here" "$PROGRAM/bin/interfusion-portal" hours "$(date -d '+2 hours' +%H:%M)-$(date -d '+3 hours' +%H:%M)"
ok "home cannot start it outside them" sh -c "! '$PROGRAM/bin/interfusion-portal' --home '$HOMES/home' rest '$HELPER' --end 2>/dev/null"
ok "no work goes there" sh -c "! '$PROGRAM/bin/interfusion-portal' --home '$HOMES/home' start '$HELPER' nothing 2>/dev/null"
ok "an agent here cannot either" sh -c "! CLAUDECODE=1 '$PROGRAM/bin/interfusion-portal' rest --end 2>/dev/null"
ok "a person here can" "$PROGRAM/bin/interfusion-portal" rest --end
ok "and home sees it" until_so 20 sh -c "'$PROGRAM/bin/interfusion-portal' --home '$HOMES/home' list | grep free"
ok "an agent joins no home" sh -c "! CLAUDECODE=1 '$PROGRAM/bin/interfusion-portal' join --yes '$MADE_UP' 2>/dev/null"
ok "nor by the script" sh -c "! CLAUDECODE=1 sh '$RELEASE/portal.sh' --yes '$MADE_UP' >/dev/null 2>&1"

part "Remove"
ok "at home" home remove "$HELPER"
kill "$HOME_PID"
ok "here" sh "$RELEASE/portal.sh" remove --yes
ok "no folder is left" sh -c '! ls -d "$HOME"/.interfusion-portal* 2>/dev/null'
ok "no service is left" sh -c '! systemctl --user cat interfusion-portal 2>/dev/null'
ok "the name for commits is as it was" test "$(git config --global user.name)" = Maya
ok "no command is left" test ! -e "$HOME/.local/bin/interfusion-portal"
rm -rf "$HOMES"
printf '\nAll of it works.\n'
