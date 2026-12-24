import { execFile } from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { format, releases, versionOf } from "../../../scripts/release-tags.ts";

const GIT_DIR = NodePath.join(import.meta.dirname, "../../../.git");
const RELEASE = NodePath.join(import.meta.dirname, "../../../release.json");

const labelOf = (output: string) => {
  const [commit = "", refs = ""] = output.trim().split("\0");
  if (commit === "") return "unknown";
  const tags = refs
    .split(", ")
    .filter((ref) => ref.startsWith("tag: "))
    .map((ref) => ({ tag: ref.slice("tag: ".length), commit }));
  const release = versionOf(releases(tags), commit);
  return release ? format(release.version) : `dev+${commit.slice(0, 8)}`;
};

const versionFromGit = () =>
  new Promise<string>((resolve) =>
    execFile(
      "git",
      [
        `--git-dir=${GIT_DIR}`,
        "log",
        "-1",
        "--no-color",
        "--no-show-signature",
        "--decorate=short",
        "--decorate-refs=refs/tags/",
        "--format=%H%x00%D",
        "HEAD",
      ],
      { encoding: "utf8" },
      (error, stdout) => resolve(error ? "unknown" : labelOf(stdout)),
    ),
  );

/**
 * What a download was built as. In a checkout, its commit's newest release tag,
 * `dev+<short commit>` for an untagged commit, or `unknown` without Git.
 */
export const VERSION = NodeFS.existsSync(RELEASE)
  ? (JSON.parse(NodeFS.readFileSync(RELEASE, "utf8")) as { readonly version: string }).version
  : await versionFromGit();
