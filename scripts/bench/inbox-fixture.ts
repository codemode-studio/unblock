import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import { makeFakeGitHub } from "../../apps/cli/test/fake-github.ts";
import { signInGh } from "../../apps/cli/test/gh-accounts.ts";
import { indexes, inSequence } from "./scenarios.ts";

const ACCOUNTS = [
  { login: "donnes-personal", token: "gho_benchPersonalFixtureOnly", active: true },
  { login: "donnes-saved", token: "gho_benchSavedFixtureOnly" },
];
const REPOSITORIES = [
  { owner: "donnes-personal", name: "monodrive" },
  { owner: "donnes-personal", name: "unblock" },
  { owner: "donnes-saved", name: "vorea" },
  { owner: "donnes-saved", name: "fsearch" },
];
const EACH = 60;

const patchOf = (lines: number) =>
  [
    `@@ -1,${lines} +1,${lines} @@`,
    ...indexes(lines).flatMap((n) =>
      n % 6 === 0
        ? [
            `-export const step${n} = ${n};`,
            `+export const step${n} = (input: number) => input + ${n};`,
          ]
        : [` export const step${n} = ${n};`],
    ),
  ].join("\n");

/** Fills the inbox of the kernel on `home` from two accounts and four repositories of a fake GitHub. */
export const fillInbox = async (
  folder: string,
  home: string,
  env: NodeJS.ProcessEnv,
  invoke: (command: string, input?: object) => Promise<unknown>,
) => {
  const github = await makeFakeGitHub();
  signInGh(home, ACCOUNTS);
  for (const { login, token } of ACCOUNTS) github.account(login, token);
  await invoke("settings.set", { id: "inbox.pollInterval", value: 0 });
  await invoke("settings.set", { id: "git.fetchInterval", value: 0 });
  await invoke("settings.set", { id: "github.apiUrl", value: github.url });
  await invoke("settings.set", {
    id: "source-control.projectAccounts",
    value: Object.fromEntries(
      REPOSITORIES.map(({ owner, name }) => [`github.com/${owner}/${name}`, owner]),
    ),
  });
  await inSequence(REPOSITORIES, async ({ owner, name }, at) => {
    const repository = github.repository(owner, name);
    for (const n of indexes(EACH)) {
      const updatedAt = new Date(Date.UTC(2026, 11, 20) - (n * 4 + at) * 3_600_000).toISOString();
      github.issue(repository, {
        title: `Issue ${n}: ${name} keeps a stale entry after a rename`,
        body: "Steps, what happened and what I expected.\n\n- Rename a folder\n- Search for it",
        author: owner,
        labels: [n % 2 === 0 ? "bug" : "feature"],
        updatedAt,
      });
      github.pull(repository, {
        title: `Change ${n}: batch the ${name} uploads by size`,
        body: "Groups small files so a slow link sends fewer requests.",
        head: `change-${n}`,
        headSha: `${at}${n}`.padEnd(40, "a"),
        author: owner,
        labels: ["sync"],
        updatedAt,
        checks: [
          { name: "test", status: "COMPLETED", conclusion: "SUCCESS", job: at * 1_000 + n + 1 },
        ],
        files: indexes(12).map((file) => ({
          filename: `src/step-${file}.ts`,
          status: "modified",
          patch: patchOf(60),
        })),
      });
    }
    const work = path.join(folder, "inbox", name);
    fs.mkdirSync(work, { recursive: true });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: work, env });
    git("init", "-q");
    git("remote", "add", "origin", `https://github.com/${owner}/${name}.git`);
    await invoke("projects.add", { folder: work, title: name });
  });
  await invoke("inbox.refresh");
  const listed = (await invoke("inbox.list", { limit: 1 })) as {
    counts: { active: number };
    sources: ReadonlyArray<{ error: string | null }>;
  };
  const failed = listed.sources.find((source) => source.error !== null);
  if (failed) throw new Error(`The inbox fixture was not read: ${failed.error}`);
  return { github, items: listed.counts.active };
};
