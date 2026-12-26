#!/bin/bash
# sign-mac.sh UNSIGNED SIGNED: makes the disk image of every app build.ts left in UNSIGNED, signed and
# notarized. release.yml runs it with the keys in its environment, and only it.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
unsigned=$1
mkdir -p "$2"
signed=$(cd "$2" && pwd)

identity="Developer ID Application: DS Technologies LLC (YNNZS92R87)"
fail() {
  echo "::error title=No macOS app::$1 This release is for Linux alone."
  exit 1
}

umask 077
work=$(mktemp -d)
keychain="$work/signing.keychain-db"
trap 'security delete-keychain "$keychain" 2>/dev/null || true; rm -rf "$work"' EXIT
password=$(openssl rand -hex 24)
security create-keychain -p "$password" "$keychain"
security set-keychain-settings -lut 7200 "$keychain"
security unlock-keychain -p "$password" "$keychain"
printf '%s' "$CSC_LINK" | base64 --decode >"$work/certificate.p12" || fail "CSC_LINK isn't base64."
security import "$work/certificate.p12" -k "$keychain" -P "$CSC_KEY_PASSWORD" -T /usr/bin/codesign >/dev/null ||
  fail "CSC_LINK isn't a certificate that CSC_KEY_PASSWORD opens."
security find-certificate -c "$identity" -p "$keychain" >"$work/certificate.pem" ||
  fail "CSC_LINK holds no certificate named $identity."
ends=$(openssl x509 -in "$work/certificate.pem" -noout -enddate | cut -d= -f2)
openssl x509 -in "$work/certificate.pem" -noout -checkend 0 >/dev/null ||
  fail "The signing certificate expired on $ends. Export a new one and set CSC_LINK and CSC_KEY_PASSWORD."
openssl x509 -in "$work/certificate.pem" -noout -checkend 2592000 >/dev/null ||
  echo "::warning title=The signing certificate ends soon::It expires on $ends. Without a new one, releases go out for Linux alone."
security set-key-partition-list -S apple-tool:,apple: -s -k "$password" "$keychain" >/dev/null
security list-keychains -d user -s "$keychain" login.keychain-db
rm "$work/certificate.p12"
printf '%s\n' "$APPLE_API_KEY" >"$work/AuthKey.p8"

SIGN_IDENTITY=$identity
APPLE_API_KEY_PATH="$work/AuthKey.p8"
export SIGN_IDENTITY APPLE_API_KEY_PATH
unset CSC_LINK CSC_KEY_PASSWORD APPLE_API_KEY
for archive in "$unsigned"/unblock-*.app.tar.gz; do
  name=$(basename "$archive" .app.tar.gz)
  mkdir "$work/$name"
  tar -xzf "$archive" -C "$work/$name"
  "$here/package-mac.sh" "$work/$name/Unblock.app" "$signed/$name.dmg"
done
