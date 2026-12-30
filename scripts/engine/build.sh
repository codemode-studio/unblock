#!/bin/bash
# build.sh OUT: builds the browser engine for this machine. On Linux that is Chromium in one archive and
# the engine around it in another. macOS runs an app only when its signature covers all of it, so a Mac's
# is one archive, which sign-mac.sh still has to sign.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$1"
out=$(cd "$1" && pwd)
work=${ENGINE_WORK:-$here/../../.scratch/engine}
mkdir -p "$work"
work=$(cd "$work" && pwd)

"$here/source.sh" "$work/source"
cd "$work/source"
export CEF_PATH="$work/cef" CARGO_TARGET_DIR="$work/target"

if [ "$(uname -s)" = Darwin ]; then
  apps/browser-engine/scripts/package-release.sh --assemble-only "$out/engine.zip"
  exit
fi

# Zig links against the oldest glibc the app itself runs on.
: >"$work/zig.env"
RUNNER_TEMP="$work" GITHUB_ENV="$work/zig.env" GHOSTTY_VT_CACHE_DIR="$work/zig" \
  scripts/setup-linux-zig-cc.sh --glibc 2.31 --mode standalone
set -a
# shellcheck disable=SC1091
. "$work/zig.env"
set +a
for component in cef wrapper; do
  apps/browser-engine/scripts/package-linux.sh --component "$component" "$out"
done
rm "$out/index.json"
