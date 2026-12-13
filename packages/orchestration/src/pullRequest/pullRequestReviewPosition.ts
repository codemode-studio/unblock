// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/pullRequest/pullRequestReviewPosition.ts
// at commit fc9d1b57cf517bac7375d82b9d6fffec1985aef0.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import type { PullRequestReviewPosition } from "@unblock/orchestration-contracts";

import { HUNK_HEADER, headerPath } from "./pullRequestReviewGuideNormalize.ts";

/** `new` numbers a line in the PR's head, `old` in its base. */
export type ReviewLineSide = "new" | "old";

export interface ReviewPatchPosition {
  readonly position: PullRequestReviewPosition;
  /** Base path when the file was renamed; omitted otherwise. */
  readonly oldPath?: string;
}

/** Where a line of `path` sits in a unified patch, or null when the patch does not show it. */
export function reviewPositionInPatch(
  patch: string,
  path: string,
  line: number,
  side: ReviewLineSide,
): ReviewPatchPosition | null {
  let oldPath: string | null = null;
  let renamedFrom: string | undefined;
  let inFile = false;
  let inHunks = false;
  let oldLine = 0;
  let newLine = 0;
  const located = (position: PullRequestReviewPosition): ReviewPatchPosition =>
    renamedFrom === undefined ? { position } : { position, oldPath: renamedFrom };
  for (const text of patch.split(/\r?\n/)) {
    if (text.startsWith("diff --git ")) {
      oldPath = null;
      renamedFrom = undefined;
      inFile = false;
      inHunks = false;
    } else if (!inHunks && text.startsWith("--- ")) {
      oldPath = headerPath(text, "a/");
    } else if (!inHunks && text.startsWith("+++ ")) {
      inFile = (headerPath(text, "b/") ?? oldPath) === path;
      renamedFrom = inFile && oldPath !== null && oldPath !== path ? oldPath : undefined;
    } else if (text.startsWith("@@")) {
      // Every file's hunks count, so another file's `+++ ` source line is never a header.
      const header = HUNK_HEADER.exec(text);
      if (header === null) continue;
      inHunks = true;
      oldLine = Number(header[1]);
      newLine = Number(header[3]);
    } else if (inFile && inHunks) {
      if (text.startsWith("+")) {
        if (side === "new" && newLine === line) return located({ kind: "added", newLine });
        newLine += 1;
      } else if (text.startsWith("-")) {
        if (side === "old" && oldLine === line) return located({ kind: "deleted", oldLine });
        oldLine += 1;
      } else if (text.startsWith(" ")) {
        if ((side === "new" ? newLine : oldLine) === line) {
          return located({
            kind: "context",
            oldLine,
            newLine,
            side: side === "new" ? "right" : "left",
          });
        }
        oldLine += 1;
        newLine += 1;
      }
    }
  }
  return null;
}
