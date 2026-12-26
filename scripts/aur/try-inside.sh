#!/bin/sh
# What try.sh does inside the container, as a person who may use sudo.
set -eu
umask 022

for each in first later; do
  cp -R "/work/$each" ~
  ln -s /work/*.tar.gz ~/"$each"
done
build() {
  cd ~/"$1"
  makepkg --printsrcinfo | diff - .SRCINFO
  PKGEXT=.pkg.tar makepkg >~/"$1.log" 2>&1 || { cat ~/"$1.log"; exit 1; }
}
(cd ~/first && makepkg --syncdeps --nobuild --noextract --noconfirm >~/deps.log 2>&1) || { cat ~/deps.log; exit 1; }
build later &
(build first)
wait $!
echo "PASS makepkg built both versions as $(id -un), and .SRCINFO is what it writes"
namcap ~/first/PKGBUILD ~/first/*.pkg.tar >~/namcap; cut -c1-220 ~/namcap
! grep " E: " ~/namcap || exit 1
echo "PASS namcap finds no error"

sudo find / -xdev -path /home -prune -o -path /proc -prune -o -iname '*unblock*' -print | sort >~/before
sh /scripts/download/install.sh "$ARCHIVE"
.local/share/unblock/app/current/bin/node /scripts/aur/try.mjs
sudo find / -xdev -path /home -prune -o -path /proc -prune -o -iname '*unblock*' -print | sort | diff ~/before -
find ~ -path ~/first -prune -o -path ~/later -prune -o -path ~/.un -prune -o -iname '*unblock*' -print | grep . && exit 1
echo "PASS Nothing is left outside ~/.un"
