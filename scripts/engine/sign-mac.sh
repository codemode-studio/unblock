#!/bin/bash
# sign-mac.sh UNSIGNED SIGNED: signs and notarizes what build.sh made on a Mac. engine.yml runs it with the
# keys in its environment. It runs nothing from the archive.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
unsigned=$(cd "$1" && pwd)
mkdir -p "$2"
signed=$(cd "$2" && pwd)

# shellcheck source=scripts/download/signing-keys.sh
. "$here/../download/signing-keys.sh"
"$here/source.sh" "$work/source"
MAC_APP_SIGN=$SIGN_IDENTITY NOTARY_KEY=$APPLE_API_KEY_PATH NOTARY_KEY_ID=$APPLE_API_KEY_ID \
  NOTARY_ISSUER=$APPLE_API_ISSUER "$work/source/apps/browser-engine/scripts/package-release.sh" \
  --sign-zip "$unsigned/engine.zip" "$signed"
rm "$signed/SHA256SUMS"
