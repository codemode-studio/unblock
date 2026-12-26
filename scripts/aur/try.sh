#!/bin/sh
# try.sh ARCHIVE: packages an x64 download on a clean Arch with podman, beside a copy from the install
# script, and uses it, upgrades it to one with another name for a built-in, and removes it.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
scratch="$here/../../.scratch"
mkdir -p "$scratch"
work=$(mktemp -d "$scratch/aur-XXXXXX")
trap 'rm -rf "$work"' EXIT

archive=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
version=$(basename "$archive" -linux-x64.tar.gz | sed 's/^unblock-//')
ln "$archive" "$work/" 2>/dev/null || cp "$archive" "$work/"
case "$version" in *-nightly.*) later=999.0.0-nightly.1 ;; *) later=999.0.0 ;; esac
mkdir "$work/unblock-$later"
tar -xzf "$archive" -C "$work/unblock-$later" --strip-components=1
sed -i "s/\"version\":\"[^\"]*\"/\"version\":\"$later\"/" "$work/unblock-$later/release.json"
sed -i 's/"name": "[^"]*"/"name": "Later"/' "$work/unblock-$later/extensions/tailscale/extension.json"
tar --use-compress-program='gzip -1' -C "$work" -cf "$work/unblock-$later-linux-x64.tar.gz" "unblock-$later"
rm -rf "$work/unblock-$later"

for each in "$version" "$later"; do
  sum=$(sha256sum "$work/unblock-$each-linux-x64.tar.gz" | cut -d' ' -f1)
  for arch in x64 arm64; do echo "$sum  unblock-$each-linux-$arch.tar.gz"; done >"$work/sums"
  node "$here/package.ts" --tag "v$each" --sums "$work/sums" --out "$work/$([ "$each" = "$version" ] && echo first || echo later)"
done
chmod 755 "$work"

podman run --rm --init --security-opt unmask=ALL -e "ARCHIVE=/work/$(basename "$archive")" -v "$work:/work:ro" -v "$here/..:/scripts:ro" "${IMAGE:-docker.io/library/archlinux:latest}" sh -ec '
  pacman -Syu --noconfirm --needed base-devel bubblewrap desktop-file-utils git namcap vulkan-swrast >/dev/null
  id ana >/dev/null 2>&1 || useradd -m ana
  echo "ana ALL=(ALL) NOPASSWD: ALL" >/etc/sudoers.d/ana
  exec su ana -c "cd; exec sh /scripts/aur/try-inside.sh"'
