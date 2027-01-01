import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const FAKE_GROK = NodeURL.fileURLToPath(new URL("./fixtures/fake-acp/grok", import.meta.url));

/** What the installer does while its file is there: fail, or wait for it to go. */
type Trouble = "refuses" | "holds";

const fileOf = (version: string) => `grok-${version}-test`;

/**
 * A fake Grok laid out in `home` as its own installer does, one version `behind` the `newest`:
 * `grok update` swaps the link in `bin` for the new version's file. All else is the fake agent's.
 */
export const installGrok = (home: string, { behind = "1.0.106", newest = "1.1.0" } = {}) => {
  const downloads = NodePath.join(home, "downloads");
  const program = NodePath.join(home, "bin", "grok");
  const trouble = (kind: Trouble) => NodePath.join(home, kind);
  NodeFS.mkdirSync(downloads, { recursive: true });
  NodeFS.mkdirSync(NodePath.dirname(program), { recursive: true });
  for (const version of [behind, newest]) {
    NodeFS.writeFileSync(
      NodePath.join(downloads, fileOf(version)),
      `#!/bin/sh
case "$*" in
  --version) echo "grok ${version}" ;;
  "update --check --json") echo '{"latestVersion":"${newest}"}' ;;
  update)
    echo "Downloading Grok ${newest}..."
    while [ -e "${trouble("holds")}" ]; do sleep 0.1; done
    if [ -e "${trouble("refuses")}" ]; then echo "The disk is full" >&2; exit 1; fi
    ln -sfn "../downloads/${fileOf(newest)}" "$GROK_HOME/bin/grok" ;;
  *) exec "${FAKE_GROK}" "$@" ;;
esac
`,
      { mode: 0o755 },
    );
  }
  NodeFS.symlinkSync(`../downloads/${fileOf(behind)}`, program);
  return {
    home,
    program,
    behind,
    newest,
    version: () =>
      NodeChildProcess.execFileSync(program, ["--version"], { encoding: "utf8" })
        .trim()
        .replace("grok ", ""),
    set: (kind: Trouble, on: boolean) =>
      on ? NodeFS.writeFileSync(trouble(kind), "") : NodeFS.rmSync(trouble(kind), { force: true }),
  };
};
