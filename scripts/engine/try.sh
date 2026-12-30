#!/bin/bash
# try.sh FOLDER: joins the two archives in FOLDER as the app does and opens a page in the engine, which
# must sandbox it.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
archives=$(cd "$1" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
"$here/source.sh" "$work/source"
probe="$work/source/.github/release/opencode-rune-verify-engine-sandbox.py"

if [ "$(uname -s)" = Darwin ]; then
  ditto -x -k "$archives"/Unblock-Browser-Engine-Wrapper-*.zip "$work"
  app="$work/Unblock Browser Engine.app"
  spctl --assess --type execute --verbose "$app"
  ditto -x -k "$archives"/Unblock-Browser-CEF-*.zip "$app/Contents/Frameworks"
  python3 "$probe" macos "$app/Contents/MacOS/unblock-browser-engine" --require-sandbox
else
  for archive in "$archives"/Unblock-Browser-*.tar.zst; do
    tar --zstd -xf "$archive" -C "$work"
  done
  python3 "$probe" linux "$work/Unblock Browser Engine/unblock-browser-engine" --require-sandbox
fi
