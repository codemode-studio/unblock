import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { afterAll, afterEach, expect } from "vite-plus/test";

import { SCRATCH } from "./git-isolation.ts";

const folder = NodePath.join(SCRATCH, "tmp", `fake-acp-${NodeCrypto.randomUUID()}`);
process.env.FAKE_ACP_STATE = folder;

const nothingUnknown = () => {
  const file = NodePath.join(folder, "unknown.log");
  const started = NodeFS.existsSync(file) ? NodeFS.readFileSync(file, "utf8") : "";
  NodeFS.rmSync(file, { force: true });
  expect(started, "a kernel started an agent program the fake ACP agent does not stand for").toBe(
    "",
  );
};

afterEach(nothingUnknown);

afterAll(() => {
  try {
    nothingUnknown();
  } finally {
    NodeFS.rmSync(folder, { recursive: true, force: true });
  }
});
