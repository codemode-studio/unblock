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
    summary: "Read each new pull request, summarize it and flag what needs your eyes.",
    symbol: "github",
    trigger: { kind: "github.pullRequestOpened" },
    prompt:
      "Review the pull request named in the trigger data. Read its diff and the code around it, without running code from a fork. Report the problems that matter, most serious first, with the file and line of each, and finish with what needs my attention. Don’t post anything on the pull request.",
  },
  {
    id: "fix-failing-ci",
    category: "CI and releases",
    title: "Fix failing CI",
    summary: "When a check fails on your PR, find the cause and push a fix to the same branch.",
    symbol: "failed",
    color: "status-danger",
    trigger: { kind: "github.checkFailed", where: "mine" },
    prompt:
      "A check failed on my pull request named in the trigger data. Read the failing check’s log and find the cause. If the change caused it, fix it on the pull request’s branch, run the same check here and push the fix to that branch. If the check is flaky or the cause is elsewhere, change nothing and tell me what you found.",
  },
  {
    id: "triage-issues",
    category: "Issues and triage",
    title: "Triage new issues",
    summary: "Size each new issue, find duplicates and list what the reporter left out.",
    symbol: "github",
    trigger: { kind: "github.issueOpened" },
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
    id: "rebase-stacks",
    category: "Maintenance",
    title: "Rebase stacked PRs",
    summary: "When main moves, rebase every PR in your stacks and fix the conflicts.",
    symbol: "branch",
    trigger: { kind: "github.pushed", branch: "main" },
    prompt:
      "The branch in the trigger data moved. Find my open pull requests in this repository that are stacked on one another and rebase each stack onto it from the bottom up, keeping only each branch’s own commits. Fix the conflicts, run the checks and push each branch with --force-with-lease. If you can’t tell how a conflict should end, leave that stack as it was and tell me why.",
  },
  {
    id: "clean-merged-worktrees",
    category: "Maintenance",
    title: "Clean merged worktrees",
    summary: "Remove the worktrees and branches you made whose PRs merged, and list the rest.",
    symbol: "delete",
    workspace: "folder",
    trigger: { kind: "schedule", timeOfDay: "18:00" },
    prompt:
      "Find this repository’s local branches whose pull request merged and whose tip is the commit that merged. Remove the worktree of each with git worktree remove, then delete the branch. Never force a removal, and keep the default branch, the one checked out here and any worktree with changes. Leave the worktrees that threads.worktrees lists: name those whose pull request merged so I can remove them. Finish with what you removed.",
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
