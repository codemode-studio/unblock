import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { afterAll, afterEach, expect } from "vite-plus/test";

const SCRATCH = NodeURL.fileURLToPath(new URL("../../../.scratch/tmp/", import.meta.url));
const PROGRAM = NodeURL.fileURLToPath(new URL("./fixtures/fake-tailscale", import.meta.url));

NodeFS.mkdirSync(SCRATCH, { recursive: true });
const log = NodeFS.mkdtempSync(NodePath.join(SCRATCH, "fake-tailscale-"));
const forbidden = NodePath.join(log, "forbidden.log");

process.env.PATH = `${PROGRAM}${NodePath.delimiter}${process.env.PATH ?? ""}`;
process.env.FAKE_TAILSCALE_LOG = log;

const nothingForbidden = () => {
  const refused = NodeFS.existsSync(forbidden) ? NodeFS.readFileSync(forbidden, "utf8") : "";
  NodeFS.rmSync(forbidden, { force: true });
  expect(refused, "a kernel ran tailscale with arguments that may change its state").toBe("");
};

afterEach(nothingForbidden);

afterAll(() => {
  try {
    nothingForbidden();
  } finally {
    NodeFS.rmSync(log, { recursive: true, force: true });
  }
});

/**
 * The fake's tailnet for a kernel on `home`: `status.json`, `serve.json`,
 * `prefs.json` and `whois/<ip>.json`, and `fail-<subcommand>` holding an exit
 * code on its first line and stderr after it. The fake appends each call to
 * `calls.log` there, and each call that isn't one of its four read-only ones
 * to `forbidden.log`, which every test checks stays empty.
 */
export const tailnetOf = (home: string) => NodePath.join(home, "fake-tailscale");
