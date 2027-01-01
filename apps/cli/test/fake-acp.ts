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

/** OpenCode 1 sends its model every tool it is listed; OpenCode 2 searches them. */
export const ageOpenCode = (isOld: boolean) => flag("old-opencode", isOld);

/** Holds every message a fake agent reads from the first one calling `method` until let go. */
export const holdAcp = (method: string, held: boolean) =>
  flag(`hold-${method.replace("/", "-")}`, held);

const timesLogged = (line: string) => acpCalls().filter((each) => each === line).length;

/** Resolves once a fake agent logs `line` again, as the state folder reports changes. */
export const acpLogs = (line: string) =>
  new Promise<void>((resolve) => {
    NodeFS.mkdirSync(folder(), { recursive: true });
    const before = timesLogged(line);
    const done = () => timesLogged(line) > before;
    const watcher = NodeFS.watch(folder(), () => {
      if (done()) {
        watcher.close();
        resolve();
      }
    });
    if (done()) {
      watcher.close();
      resolve();
    }
  });

/** The lines the fake agents logged: each start with its program and arguments, prompts and answers. */
export const acpCalls = () => {
  const file = NodePath.join(folder(), "calls.log");
  return NodeFS.existsSync(file)
    ? NodeFS.readFileSync(file, "utf8").split("\n").filter(Boolean)
    : [];
};

/** Everything Unblock added to the first prompt of the last fake agent session. */
export const acpInstructions = () => {
  const file = NodePath.join(folder(), "instructions.txt");
  return NodeFS.existsSync(file) ? NodeFS.readFileSync(file, "utf8") : "";
};
