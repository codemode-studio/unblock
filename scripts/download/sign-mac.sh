#!/bin/bash
# sign-mac.sh UNSIGNED SIGNED: makes the disk image of every app build.ts left in UNSIGNED, signed and
# notarized. release.yml runs it with the keys in its environment, and only it.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
unsigned=$1
mkdir -p "$2"
signed=$(cd "$2" && pwd)

# shellcheck source=scripts/download/signing-keys.sh
. "$here/signing-keys.sh"
for archive in "$unsigned"/unblock-*.app.tar.gz; do
  name=$(basename "$archive" .app.tar.gz)
  mkdir "$work/$name"
  tar -xzf "$archive" -C "$work/$name"
  "$here/package-mac.sh" "$work/$name/Unblock.app" "$signed/$name.dmg"
done
