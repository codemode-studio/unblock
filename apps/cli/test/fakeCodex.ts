import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { afterAll } from "vite-plus/test";

const SCRATCH = NodeURL.fileURLToPath(new URL("../../../.scratch/tmp/", import.meta.url));
const PROGRAM = NodeURL.fileURLToPath(new URL("./fixtures/fake-codex", import.meta.url));

NodeFS.mkdirSync(SCRATCH, { recursive: true });
const folder = NodeFS.mkdtempSync(NodePath.join(SCRATCH, "fake-codex-"));

process.env.PATH = `${PROGRAM}${NodePath.delimiter}${process.env.PATH ?? ""}`;
process.env.FAKE_CODEX_STATE = folder;
process.env.CODEX_HOME = NodePath.join(folder, "home");

afterAll(() => NodeFS.rmSync(folder, { recursive: true, force: true }));

const flag = (name: string, on: boolean) =>
  on
    ? NodeFS.writeFileSync(NodePath.join(folder, name), "")
    : NodeFS.rmSync(NodePath.join(folder, name), { force: true });

export const breakCodex = (isBroken: boolean) => flag("broken", isBroken);

export const signOutCodex = (signedOut: boolean) => flag("signed-out", signedOut);
