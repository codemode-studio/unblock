const categories = [
  "Popular",
  "Code review",
  "Issues and triage",
  "CI and releases",
  "Maintenance",
  "Reports",
];

const templates = [
  {
    id: "review-pull-requests",
    category: "Code review",
    title: "Review new pull requests",
    summary: "Read each pull request that asks for your review and say what needs your eyes.",
    symbol: "pull-request",
    needs: "inbox",
    trigger: {
      kind: "inbox.item",
      itemKind: "pull_request",
      reason: "review_requested",
      state: "open",
    },
    prompt:
      "Review the pull request named in the trigger data. Read its diff and the code around it. Report the problems that matter, most serious first, with the file and line of each, and finish with what needs my attention. Don’t post anything on the pull request.",
  },
  {
    id: "triage-issues",
    category: "Issues and triage",
    title: "Triage new issues",
    summary: "Size each new issue, find duplicates and list what the reporter left out.",
    symbol: "issue",
    needs: "inbox",
    trigger: { kind: "inbox.item", itemKind: "issue", state: "open" },
    prompt:
      "Triage the issue named in the trigger data. Find the code it concerns, estimate its size, look for open issues that report the same thing, and list what is missing to reproduce it. Report back here and don’t post anything on the issue.",
  },
  {
    id: "nightly-e2e",
    category: "CI and releases",
    title: "Nightly e2e",
    summary: "Run the end-to-end suite every night and fix what broke before you wake up.",
    symbol: "test",
    trigger: { kind: "schedule", timeOfDay: "02:00" },
    prompt:
      "Run the end-to-end test suite. If anything fails, find the cause, fix it, run the suite again and tell me what broke and why.",
  },
  {
    id: "update-dependencies",
    category: "Maintenance",
    title: "Update dependencies",
    summary: "Take the safe updates every week, run the checks and leave the major ones for you.",
    symbol: "update",
    trigger: { kind: "schedule", timeOfDay: "08:00", weekdays: [1] },
    prompt:
      "Update the project’s dependencies to their latest minor and patch versions and run its checks. Undo any update that breaks them. Finish with a short changelog and the major updates left for me to decide.",
  },
  {
    id: "clean-merged-branches",
    category: "Maintenance",
    title: "Clean merged branches",
    summary: "Delete the local branches that are already merged into the default branch.",
    symbol: "delete",
    workspace: "folder",
    trigger: { kind: "schedule", timeOfDay: "18:00" },
    prompt:
      "Delete the local Git branches that are fully merged into the default branch. Keep the default branch, the one checked out here and any that a worktree uses. Never force a deletion. List what you deleted.",
  },
  {
    id: "weekly-changes",
    category: "Reports",
    title: "Weekly changes",
    summary:
      "Read the week’s commits and write what shipped, what is unfinished and what is risky.",
    symbol: "usage",
    trigger: { kind: "schedule", timeOfDay: "09:00", weekdays: [1] },
    prompt:
      "Read the commits of the last seven days on the default branch. Write a short report: what shipped, what looks unfinished and what is risky. Don’t change any files.",
  },
];

module.exports = { categories, templates };
