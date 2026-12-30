#!/bin/sh
# Installs and runs Unblock on this machine for a machine that reaches it over SSH.
# Each step prints one JSON line on success. A refusal prints "refused <reason> <message>"
# on stderr and exits 3; the message follows the machine's name. Anything else exits otherwise.
set -eu
umask 077

ROOT="${XDG_DATA_HOME:-$HOME/.local/share}/unblock/provisioned"
KERNEL_HOME="$HOME/.un"
NODE_VERSION=24.24.0
PNPM_VERSION=12.28.0
NEEDED_KB=716800
NODE_KB=215040

refuse() {
  printf 'refused %s %s\n' "$1" "$2" >&2
  exit 3
}

platform() {
  case "$(uname -s)-$(uname -m)" in
    Linux-x86_64 | Linux-amd64) os=linux arch=x64 ;;
    Linux-aarch64 | Linux-arm64) os=linux arch=arm64 ;;
    Darwin-x86_64) os=darwin arch=x64 ;;
    Darwin-arm64) os=darwin arch=arm64 ;;
    *) return 1 ;;
  esac
  if [ "$os" = linux ] && { [ -e /lib/ld-musl-x86_64.so.1 ] || [ -e /lib/ld-musl-aarch64.so.1 ]; }; then
    return 2
  fi
  printf '%s-%s' "$os" "$arch"
}

node_sum() {
  case "$1" in
    linux-x64) echo dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937 ;;
    linux-arm64) echo b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8 ;;
    darwin-x64) echo 584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272 ;;
    darwin-arm64) echo a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14 ;;
  esac
}

has() { command -v "$1" >/dev/null 2>&1; }

