// Stand-in for T3 Code's packages/client-runtime/src/state/subagentDisplay.ts at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Only the title rule; the rest names models through provider clients this build does not have.

export function formatSubagentDisplayTitle(title: string): string {
  const displayTitle = title.replace(/^Subagent:\s*/i, "");
  const path = /^\/root\/(?:[^/]+\/)*([^/]+)\/?$/u.exec(displayTitle);
  if (path === null) return displayTitle;

  const name = path[1]!.replace(/[_\s]+/gu, " ").trim();
  return name.replace(/(^|\s)\S/gu, (letter) => letter.toUpperCase()) || displayTitle;
}
