import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { afterAll } from "vite-plus/test";

const SCRATCH = NodeURL.fileURLToPath(new URL("../../../.scratch/tmp/", import.meta.url));

NodeFS.mkdirSync(SCRATCH, { recursive: true });
const folder = NodeFS.mkdtempSync(NodePath.join(SCRATCH, "fake-claude-"));
const broken = NodePath.join(folder, "broken");
NodeFS.writeFileSync(
  NodePath.join(folder, "claude"),
  `#!/bin/sh
if [ -f "${broken}" ]; then echo "claude is broken" >&2; exit 1; fi
case "$1" in
  --version) echo "2.1.337 (Claude Code)" ;;
  auth) echo '{"loggedIn": true}' ;;
esac
`,
  { mode: 0o755 },
);

process.env.PATH = `${folder}${NodePath.delimiter}${process.env.PATH ?? ""}`;
process.env.CLAUDE_CONFIG_DIR = NodePath.join(folder, "home");

afterAll(() => NodeFS.rmSync(folder, { recursive: true, force: true }));

export const breakClaude = (isBroken: boolean) =>
  isBroken ? NodeFS.writeFileSync(broken, "") : NodeFS.rmSync(broken, { force: true });
