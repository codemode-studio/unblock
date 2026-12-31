#!/bin/bash
# source.sh FOLDER: puts the browser engine's source in FOLDER, under our name. It is OpenCode's (MIT),
# from the same commit as the client in apps/app/crates/browser-pane, with our own patches.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
commit=015fd9139798e77a7f8a1de9cf5e7d4be256acb8

mkdir -p "$1"
cd "$1"
[ -d .git ] || git init --quiet
git cat-file -e "$commit" 2>/dev/null ||
  git fetch --quiet --depth 1 https://github.com/anomalyco/opencode-rune "$commit"
git -c advice.detachedHead=false checkout --quiet --force "$commit"
git apply "$here/precise-wheel.patch"

engine=apps/browser-engine
git ls-files -z "$engine/src" "$engine/scripts" | xargs -0 perl -pi -e '
  s/OpenCode uses your microphone for voice calls and lets websites you allow in the browser pane use it\./Unblock lets websites you allow in the browser use your microphone./;
  s/OpenCode lets websites you allow in the browser pane use your camera\./Unblock lets websites you allow in the browser use your camera./;
  s/OpenCode/Unblock/g;
  s/opencode-browser-engine/unblock-browser-engine/g;
  s/co\.anomaly\.opencode/studio.codemode.unblock/g;
  s/5NZ4Q7NXJ4/YNNZS92R87/g;
'
# The package keeps its name, which Cargo.lock holds.
perl -0pi -e 's/(\[\[bin\]\]\nname = ")opencode/$1unblock/g' "$engine/Cargo.toml"
