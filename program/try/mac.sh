#!/bin/sh
# Tries what a hosted Mac can: `sh mac.sh <folder of a release>`. It can be a home, and a helper up to
# the virtual machine, which Apple does not let start inside another one.
. "$(dirname "$0")/parts.sh"
OUT="$HOME/.interfusion-portal-space"

part "A dry run of a sealed space changes nothing"
said=$(sh "$RELEASE/portal.sh" --dry-run --other --hours 23:00-08:00 --cpus 1 --memory 4 --disk 20 "$MADE_UP")
printf '%s\n' "$said"
ok "it shows the virtual machine" says "$said" "multipass launch [0-9.]* --name interfusion --cpus 1 --memory 4G --disk 20G"
ok "it calls home first" says "$said" "interfusion-portal knock"
ok "it shows the timer" says "$said" "com.interfusion.portal.space.plist"
ok "it says that the owner has to agree" says "$said" "Only its owner may give a computer away"
ok "nothing is there" test ! -e "$OUT"

part "What it says when the space cannot be"
if [ "$(sysctl -n kern.hv_support)" != 1 ]; then
  said=$(sh "$RELEASE/portal.sh" --mine --cpus 1 --memory 4 --disk 20 --yes 2>&1)
  ok "it stops in words, before it changes anything" says "$said" "does not let virtual machines run"
  ok "nothing is there" test ! -e "$OUT"
fi

part "A home, that starts with this Mac"
ok "the script goes through" sh "$RELEASE/portal.sh" home --yes
PROGRAM="$HOME/.interfusion-portal"
ok "launchd has it" launchctl print "gui/$(id -u)/com.interfusion.portal"
said=$("$HOME/.local/bin/interfusion-portal" status)
ok "it answers" says "$said" "This computer is"
kill "$(sed -n 's/.*"pid":\([0-9]*\).*/\1/p' "$PROGRAM/holder.json")"
ok "it comes back by itself" until_so 40 sh -c "'$PROGRAM/bin/interfusion-portal' status | grep 'This computer is'"

part "Remove"
ok "it goes" sh "$RELEASE/portal.sh" remove --yes
ok "nothing is left" sh -c '! ls -d "$HOME"/.interfusion-portal* "$HOME/Library/LaunchAgents/com.interfusion.portal.plist" "$HOME/.local/bin/interfusion-portal" 2>/dev/null'
rm -rf "$HOMES"
printf '\nAll of it works.\n'
