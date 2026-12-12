import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { afterAll, afterEach, expect } from "vite-plus/test";

const SCRATCH = NodeURL.fileURLToPath(new URL("../../../.scratch/tmp/", import.meta.url));
const PRELOAD = NodeURL.fileURLToPath(
  new URL("./fixtures/loopback-only/fetch.ts", import.meta.url),
);

NodeFS.mkdirSync(SCRATCH, { recursive: true });
const folder = NodeFS.mkdtempSync(NodePath.join(SCRATCH, "loopback-only-"));
const log = NodePath.join(folder, "requests.log");

process.env.NODE_OPTIONS =
  `${process.env.NODE_OPTIONS ?? ""} --import=${NodeURL.pathToFileURL(PRELOAD).href}`.trim();
process.env.LOOPBACK_ONLY_LOG = log;

const onlyLoopback = () => {
  const reached = NodeFS.existsSync(log) ? NodeFS.readFileSync(log, "utf8") : "";
  NodeFS.rmSync(log, { force: true });
  expect(reached, "a kernel this test started fetched from a host other than loopback").toBe("");
};

afterEach(onlyLoopback);

afterAll(() => {
  try {
    onlyLoopback();
  } finally {
    NodeFS.rmSync(folder, { recursive: true, force: true });
  }
});
