#!/bin/sh
# Portal: lets Claude and Codex work on this computer, sent from another one of yours.
#   sh portal.sh <invitation>     add this computer to the one that made the invitation
#   sh portal.sh home             make this computer a home, which sends work to others
#   sh portal.sh remove           take away everything this script made
#   sh portal.sh help             all of it
# Read it before you run it: it says each thing it does, and --dry-run does none of them.
# Everything runs from the last line on, so half a download runs nothing.

VERSION='@VERSION@'
FROM="${INTERFUSION_PORTAL_RELEASES:-@FROM@}"
# shellcheck disable=SC2034 # read by its name, with eval
SUM_linux_x64='@SUM_linux_x64@'
# shellcheck disable=SC2034 # read by its name, with eval
SUM_linux_arm64='@SUM_linux_arm64@'
# shellcheck disable=SC2034 # read by its name, with eval
SUM_darwin_x64='@SUM_darwin_x64@'
# shellcheck disable=SC2034 # read by its name, with eval
SUM_darwin_arm64='@SUM_darwin_arm64@'

# Canonical's own release of the program that makes the virtual machine, and its checksum.
MULTIPASS_VERSION='@MULTIPASS_VERSION@'
MULTIPASS_URL='@MULTIPASS_mac_URL@'
MULTIPASS_SUM='@MULTIPASS_mac_SUM@'
MULTIPASS_MB='@MULTIPASS_mac_MB@'
UBUNTU='@UBUNTU@'
UBUNTU_MB='@UBUNTU_MB@'

SPACE=interfusion
# When its hours here are over, what works may finish. After this many seconds it is shut down anyway,
# whatever the space says: whoever owns this computer said when it works, and nobody else.
# Long enough for most work, and short enough that an hour set here means that.
GRACE=3600
# A last resort: a space, or Multipass itself, that does not answer a question says nothing about it.
ANSWERS=60
# The same for a change of the space. As long as Multipass itself waits for one that starts.
CHANGES=300
LEAST_MEMORY_GB=4
LEAST_DISK_GB=20
# Where this script keeps what it needs outside the space. Portal's own folder is another one.
OUTSIDE="$HOME/.interfusion-portal-space"
INSIDE='.interfusion-portal'
STATE="$OUTSIDE/state"
# The program that calls home while the space is still being made, and what the two say to each other.
CALLS="$OUTSIDE/calls"
KNOCK="$OUTSIDE/knock"
LOG="$OUTSIDE/setup.log"
TIMER=com.interfusion.portal.space

DRY=0
YES=0
KIND=''
# Whether somebody at this computer said --space, and not only the invitation.
KIND_HERE=0
WHOSE=''
ACCESS=''
FROM_HOME=''
SIZE=''
CPUS=''
MEMORY=''
DISK=''
HOURS=''
ASKED_HOURS=''
INVITATION=''
TAILSCALE=''
UNTIL=''
NOW=0
NOW_IS=''
VERB=''

# ---- Words -------------------------------------------------------------------------------------

say() { printf '%s\n' "$*"; log "$*"; }
note() { printf '  %s\n' "$*"; log "$*"; }
log() { if [ "$DRY" = 0 ] && [ -d "$OUTSIDE" ]; then printf '%s %s\n' "$(date +%Y-%m-%dT%H:%M:%S)" "$*" >>"$LOG"; fi; }

STEP=look
WORDS=''
KNOCKER=''
# step <name> <words>: the same words here and, once this computer has called home, there.
step() {
  if [ -n "$KNOCKER" ]; then
    tell_home "$STEP" "done" "$WORDS"
    if [ "$(heard)" = refused ]; then turned_away; fi
  fi
  STEP=$1
  WORDS=$2
  say ""
  say "$2"
  tell_home "$1" works "$2"
}
# tell_home <step> <state> <words> [what to do next]
tell_home() {
  if [ -z "$KNOCKER" ]; then return 0; fi
  printf '%s\t%s\t%s\t%s\n' "$1" "$2" "$(plain "$3")" "$(plain "${4:-}")" >>"$KNOCK/steps"
}
plain() { printf '%s' "$1" | tr '\t\r\n' '   '; }
# stop <what happened> <what to do next>
stop() {
  # A dry run says where it would end, and goes on to show the rest.
  if [ "$DRY" = 1 ] && [ "$STEP" = look ]; then
    printf '  Here it would stop: %s Next: %s\n' "$1" "$2"
    return 0
  fi
  printf '\nStopped: %s\nNext: %s\n' "$1" "$2" >&2
  log "stopped at $STEP: $1 / $2"
  tell_home "$STEP" stopped "$1" "$2"
  if [ "$DRY" = 0 ] && [ -f "$LOG" ]; then printf 'What was done stands in %s\n' "$LOG" >&2; fi
  exit 1
}

