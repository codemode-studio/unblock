#!/bin/bash
# package-mac.sh APP OUT.dmg: signs every program in the app, then the app, and packs it in a disk image.
# With SIGN_IDENTITY it signs as that Developer ID, has Apple notarize both and staples what Apple
# answers, using APPLE_API_KEY_PATH, APPLE_API_KEY_ID and APPLE_API_ISSUER. Without it, it signs ad
# hoc with the same hardened runtime and entitlements, so all but the signature itself is tried.
# It runs nothing from the app: the job that signs a release holds the keys.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
app=$1
dmg=$2
identity=${SIGN_IDENTITY:--}
if [[ "$identity" == - ]]; then timestamp=--timestamp=none; else timestamp=--timestamp; fi

sign() { codesign --force --options runtime "$timestamp" --sign "$identity" "$@"; }
notary() {
  local command=$1
  shift
  xcrun notarytool "$command" "$@" --key "$APPLE_API_KEY_PATH" --key-id "$APPLE_API_KEY_ID" --issuer "$APPLE_API_ISSUER"
}
notarize() {
  local answer
  answer=$(notary submit "$1" --wait --timeout 30m | tee /dev/stderr)
  if ! grep -q 'status: Accepted' <<<"$answer"; then
    notary log "$(sed -n 's/^ *id: //p' <<<"$answer" | head -n 1)" >&2
    return 1
  fi
}

found=0
while IFS= read -r -d '' file; do
  [[ "$(head -c 4 "$file" | xxd -p)" =~ ^(cffaedfe|cafebabe|feedfacf)$ ]] || continue
  case "$file" in
    "$app"/Contents/MacOS/unblock) ;; # Signed with the app it is the main program of.
    "$app"/Contents/MacOS/node)
      sign --identifier studio.codemode.unblock.node --entitlements "$here/node.entitlements" "$file"
      ;;
    *) sign "$file" ;;
  esac
  found=$((found + 1))
done < <(find "$app" -type f \( -perm -u+x -o -name '*.node' -o -name '*.dylib' -o -name '*.so' \) -print0)
echo "Signed $found programs"
sign --entitlements "$here/unblock.entitlements" "$app"
codesign --verify --deep --strict --verbose=1 "$app"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
if [[ "$identity" != - ]]; then
  ditto -c -k --keepParent "$app" "$work/app.zip"
  notarize "$work/app.zip"
  xcrun stapler staple "$app"
fi

mkdir "$work/image"
ditto "$app" "$work/image/Unblock.app"
ln -s /Applications "$work/image/Applications"
mkdir -p "$(dirname "$dmg")"
rm -f "$dmg"
# hdiutil now and then finds its own volume busy on a virtual machine.
for attempt in 1 2 3; do
  hdiutil create -volname Unblock -srcfolder "$work/image" -format "${DMG_FORMAT:-ULMO}" -fs APFS "$dmg" && break
  [[ $attempt != 3 ]] || exit 1
  sleep 5
done
if [[ "$identity" != - ]]; then
  codesign --force --timestamp --sign "$identity" "$dmg"
  notarize "$dmg"
  xcrun stapler staple "$dmg"
  spctl --assess --type open --context context:primary-signature --verbose "$dmg"
  spctl --assess --type execute --verbose "$app"
fi
