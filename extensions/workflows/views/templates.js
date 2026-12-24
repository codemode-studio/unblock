const categories = ["Popular", "Releases", "Bugs", "Maintenance", "Code review"];

const templates = [
  {
    id: "ship-release",
    category: "Releases",
    title: "Ship a release",
    summary: "Write the notes, ask you, tag, wait for CI and publish.",
    symbol: "globe",
    steps: 6,
    prompt:
      "Ship a release. Check that the default branch is clean and up to date, have an agent write the release notes from the commits since the last tag, ask me to publish with the notes to read, tag and push, wait for CI on the tag, and publish the release with those notes.",
  },
  {
    id: "fix-bug",
    category: "Bugs",
    title: "Fix a reported bug",
    summary: "Reproduce it, fix it in a worktree and ask before merging.",
    symbol: "debug",
    steps: 4,
    trigger: { kind: "github.issueOpened" },
    prompt:
      "Fix a reported bug. Start when an issue is opened, and skip one that isn’t a bug report. Have an agent reproduce it, have it fix the bug in a new worktree and open a pull request, ask me to merge with what changed to read, and merge the pull request.",
  },
  {
    id: "update-dependencies",
    category: "Maintenance",
    title: "Update dependencies",
    summary: "Take the safe updates, run the checks and open a pull request.",
    symbol: "update",
    steps: 3,
    trigger: { kind: "schedule", timeOfDay: "08:00", weekdays: [1] },
    prompt:
      "Update dependencies. Start every Monday at 8:00. Have an agent take the minor and patch updates in a new worktree, run the project’s checks, and open a pull request that lists what was updated and the major updates left for me.",
  },
  {
    id: "land-stack",
    category: "Code review",
    title: "Land a stack",
    summary: "Merge each pull request in order, waiting for CI between them.",
    symbol: "merge",
    steps: 4,
    prompt:
      "Land a stack of pull requests. Find the stack’s pull requests and their order, ask me to land them with that list to read, then for each one wait until its checks pass and merge it, and finish by saying what merged. Stop at the first one that fails.",
  },
  {
    id: "second-opinion",
    category: "Code review",
    title: "Second opinion",
    summary: "Two agents review a change, and a third compares them.",
    symbol: "find",
    steps: 3,
    trigger: { kind: "github.reviewRequested" },
    prompt:
      "Give a second opinion on a pull request. Start when my review is requested. Have two agents on different models review the change without seeing each other, then have a third compare both reviews and say what matters most. Post nothing on the pull request.",
  },
];

module.exports = { categories, templates };
