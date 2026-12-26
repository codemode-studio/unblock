#!/bin/sh
# The un beside the desktop in a download, on the Node it came with.
here=$(dirname "$(readlink -f "$0")")
tree=$(dirname "$here")
root=$(dirname "$(dirname "$tree")")
if [ "${1:-}" = uninstall ] && [ -f "$tree/packaged-as" ]; then
  echo "This is the package $(cat "$tree/packaged-as"). Remove it with your package manager. Your data stays." >&2
  exit 1
fi
app=
unset UNBLOCK_INSTALL
case "$tree" in
  *.app/Contents/Resources/app)
    app=${tree%/Contents/Resources/app}
    export UNBLOCK_INSTALL="$HOME/Library/Application Support/Unblock"
    ;;
  *) if [ -L "$root/current" ] && [ -d "$root/versions" ]; then export UNBLOCK_INSTALL="$root"; fi ;;
esac
if [ -n "${UNBLOCK_INSTALL:-}" ] && [ "${1:-}" = uninstall ]; then
  exec "$here/node" "$tree/scripts/installed.ts" uninstall
fi
# The desktop starts the kernel without a login shell, whose PATH is the one that finds agents' programs.
if [ "${1:-} ${2:-}" = "serve --ensure" ]; then
  if [ -n "$app" ] && [ "$(cat "$UNBLOCK_INSTALL/app" 2>/dev/null)" != "$app" ]; then
    "$here/node" "$tree/scripts/installed.ts" settle </dev/null >/dev/null 2>&1
  fi
  shell=${SHELL:-$(getent passwd "$(id -u)" 2>/dev/null | cut -d: -f7)}
  found=$("${shell:-/bin/sh}" -lc 'printf "\n:PATH:%s\n" "$PATH"' 2>/dev/null </dev/null | sed -n 's/^:PATH://p' | tail -n 1)
  if [ -n "$found" ]; then export PATH="$found:$PATH"; fi
  # Where this put `un`, which macOS leaves out until a person adds it.
  case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) export PATH="$PATH:$HOME/.local/bin" ;; esac
fi
exec "$here/node" "$tree/apps/cli/src/main.ts" "$@"
