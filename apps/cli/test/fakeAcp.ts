import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { afterAll } from "vite-plus/test";

const SCRATCH = NodeURL.fileURLToPath(new URL("../../../.scratch/tmp/", import.meta.url));

NodeFS.mkdirSync(SCRATCH, { recursive: true });
const folder = NodeFS.mkdtempSync(NodePath.join(SCRATCH, "fake-acp-"));

process.env.FAKE_ACP_STATE = folder;

afterAll(() => NodeFS.rmSync(folder, { recursive: true, force: true }));

const flag = (name: string, on: boolean) =>
  on
    ? NodeFS.writeFileSync(NodePath.join(folder, name), "")
    : NodeFS.rmSync(NodePath.join(folder, name), { force: true });

export const breakAcp = (isBroken: boolean) => flag("broken", isBroken);

export const signOutAcp = (signedOut: boolean) => flag("signed-out", signedOut);

/** The lines the fake agents logged: each start with its program and arguments, prompts and answers. */
export const acpCalls = () => {
  const file = NodePath.join(folder, "calls.log");
  return NodeFS.existsSync(file)
    ? NodeFS.readFileSync(file, "utf8").split("\n").filter(Boolean)
    : [];
};
