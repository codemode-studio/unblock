#!/bin/sh
# try.sh ARCHIVE IMAGE...: installs a download on clean systems with podman, all at once, and uses it there.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
archive=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
shift
use_on() {
  case "$1" in
    *arch*) setup='pacman -Sy --noconfirm --needed git >/dev/null' ;;
    *) setup='apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends git ca-certificates >/dev/null 2>&1' ;;
  esac
  podman run --rm --init --security-opt unmask=ALL -v "$archive:/download/$(basename "$archive"):ro" -v "$here:/try:ro" "$1" \
    sh -ec "$setup; useradd -m ana; exec su ana -c 'cd; sh /try/install.sh /download/$(basename "$archive") && .local/share/unblock/app/current/bin/node /try/try.mjs'"
}
logs=$(mktemp -d)
trap 'rm -rf "$logs"' EXIT
system=0
for image; do
  system=$((system + 1))
  { use_on "$image" && touch "$logs/$system.passed"; } >"$logs/$system" 2>&1 &
done
wait
system=0
failed=0
for image; do
  system=$((system + 1))
  printf '\n== %s\n' "$image"
  cat "$logs/$system"
  [ -e "$logs/$system.passed" ] || failed=1
done
exit "$failed"
