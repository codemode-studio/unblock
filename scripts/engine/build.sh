#!/bin/bash
# build.sh OUT: builds the browser engine for this machine: Chromium in one archive, the engine around it
# in another. Linux ones are ready to publish. A Mac's still need sign-mac.sh.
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
  for component in cef wrapper; do
    apps/browser-engine/scripts/package-release.sh --component "$component" --assemble-only "$out/$component.zip"
  done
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
