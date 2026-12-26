#!/bin/sh
# The un beside the desktop in a download, on the Node it came with.
here=$(dirname "$(readlink -f "$0")")
tree=$(dirname "$here")
root=$(dirname "$(dirname "$tree")")
if [ "${1:-}" = uninstall ] && [ -f "$tree/packaged-as" ]; then
  echo "This is the package $(cat "$tree/packaged-as"). Remove it with your package manager. Your data stays." >&2
  exit 1
fi
if [ -L "$root/current" ] && [ -d "$root/versions" ]; then
  export UNBLOCK_INSTALL="$root"
  if [ "${1:-}" = uninstall ]; then exec "$here/node" "$tree/scripts/installed.ts" uninstall; fi
fi
# The desktop starts the kernel without a login shell, whose PATH is the one that finds agents' programs.
if [ "${1:-} ${2:-}" = "serve --ensure" ]; then
  shell=${SHELL:-$(getent passwd "$(id -u)" 2>/dev/null | cut -d: -f7)}
  found=$("${shell:-/bin/sh}" -lc 'printf "\n:PATH:%s\n" "$PATH"' 2>/dev/null </dev/null | sed -n 's/^:PATH://p' | tail -n 1)
  if [ -n "$found" ]; then export PATH="$found:$PATH"; fi
fi
exec "$here/node" "$tree/apps/cli/src/main.ts" "$@"
