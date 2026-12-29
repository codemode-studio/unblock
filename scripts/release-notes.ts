// How a release's notes read in the app follows T3 Code (https://github.com/pingdotgg/t3code),
// apps/desktop/src/updates/releaseNotes.ts at commit b8dbec2cb.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration-shared/LICENSE-T3CODE.

const ITEMS_MOST = 8;
const ITEM_MOST = 220;

export interface ReleaseNote {
  readonly version: string;
  readonly releasedAt?: string;
  readonly url?: string;
  /** What the release has in all, such as "76 changes from 24 contributors". */
  readonly stats?: string;
  readonly items: ReadonlyArray<{ readonly label?: string; readonly text: string }>;
  readonly footer?: string;
}

const plain = (text: string) =>
  text
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();

const short = (text: string) =>
  text.length <= ITEM_MOST
    ? text
    : `${text
        .slice(0, ITEM_MOST - 1)
        .replace(/\p{Surrogate}$/u, "")
        .trimEnd()}…`;

/** Reads a release's Markdown up to the full changelog folded under it. */
export const readNotes = (body: string): Pick<ReleaseNote, "stats" | "items" | "footer"> => {
  const items: Array<ReleaseNote["items"][number]> = [];
  let stats: string | undefined;
  let footer: string | undefined;
  for (const line of (body.split(/<details>/i)[0] ?? "").split("\n").map((each) => each.trim())) {
    const bullet = /^[-*]\s+(.+)$/.exec(line)?.[1];
    if (bullet !== undefined) {
      const [, label, text = ""] = /^\*\*([^*]+?)\.?\*\*\s+(.+)$/.exec(bullet) ?? [];
      if (items.length < ITEMS_MOST) {
        items.push(label ? { label, text: short(plain(text)) } : { text: short(plain(bullet)) });
      }
      continue;
    }
    stats ??= /^\*\*v\S+\*\* · (.+)$/.exec(line)?.[1];
    footer ??= /^### (Plus \d+ more .+)$/.exec(line)?.[1] ?? /^\*\*(\d+ .+)\*\*$/.exec(line)?.[1];
  }
  return { ...(stats && { stats }), items, ...(footer && { footer }) };
};
