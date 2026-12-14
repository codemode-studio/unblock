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
  expect(
    refused,
    "something ran gh with a call other than reading accounts, the active login or a token",
  ).toBe("");
};

afterEach(nothingForbidden);

afterAll(() => {
  try {
    nothingForbidden();
  } finally {
    NodeFS.rmSync(log, { recursive: true, force: true });
  }
});

export { type FakeAccount, ghCalls, signInGh } from "./gh-accounts.ts";
