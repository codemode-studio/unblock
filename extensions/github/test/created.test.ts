import { describe, expect, it } from "vite-plus/test";

import { created } from "../src/created.ts";

const PULL = "https://github.com/donnes/monodrive/pull/12";
const ISSUE = "https://github.com/donnes/monodrive/issues/7";
const pull = { kind: "pull-request", url: PULL, existed: false };
const issue = { kind: "issue", url: ISSUE, existed: false };

const shell = (command: string, output: string) =>
  created({ type: "shell", command, output, startedAt: 0 });
const tool = (name: string, output: unknown, input: unknown = {}) =>
  created({ type: "tool", name, input, output, startedAt: 0 });

describe("what a shell command opened", () => {
  it.each([
    ["gh pr create --fill", `${PULL}\n`],
    [
      "cd app && git push -u origin HEAD && gh pr create --title 'Sync' --body ''",
      `pushed\n${PULL}`,
    ],
    [
      `gh pr create --title Sync --body "$(cat <<'EOF'\nRun gh issue create too\nEOF\n)" 2>&1 | tail -1`,
      PULL,
    ],
    ["gh pr create \\\n  --title Sync \\\n  --body-file body.md", PULL],
    [`/bin/zsh -lc 'git push && gh pr create --title "Sync folders"'`, PULL],
    ['URL="$(GH_PAGER= gh pr create --fill)"; echo "$URL"', PULL],
    [
      "gh api repos/donnes/monodrive/pulls -f title=Sync -f head=sync -f base=main --jq .html_url",
      PULL,
    ],
    [
      `gh api --method POST "repos/{owner}/{repo}/pulls" --input body.json`,
      JSON.stringify(
        { html_url: PULL, base: { repo: { html_url: "https://github.com/donnes/monodrive" } } },
        null,
        2,
      ),
    ],
  ])("reads the pull request of %j", (command, output) => {
    expect(shell(command, output)).toEqual([pull]);
  });

  it("reads each issue of a script that opens several, and both kinds from one command", () => {
    expect(
      shell("gh issue create -t A -b a\ngh issue new -t B -b b", `${ISSUE}\n${ISSUE}1`),
    ).toEqual([issue, { ...issue, url: `${ISSUE}1` }]);
    expect(shell("gh issue create -t A -b a && gh pr create --fill", `${ISSUE}\n${PULL}`)).toEqual([
      pull,
      issue,
    ]);
  });

  it("says a branch already had the pull request gh names when it refuses a second one", () => {
    expect(
      shell(
        "gh pr create --fill",
        `Exit code 1\na pull request for branch "sync" into branch "main" already exists:\n${PULL}\n`,
      ),
    ).toEqual([{ ...pull, existed: true }]);
  });

  it.each([
    ["gh pr view 12 --json url --jq .url", PULL],
    ["gh pr list --json url --jq '.[].url'", PULL],
    ["gh pr comment 12 --body Done", `${PULL}#issuecomment-1`],
    ["gh issue comment 7 --body Done", ISSUE],
    ["gh pr edit 12 --title Sync", PULL],
    ["gh pr create --dry-run --fill", PULL],
    ["gh pr create --fill --web", PULL],
    ["gh pr create --fill; gh pr list --json url --jq '.[].url'", PULL],
    ["gh pr create --fill; cat links.txt", `${PULL}\n${PULL}3`],
    ["gh pr create --fill", "pull request create failed: No commits between main and sync"],
    ["gh pr create --fill", `See ${PULL} for how to write one`],
    ["gh issue create -t A -b a", PULL],
    [`echo "gh pr create" && cat link.txt`, PULL],
    ["cat <<EOF\ngh pr create\nEOF\ncat link.txt", PULL],
    ["# gh pr create\ncat link.txt", PULL],
    ["gh api repos/donnes/monodrive/pulls/12 --jq .html_url", PULL],
    ["gh api repos/donnes/monodrive/pulls --jq '.[0].html_url'", PULL],
    ["gh api -X GET repos/donnes/monodrive/issues -f state=open --jq '.[0].html_url'", ISSUE],
    [
      "gh api repos/donnes/monodrive/issues/7/comments -f body=Done",
      JSON.stringify({ html_url: ISSUE }),
    ],
    ["curl -s https://example.com", PULL],
  ])("takes nothing from %j", (command, output) => {
    expect(shell(command, output)).toEqual([]);
  });
});

describe("what a tool opened", () => {
  const answer = JSON.stringify({ id: "1", url: PULL });
  it.each([
    ["mcp__github__create_pull_request", answer],
    ["github.create_pull_request", { content: [{ type: "text", text: answer }] }],
    ["create_pull_request (github MCP Server)", [{ type: "text", text: answer }]],
    [
      "github-create_pull_request",
      { url: "https://api.github.com/repos/donnes/monodrive/pulls/12", html_url: PULL },
    ],
  ])("reads the pull request %s answers with", (name, output) => {
    expect(tool(name, output)).toEqual([pull]);
  });

  it("reads an issue only from a call that creates one", () => {
    const output = JSON.stringify({ url: ISSUE });
    expect(tool("mcp__github__issue_write", output, { method: "create" })).toEqual([issue]);
    expect(tool("mcp__github__issue_write", output, { method: "update" })).toEqual([]);
    expect(tool("mcp__github__create_issue", output)).toEqual([issue]);
  });

  it.each([
    ["mcp__github__pull_request_read", answer],
    ["mcp__github__create_pull_request_review", answer],
    ["mcp__github__add_issue_comment", JSON.stringify({ url: ISSUE })],
    ["mcp__github__create_pull_request", `Could not create it. See ${PULL}`],
    ["mcp__linear__create_issue", JSON.stringify({ url: "https://linear.app/donnes/issue/UN-7" })],
  ])("takes nothing from %s", (name, output) => {
    expect(tool(name, output)).toEqual([]);
  });
});
