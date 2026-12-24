#!/bin/sh
# try.sh ARCHIVE IMAGE...: installs a download on clean systems with podman and uses it there.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
archive=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
shift
for image; do
  printf '\n== %s\n' "$image"
  case "$image" in
    *arch*) setup='pacman -Sy --noconfirm --needed git >/dev/null' ;;
    *) setup='apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends git ca-certificates >/dev/null 2>&1' ;;
  esac
  podman run --rm --init --security-opt unmask=ALL -v "$archive:/download/$(basename "$archive"):ro" -v "$here:/try:ro" "$image" \
    sh -ec "$setup; useradd -m ana; exec su ana -c 'cd; sh /try/install.sh /download/$(basename "$archive") && .local/share/unblock/app/current/bin/node /try/try.mjs'"
done
