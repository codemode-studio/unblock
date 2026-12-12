import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { afterAll, afterEach, expect } from "vite-plus/test";

const SCRATCH = NodeURL.fileURLToPath(new URL("../../../.scratch/tmp/", import.meta.url));
const PROGRAM = NodeURL.fileURLToPath(new URL("./fixtures/fake-gh", import.meta.url));

NodeFS.mkdirSync(SCRATCH, { recursive: true });
const log = NodeFS.mkdtempSync(NodePath.join(SCRATCH, "fake-gh-"));
const forbidden = NodePath.join(log, "forbidden.log");

process.env.PATH = `${PROGRAM}${NodePath.delimiter}${process.env.PATH ?? ""}`;
process.env.FAKE_GH_LOG = log;

const nothingForbidden = () => {
  const refused = NodeFS.existsSync(forbidden) ? NodeFS.readFileSync(forbidden, "utf8") : "";
  NodeFS.rmSync(forbidden, { force: true });
  expect(refused, "something ran gh with a call other than reading accounts or a token").toBe("");
};

afterEach(nothingForbidden);

afterAll(() => {
  try {
    nothingForbidden();
  } finally {
    NodeFS.rmSync(log, { recursive: true, force: true });
  }
});

export interface FakeAccount {
  readonly login: string;
  readonly token: string;
  readonly active?: boolean;
}

const stateOf = (home: string) => NodePath.join(home, "fake-gh");

/**
 * Signs the fake `gh` of the kernel on `home` in to `accounts` on `host`, as
 * `gh auth status --json hosts` reports them, each with the token
 * `gh auth token --hostname <host> --user <login>` hands over.
 */
export const signInGh = (
  home: string,
  accounts: ReadonlyArray<FakeAccount>,
  host = "github.com",
) => {
  const state = stateOf(home);
  NodeFS.mkdirSync(NodePath.join(state, "tokens", host), { recursive: true });
  for (const account of accounts) {
    NodeFS.writeFileSync(NodePath.join(state, "tokens", host, account.login), `${account.token}\n`);
  }
  NodeFS.writeFileSync(
    NodePath.join(state, "status.json"),
    JSON.stringify({
      hosts: {
        [host]: accounts.map((account) => ({
          state: "success",
          active: account.active === true,
          host,
          login: account.login,
          tokenSource: "keyring",
          scopes: "repo, read:org",
          gitProtocol: "https",
        })),
      },
    }),
  );
};

/** Every call the fake `gh` of `home` answered or refused, one line of arguments each. */
export const ghCalls = (home: string) => {
  const file = NodePath.join(stateOf(home), "calls.log");
  return NodeFS.existsSync(file)
    ? NodeFS.readFileSync(file, "utf8").split("\n").filter(Boolean)
    : [];
};
