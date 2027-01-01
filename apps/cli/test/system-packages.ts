import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { installGrok } from "./standalone-grok.ts";

/**
 * Omarchy's package tools in `root`, for a `grok` that came from its repository. Its terminal
 * runs the command it is given at once, and its update installs the newer Grok as pacman does.
 */
export const installOmarchy = (root: string, grok: ReturnType<typeof installGrok>) => {
  const bin = NodePath.join(root, "omarchy-bin");
  const database = NodePath.join(root, "pacman");
  const opened = NodePath.join(root, "opened");
  const local = NodePath.join(database, "local");
  NodeFS.mkdirSync(bin, { recursive: true });
  NodeFS.mkdirSync(local, { recursive: true });
  const write = (name: string, script: string) =>
    NodeFS.writeFileSync(NodePath.join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  write(
    "pacman",
    `case "$*" in
  "-Qqo ${grok.home}"/*) echo grok-cli ;;
  "-Q grok-cli") echo "grok-cli $("${grok.program}" --version | cut -d' ' -f2)-1" ;;
  *) exit 1 ;;
esac`,
  );
  write("pacman-conf", `echo "${database}/"`);
  write("checkupdates", `echo "grok-cli ${grok.behind}-1 -> 1:${grok.newest}-2"`);
  write(
    "omarchy-update",
    `GROK_HOME="${grok.home}" "${grok.program}" update
mkdir "${local}/grok-cli-${grok.newest}-2"`,
  );
  write(
    "omarchy-launch-floating-terminal-with-presentation",
    `echo "$*" >> "${opened}"; exec "$@"`,
  );
  return {
    root,
    bin,
    opened: () => (NodeFS.existsSync(opened) ? NodeFS.readFileSync(opened, "utf8").trim() : ""),
  };
};