# do_it <words> <command...>: says it, keeps what it prints in the log, and does it.
do_it() {
  what=$1
  shift
  note "$what"
  if [ "$DRY" = 1 ]; then
    dry "$@"
    return 0
  fi
  log "+ $*"
  "$@" >>"$LOG" 2>&1
}
# The same for something that talks to the person, such as a password that sudo asks for.
do_open() {
  what=$1
  shift
  note "$what"
  if [ "$DRY" = 1 ]; then
    dry "$@"
    return 0
  fi
  log "+ $*"
  "$@"
}
dry() { # the command as somebody could type it
  first=$1
  shift
  case "$first" in
    mp) set -- multipass "$@" ;;
    inside) set -- multipass exec "$SPACE" -n -- "$@" ;;
    portal) if [ "$KIND" = whole ]; then set -- "$HOME/$INSIDE/bin/interfusion-portal" "$@"; else set -- multipass exec "$SPACE" -n -- "$INSIDE/bin/interfusion-portal" "$@"; fi ;;
    fetch) case "$1" in /*) set -- cp "$@" ;; *) set -- curl -fL -o "$2" "$1" ;; esac ;;
    *) set -- "$first" "$@" ;;
  esac
  printf '    +'
  for one in "$@"; do
    case "$one" in
      *[!A-Za-z0-9_./:=%+,@-]* | '') printf " '%s'" "$(printf '%s' "$one" | sed "s/'/'\\\\''/g")" ;;
      *) printf ' %s' "$one" ;;
    esac
  done
  printf '\n'
}
agrees() { # agrees <question> <usual y or n>
  case "$(asks "$1" "$2")" in y | Y | yes | Yes | YES) return 0 ;; *) return 1 ;; esac
}

asks() { # asks <question> <usual>: the answer, read from the terminal though this script comes through a pipe
  if [ "$YES" = 1 ] || [ "$DRY" = 1 ]; then
    printf '%s' "$2"
    return 0
  fi
  if ! { : </dev/tty; } 2>/dev/null; then
    printf 'Nobody can be asked here. Give the answers as options, and --yes: sh portal.sh help\n' >&2
    exit 1
  fi
  printf '%s ' "$1" >/dev/tty
  IFS= read -r answer </dev/tty || answer=''
  printf '%s' "${answer:-$2}"
}
asks_hidden() {
  printf '%s ' "$1" >/dev/tty
  stty -echo </dev/tty 2>/dev/null
  IFS= read -r answer </dev/tty || answer=''
  stty echo </dev/tty 2>/dev/null
  printf '\n' >/dev/tty
  printf '%s' "$answer"
}

# Whose computers may work here is said by a person, not by an agent that runs this script for somebody.
only_person() {
  if [ "$DRY" = 0 ] && [ -n "${CLAUDECODE:-}${CODEX_THREAD_ID:-}" ]; then
    stop "Only the person adds this computer to another one, and an agent runs this." "Run the same line yourself, in a terminal of your own."
  fi
}

number() { case "$1" in '' | *[!0-9]*) return 1 ;; *) [ "$1" -gt 0 ] ;; esac; }
hours_ok() {
  printf '%s' "$1" | grep -Eq '^([01][0-9]|2[0-3]):[0-5][0-9]-([01][0-9]|2[0-3]):[0-5][0-9]$'
}

# What this script remembers, one name=value a line. Only what was written here is read.
remember() {
  if [ "$DRY" = 1 ]; then return 0; fi
  mkdir -p "$OUTSIDE" && chmod 700 "$OUTSIDE"
  touch "$STATE"
  grep -v "^$1=" "$STATE" >"$STATE.part" || :
  printf '%s=%s\n' "$1" "$2" >>"$STATE.part"
  mv "$STATE.part" "$STATE"
}
recall() { if [ -f "$STATE" ]; then sed -n "s/^$1=//p" "$STATE" | head -n 1; fi; }

# ---- This computer -----------------------------------------------------------------------------

look() {
  SYSTEM=$(uname -s)
  case "$(uname -m)" in
    x86_64 | amd64) ARCH=x64 ;;
    arm64 | aarch64) ARCH=arm64 ;;
    *) stop "This processor ($(uname -m)) is not one Portal is made for." "Use a computer with an Intel, AMD or ARM processor of 64 bit." ;;
  esac
  case "$SYSTEM" in
    Darwin)
      PLATFORM=darwin
      # Under Rosetta the system says Intel on an Apple processor.
      if [ "$(sysctl -n sysctl.proc_translated 2>/dev/null)" = 1 ]; then ARCH=arm64; fi
      CORES=$(sysctl -n hw.ncpu)
      MEMORY_ALL=$(($(sysctl -n hw.memsize) / 1073741824))
      if ! NAME=$(scutil --get ComputerName 2>/dev/null); then NAME=$(hostname); fi
      ;;
    Linux)
      PLATFORM=linux
      CORES=$(getconf _NPROCESSORS_ONLN)
      MEMORY_ALL=$(($(sed -n 's/^MemTotal: *\([0-9]*\) kB$/\1/p' /proc/meminfo) / 1048576))
      NAME=$(uname -n)
      ;;
    *) stop "This script is for macOS and Linux, and this is $SYSTEM." "On Windows, use the line for PowerShell." ;;
  esac
  DISK_FREE=$(($(df -Pk "$HOME" | awk 'NR==2 {print $4}') / 1048576))
  NAME=$(printf '%s' "$NAME" | tr -d '"\\\r\n\t' | cut -c 1-60)
}

can_seal() {
  if [ "$PLATFORM" = darwin ]; then
    major=$(sw_vers -productVersion | cut -d . -f 1)
    [ "$major" -ge 14 ] || stop "The sealed space needs macOS 14 or newer, and this is $(sw_vers -productVersion)." "Update macOS, then run the same line again."
    [ "$(sysctl -n kern.hv_support 2>/dev/null)" = 1 ] || stop "This Mac does not let virtual machines run. Its owner may have switched them off." "Ask whoever manages it. Without them this Mac cannot be a helper."
    if ! has_multipass && ! id -Gn | tr ' ' '\n' | grep -qx admin; then
      stop "This account may not install programs on this Mac." "Let an administrator install Multipass once, from canonical.com/multipass, then run the same line again."
    fi
    if profiles status -type enrollment 2>/dev/null | grep -q 'MDM enrollment: Yes'; then
      note "A company or school manages this Mac. It may forbid what follows, and can look into it."
    fi
  else
    [ -e /dev/kvm ] || stop "This computer does not let virtual machines run (/dev/kvm is missing)." "Switch virtualization on in its firmware, or give the whole computer with --space whole if it is only for this."
    has_multipass || command -v snap >/dev/null 2>&1 || stop "Multipass comes as a snap here, and snapd is missing." "Install snapd, or give the whole computer with --space whole."
  fi
}

MULTIPASS=''
has_multipass() {
  for one in multipass /usr/local/bin/multipass /snap/bin/multipass; do
    if command -v "$one" >/dev/null 2>&1; then
      MULTIPASS=$(command -v "$one")
      return 0
    fi
  done
  return 1
}
new_enough() { # new_enough <version>: 1.17 or newer
  major=${1%%.*}
  rest=${1#*.}
  minor=${rest%%.*}
  number "$major" && { [ "$major" -gt 1 ] || { number "$minor" && [ "$minor" -ge 17 ]; }; }
}

# ---- The space ---------------------------------------------------------------------------------

mp() {
  # The timer never waits for ever, or the next minute would not come, and nobody would look at the hours.
  if [ "$VERB" = tick ]; then bounded "$CHANGES" "$MULTIPASS" "$@"; else "$MULTIPASS" "$@"; fi
}
# How the space is, in Multipass' own word. Nothing when there is none, and Silent when Multipass does
# not answer: then nobody knows, so it is taken for one that runs, and never for one that is gone.
state_of() {
  if found=$(bounded "$ANSWERS" "$MULTIPASS" info "$SPACE" --format csv 2>/dev/null); then
    printf '%s\n' "$found" | awk -F , 'NR==2 {print $2}'
  elif found=$(bounded "$ANSWERS" "$MULTIPASS" list --format csv 2>/dev/null); then
    printf '%s\n' "$found" | awk -F , -v one="$SPACE" '$1 == one {print $2}'
  else printf 'Silent\n'; fi
}
# The same for whatever may not go on without knowing. In $NOW_IS.
known() {
  NOW_IS=$(state_of)
  if [ "$NOW_IS" = Silent ]; then
    answer=$(bounded "$ANSWERS" "$MULTIPASS" list 2>&1)
    may_use "$answer"
    log "$answer"
    stop "Multipass does not answer, so nobody knows how the space is." "Restart this computer, then run the same again."
  fi
}
# Runs in the space as its own person. Words go in as they are; nothing of them is read as options.
inside() {
  if [ "$VERB" = tick ]; then bounded "$ANSWERS" "$MULTIPASS" exec "$SPACE" -n -- "$@"; else mp exec "$SPACE" -n -- "$@"; fi
}
bounded() { # bounded <seconds> <command...>: ends it after that long
  if command -v timeout >/dev/null 2>&1; then timeout -k 10 "$@"; else perl -e 'alarm shift; exec @ARGV' "$@"; fi
}
portal() {
  if [ "$KIND" = whole ]; then "$HOME/$INSIDE/bin/interfusion-portal" "$@"; else inside "$INSIDE/bin/interfusion-portal" "$@"; fi
}

# Most is three quarters of the processors and the memory, and half of the free disk. Half is two of
# three parts of that, little one. The app shows a space by the same three.
sizes() {
  cpus=$((CORES * 3 / 4)) memory=$((MEMORY_ALL * 3 / 4)) disk=$((DISK_FREE / 2))
  if [ "$memory" -gt "$((MEMORY_ALL - 3))" ]; then memory=$((MEMORY_ALL - 3)); fi
  if [ "$disk" -gt 200 ]; then disk=200; fi
  case "$1" in
    little) cpus=$(((2 * cpus + 3) / 6)) memory=$(((2 * memory + 3) / 6)) disk=$(((2 * disk + 3) / 6)) ;;
    half) cpus=$(((4 * cpus + 3) / 6)) memory=$(((4 * memory + 3) / 6)) disk=$(((4 * disk + 3) / 6)) ;;
    most) ;;
    *) stop "--size is little, half or most, not $1." "Run it again with one of these." ;;
  esac
  if [ "$cpus" -lt 1 ]; then cpus=1; fi
  if [ "$memory" -lt "$LEAST_MEMORY_GB" ]; then memory=$LEAST_MEMORY_GB; fi
  if [ "$disk" -lt "$LEAST_DISK_GB" ]; then disk=$LEAST_DISK_GB; fi
}
check_size() {
  for one in "$CPUS" "$MEMORY" "$DISK"; do number "$one" || stop "Processors, memory and disk are whole numbers." "Run it again, for example with --cpus 4 --memory 8 --disk 60."; done
  [ "$CPUS" -le "$CORES" ] || stop "This computer has $CORES processors, not $CPUS." "Ask for less with --cpus."
  [ "$MEMORY" -ge "$LEAST_MEMORY_GB" ] || stop "The space needs $LEAST_MEMORY_GB GB of memory at least." "Give it more with --memory."
  # The computer itself has to go on working beside it.
  [ "$((MEMORY_ALL - MEMORY))" -ge 3 ] || stop "This computer has $MEMORY_ALL GB of memory, which is too little for a space of $MEMORY GB beside its own programs." "Use a computer with 8 GB or more, or ask for less with --memory."
  [ "$DISK" -ge "$LEAST_DISK_GB" ] || stop "The space needs $LEAST_DISK_GB GB of disk at least." "Give it more with --disk."
  [ "$((DISK_FREE - DISK))" -ge 10 ] || stop "$DISK_FREE GB of disk are free, and a space of $DISK GB has to leave 10 GB." "Free some disk, or ask for less with --disk."
}

cloud_init() {
  cat <<'YAML'
@CLOUD_INIT@
YAML
}

fetch() { # fetch <address or folder>/<name> <to>
  case "$1" in
    /*) cp "$1" "$2" ;;
    *) curl -fL --proto '=https,file' --tlsv1.2 --retry 3 -sS -o "$2" "$1" ;;
  esac
}
sum_of() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d ' ' -f 1; else shasum -a 256 "$1" | cut -d ' ' -f 1; fi; }
download() { # download <words> <from> <to> <checksum>
  if [ "$DRY" = 0 ] && [ -f "$3" ] && [ "$(sum_of "$3")" = "$4" ]; then
    note "$1: not needed, it is here."
    return 0
  fi
  do_it "$1" fetch "$2" "$3.part" || stop "$1 did not work." "Look whether this computer has internet, then run the same line again."
  if [ "$DRY" = 1 ]; then
    printf '    + check that its SHA-256 is %s\n' "$4"
    return 0
  fi
  if [ "$(sum_of "$3.part")" != "$4" ]; then
    rm -f "$3.part"
    stop "What came from $2 is not what this script expects, so it was thrown away." "Run the same line again. If it stays so, do not go on, and tell us: github.com/WWW-SuperStudios/interfusion-portal/issues"
  fi
  mv "$3.part" "$3"
}

# What runs as administrator takes nothing that another program of this account could change meanwhile:
# the package goes into a folder of root alone, and is checked there. $1 the package, $2 its checksum,
# $3 that folder.
AS_ROOT='PATH=/usr/bin:/bin:/usr/sbin:/sbin
safe=$(mktemp -d "$3/interfusion.XXXXXX") || exit 1
trap '"'"'rm -rf "$safe"'"'"' EXIT
cp "$1" "$safe/multipass.pkg" || exit 1
if [ "$(shasum -a 256 "$safe/multipass.pkg" | cut -d " " -f 1)" != "$2" ]; then
  echo "The package changed after it was checked, so it was not installed." >&2
  exit 1
fi
installer -pkg "$safe/multipass.pkg" -target /'

install_multipass() {
  if has_multipass; then
    have=$(mp version 2>/dev/null | awk 'NR==1 {print $2}' | cut -d + -f 1)
    new_enough "$have" || stop "Multipass $have is here, and the space needs $MULTIPASS_VERSION." "Update Multipass from canonical.com/multipass, then run the same line again. Your own virtual machines stay."
    note "Multipass $have is here already. It stays as you set it."
    return 0
  fi
  if [ "$PLATFORM" = darwin ]; then
    download "Downloading Multipass $MULTIPASS_VERSION from Canonical ($MULTIPASS_MB MB)" "$MULTIPASS_URL" "$OUTSIDE/multipass.pkg" "$MULTIPASS_SUM"
    do_open "Installing it. macOS asks for the password of this computer; this script never sees it." \
      /usr/bin/sudo /bin/sh -c "$AS_ROOT" sh "$OUTSIDE/multipass.pkg" "$MULTIPASS_SUM" /var/root || stop "Multipass was not installed." "Run the same line again, and give the password when macOS asks."
  else
    do_open "Installing Multipass from Canonical. Linux asks for your password; this script never sees it." \
      sudo snap install multipass || stop "Multipass was not installed." "Look at what snap said above, then run the same line again."
  fi
  remember multipass ours
  if [ "$DRY" = 1 ]; then
    MULTIPASS=multipass
    return 0
  fi
  rm -f "$OUTSIDE/multipass.pkg"
  has_multipass || stop "Multipass was installed and cannot be found." "Restart this computer, then run the same line again."
  until_it_answers
  # Only for one that nobody used before: no folder of this computer can be put into a virtual machine.
  do_it "Switching off its shared folders" mp set local.privileged-mounts=false || stop "Its shared folders could not be switched off." "Run: multipass set local.privileged-mounts=false"
  # Its service begins again with that.
  until_it_answers
}

# Its service starts by itself, a moment after the installer is through.
until_it_answers() {
  tries=0
  until answer=$(mp list 2>&1); do
    tries=$((tries + 1))
    # Right after the installer its socket belongs to nobody for a moment. After that it is this account.
    # So many seconds, because snap says that it is installed before the service has opened its socket.
    if [ "$tries" -ge 15 ]; then may_use "$answer"; fi
    if [ "$tries" -ge 60 ]; then
      log "$answer"
      stop "Multipass was installed and does not answer: $(printf '%s\n' "$answer" | tail -n 1)" "Restart this computer, then run the same line again."
    fi
    sleep 1
  done
}

# On Linux only one group may use Multipass. On Ubuntu that is sudo, which whoever installed it is in.
may_use() { # may_use <what Multipass said>
  case "$1" in *"socket access denied"*) ;; *) return 0 ;; esac
  group=$(stat -c %G /var/snap/multipass/common/multipass_socket 2>>"$LOG")
  stop "This account may not use Multipass: only the group ${group:-sudo} may." "Let an administrator run: sudo usermod -aG ${group:-sudo} $(id -un)   Then sign out and in again, and run the same line."
}

make_space() {
  if [ "$DRY" = 0 ]; then known; fi
  if [ "$DRY" = 0 ] && [ -n "$NOW_IS" ]; then
    note "The space is here already."
    start_space
  else
    # Read from here and not by name: Multipass from snap sees no folder that begins with a dot.
    reads=/dev/null
    if [ "$DRY" = 0 ]; then
      reads="$OUTSIDE/cloud-init.yaml"
      cloud_init >"$reads"
    fi
    do_it "Downloading Ubuntu $UBUNTU from Canonical (about $UBUNTU_MB MB) and starting it with $CPUS processors, $MEMORY GB memory and $DISK GB disk. This takes some minutes." \
      mp launch "$UBUNTU" --name "$SPACE" --cpus "$CPUS" --memory "${MEMORY}G" --disk "${DISK}G" --cloud-init - --timeout 1800 <"$reads" ||
      stop "The space was not made: $(tail -n 1 "$LOG")" "$(why_no_space)"
  fi
  if [ "$DRY" = 1 ]; then
    printf '    + check that nothing of this computer is shared with it: multipass info %s\n' "$SPACE"
    return 0
  fi
  remember made 1
  inside cloud-init status --wait >>"$LOG" 2>&1 || inside command -v git >/dev/null 2>&1 || stop "The system inside the space is not whole." "Run: sh $OUTSIDE/portal.sh remove, then the same line again."
  if mp info "$SPACE" | grep -E '^Mounts:' | grep -Fvq -- '--'; then
    stop "A folder of this computer is shared with the space, so it is not sealed." "Take it out: multipass umount $SPACE, then run the same line again."
  fi
}
why_no_space() {
  if tail -n 20 "$LOG" | grep -Eqi 'not permitted|denied|hypervisor|virtualization'; then
    printf 'This computer does not let virtual machines run. If a company manages it, ask there. There is no other sealed way.'
  else
    printf 'Run the same line again. It goes on where it was.'
  fi
}
start_space() {
  known
  if [ "$NOW_IS" = Running ]; then return 0; fi
  do_it "Starting the space" mp start "$SPACE" || stop "The space does not start: $(tail -n 1 "$LOG")" "Restart this computer, then run the same line again."
}

# ---- Portal itself -----------------------------------------------------------------------------

archive_for() { # archive_for <system> <processor>
  eval "sum=\$SUM_${1}_${2}"
  # shellcheck disable=SC2154 # set by the eval above
  case "$sum" in
    @* | '') stop "This script was not made by a release, so it cannot check what it downloads." "Take portal.sh from a release, or set INTERFUSION_PORTAL_RELEASES to a folder with one." ;;
  esac
  archive="interfusion-portal-$VERSION-$1-$2.tar.gz"
}
UNPACK='set -e; mkdir -p "$HOME/.interfusion-portal" "$HOME/.local/bin"; chmod 700 "$HOME/.interfusion-portal"; tar -xzf "$1" -C "$HOME/.interfusion-portal" --strip-components 1; ln -sfn "$HOME/.interfusion-portal/bin/interfusion-portal" "$HOME/.local/bin/interfusion-portal"; rm -f "$1"; "$HOME/.interfusion-portal/bin/interfusion-portal" check'
AGENTS='set -e; command -v claude >/dev/null || [ -x "$HOME/.local/bin/claude" ] || curl -fsSL https://claude.ai/install.sh | bash; command -v codex >/dev/null || [ -x "$HOME/.local/bin/codex" ] || curl -fsSL https://chatgpt.com/codex/install.sh | CODEX_NON_INTERACTIVE=1 sh'

install_portal() {
  if [ "$KIND" = sealed ]; then archive_for linux "$ARCH"; else archive_for "$PLATFORM" "$ARCH"; fi
  download "Downloading Portal $VERSION" "$FROM/$archive" "$OUTSIDE/$archive" "$sum"
  if [ "$KIND" = sealed ]; then
    reads=/dev/null
    if [ "$DRY" = 0 ]; then reads="$OUTSIDE/$archive"; fi
    do_it "Putting it into the space" mp transfer - "$SPACE:/home/ubuntu/portal.tar.gz" <"$reads" || stop "Portal could not be put into the space." "Run the same line again."
    do_it "Unpacking it there" inside sh -c "$UNPACK" sh /home/ubuntu/portal.tar.gz || stop "Portal does not start in the space: $(tail -n 1 "$LOG")" "Run the same line again."
  else
    do_it "Unpacking it into $HOME/$INSIDE" sh -c "cp \"\$1\" \"\$1.copy\"; set -- \"\$1.copy\"; $UNPACK" sh "$OUTSIDE/$archive" || stop "Portal does not start here: $(tail -n 1 "$LOG")" "Run the same line again."
  fi
}
# The same program for this computer itself, only to call home while the space is being made.
install_calls() {
  archive_for "$PLATFORM" "$ARCH"
  download "Downloading Portal $VERSION, to call home with" "$FROM/$archive" "$OUTSIDE/$archive" "$sum"
  do_it "Unpacking it into $CALLS" sh -c 'mkdir -p "$2" && tar -xzf "$1" -C "$2" --strip-components 1' sh "$OUTSIDE/$archive" "$CALLS" || stop "Portal could not be unpacked: $(tail -n 1 "$LOG")" "Run the same line again."
}
this_id() {
  if [ "$DRY" = 0 ] && [ -z "$(recall id)" ]; then
    if [ -r /proc/sys/kernel/random/uuid ]; then remember id "$(cat /proc/sys/kernel/random/uuid)"; else remember id "$(uuidgen | tr 'A-Z' 'a-z')"; fi
  fi
  recall id
}

# What home said last, in one word, and the words that came with it.
heard() { if [ -f "$KNOCK/said" ]; then tail -n 1 "$KNOCK/said" | cut -f 1; fi; }
heard_words() { if [ -f "$KNOCK/said" ]; then tail -n 1 "$KNOCK/said" | cut -f 2; fi; }
turned_away() { stop "$(heard_words)" "Make a new invitation at home, then run the line it gives."; }

# Calls home at once and goes on without waiting: the yes there is needed only at the end.
knock() {
  if [ -z "$INVITATION" ]; then return 0; fi
  if [ "$DRY" = 1 ]; then
    note "Calling home, so that you can say yes there while this goes on"
    printf '    + interfusion-portal knock %s, with the invitation through its input\n' "$KNOCK"
    return 0
  fi
  caller="$CALLS/bin/interfusion-portal"
  if [ "$KIND" = whole ]; then caller="$HOME/$INSIDE/bin/interfusion-portal"; fi
  mkdir -p "$KNOCK" && chmod 700 "$KNOCK"
  rm -f "$KNOCK/said"
  printf 'look\tdone\tLooked at this computer\n' >"$KNOCK/steps"
  # Through its input, so that no list of programs shows the invitation.
  printf '{"invitation":"%s","id":"%s","name":"%s","platform":"%s","space":"%s"}' "$INVITATION" "$(this_id)" "$NAME" "$PLATFORM" "$KIND" |
    "$caller" knock "$KNOCK" "$$" >>"$LOG" 2>&1 &
  KNOCKER=$!
  until [ -n "$(heard)" ]; do
    if ! kill -0 "$KNOCKER" 2>/dev/null && [ -z "$(heard)" ]; then stop "It could not call home: $(tail -n 1 "$LOG")" "Run the same line again."; fi
    sleep 1
  done
  case "$(heard)" in
    waits) say "It knocks at $(heard_words) now. Press Add there, or type interfusion-portal accept \"$NAME\". It goes on here meanwhile." ;;
    refused) turned_away ;;
    broke) stop "It could not call home: $(heard_words)" "Run the same line again." ;;
    away)
      KNOCKER=''
      say "$(heard_words)"
      usual=y
      if [ "$YES" = 1 ]; then usual=n; fi
      if [ "$KIND" = whole ]; then
        agrees 'Turn on Tailscale here, to reach home from another network? [y]' "${TAILSCALE:-$usual}" || stop "This computer cannot reach home." "Do what stands above, then run the same line again."
        TAILSCALE=n
        do_open "Turning on Tailscale. Open the page it shows, or scan the code, and sign in to the account your home uses." portal tailscale || stop "Tailscale is not on." "Look at what it said above, then run the same line again."
        knock
      else
        agrees 'Is home in another network? Then Tailscale is turned on inside the space at the end. Go on? [y]' "${TAILSCALE:-$usual}" || stop "This computer cannot reach home." "Do what stands above, then run the same line again."
        TAILSCALE=y
      fi
      ;;
  esac
}

# What was not here before is remembered, so that `remove` takes it away again and nothing else.
remember_agents() {
  for one in claude codex; do
    if ! command -v "$one" >/dev/null 2>&1 && [ ! -e "$HOME/.local/bin/$one" ]; then remember "$one" ours; fi
    if [ ! -e "$HOME/.$one" ]; then remember "${one}_home" ours; fi
  done
}
install_agents() {
  if [ "$KIND" = whole ]; then remember_agents; fi
  if [ "$KIND" = sealed ]; then
    do_it "Installing Claude Code and Codex in the space, with their makers' own installers" inside bash -c "$AGENTS"
  else
    do_it "Installing Claude Code and Codex, with their makers' own installers" bash -c "$AGENTS"
  fi || stop "Claude Code or Codex was not installed: $(tail -n 1 "$LOG")" "Run the same line again."
}

# How many minutes the clock of this computer is ahead of UTC. The space keeps the zone it was made in,
# and the hours go by the clock out here.
ahead() {
  zone=$(date +%z)
  minutes=$(($(printf '%s' "$zone" | cut -c 2-3 | sed 's/^0//') * 60 + $(printf '%s' "$zone" | cut -c 4-5 | sed 's/^0//')))
  case "$zone" in -*) printf '%s' "$((0 - minutes))" ;; *) printf '%s' "$minutes" ;; esac
}
write_here() { # what Portal is told of this computer
  hours=null
  if [ -n "$HOURS" ]; then hours="\"$HOURS\""; fi
  id=$(this_id)
  about="{${id:+\"id\":\"$id\",}\"name\":\"$NAME\",\"platform\":\"$PLATFORM\",\"space\":\"$KIND\",\"hours\":$hours"
  if [ "$KIND" = sealed ]; then
    offset=$(ahead)
    about="$about,\"offset\":$offset"
    about="$about,\"size\":{\"cpus\":$CPUS,\"memoryMb\":$((MEMORY * 1024)),\"diskMb\":$((DISK * 1024))}"
    # Before anything was written down, as in a dry run, it is what was just chosen.
    cpus=$(recall most_cpus) memory=$(recall most_memory) disk=$(recall most_disk)
    about="$about,\"most\":{\"cpus\":${cpus:-$CPUS},\"memoryMb\":$((${memory:-$MEMORY} * 1024)),\"diskMb\":$((${disk:-$DISK} * 1024))}"
  fi
  if [ "$DRY" = 1 ]; then
    printf '    + tell Portal: %s}\n' "$about"
    return 0
  fi
  printf '%s}' "$about" | portal here >>"$LOG" 2>&1 || stop "Portal did not take what this computer is: $(tail -n 1 "$LOG")" "Run the same line again."
  if [ "$KIND" = sealed ]; then remember offset "$offset"; fi
}

serve() {
  if [ "$KIND" = sealed ]; then
    do_it "Starting Portal with the space" inside sh -c 'XDG_RUNTIME_DIR=/run/user/$(id -u) .interfusion-portal/bin/interfusion-portal service on; XDG_RUNTIME_DIR=/run/user/$(id -u) systemctl --user is-active interfusion-portal' ||
      stop "Portal does not start in the space: $(tail -n 1 "$LOG")" "Look at: sh $OUTSIDE/portal.sh log"
  else
    linger
    if [ "$DRY" = 0 ] && [ -f "$HOME/$INSIDE/holder.json" ]; then return 0; fi
    do_it "Starting Portal with this computer" portal service on || stop "Portal does not start: $(tail -n 1 "$LOG")" "Run the same line again."
  fi
}

# Linux ends what belongs to an account when it logs out, and starts it only at the next login.
linger() {
  if [ "$PLATFORM" != linux ] || [ "$(loginctl show-user "$(id -un)" --property=Linger --value 2>/dev/null)" = yes ]; then return 0; fi
  remember linger ours
  do_open "Letting Portal run when nobody is logged in" sudo loginctl enable-linger "$(id -un)" || stop "Portal would end when you log out." "Run: sudo loginctl enable-linger $(id -un)"
}

# ---- What looks after the space ------------------------------------------------------------------

keep_script() {
  self=$0
  if [ "$DRY" = 1 ]; then
    printf '    + keep this script as %s/portal.sh, and interfusion-portal as a command for it\n' "$OUTSIDE"
    return 0
  fi
  # Through a pipe there is no file of this script, so the same one is taken from the release.
  case "$self" in
    *portal.sh) if [ "$self" != "$OUTSIDE/portal.sh" ]; then cp "$self" "$OUTSIDE/portal.sh"; fi ;;
    *) fetch "$FROM/portal.sh" "$OUTSIDE/portal.sh.part" && mv "$OUTSIDE/portal.sh.part" "$OUTSIDE/portal.sh" || stop "This script could not be kept for later." "Look whether this computer has internet, then run the same line again." ;;
  esac
  chmod 700 "$OUTSIDE/portal.sh"
  mkdir -p "$HOME/.local/bin"
  if [ ! -e "$HOME/.local/bin/interfusion-portal" ]; then
    printf '#!/bin/sh\nexec sh "%s/portal.sh" "$@"\n' "$OUTSIDE" >"$HOME/.local/bin/interfusion-portal"
    chmod 755 "$HOME/.local/bin/interfusion-portal"
    remember command ours
  fi
}

timer_on() {
  if [ "$PLATFORM" = darwin ]; then
    file="$HOME/Library/LaunchAgents/$TIMER.plist"
    if [ "$DRY" = 1 ]; then
      printf '    + have macOS run it each minute: %s\n' "$file"
      return 0
    fi
    mkdir -p "$HOME/Library/LaunchAgents"
    cat >"$file" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$TIMER</string>
  <key>ProgramArguments</key><array><string>/bin/sh</string><string>$OUTSIDE/portal.sh</string><string>tick</string></array>
  <key>RunAtLoad</key><true/>
  <key>StartInterval</key><integer>60</integer>
  <key>ProcessType</key><string>Background</string>
</dict></plist>
PLIST
    launchctl bootout "gui/$(id -u)/$TIMER" >/dev/null 2>&1 || :
    launchctl bootstrap "gui/$(id -u)" "$file" >>"$LOG" 2>&1 || stop "Nothing starts and stops the space: $(tail -n 1 "$LOG")" "Run the same line again."
  else
    linger
    folder="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
    if [ "$DRY" = 1 ]; then
      printf '    + have Linux run it each minute: %s/%s.timer\n' "$folder" "$TIMER"
      return 0
    fi
    mkdir -p "$folder"
    printf '[Unit]\nDescription=Looks after the space of Interfusion Portal\n[Service]\nType=oneshot\nExecStart=/bin/sh %s/portal.sh tick\n' "$OUTSIDE" >"$folder/$TIMER.service"
    printf '[Unit]\nDescription=Looks after the space of Interfusion Portal\n[Timer]\nOnActiveSec=5\nOnUnitActiveSec=60\n[Install]\nWantedBy=timers.target\n' >"$folder/$TIMER.timer"
    { systemctl --user daemon-reload && systemctl --user enable --now "$TIMER.timer"; } >>"$LOG" 2>&1 || stop "Nothing starts and stops the space: $(tail -n 1 "$LOG")" "Run the same line again."
  fi
}
timer_off() {
  if [ "$PLATFORM" = darwin ]; then
    file="$HOME/Library/LaunchAgents/$TIMER.plist"
    if [ -f "$file" ] || [ "$DRY" = 1 ]; then
      do_it "Ending what looks after the space" launchctl bootout "gui/$(id -u)/$TIMER" || :
      do_it "Taking its file away" rm -f "$file"
    fi
  else
    folder="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
    if [ -f "$folder/$TIMER.timer" ] || [ "$DRY" = 1 ]; then
      do_it "Ending what looks after the space" systemctl --user disable --now "$TIMER.timer" || :
      do_it "Taking its files away" rm -f "$folder/$TIMER.timer" "$folder/$TIMER.service"
    fi
  fi
}

in_hours() { # in_hours <hours>: whether this computer's owner lets it work now
  if [ -z "$1" ]; then return 0; fi
  now=$(($(date +%H | sed 's/^0//') * 60 + $(date +%M | sed 's/^0//')))
  from=$(($(printf '%s' "$1" | cut -c 1-2 | sed 's/^0//') * 60 + $(printf '%s' "$1" | cut -c 4-5 | sed 's/^0//')))
  to=$(($(printf '%s' "$1" | cut -c 7-8 | sed 's/^0//') * 60 + $(printf '%s' "$1" | cut -c 10-11 | sed 's/^0//')))
  if [ "$from" -lt "$to" ]; then [ "$now" -ge "$from" ] && [ "$now" -lt "$to" ]; else [ "$now" -ge "$from" ] || [ "$now" -lt "$to" ]; fi
}
# Whether whoever owns this computer lets the space run now. Nothing the space or home says counts here.
allowed() {
  own=$(recall own_rest)
  if [ "$own" = 1 ] || { number "$own" && [ "$(date +%s)" -lt "$own" ]; }; then return 1; fi
  lift=$(recall lift)
  if number "$lift" && [ "$(date +%s)" -lt "$lift" ]; then return 0; fi
  in_hours "$(recall hours)"
}
next_at() { # next_at <23:00>: the second at which the clock here shows that time the next time
  want=$(($(printf '%s' "$1" | cut -c 1-2 | sed 's/^0//') * 3600 + $(printf '%s' "$1" | cut -c 4-5 | sed 's/^0//') * 60))
  have=$(($(date +%H | sed 's/^0//') * 3600 + $(date +%M | sed 's/^0//') * 60 + $(date +%S | sed 's/^0//')))
  left=$(((want - have + 86400) % 86400))
  if [ "$left" = 0 ]; then left=86400; fi
  printf '%s' "$(($(date +%s) + left))"
}
shut_down() { # shut_down <why>
  log "$1, so the space is shut down"
  bounded "$CHANGES" "$MULTIPASS" stop "$SPACE" >>"$LOG" 2>&1 || mp stop --force "$SPACE" >>"$LOG" 2>&1 || log "the space does not stop"
}
# wish <name> <what the space said>: a plain number, or nothing. Nothing else of it is ever used.
wish() { printf '%s\n' "$2" | sed -n "s/^$1=\([0-9]\{1,12\}\)$/\1/p" | head -n 1; }

# Once a minute. The space cannot do anything out here: it is only asked, and its numbers are kept
# within what was allowed on this computer.
tick() {
  has_multipass || exit 0
  look
  lock="$OUTSIDE/tick.lock"
  # One at a time. A lock older than an hour was left by a computer that was switched off.
  if ! mkdir "$lock" 2>/dev/null; then
    if [ -n "$(find "$lock" -maxdepth 0 -mmin +60 2>/dev/null)" ]; then rmdir "$lock" 2>/dev/null; fi
    exit 0
  fi
  trap 'rmdir "$lock" 2>/dev/null' EXIT
  # Its state counts only for what has to be done with it. Whether it may run now follows from the
  # hours alone, also when nothing answers.
  case "$(state_of)" in
    Running | Silent)
      over=''
      if ! allowed; then
        # Kept before the space is asked, so that it cannot hold this up.
        over=$(recall over)
        if ! number "$over"; then
          over=$(date +%s)
          remember over "$over"
        fi
        if [ "$(($(date +%s) - over))" -ge "$GRACE" ]; then
          shut_down "its time on this computer was over an hour ago"
          exit 0
        fi
      elif [ -n "$(recall over)" ]; then
        remember over ''
      fi
      said=$(inside "$INSIDE/bin/interfusion-portal" wish 2>/dev/null | head -c 4096)
      if [ -z "$said" ]; then exit 0; fi
      rest=$(wish rest_until "$said")
      busy=$(wish busy "$said")
      if [ "$(wish gone "$said")" = 1 ]; then
        log "removed at home, so the space goes"
        tailscale_out >>"$LOG" 2>&1
        # Its own timer goes last: ending that ends this script too.
        mp delete --purge "$SPACE" >>"$LOG" 2>&1 || exit 0
        if [ "$(recall command)" = ours ]; then rm -f "$HOME/.local/bin/interfusion-portal"; fi
        remember kind ''
        remember made ''
        timer_off
        exit 0
      fi
      if [ "$busy" = 1 ] || { [ -z "$over" ] && [ "$(wish hours "$said")" = 1 ] && [ "$rest" = 0 ]; }; then stay_awake; fi
      # The clock was changed: summer time began, or this computer is in another country.
      if [ "$(ahead)" != "$(recall offset)" ]; then
        read_state
        write_here
      fi
      if [ "$busy" != 0 ]; then exit 0; fi
      if [ -n "$over" ]; then
        shut_down "its time on this computer is over"
        exit 0
      fi
      if [ -n "$rest" ] && [ "$rest" != 0 ]; then
        remember back "$rest"
        log "it rests until $rest"
        mp stop "$SPACE" >>"$LOG" 2>&1 || :
        exit 0
      fi
      resize "$(wish cpus "$said")" "$(wish memory_mb "$said")" "$(wish disk_mb "$said")"
      ;;
    Stopped | Suspended)
      if ! allowed; then exit 0; fi
      if [ -n "$(recall over)" ]; then remember over ''; fi
      back=$(recall back)
      # 1: somebody has to start it. Else the second at which it wants to be back, two minutes early.
      if [ "$back" = 1 ] || { number "$back" && [ "$(date +%s)" -lt $((back - 120)) ]; }; then exit 0; fi
      log "it starts"
      mp start "$SPACE" >>"$LOG" 2>&1 || exit 0
      # What was changed here while it was shut down, such as its hours, it does not know yet.
      read_state
      write_here
      ;;
  esac
}
stay_awake() { # until the next time this runs, and a little longer
  if [ "$PLATFORM" = darwin ]; then
    (caffeinate -i -t 100 >/dev/null 2>&1 &)
  else
    (systemd-inhibit --what=sleep --who=Interfusion --why='Agents are working' --mode=block sleep 100 >/dev/null 2>&1 &)
  fi
}
resize() { # resize <cpus> <memory in MB> <disk in MB>, as home asked, within what was allowed here
  number "$1" && number "$2" && number "$3" || return 0
  memory=$(($2 / 1024))
  disk=$(($3 / 1024))
  if [ "$1" -gt "$(recall most_cpus)" ] || [ "$memory" -gt "$(recall most_memory)" ] || [ "$disk" -gt "$(recall most_disk)" ]; then return 0; fi
  if [ "$1" = "$(recall cpus)" ] && [ "$memory" = "$(recall memory)" ] && [ "$disk" = "$(recall disk)" ]; then return 0; fi
  if [ "$disk" -lt "$(recall disk)" ] || [ "$memory" -lt "$LEAST_MEMORY_GB" ]; then return 0; fi
  apply_size "$1" "$memory" "$disk"
}
apply_size() {
  log "new size: $1 processors, $2 GB memory, $3 GB disk"
  mp stop "$SPACE" >>"$LOG" 2>&1 || return 1
  mp set "local.$SPACE.cpus=$1" >>"$LOG" 2>&1 && mp set "local.$SPACE.memory=${2}G" >>"$LOG" 2>&1 || return 1
  if [ "$3" != "$(recall disk)" ]; then mp set "local.$SPACE.disk=${3}G" >>"$LOG" 2>&1 || return 1; fi
  remember cpus "$1"
  remember memory "$2"
  remember disk "$3"
  mp start "$SPACE" >>"$LOG" 2>&1 || return 1
  read_state
  write_here
}
read_state() {
  KIND=$(recall kind)
  WHOSE=$(recall whose)
  HOURS=$(recall hours)
  CPUS=$(recall cpus)
  MEMORY=$(recall memory)
  DISK=$(recall disk)
}

# ---- What a person asks for ----------------------------------------------------------------------

# What was chosen at home stands in the invitation, so it is not asked again. A word on the line here wins.
read_invitation() {
  if [ -z "$INVITATION" ]; then return 0; fi
  case "$INVITATION" in *[!A-Za-z0-9_-]*) stop "That is no invitation." "Copy it again on the home computer, all of it." ;; esac
  text=$(printf '%s' "${INVITATION#ip1_}" | tr '_-' '/+')
  while [ "$((${#text} % 4))" -ne 0 ]; do text="$text="; done
  chosen=$(printf '%s' "$text" | base64 -d 2>/dev/null | sed -n 's/^\["[^"]*","[^"]*","\([^"]*\)".*$/\1/p')
  FROM_HOME=$(printf '%s' "$text" | base64 -d 2>/dev/null | sed -n 's/^\["[^"]*","[^"]*","[^"]*","\([^"]*\)".*$/\1/p' | tr -d '\000-\037\177')
  ACCESS=$(chose access)
  if [ -z "$chosen" ] || [ -z "$ACCESS" ] || [ -z "$FROM_HOME" ]; then stop "This invitation is not whole." "Copy it again on the home computer, all of it."; fi
  KIND=${KIND:-$(chose space)}
  WHOSE=${WHOSE:-$(chose whose)}
  ASKED_HOURS=$(chose hours)
  if [ -n "$SIZE$CPUS$MEMORY$DISK" ]; then return 0; fi
  SIZE=$(chose much)
  CPUS=$(chose cpus)
  MEMORY=$(chose memory_mb)
  DISK=$(chose disk_mb)
  if number "$MEMORY"; then MEMORY=$((MEMORY / 1024)); fi
  if number "$DISK"; then DISK=$((DISK / 1024)); fi
}
chose() { printf '%s\n' "$chosen" | tr ',' '\n' | sed -n "s/^$1=\([A-Za-z0-9:-]*\)$/\1/p"; }

choose() {
  if [ -z "$KIND" ]; then
    KIND=$(recall kind)
    if [ -z "$KIND" ]; then
      KIND=sealed
      if [ "$PLATFORM" = linux ]; then
        say ""
        say "Where may agents work on this computer?"
        note "1  In a sealed space of their own: a small Linux inside this computer. Recommended."
        note "2  On the whole computer. Agents can read and change everything this account can. Only for a computer that is just for this."
        case "$(asks '1 or 2? [1]' 1)" in
          1) KIND=sealed ;;
          2) KIND=whole KIND_HERE=1 ;;
          *) stop "That was neither 1 nor 2." "Run the same line again." ;;
        esac
      fi
    fi
  fi
  case "$KIND" in
    sealed) ;;
    whole) [ "$PLATFORM" = linux ] || stop "The whole computer is given only on Linux." "Leave out --space for a sealed space. For a Mac that is only for this, use the Interfusion app: Portal, Add a computer, Join one of yours." ;;
    *) stop "--space is sealed or whole, not $KIND." "Run it again with one of these." ;;
  esac
  if [ -z "$WHOSE" ]; then WHOSE=$(recall whose); fi
  # Whoever invites says it, and nobody here is asked. Without an invitation nothing is given away
  # beyond what is said here.
  if [ -z "$WHOSE" ]; then WHOSE=other; fi
  if [ "$WHOSE" = other ]; then
    say ""
    say "Only its owner may give a computer away for this. The space keeps agents away from what is theirs. It does not hide the work from them: an administrator of this computer can look into the running space, at the code and at the sign-ins that are used there."
  fi
  if [ "$KIND" = sealed ] && [ "$DRY" = 0 ] && [ "$(recall made)" = 1 ]; then
    # It has its size, whatever is free now or stands in the line.
    CPUS=$(recall cpus) MEMORY=$(recall memory) DISK=$(recall disk)
    note "The space that is here keeps its size. Change it with: sh $OUTSIDE/portal.sh space"
  elif [ "$KIND" = sealed ]; then
    if [ -z "$CPUS$MEMORY$DISK$SIZE" ] && [ -n "$(recall cpus)" ]; then
      CPUS=$(recall cpus) MEMORY=$(recall memory) DISK=$(recall disk)
    else
      if [ -z "$SIZE" ] && [ -z "$CPUS$MEMORY$DISK" ]; then
        say ""
        say "How much of this computer may the space use? ($CORES processors, $MEMORY_ALL GB memory, $DISK_FREE GB disk free)"
        for one in little half most; do
          sizes "$one"
          note "$one: $cpus processors, $memory GB memory, $disk GB disk"
        done
        SIZE=$(asks 'little, half or most? [half]' half)
      fi
      sizes "${SIZE:-half}"
      CPUS=${CPUS:-$cpus} MEMORY=${MEMORY:-$memory} DISK=${DISK:-$disk}
    fi
    check_size
  fi
  if [ -z "$HOURS" ]; then HOURS=$(recall hours); fi
  if [ -z "$HOURS" ] && [ "$WHOSE" = other ]; then
    say ""
    HOURS=$(asks "In which hours may it work? Like 23:00-08:00, or always [${ASKED_HOURS:-always}]" "${ASKED_HOURS:-always}")
  fi
  if [ "$HOURS" = always ]; then HOURS=''; fi
  if [ -n "$HOURS" ]; then hours_ok "$HOURS" || stop "$HOURS are no hours." "Write them like 23:00-08:00."; fi
}
# Home may change the size later, up to this. On a computer of your own that is most of it; on
# somebody else's, what was agreed now. Only somebody here can allow more.
allow() {
  most_cpus=$CPUS most_memory=$MEMORY most_disk=$DISK
  if [ "$WHOSE" = mine ]; then
    sizes most
    if [ "$cpus" -gt "$CPUS" ]; then most_cpus=$cpus; fi
    if [ "$memory" -gt "$MEMORY" ]; then most_memory=$memory; fi
    if [ "$disk" -gt "$DISK" ]; then most_disk=$disk; fi
  fi
}

# What a home gets here, for whoever owns this computer. They may never have seen Interfusion.
terms() {
  say ""
  if [ -z "$INVITATION" ]; then
    say "Who may work here is said by an invitation, which you did not give yet."
  else
    say "You let another computer work on this one: $FROM_HOME"
    note "It sends tasks to Claude and Codex, two AI agents, which do them on this computer."
  fi
  if [ "$KIND" = whole ]; then
    note "They get this WHOLE computer. They can read, change and delete every file of this account, use its programs, and use every key and sign-in it has."
    where="on this computer"
  else
    note "They get a sealed space: a small Linux of its own inside this computer. They reach none of your files and programs."
    where="in that space"
  fi
  case "$ACCESS" in
    full-access)
      note "Nobody is asked before they do something $where. They may do everything there."
      note "$FROM_HOME itself may also run commands $where, bring and take files, and replace this program, at any time."
      ;;
    auto) note "They go on by themselves, and $FROM_HOME is asked before a risky step." ;;
    auto-accept-edits) note "They change files $where by themselves, and $FROM_HOME is asked before they run a command." ;;
    approval-required) note "$FROM_HOME is asked before they change or run anything." ;;
    '') ;;
    *) stop "This invitation says something this script does not know ($ACCESS)." "Take the newest line from the home computer." ;;
  esac
  if [ "$KIND" = sealed ]; then
    note "The space takes $CPUS processors, $MEMORY GB memory and up to $DISK GB disk. Home may later ask for up to $most_cpus, $most_memory GB and $most_disk GB. More than that only you allow, here."
  fi
  if [ -n "$HOURS" ]; then note "They work from $(printf '%s' "$HOURS" | sed 's/-/ to /'). Home can make that shorter, never longer."
  elif [ -n "$ASKED_HOURS" ]; then
    note "Home sends work from $(printf '%s' "$ASKED_HOURS" | sed 's/-/ to /'), and can change that. Hours that nobody there can make longer you set here: --hours"
  else note "They may work at any hour. You can set hours here whenever you like."; fi
  note "Whoever administers this computer can look into all of it."
}
# Asks for the yes to that. A whole computer is never given by pressing Enter.
agree_terms() {
  if [ "$KIND" != whole ] || [ "$DRY" = 1 ]; then
    agrees 'Go on? [y]' y
    return
  fi
  if [ "$YES" = 1 ]; then
    # Said now, or when this computer was set up.
    [ "$KIND_HERE" = 1 ] || [ "$(recall kind)" = whole ] || stop "The invitation asks for this whole computer, and nobody here said so." "Add --space whole to the line if that is what you want."
    return 0
  fi
  [ "$(asks 'Type yes to give away this whole computer. Anything else changes nothing:' no)" = yes ]
}

explain() {
  terms
  say ""
  say "This will happen now:"
  if [ "$KIND" = sealed ]; then
    if ! has_multipass; then note "Multipass $MULTIPASS_VERSION is installed, from Canonical ($MULTIPASS_MB MB). It makes virtual machines. This computer asks for its password once."; fi
    note "It makes one with Ubuntu $UBUNTU (about $UBUNTU_MB MB): $CPUS processors, $MEMORY GB memory, up to $DISK GB disk. No folder of this computer is in it."
    note "Portal, Claude Code and Codex are installed inside it (about 400 MB)."
    note "A small script here starts and stops it by its hours${HOURS:+ ($HOURS)}, and keeps this computer awake while agents work, and within hours that you or home set."
  else
    note "Portal, Claude Code and Codex are installed for this account (about 400 MB), and Portal starts with this computer."
  fi
  if [ -n "$INVITATION" ]; then note "It calls the computer that made your invitation, and nobody else."; fi
  note "To take all of it away again: sh $OUTSIDE/portal.sh remove"
  if ! agree_terms; then
    say "Nothing was changed."
    exit 0
  fi
}

setup() {
  only_person
  look
  step look "Looking at this computer"
  note "$NAME: $PLATFORM $ARCH, $CORES processors, $MEMORY_ALL GB memory, $DISK_FREE GB disk free"
  if [ -z "$INVITATION" ] && [ "$DRY" = 0 ] && [ "$YES" = 0 ]; then
    say ""
    INVITATION=$(asks_hidden 'Paste the invitation from your other computer. It is not shown:')
  fi
  read_invitation
  choose
  if [ "$KIND" = sealed ]; then
    can_seal
    allow
  fi
  explain
  if [ "$DRY" = 0 ]; then
    mkdir -p "$OUTSIDE" && chmod 700 "$OUTSIDE"
    : >>"$LOG" && chmod 600 "$LOG"
    say "Everything that is done stands in $LOG"
  fi
  # First, so that what is said from here on about running it again is true.
  keep_script
  remember kind "$KIND"
  remember whose "$WHOSE"
  remember hours "$HOURS"
  if [ "$KIND" = sealed ]; then
    remember cpus "$CPUS"
    remember memory "$MEMORY"
    remember disk "$DISK"
    remember most_cpus "$most_cpus"
    remember most_memory "$most_memory"
    remember most_disk "$most_disk"
    if [ -n "$INVITATION" ]; then install_calls; fi
    knock
    step space "Making its sealed space"
    install_multipass
    make_space
    step install "Installing Portal, Claude and Codex"
    install_portal
  else
    install_portal
    knock
    # Home waits for every step, and here there is no space to make.
    tell_home space "done" "Nothing to make: all of this computer is given"
    step install "Installing Claude and Codex"
  fi
  install_agents
  write_here
  serve
  if [ "$KIND" = sealed ]; then timer_on; fi
  step check "Checking that it can work"
  if [ -n "$KNOCKER" ]; then arrive; else join; fi
  if [ "$DRY" = 0 ]; then
    # A home of another version brings its own Portal right after the yes, and this one starts again with it.
    tries=0
    until portal status 2>>"$LOG"; do
      tries=$((tries + 1))
      [ "$tries" -lt 30 ] || stop "Portal does not say how it stands: $(tail -n 1 "$LOG")" "Look at: sh $OUTSIDE/portal.sh log"
      sleep 2
    done
  fi
  tell_home check "done" "Ready"
  tidy
  say ""
  say "Done. The rest is on your other computer: sign in to Claude and Codex for this one there."
  note "Here: sh $OUTSIDE/portal.sh help"
}
# What only the setup needed goes once home heard the last of it.
tidy() {
  if [ "$DRY" = 1 ]; then return 0; fi
  tries=0
  while [ -n "$KNOCKER" ] && kill -0 "$KNOCKER" 2>/dev/null && [ "$tries" -lt 10 ]; do
    tries=$((tries + 1))
    sleep 1
  done
  rm -rf "$CALLS" "$KNOCK" "$OUTSIDE"/interfusion-portal-*.tar.gz
}

# Home was called before the space was there: what it gave goes in, once the person said yes.
arrive() {
  if [ "$(heard)" = waits ]; then say "Everything is ready. It waits for the yes at $(heard_words): press Add there."; fi
  while [ "$(heard)" = waits ] || [ "$(heard)" = calls ]; do
    if ! kill -0 "$KNOCKER" 2>/dev/null; then stop "It lost the line to home: $(tail -n 1 "$LOG")" "Run the same line again. It goes on from here."; fi
    sleep 1
  done
  case "$(heard)" in
    added) ;;
    away | broke) stop "$(heard_words)" "Do what stands above, then run the same line again. It goes on from here." ;;
    *) turned_away ;;
  esac
  if [ -f "$KNOCK/welcome" ]; then
    portal take <"$KNOCK/welcome" >>"$LOG" 2>&1 || stop "Portal did not take what home gave: $(tail -n 1 "$LOG")" "Run the same line again."
    rm -f "$KNOCK/welcome"
  fi
  for try in 1 2; do
    portal reach
    code=$?
    if [ "$code" = 0 ]; then return 0; fi
    if [ "$code" != 3 ]; then stop "The space knows no home." "Make a new invitation at home, then run the line it gives."; fi
    if [ "$KIND" = whole ] || [ "$try" = 2 ]; then break; fi
    # This computer reaches home and the space does not, as with a VPN that keeps to the computer.
    use_tailscale || break
  done
  stop "The space cannot reach home." "Bring both into one network, or use Tailscale on both, then run the same line again."
}
use_tailscale() {
  usual=y
  if [ "$YES" = 1 ]; then usual=n; fi
  agrees 'Turn on Tailscale inside the space, to reach home from here? [y]' "${TAILSCALE:-$usual}" || return 1
  remember tailscale ours
  do_open "Turning on Tailscale inside the space. Open the page it shows, or scan the code, and sign in to the account your home uses." portal tailscale
}
# Signs the space out of Tailscale before it goes, so that its key ends with it.
tailscale_out() {
  if [ "$(recall tailscale)" != ours ] || [ "$(state_of)" != Running ]; then return 0; fi
  bounded "$ANSWERS" "$MULTIPASS" exec "$SPACE" -n -- sudo tailscale logout || log "the space did not sign out of Tailscale"
}

# From inside the space itself: for one more home, or when this computer could not call before.
join() {
  only_person
  if [ "$DRY" = 1 ]; then
    printf '    + hand what home gave to Portal, and wait until home answers there\n'
    return 0
  fi
  if [ -z "$INVITATION" ]; then
    note "No invitation was given. When you have one: sh $OUTSIDE/portal.sh join"
    return 0
  fi
  if [ "$TAILSCALE" = y ] && [ "$KIND" = sealed ]; then use_tailscale || :; fi
  for try in 1 2; do
    # Through its input, so that no list of programs shows it.
    printf '%s' "$INVITATION" | portal join --yes -
    code=$?
    if [ "$code" = 0 ]; then return 0; fi
    # 3: no way led home.
    if [ "$code" != 3 ]; then stop "It did not join. What home said stands above." "Make a new invitation at home if it says so, then run the line it gives."; fi
    if [ "$KIND" = whole ] || [ "$try" = 2 ]; then break; fi
    use_tailscale || break
  done
  stop "This computer cannot reach home." "Bring both into one network, or use Tailscale on both, then run the same line again."
}

be_home() {
  look
  KIND=whole
  say "This makes $NAME a home: it sends work to other computers. No agent runs on it by this."
  note "Portal is installed for this account (about 50 MB), and starts with this computer."
  note "To take it away again: sh portal.sh remove"
  if [ -n "$(find "$HOME" -maxdepth 1 -name '.interfusion-v4' 2>/dev/null)" ]; then note "Interfusion is on this computer. It looks after the same computers whenever it runs."; fi
  agrees 'Go on? [y]' y || exit 0
  if [ "$DRY" = 0 ]; then
    mkdir -p "$OUTSIDE" && chmod 700 "$OUTSIDE"
    : >>"$LOG"
  fi
  remember home yes
  STEP=install
  install_portal
  serve
  say ""
  # The person here invites, so it is asked here and nowhere else.
  if [ -z "$WHOSE" ] && [ "$YES" = 0 ] && [ "$DRY" = 0 ]; then
    case "$(asks 'Which computer do you add first? 1 one of your own, 2 somebody else'\''s [1]' 1)" in
      1) WHOSE=mine ;;
      2) WHOSE=other ;;
      *) say "That was neither 1 nor 2." ;;
    esac
  fi
  if [ "$DRY" = 0 ] && [ -n "$WHOSE" ]; then portal invite --whose "$WHOSE"; else note "To add a computer: interfusion-portal invite --whose mine, or --whose other for somebody else's"; fi
  note "The command is $HOME/.local/bin/interfusion-portal"
}

# What stays after all, each with how to end it.
LEFT=''
stays() { LEFT="$LEFT  - $1
"; }

remove_space() {
  timer_off
  if [ "$(recall tailscale)" = ours ]; then
    tailscale_out >>"$LOG" 2>&1
    stays "Its space is still in the list of your Tailscale account, signed out: login.tailscale.com, Machines, Remove."
  fi
  if has_multipass || [ "$DRY" = 1 ]; then
    if [ "$DRY" = 1 ] || [ -n "$NOW_IS" ]; then
      do_it "Deleting the space and everything in it" "${MULTIPASS:-multipass}" delete --purge "$SPACE" || stop "The space could not be deleted: $(tail -n 1 "$LOG")" "Run: multipass delete --purge $SPACE"
    fi
  fi
  if [ "$(recall command)" = ours ] || [ "$DRY" = 1 ]; then do_it "Taking the command away" rm -f "$HOME/.local/bin/interfusion-portal"; fi
}

remove() {
  look
  kind=$(recall kind)
  if [ -z "$kind" ] && [ -z "$(recall home)" ] && [ "$DRY" = 0 ] && [ ! -d "$HOME/$INSIDE" ] && [ ! -d "$OUTSIDE" ]; then
    # Also when the file that says what was made is gone: the space has a name of its own.
    NOW_IS=''
    if has_multipass; then known; fi
    if [ -n "$NOW_IS" ]; then kind=sealed; else
      say "There is nothing of Portal here."
      exit 0
    fi
  fi
  say "This takes away:"
  if [ "$kind" != whole ] || [ "$DRY" = 1 ]; then note "the sealed space, with all code and sign-ins in it"; fi
  if [ -d "$HOME/$INSIDE" ]; then note "Portal in $HOME/$INSIDE, with the keys of the computers it knows"; fi
  note "Remove this computer at home first when home can be reached: then your work comes back, and sign-ins end."
  if [ "$YES" = 0 ] && [ "$DRY" = 0 ] && ! agrees 'Take it away? [n]' n; then
    say "Nothing was changed."
    exit 0
  fi
  if [ "$DRY" = 0 ]; then mkdir -p "$OUTSIDE"; fi
  # Asked before anything goes, so that no space stays behind that nobody looks after any more.
  NOW_IS=''
  if [ "$DRY" = 0 ] && [ "$kind" != whole ] && has_multipass; then known; fi
  remove_space
  if [ -x "$HOME/$INSIDE/bin/interfusion-portal" ]; then
    if [ "$kind" = whole ]; then
      do_it "Signing out of what was signed in to from home" "$HOME/$INSIDE/bin/interfusion-portal" leave ||
        stays "Claude or Codex may still be signed in for your home here. Look: claude auth status, codex login status. Sign out: claude auth logout, codex logout"
    fi
    do_it "Ending Portal" "$HOME/$INSIDE/bin/interfusion-portal" service off || :
    if [ "$kind" = whole ]; then remove_whole; fi
    do_it "Taking Portal away" rm -rf "$HOME/$INSIDE"
    do_it "Taking its command away" rm -f "$HOME/.local/bin/interfusion-portal"
  fi
  if [ "$(recall linger)" = ours ]; then
    do_open "Nothing of this account runs any more when nobody is logged in. Linux may ask for your password." sudo loginctl disable-linger "$(id -un)" ||
      stays "Programs of this account still run when nobody is logged in. End that: sudo loginctl disable-linger $(id -un)"
  fi
  if [ "$(recall multipass)" = ours ]; then
    own=$(mp list --format csv 2>/dev/null | awk -F , -v ours="$SPACE" 'NR > 1 && $1 != "" && $1 != ours {print $1}' | tr '\n' ' ')
    if [ -n "$own" ]; then
      agrees "This script installed Multipass, and you made machines of your own in it since: ${own}Take Multipass away with them? [n]" n
    else
      agrees 'This script installed Multipass. Take that away too? [y]' y
    fi
    if [ $? = 0 ]; then
      if [ "$PLATFORM" = darwin ]; then
        do_open "Taking Multipass away. macOS asks for the password." sudo sh "/Library/Application Support/com.canonical.multipass/uninstall.sh" || :
      else
        do_open "Taking Multipass away. Linux asks for your password." sudo snap remove multipass || :
      fi
    fi
    if [ "$DRY" = 0 ] && has_multipass; then stays "Multipass, which this script installed: canonical.com/multipass says how it is uninstalled."; fi
  fi
  if [ "$DRY" = 1 ]; then
    printf '    + rm -rf %s\n' "$OUTSIDE"
  else
    rm -rf "$OUTSIDE"
  fi
  stays "A sign-in or token that home made for this computer and did not end counts until it is ended at its maker: claude.ai, Settings, Claude Code, and chatgpt.com, Settings, Security."
  printf 'Portal and what it made here are gone. What stays, and how to end it:\n%s' "$LEFT"
}
# Whether an AI that was not here before the setup goes again, with what it kept. One that somebody at
# this computer used since is theirs: it goes only when they say so to that very question, and --yes
# is no answer to it.
ours_goes() { # ours_goes <claude or codex> <its name>
  if [ "$(recall "$1")$(recall "${1}_home")" = '' ]; then return 1; fi
  if used_here "$1"; then
    agrees "$2 was used on this computer by somebody at it. Take it away too, with their settings, chats and sign-in? [n]" n
  else
    agrees "The setup installed $2. Take it away too, with what it kept here? [y]" y
  fi
}
# Work from home happens in Portal's own folder, and its sign-ins ended just before. Anything else in
# what an AI kept is of somebody here. When it cannot be told, it counts as theirs.
used_here() { # used_here <claude or codex>
  kept="$HOME/.$1"
  if [ ! -e "$kept" ]; then return 1; fi
  # A sign-in that is still there, and what somebody typed into it.
  if [ -s "$kept/.credentials.json" ] || [ -s "$kept/auth.json" ] || [ -s "$kept/history.jsonl" ]; then return 0; fi
  if [ "$1" = claude ]; then
    # A folder of chats is called like the folder they are about.
    from_home=$(printf '%s' "$HOME/$INSIDE" | sed 's/[^A-Za-z0-9]/-/g')
    for chats in "$kept"/projects/*; do
      case "$chats" in "$kept/projects/*" | "$kept/projects/$from_home"*) ;; *) return 0 ;; esac
    done
    return 1
  fi
  # The first line of a chat of Codex says its folder.
  [ -n "$(find "$kept/sessions" "$kept/archived_sessions" -name '*.jsonl' -exec sh -c '
    for one in "$@"; do head -n 1 "$one" | grep -Fq "\"cwd\":\"$0/" || echo theirs; done' "$HOME/$INSIDE" {} + 2>/dev/null | head -n 1)" ]
}
# What the setup put into this account when all of the computer was given.
remove_whole() {
  # Git was given the name of the person at home, when it had none. What somebody changed since stays.
  mark=$(git config --global interfusion.gave-email 2>/dev/null)
  if [ -n "$mark" ]; then
    if [ "$(git config --global user.email)" = "$mark" ]; then
      do_it "Taking the name for commits out of Git again" git config --global --unset user.email || :
      if [ "$(git config --global interfusion.gave-name)" = "$(git config --global user.name)" ]; then git config --global --unset user.name; fi
    fi
    git config --global --remove-section interfusion
  fi
  if grep -q '^signed_in=ours' "$HOME/$INSIDE/tailscale" 2>/dev/null; then
    do_open "Signing this computer out of Tailscale. It asks for your password." sudo tailscale logout ||
      stays "THIS COMPUTER IS STILL IN THE TAILSCALE NETWORK OF YOUR HOME. End that now: sudo tailscale logout"
    stays "This computer is still in the list of that Tailscale account, signed out: login.tailscale.com, Machines, Remove."
  fi
  if grep -q '^installed=ours' "$HOME/$INSIDE/tailscale" 2>/dev/null; then
    stays "The program Tailscale. Remove it as your system removes programs, for example: sudo apt-get remove tailscale"
  fi
  if ours_goes claude "Claude Code"; then
    if [ "$(recall claude)" = ours ]; then
      do_it "Taking Claude Code away" rm -rf "$HOME/.local/bin/claude" "$HOME/.local/share/claude" "$HOME/.local/state/claude" "$HOME/.cache/claude"
    fi
    if [ "$(recall claude_home)" = ours ]; then do_it "Taking away its settings, chats and sign-in" rm -rf "$HOME/.claude" "$HOME/.claude.json"; fi
  fi
  if ours_goes codex Codex; then
    if [ "$(recall codex)" = ours ]; then do_it "Taking Codex away" rm -rf "$HOME/.local/bin/codex" "$HOME/.codex/packages/standalone"; fi
    if [ "$(recall codex_home)" = ours ]; then do_it "Taking away its settings, chats and sign-in" rm -rf "$HOME/.codex"; fi
  fi
  for one in claude codex; do
    if [ -e "$HOME/.local/bin/$one" ] || command -v "$one" >/dev/null 2>&1; then stays "The program $one."; fi
    if [ -e "$HOME/.$one" ]; then stays "What $one keeps in $HOME/.$one: its settings and its chats, also those of work from home."; fi
  done
  if [ "$(recall codex)" = ours ] && [ ! -e "$HOME/.local/bin/codex" ]; then
    # The lines its installer put between its own two marks.
    for one in .bashrc .bash_profile .zshrc .zprofile .profile; do
      if grep -q '^# >>> Codex installer >>>' "$HOME/$one" 2>/dev/null; then
        sed '/^# >>> Codex installer >>>/,/^# <<< Codex installer <<</d' "$HOME/$one" >"$OUTSIDE/profile" && cat "$OUTSIDE/profile" >"$HOME/$one"
      fi
    done
  fi
}

status() {
  look
  read_state
  if [ -z "$KIND" ]; then
    say "This computer is no helper. \`sh portal.sh <invitation>\` makes it one, \`sh portal.sh home\` a home."
    exit 0
  fi
  if [ "$KIND" = sealed ]; then
    has_multipass || stop "Multipass is gone, and the space with it." "Run the line from home again."
    known
    if [ "$NOW_IS" != Running ]; then
      say "Its space is ${NOW_IS:-gone}.$(if [ "$(recall back)" = 1 ] || [ "$(recall own_rest)" = 1 ]; then printf ' It rests until somebody starts it.'; fi)${HOURS:+ It works from $HOURS.}"
      exit 0
    fi
  fi
  portal status
}

space() {
  look
  read_state
  [ "$KIND" = sealed ] || stop "There is no sealed space on this computer." "Nothing has to be changed."
  if [ -z "$NEW_CPUS$NEW_MEMORY$NEW_DISK" ]; then
    say "Its space has $CPUS processors, $MEMORY GB memory and $DISK GB disk."
    note "Home may ask for up to $(recall most_cpus) processors, $(recall most_memory) GB memory and $(recall most_disk) GB disk."
    note "Change it here: --cpus 4 --memory 8 --disk 60"
    exit 0
  fi
  was=$DISK
  CPUS=${NEW_CPUS:-$CPUS} MEMORY=${NEW_MEMORY:-$MEMORY} DISK=${NEW_DISK:-$DISK}
  DISK_FREE=$((DISK_FREE + was))
  check_size
  [ "$DISK" -ge "$was" ] || stop "A disk only grows, and it has $was GB now." "Ask for $was or more."
  has_multipass || stop "Multipass is gone, and the space with it." "Run the line from home again."
  agrees 'What works in it now is cut off and goes on afterwards. Go on? [y]' y || exit 0
  remember most_cpus "$CPUS"
  remember most_memory "$MEMORY"
  remember most_disk "$DISK"
  apply_size "$CPUS" "$MEMORY" "$DISK" || stop "It was not changed: $(tail -n 1 "$LOG")" "Run it again, or start the space: sh $OUTSIDE/portal.sh start"
  say "Its space has $CPUS processors, $MEMORY GB memory and $DISK GB disk now."
}

set_hours() {
  look
  read_state
  [ -n "$KIND" ] || stop "This computer is no helper." "Add it first, with the line from home."
  case "$1" in
    '')
      say "It works ${HOURS:-always}."
      return
      ;;
    always) HOURS='' ;;
    *)
      hours_ok "$1" || stop "$1 are no hours." "Write them like 23:00-08:00, or always."
      HOURS=$1
      ;;
  esac
  remember hours "$HOURS"
  # A start outside the old hours is over with them. A rest that somebody asked for here stays.
  remember lift ''
  # When it was to be back follows from the hours before. One that rests until it is started stays so.
  if [ "$(recall back)" != 1 ]; then remember back 0; fi
  # A space that is not running hears it when it starts.
  if [ "$KIND" = whole ] || { has_multipass && [ "$(state_of)" = Running ]; }; then write_here; fi
  say "It works ${HOURS:-always} from now on. Home can only ask for less."
}

rest() {
  look
  read_state
  [ -n "$KIND" ] || stop "This computer is no helper." "Add it first, with the line from home."
  case "$UNTIL" in '' | hours | start) ;; *) stop "--until is hours or start, not $UNTIL." "Run it again with one of these." ;; esac
  if [ "$KIND" = whole ]; then
    if [ "$NOW" = 1 ]; then stop "Here work can only finish." "Stop it at home, or: interfusion-portal service off"; fi
    portal rest ${UNTIL:+--until "$UNTIL"}
    return
  fi
  has_multipass || stop "Multipass is gone, and the space with it." "Run the line from home again."
  if [ -z "$UNTIL" ]; then if [ -n "$HOURS" ]; then UNTIL=hours; else UNTIL=start; fi; fi
  if [ "$UNTIL" = hours ] && [ -z "$HOURS" ]; then stop "This computer has no hours of its own that could begin." "Leave out --until, and start it yourself: sh $OUTSIDE/portal.sh start"; fi
  # Kept out here, where neither the space nor home can end it.
  remember lift ''
  if [ "$UNTIL" = start ]; then remember own_rest 1; else remember own_rest "$(next_at "$(printf '%s' "$HOURS" | cut -c 1-5)")"; fi
  NOW_IS=$(state_of)
  if [ "$NOW_IS" = Silent ]; then
    say "Multipass does not answer now. What works in the space may go on for an hour, then it is shut down. It rests until $(if [ "$UNTIL" = start ]; then printf 'you start it'; else printf 'its hours begin'; fi)."
    return
  fi
  if [ "$NOW_IS" != Running ]; then
    say "Its space is shut down already. It rests until $(if [ "$UNTIL" = start ]; then printf 'you start it'; else printf 'its hours begin'; fi)."
    return
  fi
  portal rest --until "$UNTIL" || stop "Portal did not hear it." "Look at: sh $OUTSIDE/portal.sh log"
  if [ "$NOW" = 1 ]; then
    do_it "Shutting the space down. What works in it is cut off, and goes on once it is started." mp stop "$SPACE" || stop "It does not stop: $(tail -n 1 "$LOG")" "Run: multipass stop --force $SPACE"
  else
    note "What works there may finish, for an hour at most. Then the space is shut down."
  fi
}
start() {
  look
  read_state
  [ -n "$KIND" ] || stop "This computer is no helper." "Add it first, with the line from home."
  if [ "$KIND" = sealed ]; then
    has_multipass || stop "Multipass is gone, and the space with it." "Run the line from home again."
    remember back 0
    remember own_rest ''
    remember over ''
    # Outside its hours it works from now on until they end the next time. Only this lifts them.
    if in_hours "$HOURS"; then remember lift ''; else remember lift "$(next_at "$(printf '%s' "$HOURS" | cut -c 7-11)")"; fi
    start_space
    write_here
  fi
  portal rest --end
}

update() {
  look
  read_state
  [ -n "$KIND" ] || stop "Portal is not on this computer." "Add it first, with the line from home."
  if [ "$KIND" = sealed ]; then
    has_multipass || stop "Multipass is gone, and the space with it." "Run the line from home again."
    start_space
  fi
  say "Taking Portal $VERSION. Home brings it to its own version afterwards."
  install_portal
  if [ "$KIND" = sealed ]; then
    inside sh -c 'XDG_RUNTIME_DIR=/run/user/$(id -u) systemctl --user restart interfusion-portal' >>"$LOG" 2>&1
  else
    portal service off >>"$LOG" 2>&1 && portal service on >>"$LOG" 2>&1
  fi || stop "The new Portal does not start: $(tail -n 1 "$LOG")" "Look at: sh $OUTSIDE/portal.sh log"
  say "Updated."
}

help() {
  cat <<'HELP'
Portal lets Claude and Codex work on this computer, sent from another one of yours.

  sh portal.sh [invitation]   Add this computer to the one that made the invitation.
                              Left out, the invitation is asked for and not shown.
  sh portal.sh home           Make this computer a home, which sends work to others.

Options, so that nothing has to be asked:
  --space sealed|whole        A sealed space inside this computer (usual), or all of it (Linux only).
  --mine | --other            Whose computer it is. The invitation says it. With --other, home may
                              later take no more of it than what is said now.
  --size little|half|most     How much of it the space may use. Or exactly:
  --cpus N --memory GB --disk GB
  --hours 23:00-08:00         When it works, by its own clock. Nobody at home can widen this.
  --tailscale                 Turn on Tailscale inside the space when home is in another network.
  --yes                       Ask nothing. What is left out takes the usual answer. A whole computer
                              is given this way only with --space whole beside it.
  --dry-run                   Say every step and do none.

Afterwards, on this computer:
  status | log                Look at it.
  rest [--until hours|start] [--now]
                              Take no work until its hours, or until you start it. What runs has
                              an hour to finish, or with --now it is cut off and goes on later.
                              Nobody at home can end this.
  start                       Take work again, also outside its hours. Only you can, here.
  hours [23:00-08:00|always]  When it may work at all. What runs then has an hour to finish.
  space [--cpus N] [--memory GB] [--disk GB]
  join [invitation]           Add it to one more home.
  update                      Take the newest release.
  remove                      Take away everything this script made, whatever state it is in.
HELP
}

main() {
  NEW_CPUS='' NEW_MEMORY='' NEW_DISK='' WORD=''
  while [ $# -gt 0 ]; do
    case "$1" in
      --dry-run) DRY=1 ;;
      --yes | -y) YES=1 ;;
      --mine) WHOSE=mine ;;
      --other) WHOSE=other ;;
      --tailscale) TAILSCALE=y ;;
      --now) NOW=1 ;;
      --space | --size | --cpus | --memory | --disk | --hours | --until)
        [ $# -gt 1 ] || stop "$1 needs a value." "sh portal.sh help"
        case "$1" in
          --space) KIND=$2 KIND_HERE=1 ;;
          --size) SIZE=$2 ;;
          --cpus) CPUS=$2 NEW_CPUS=$2 ;;
          --memory) MEMORY=$2 NEW_MEMORY=$2 ;;
          --disk) DISK=$2 NEW_DISK=$2 ;;
          --hours) HOURS=$2 ;;
          --until) UNTIL=$2 ;;
        esac
        shift
        ;;
      ip1_*) INVITATION=$1 ;;
      -h | --help) VERB=help ;;
      -*) stop "There is no option $1." "sh portal.sh help" ;;
      *) if [ -z "$VERB" ]; then VERB=$1; else WORD=$1; fi ;;
    esac
    shift
  done
  case "$VERB" in
    '' | setup) setup ;;
    home) be_home ;;
    tick) tick ;;
    help) help ;;
    status) status ;;
    space) space ;;
    hours) set_hours "$WORD" ;;
    update) update ;;
    remove) remove ;;
    join)
      look
      read_state
      if [ -z "$KIND" ]; then setup; else
        if [ -z "$INVITATION" ]; then INVITATION=$(asks_hidden 'Paste the invitation. It is not shown:'); fi
        read_invitation
        most_cpus=$(recall most_cpus) most_memory=$(recall most_memory) most_disk=$(recall most_disk)
        terms
        if ! agree_terms; then
          say "Nothing was changed."
          exit 0
        fi
        if [ "$KIND" = sealed ]; then has_multipass && start_space; fi
        join
      fi
      ;;
    rest) rest ;;
    start) start ;;
    log)
      read_state
      if [ -f "$LOG" ]; then tail -n 40 "$LOG"; fi
      if has_multipass || [ "$KIND" = whole ]; then portal log || say "Portal gives no log of its own now."; fi
      ;;
    *)
      # What only a home does, when this computer is one too.
      if [ -x "$HOME/$INSIDE/bin/interfusion-portal" ]; then exec "$HOME/$INSIDE/bin/interfusion-portal" "$VERB" ${WORD:+"$WORD"}; fi
      stop "There is no $VERB." "sh portal.sh help"
      ;;
  esac
}

main "$@"
