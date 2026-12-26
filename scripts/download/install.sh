#!/bin/sh
# Installs Unblock for this user, or updates one that isn't running. Needs no root, compiler or Node.
#   curl -fsSL https://github.com/codemode-studio/unblock/releases/latest/download/install.sh | sh
#   UNBLOCK_TRACK=nightly sh install.sh        the newest nightly
#   sh install.sh unblock-VERSION-linux-x64.tar.gz   a file you already have
# `un uninstall` removes it.
set -eu
umask 022

REPOSITORY=codemode-studio/unblock
RELEASES="https://github.com/$REPOSITORY/releases"
ROOT="${XDG_DATA_HOME:-$HOME/.local/share}/unblock/app"
OLDEST_GLIBC=2.31

fail() {
  printf 'Unblock: %s\n' "$1" >&2
  exit 1
}
has() { command -v "$1" >/dev/null 2>&1; }

# A script cut short on its way here ends before it calls this.
main() {
  [ "$(id -u)" != 0 ] || fail "run this as yourself, not as root. It installs into your home folder."
  [ "$(uname -s)" = Linux ] || fail "this installs on Linux."
  case "$(uname -m)" in
    x86_64 | amd64) target=linux-x64 ;;
    aarch64 | arm64) target=linux-arm64 ;;
    *) fail "there is no download for $(uname -m) yet." ;;
  esac
  glibc=$(getconf GNU_LIBC_VERSION 2>/dev/null | cut -d' ' -f2) || glibc=
  [ -n "$glibc" ] || fail "it needs glibc, and this system has another C library, such as musl."
  [ "$(printf '%s\n%s\n' "$OLDEST_GLIBC" "$glibc" | sort -V | head -n 1)" = "$OLDEST_GLIBC" ] ||
    fail "it needs glibc $OLDEST_GLIBC or later, and this system has $glibc."
  for tool in git tar gzip sha256sum; do has "$tool" || fail "it needs $tool. Install it with your package manager, then run this again."; done

  if [ -f /usr/lib/unblock/packaged-as ]; then
    package=$(cat /usr/lib/unblock/packaged-as)
    [ -n "${1:-}" ] || fail "the package $package is already installed, and this copy would hide it. Update that one with your package manager, or remove it and run this again."
    echo "This copy hides the package $package until you run \`un uninstall\`."
  fi

  mkdir -p "$ROOT"
  staging=$(mktemp -d "$ROOT/.installing-XXXXXX")
  trap 'rm -rf "$staging"' EXIT
  trap 'exit 130' INT TERM

  archive=${1:-}
  if [ -n "$archive" ]; then
    [ -f "$archive" ] || fail "there is no file at $archive."
    name=$(basename "$archive")
  else
    if has curl; then
      get() { curl -fsSL --connect-timeout 30 --speed-limit 1 --speed-time 30 --retry 2 -o "$2" "$1"; }
    elif has wget; then
      get() { wget -q --timeout=30 --tries=3 -O "$2" "$1"; }
    else
      fail "it needs curl or wget. Install one with your package manager, then run this again."
    fi
    case "${UNBLOCK_TRACK:-stable}" in
      stable) from="$RELEASES/latest/download" ;;
      nightly)
        get "https://api.github.com/repos/$REPOSITORY/releases?per_page=20" "$staging/releases" || fail "couldn't reach api.github.com. Check your internet access, then run this again."
        tag=$(tr ',' '\n' <"$staging/releases" | sed -n 's/.*"tag_name": *"\(v[0-9.]*-nightly\.[0-9]*\)".*/\1/p' | head -n 1)
        [ -n "$tag" ] || fail "there is no nightly yet."
        from="$RELEASES/download/$tag"
        ;;
      *) fail "UNBLOCK_TRACK is stable or nightly." ;;
    esac
    get "$from/SHA256SUMS" "$staging/sums" || fail "couldn't get the release from github.com. Check your internet access, then run this again."
    line=$(grep -E "^[0-9a-f]{64} [ *]unblock-[0-9][0-9A-Za-z.-]*-$target\.tar\.gz$" "$staging/sums" | head -n 1) || line=
    [ -n "$line" ] || fail "this release has no download for $target."
    sum=${line%% *}
    name=${line#* ?}
    archive="$staging/archive"
  fi

  version=${name#unblock-}
  version=${version%"-$target.tar.gz"}
  printf '%s\n' "$name" | grep -Eq "^unblock-([0-9]+\.){2}[0-9]+(-nightly\.[0-9]+)?(\+[0-9a-f]{8})?-$target\.tar\.gz$" ||
    fail "$name isn't a download of Unblock for $target."
  tree="$ROOT/versions/$version"
  if [ ! -f "$tree/release.json" ]; then
    if [ -n "${sum:-}" ]; then
      printf 'Downloading Unblock %s\n' "$version"
      get "$from/$name" "$archive" || fail "the download stopped. Run this again."
      [ "$(sha256sum <"$archive" | cut -d' ' -f1)" = "$sum" ] || fail "the download arrived damaged and was deleted. Run this again."
    fi
    tree="$staging/tree"
    mkdir "$tree"
    tar -xzf "$archive" -C "$tree" --strip-components=1 || fail "couldn't unpack it. Check that $ROOT has 600 MB free, then run this again."
    "$tree/bin/un" --version >/dev/null || fail "it doesn't run on this system."
  fi
  UNBLOCK_INSTALL="$ROOT" "$tree/bin/node" "$tree/scripts/installed.ts" install "$tree"
}

main "$@"
