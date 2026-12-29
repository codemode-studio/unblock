// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/vcs/utf16ReviewDiff.ts
// at commit b8dbec2cb908aaee156880c5237606370132cce8.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import type { ReviewDiffFileStat } from "@unblock/orchestration-contracts/review";
import { filePreviewEncoding } from "@unblock/orchestration-shared/filePreview";
import { quoteGitPatchPath } from "@unblock/orchestration-shared/gitPatchPath";
import { FILE_HEADERS_ONLY, formatPatch, structuredPatch } from "diff";

export function decodeUtf16(bytes: Uint8Array) {
  const encoding = filePreviewEncoding(bytes);
  if (encoding !== "utf-16le" && encoding !== "utf-16be") return null;
  try {
    const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    return text.includes("\0") ? null : text;
  } catch {
    return null;
  }
}

// structuredPatch forwards the comparator to diffLines. Its ignoreWhitespace option
// only trims line ends, while Git's -w also ignores spaces and tabs inside a line.
function equalIgnoringGitWhitespace(left: string, right: string) {
  return left === right || left.replace(/[ \t\r\n]/g, "") === right.replace(/[ \t\r\n]/g, "");
}

export function utf16ReviewDiff(
  file: ReviewDiffFileStat,
  before: string,
  after: string,
  options: { ignoreWhitespace?: boolean; includePatch?: boolean },
) {
  const patchOptions = {
    context: 3,
    timeout: 20,
    comparator: options.ignoreWhitespace ? equalIgnoringGitWhitespace : undefined,
  };
  const patch = structuredPatch(
    file.changeType === "new"
      ? "/dev/null"
      : quoteGitPatchPath(`a/${file.previousPath ?? file.path}`),
    file.changeType === "deleted" ? "/dev/null" : quoteGitPatchPath(`b/${file.path}`),
    before,
    after,
    undefined,
    undefined,
    patchOptions,
  );
  if (!patch) return null;
  let additions = 0;
  let deletions = 0;
  for (const hunk of patch.hunks) {
    for (const line of hunk.lines) {
      if (line.startsWith("+")) additions++;
      if (line.startsWith("-")) deletions++;
    }
  }
  return {
    additions,
    deletions,
    patch: options.includePatch ? formatPatch(patch, FILE_HEADERS_ONLY) : undefined,
  };
}
