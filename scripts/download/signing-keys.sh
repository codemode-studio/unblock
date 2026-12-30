#!/bin/bash
# Source this to sign with the keys in the environment: it opens a keychain in a new $work folder and
# sets SIGN_IDENTITY and APPLE_API_KEY_PATH. Both go away when the script that sourced it ends.

SIGN_IDENTITY="Developer ID Application: DS Technologies LLC (YNNZS92R87)"
fail() {
  echo "::error title=Can't sign for macOS::$1"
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
security find-certificate -c "$SIGN_IDENTITY" -p "$keychain" >"$work/certificate.pem" ||
  fail "CSC_LINK holds no certificate named $SIGN_IDENTITY."
ends=$(openssl x509 -in "$work/certificate.pem" -noout -enddate | cut -d= -f2)
openssl x509 -in "$work/certificate.pem" -noout -checkend 0 >/dev/null ||
  fail "The signing certificate expired on $ends. Export a new one and set CSC_LINK and CSC_KEY_PASSWORD."
openssl x509 -in "$work/certificate.pem" -noout -checkend 2592000 >/dev/null ||
  echo "::warning title=The signing certificate ends soon::It expires on $ends. Without a new one, releases go out for Linux alone."
security set-key-partition-list -S apple-tool:,apple: -s -k "$password" "$keychain" >/dev/null
security list-keychains -d user -s "$keychain" login.keychain-db
rm "$work/certificate.p12"
printf '%s\n' "$APPLE_API_KEY" >"$work/AuthKey.p8"

APPLE_API_KEY_PATH="$work/AuthKey.p8"
export SIGN_IDENTITY APPLE_API_KEY_PATH
unset CSC_LINK CSC_KEY_PASSWORD APPLE_API_KEY
