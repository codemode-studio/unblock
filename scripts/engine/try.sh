#!/bin/bash
# try.sh FOLDER: unpacks the engine in FOLDER as the app does and opens a page in it, which it must
# sandbox.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
archives=$(cd "$1" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
"$here/source.sh" "$work/source"
probe="$work/source/.github/release/opencode-rune-verify-engine-sandbox.py"

if [ "$(uname -s)" = Darwin ]; then
  ditto -x -k "$archives"/Unblock-Browser-Engine-*.zip "$work"
  app="$work/Unblock Browser Engine.app"
  codesign --verify --deep --strict "$app"
  spctl --assess --type execute --verbose "$app"
  python3 "$probe" macos "$app/Contents/MacOS/unblock-browser-engine" --require-sandbox
else
  for archive in "$archives"/Unblock-Browser-*.tar.zst; do
    tar --zstd -xf "$archive" -C "$work"
  done
  python3 "$probe" linux "$work/Unblock Browser Engine/unblock-browser-engine" --require-sandbox
fi
