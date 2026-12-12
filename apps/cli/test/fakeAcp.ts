import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const folder = () => process.env.FAKE_ACP_STATE ?? "";

const flag = (name: string, on: boolean) => {
  NodeFS.mkdirSync(folder(), { recursive: true });
  if (on) NodeFS.writeFileSync(NodePath.join(folder(), name), "");
  else NodeFS.rmSync(NodePath.join(folder(), name), { force: true });
};

export const breakAcp = (isBroken: boolean) => flag("broken", isBroken);

export const signOutAcp = (signedOut: boolean) => flag("signed-out", signedOut);

/** The lines the fake agents logged: each start with its program and arguments, prompts and answers. */
export const acpCalls = () => {
  const file = NodePath.join(folder(), "calls.log");
  return NodeFS.existsSync(file)
    ? NodeFS.readFileSync(file, "utf8").split("\n").filter(Boolean)
    : [];
};