sha256() {
  if has sha256sum; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

free_kb() {
  mkdir -p "$ROOT"
  df -Pk "$ROOT" | awk 'NR == 2 { print $4 }'
}

lock() {
  mkdir -p "$ROOT"
  if ! mkdir "$ROOT/.lock" 2>/dev/null; then
    held=$(cat "$ROOT/.lock/pid" 2>/dev/null || echo)
    if [ -n "$held" ] && kill -0 "$held" 2>/dev/null; then
      refuse busy "is already being set up by another run (process $held). Wait for it to end, then try again."
    fi
  fi
  echo $$ >"$ROOT/.lock/pid"
  trap 'rm -rf "$ROOT/.lock" ${STAGING:+"$STAGING"}' EXIT
}

node_bin() { echo "$ROOT/node/$NODE_VERSION/bin/node"; }

un() {
  UNBLOCK_HOME="$KERNEL_HOME" "$(node_bin)" "$ROOT/current/apps/cli/src/main.ts" "$@"
}

installed() { readlink "$ROOT/current" 2>/dev/null | sed 's#.*/##' || true; }

# A kernel home this setup started holds a mark, so a later setup takes it back after its install went.
MARK="$KERNEL_HOME/.provisioned"

foreign() { [ -e "$KERNEL_HOME" ] && [ ! -e "$ROOT/install.json" ] && [ ! -e "$MARK" ]; }

running() { [ -e "$ROOT/current" ] && un status >/dev/null 2>&1; }

# The kernel starts agents' programs, so it gets the PATH a login shell has here.
un_serve() {
  found=$("${SHELL:-/bin/sh}" -lc 'printf %s "$PATH"' 2>/dev/null </dev/null) || found=""
  PATH="${found:+$found:}$PATH" un serve "$@"
}

serve() { un_serve --detach >"$ROOT/serve.log" 2>&1; }

# Stops the kernel this setup runs and waits for its process to end, so nothing writes to its home
# after. Fails when it still runs after ten seconds.
stop_kernel() {
  pid=$(un status 2>/dev/null | sed -n 's/.*: pid \([0-9][0-9]*\),.*/\1/p')
  un stop >/dev/null 2>&1 || true
  [ -n "$pid" ] || return 0
  tries=0
  while kill -0 "$pid" 2>/dev/null; do
    [ "$tries" -lt 100 ] || return 1
    sleep 0.1
    tries=$((tries + 1))
  done
}

still_running() {
  refuse running "still runs the kernel this setup started after it was asked to stop. Stop it there with \`un stop\`, then try again."
}

log_of() { echo "Its log is $KERNEL_HOME/logs/kernel.log there."; }

probe() {
  set +e
  target=$(platform)
  why=$?
  set -e
  missing=""
  for tool in tar gzip; do has "$tool" || missing="$missing $tool"; done
  has sha256sum || has shasum || missing="$missing sha256sum"
  has curl || has wget || missing="$missing curl"
  state=absent
  if foreign; then state=foreign; elif [ -n "$(installed)" ]; then state=installed; fi
  kernel=false
  [ "$state" = installed ] && running && kernel=true
  printf '{"system":"%s %s","platform":"%s","musl":%s,"missing":"%s","freeKb":%s,"neededKb":%s,"state":"%s","commit":"%s","kernel":%s}\n' \
    "$(uname -s)" "$(uname -m)" "$target" "$([ "$why" = 2 ] && echo true || echo false)" "${missing# }" \
    "$(free_kb)" "$NEEDED_KB" "$state" "$(installed)" "$kernel"
}

download() {
  if has curl; then curl -fsSL --retry 2 -o "$2" "$1"; else wget -q -O "$2" "$1"; fi
}

ensure_node() {
  [ -e "$ROOT/node/$NODE_VERSION.complete" ] && return 0
  target=$(platform) ||
    refuse platform "runs $(uname -s) $(uname -m). Unblock runs on Linux and macOS, x64 or arm64, with glibc."
  STAGING="$ROOT/node/.staging-$NODE_VERSION"
  rm -rf "$STAGING"
  mkdir -p "$STAGING"
  name="node-v$NODE_VERSION-$target"
  download "https://nodejs.org/dist/v$NODE_VERSION/$name.tar.gz" "$STAGING/node.tar.gz" ||
    refuse download "couldn't download Node $NODE_VERSION from nodejs.org. Check its internet access, then try again."
  [ "$(sha256 "$STAGING/node.tar.gz")" = "$(node_sum "$target")" ] ||
    refuse checksum "downloaded a Node that didn't match its checksum, so nothing was installed. Try again."
  tar -xzf "$STAGING/node.tar.gz" -C "$STAGING"
  rm -rf "$ROOT/node/$NODE_VERSION"
  mv "$STAGING/$name" "$ROOT/node/$NODE_VERSION"
  touch "$ROOT/node/$NODE_VERSION.complete"
  rm -rf "$STAGING"
  STAGING=""
}

# receive COMMIT SHA256 < release.tar.gz
receive() {
  commit=$1
  expected=$2
  lock
  release="$ROOT/releases/$commit"
  if [ -e "$release.complete" ]; then
    cat >/dev/null
    printf '{"received":false,"node":"%s","kb":%s}\n' "$NODE_VERSION" "$(du -sk "$ROOT" | cut -f1)"
    return 0
  fi
  foreign && refuse foreign "already has an Unblock in ~/.un that this setup didn't install. Link to it with Share there instead, or move ~/.un aside there and try again."
  available=$(free_kb)
  needed=$NEEDED_KB
  [ -e "$ROOT/node/$NODE_VERSION.complete" ] && needed=$((needed - NODE_KB))
  [ "$available" -ge "$needed" ] ||
    refuse space "has $((available / 1024)) MB free where Unblock goes and needs $((needed / 1024)) MB. Free some space there, then try again."
  STAGING="$ROOT/releases/.staging-$commit"
  rm -rf "$ROOT"/releases/.staging-*
  mkdir -p "$STAGING/tree"
  cat >"$STAGING/release.tar.gz"
  [ "$(sha256 "$STAGING/release.tar.gz")" = "$expected" ] ||
    refuse checksum "received an incomplete release. Try again."
  tar -xzf "$STAGING/release.tar.gz" -C "$STAGING/tree"
  rm "$STAGING/release.tar.gz"
  ensure_node
  STAGING="$ROOT/releases/.staging-$commit"
  own="$ROOT/cache/pnpm-home"
  (
    cd "$STAGING/tree"
    PATH="$ROOT/node/$NODE_VERSION/bin:$PATH" npm_config_cache="$ROOT/cache/npm" npm_config_update_notifier=false \
      XDG_CACHE_HOME="$own" XDG_DATA_HOME="$own" XDG_STATE_HOME="$own" \
      "$ROOT/node/$NODE_VERSION/bin/npx" --yes "pnpm@$PNPM_VERSION" install --frozen-lockfile --prod \
      --store-dir "$ROOT/cache/pnpm" --config.ignore-scripts=true >"$ROOT/install.log" 2>&1
  ) || {
    rm -rf "$ROOT/cache"
    if [ "$(free_kb)" -lt 131072 ] || grep -q ENOSPC "$ROOT/install.log"; then
      refuse space "ran out of disk space while installing Unblock's packages. Free some space there, then try again."
    fi
    refuse packages "couldn't install Unblock's packages. The log is $ROOT/install.log there."
  }
  "$(node_bin)" "$STAGING/tree/apps/cli/src/main.ts" --help >/dev/null 2>&1 ||
    refuse broken "can't run the Unblock it installed. The log is $ROOT/install.log there."
  mkdir -p "$ROOT/releases"
  rm -rf "$release"
  mv "$STAGING/tree" "$release"
  touch "$release.complete"
  rm -rf "$STAGING"
  STAGING=""
  printf '{"received":true,"node":"%s","kb":%s}\n' "$NODE_VERSION" "$(du -sk "$ROOT" | cut -f1)"
}

# prune KEEP...: deletes every release but the ones named.
prune() {
  for marker in "$ROOT"/releases/*.complete; do
    [ -e "$marker" ] || continue
    name=$(basename "$marker" .complete)
    case " $* " in *" $name "*) continue ;; esac
    rm -f "$marker"
    rm -rf "$ROOT/releases/$name"
  done
}

point() {
  mkdir -p "$KERNEL_HOME"
  touch "$MARK"
  ln -sfn "releases/$1" "$ROOT/current"
  printf '{"version":1,"root":"%s","home":"%s","commit":"%s","previous":"%s"}\n' "$ROOT" "$KERNEL_HOME" "$1" "$2" >"$ROOT/install.json"
}

# start COMMIT: runs the kernel from COMMIT, going back to the release before when it doesn't start.
start() {
  commit=$1
  lock
  [ -e "$ROOT/releases/$commit.complete" ] || refuse missing "doesn't have release $commit installed. Run the setup again."
  before=$(installed)
  if [ "$before" = "$commit" ] && running; then
    printf '{"started":false,"commit":"%s"}\n' "$commit"
    return 0
  fi
  if [ -n "$before" ] && running; then stop_kernel || still_running; fi
  point "$commit" "$before"
  if serve && running; then
    prune "$commit" "$before"
    printf '{"started":true,"commit":"%s","previous":"%s"}\n' "$commit" "$before"
    return 0
  fi
  if [ -n "$before" ] && [ "$before" != "$commit" ] && [ -e "$ROOT/releases/$before.complete" ]; then
    point "$before" ""
    serve || true
    refuse start "didn't start release $commit, so $before runs again. $(log_of)"
  fi
  refuse start "didn't start its kernel. $(log_of)"
}

# ensure: starts the installed kernel when it isn't running, listens on a fixed loopback port, prints machines.status.
ensure() {
  [ -n "$(installed)" ] || refuse missing "has no Unblock installed. Run the setup again."
  running || serve || refuse start "didn't start its kernel. $(log_of)"
  if ! un run settings.get --input '{"id":"machines.listen"}' | grep -q '"enabled": *true'; then
    un run settings.set --input '{"id":"machines.listen","value":{"enabled":true,"host":"127.0.0.1","port":0},"layer":"user"}' >/dev/null
    port=$(un run machines.status | sed -n 's#.*"url": *"ws://127.0.0.1:\([0-9][0-9]*\)/ws".*#\1#p' | head -n 1)
    [ -n "$port" ] || refuse listen "didn't start listening on 127.0.0.1. $(log_of)"
    un run settings.set --input "{\"id\":\"machines.listen\",\"value\":{\"enabled\":true,\"host\":\"127.0.0.1\",\"port\":$port},\"layer\":\"user\"}" >/dev/null
  fi
  un run machines.status
}

# claim MACHINE: records which kernel this install runs, so removing it can check it is that one.
claim() {
  [ -e "$ROOT/install.json" ] || refuse missing "has no Unblock installed by a setup."
  printf '%s\n' "$1" >"$ROOT/machine"
  printf '{"claimed":true}\n'
}

# pair LEVEL DEVICE: a link code only DEVICE may redeem, on stdout.
pair() {
  un run machines.pair --input "{\"level\":\"$1\",\"kind\":\"link\",\"forDevice\":\"$2\"}"
}

# owner: which kernel this install runs, as the setup recorded it, or "none".
owner() {
  printf '{"machine":"%s"}\n' "$(cat "$ROOT/machine" 2>/dev/null || echo none)"
}

# Deletes what the setup installed, and the folder around it when nothing else is there.
uninstall() {
  rm -rf "$ROOT.removing"
  mv "$ROOT" "$ROOT.removing"
  rm -rf "$ROOT.removing"
  rmdir "${ROOT%/*}" 2>/dev/null || true
}

# remove MACHINE [data]: stops the kernel this installed and deletes what it installed, ~/.un too
# with data, when that kernel is MACHINE. MACHINE "none" removes a setup that never got as far
# as its kernel, and never its data.
remove() {
  lock
  if [ ! -e "$ROOT/install.json" ]; then
    [ "$1" = none ] || refuse missing "has no Unblock installed by a setup."
    uninstall
    printf '{"removed":true}\n'
    return 0
  fi
  claimed=$(cat "$ROOT/machine" 2>/dev/null || echo none)
  [ "$claimed" = "$1" ] ||
    refuse other "runs another machine's Unblock than the one set up from here, so nothing was removed. Point the host back at that machine, or forget it here with machines.unlink."
  if running; then stop_kernel || still_running; fi
  boot="$ROOT/current/extensions/machines/src/boot.ts"
  [ ! -e "$boot" ] || "$(node_bin)" "$boot" || true
  uninstall
  if [ "${2:-}" = data ] && [ "$1" != none ]; then rm -rf "$KERNEL_HOME"; fi
  printf '{"removed":true}\n'
}

case "${1:-}" in
  probe) probe ;;
  receive) receive "$2" "$3" ;;
  start) start "$2" ;;
  ensure) ensure ;;
  serve) # What the computer runs as it starts, with the options of `un serve`.
    shift
    un_serve "$@"
    ;;
  pair) pair "$2" "$3" ;;
  claim) claim "$2" ;;
  owner) owner ;;
  remove) remove "$2" "${3:-}" ;;
  *) refuse usage "was asked for a step it doesn't know: ${1:-none}." ;;
esac
