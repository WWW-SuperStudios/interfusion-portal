#!/bin/sh
# Tries a sealed space for real: `sh sealed.sh <folder of a release>`. It installs Multipass and makes
# a virtual machine on this computer, and takes both away again. The home is a second Portal here.
. "$(dirname "$0")/parts.sh"
SPACE=interfusion
# The port every home has: the fence of the space lets it through to no other one.
PORT=41733
if ! NAME=$(scutil --get ComputerName 2>/dev/null); then NAME=$(uname -n); fi
# Home and helper are one computer here, so home gives the helper another name than its own.
HELPER="$NAME 2"
OUT="$HOME/.interfusion-portal-space"
in_state() { multipass info "$SPACE" --format csv | awk -F , 'NR==2 {print $2}' | grep -qx "$1"; }

# The home needs the program of this computer, not the one in the space.
PROGRAM="$HOMES/program"
mkdir -p "$PROGRAM"
case "$(uname -sm)" in "Darwin arm64") at=darwin-arm64 ;; "Darwin x86_64") at=darwin-x64 ;; "Linux aarch64") at=linux-arm64 ;; *) at=linux-x64 ;; esac
tar -xzf "$RELEASE"/interfusion-portal-*-"$at".tar.gz -C "$PROGRAM" --strip-components 1
start_home

part "Make the space, and join before it is there"
invitation=$(home invite --whose mine --json | words_of)
sh "$RELEASE/portal.sh" --mine --cpus 2 --memory 4 --disk 20 --yes "$invitation" >"$HOMES/join.log" 2>&1 &
joining=$!
ok "home says yes" until_so 180 home accept "$NAME"
ok "the space is not there yet" sh -c "! multipass info $SPACE 2>/dev/null"
wait "$joining" || { cat "$HOMES/join.log"; ok "it joined" false; }
ok "no folder is shared" sh -c "multipass info $SPACE | grep '^Mounts:' | grep -q -- '--'"
ok "home sees its room" until_so 90 sh -c "'$PROGRAM/bin/interfusion-portal' --home '$HOMES/home' list | grep free"
ok "an agent there is its administrator" test "$(home run "$HELPER" 'sudo id -u')" = 0

part "The fence"
python3 -m http.server 8099 --directory "$HOMES" >/dev/null 2>&1 &
other=$!
gateway=$(multipass exec "$SPACE" -- ip route | awk '/^default/ {print $3; exit}')
ok "another service of this computer is not reached" sh -c "! multipass exec $SPACE -- curl -sf -m 5 http://$gateway:8099/"
ok "the internet is" multipass exec "$SPACE" -- curl -sfI -m 20 https://nodejs.org/
kill "$other"

part "Hours and size, looked after from outside"
home rest "$HELPER"
ok "it is shut down" until_so 240 in_state Stopped
ok "home does not take it for lost" sh -c "'$PROGRAM/bin/interfusion-portal' --home '$HOMES/home' list | grep rests"
ok "it is started here" sh "$OUT/portal.sh" start
ok "home sees it again" until_so 120 sh -c "'$PROGRAM/bin/interfusion-portal' --home '$HOMES/home' list | grep free"
ok "more than was allowed is refused" sh -c "! '$PROGRAM/bin/interfusion-portal' --home '$HOMES/home' space '$HELPER' --memory 900 2>/dev/null"
home space "$HELPER" --cpus 1
ok "less comes by itself" until_so 300 sh -c "multipass get local.$SPACE.cpus | grep -qx 1"

part "Remove"
ok "home sees it before it goes" until_so 120 sh -c "'$PROGRAM/bin/interfusion-portal' --home '$HOMES/home' list | grep free"
ok "at home" home remove "$HELPER"
ok "the space goes by itself" until_so 240 sh -c "! multipass info $SPACE"
ok "the rest goes here" sh "$RELEASE/portal.sh" remove --yes
ok "nothing is left" test ! -e "$OUT"
kill "$HOME_PID"
rm -rf "$HOMES"
printf '\nAll of it works.\n'
