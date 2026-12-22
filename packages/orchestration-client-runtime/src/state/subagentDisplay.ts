// Stand-in for T3 Code's packages/client-runtime/src/state/subagentDisplay.ts at commit 2623dbd0db00159e7a35cfc05083456140dd3a5b.
// Only the title rule; the rest names models through provider clients this build does not have.

export function formatSubagentDisplayTitle(title: string): string {
  const displayTitle = title.replace(/^Subagent:\s*/i, "");
  const path = /^\/root\/(?:[^/]+\/)*([^/]+)\/?$/u.exec(displayTitle);
  if (path === null) return displayTitle;

  const name = path[1]!.replace(/[_\s]+/gu, " ").trim();
  return name.replace(/(^|\s)\S/gu, (letter) => letter.toUpperCase()) || displayTitle;
}
