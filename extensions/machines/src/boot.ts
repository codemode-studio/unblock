import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const NAME = "studio.codemode.unblock";
const ANSWERS_WITHIN = 10_000;

/** The computer as starting with it needs it, so a test can stand in for one. */
export interface Computer {
  readonly platform: NodeJS.Platform;
  readonly person: string;
  readonly home: string;
  /** Whether the system runs services of the person's own. */
  readonly runsServices: () => boolean;
  readonly run: (
    command: string,
    ...args: ReadonlyArray<string>
  ) => Promise<{ readonly ok: boolean; readonly said: string }>;
}

/** This computer, unless `HOME` names another folder than the person's own. */
export const thisComputer = (): Computer | undefined => {
  const { username, homedir } = NodeOS.userInfo();
  if (NodePath.resolve(NodeOS.homedir()) !== NodePath.resolve(homedir)) return undefined;
  return {
    platform: process.platform,
    person: username,
    home: homedir,
    runsServices: () =>
      process.platform === "darwin" ||
      (NodeFS.existsSync("/run/systemd/system") &&
        NodeFS.existsSync(NodePath.join(process.env.XDG_RUNTIME_DIR ?? "", "systemd/private"))),
    run: (command, ...args) =>
      new Promise((resolve) =>
        NodeChildProcess.execFile(
          command,
          args,
          { timeout: ANSWERS_WITHIN },
          (error, stdout, stderr) =>
            resolve({
              ok: error === null,
              said: (stdout || stderr || error?.message || "").trim(),
            }),
        ),
      ),
  };
};

const spaceFolder = ({ home }: Computer, space: string) =>
  NodePath.join(home, ".un", "spaces", space);

/** The space an extension keeps its data for in `folder`, when that is in the person's `~/.un`. */
export const spaceOf = (computer: Computer, folder: string) => {
  const space = NodePath.basename(NodePath.resolve(folder, "../.."));
  const own = NodePath.join(spaceFolder(computer, space), "data", NodePath.basename(folder));
  return NodePath.resolve(folder) === own ? space : undefined;
};

const realpath = (file: string) => {
  try {
    return NodeFS.realpathSync(file);
  } catch {
    return undefined;
  }
};

/** The command that runs the `un` of the copy in `tree`, and of the one an update puts in its place. */
export const launcherOf = (
  tree: string,
  checkout: string | undefined,
): ReadonlyArray<string> | undefined => {
  const here = realpath(tree);
  if (here === undefined) return undefined;
  const app = /^(.*\.app)\/Contents\/Resources\/app$/.exec(here)?.[1];
  const around = NodePath.resolve(here, "../..");
  const current = NodePath.join(around, "current");
  const candidates = app
    ? [[NodePath.join(app, "Contents/MacOS/un")]]
    : NodeFS.existsSync(NodePath.join(here, "packaged-as"))
      ? [[NodePath.join(here, "bin/un")]]
      : realpath(current) === here
        ? [[NodePath.join(current, "bin/un")], ["/bin/sh", NodePath.join(around, "provision.sh")]]
        : checkout && realpath(checkout) === here
          ? [[NodePath.join(checkout, ".scratch/target/app/release/un")]]
          : [];
  return candidates.find((command) => command.every((part) => NodeFS.existsSync(part)));
};

interface Start {
  readonly space: string;
  readonly launcher: ReadonlyArray<string>;
}

const argumentsOf = ({ space, launcher }: Start) => [
  ...launcher,
  "serve",
  "--ensure",
  "--space",
  space,
];

const specifiers = (text: string) => text.replaceAll("%", "%%");
const quoted = (text: string) => `"${specifiers(text).replaceAll(/["\\]/g, "\\$&")}"`;

const unitOf = (computer: Computer, start: Start) => `[Unit]
Description=Unblock
ConditionPathExists=${specifiers(start.launcher.at(-1) ?? "")}
ConditionPathIsDirectory=${specifiers(spaceFolder(computer, start.space))}

[Service]
Type=oneshot
RemainAfterExit=yes
KillMode=process
TasksMax=infinity
OOMPolicy=continue
ExecStart=${argumentsOf(start).map(quoted).join(" ")}

[Install]
WantedBy=default.target
`;

const xml = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const plistOf = (start: Start) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${NAME}-${start.space}</string>
  <key>AssociatedBundleIdentifiers</key>
  <string>${NAME}</string>
  <key>ProgramArguments</key>
  <array>
${argumentsOf(start)
  .map((part) => `    <string>${xml(part)}</string>`)
  .join("\n")}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>AbandonProcessGroup</key>
  <true/>
  <key>ProcessType</key>
  <string>Interactive</string>
</dict>
</plist>
`;

const read = (file: string) => {
  try {
    return NodeFS.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
};

/** What starts each space, in the folder the system reads it from. */
const entriesOf = ({ platform, home }: Computer) => {
  const mac = platform === "darwin";
  const folder = NodePath.join(home, mac ? "Library/LaunchAgents" : ".config/systemd/user");
  const ending = mac ? ".plist" : ".service";
  const wants = NodePath.join(folder, "default.target.wants");
  const nameOf = (space: string) => `${NAME}-${space}${ending}`;
  return {
    folder,
    wants,
    nameOf,
    fileOf: (space: string) => NodePath.join(folder, nameOf(space)),
    linkOf: (space: string) => NodePath.join(wants, nameOf(space)),
    spaces: () =>
      (NodeFS.existsSync(folder) ? NodeFS.readdirSync(folder) : []).flatMap((name) =>
        name.startsWith(`${NAME}-`) && name.endsWith(ending)
          ? [name.slice(NAME.length + 1, -ending.length)]
          : [],
      ),
  };
};

/** Says that Unblock turned on running the person's services while nobody is signed in. */
const lingeringMark = ({ home }: Computer) => NodePath.join(home, ".un", "lingering");

const lingers = async ({ person, run }: Computer) =>
  (await run("loginctl", "show-user", person, "--property=Linger", "--value")).said === "yes";

const linger = async (computer: Computer) => {
  if (await lingers(computer)) return;
  const { person, run } = computer;
  NodeFS.writeFileSync(lingeringMark(computer), "");
  if ((await run("loginctl", "--no-ask-password", "enable-linger", person)).ok) return;
  NodeFS.rmSync(lingeringMark(computer), { force: true });
  throw new Error(
    `This computer lets nothing of yours run before you sign in. Run "sudo loginctl enable-linger ${person}" on it, then turn this on again.`,
  );
};

/** Turning it off while nobody is signed in would end the kernel, so then it waits for a later call. */
const unlinger = async (computer: Computer, kernelRuns: boolean) => {
  const { person, run } = computer;
  const mark = lingeringMark(computer);
  if (!NodeFS.existsSync(mark)) return;
  const state = await run("loginctl", "show-user", person, "--property=State", "--value");
  if (kernelRuns && state.said === "lingering") return;
  if ((await run("loginctl", "--no-ask-password", "disable-linger", person)).ok) {
    NodeFS.rmSync(mark, { force: true });
  }
};

const removeEmpty = (...folders: ReadonlyArray<string>) => {
  for (const folder of folders) {
    if (NodeFS.existsSync(folder) && NodeFS.readdirSync(folder).length === 0) {
      NodeFS.rmdirSync(folder);
    }
  }
};

const remove = async (computer: Computer, spaces: ReadonlyArray<string>, kernelRuns: boolean) => {
  const entries = entriesOf(computer);
  const mac = computer.platform === "darwin";
  if (!mac && spaces.length > 0) {
    await computer.run("systemctl", "--user", "stop", ...spaces.map(entries.nameOf));
  }
  for (const space of spaces) {
    NodeFS.rmSync(entries.linkOf(space), { force: true });
    NodeFS.rmSync(entries.fileOf(space), { force: true });
  }
  if (mac) return;
  if (spaces.length > 0) {
    removeEmpty(entries.wants, entries.folder, NodePath.dirname(entries.folder));
    await computer.run("systemctl", "--user", "daemon-reload");
  }
  if (entries.spaces().length === 0) await unlinger(computer, kernelRuns);
};

/** Starts the space with the computer from now on. Changes nothing when it can't, and says why. */
export const turnOn = async (computer: Computer, start: Start) => {
  const { space } = start;
  const entries = entriesOf(computer);
  const mac = computer.platform === "darwin";
  const text = mac ? plistOf(start) : unitOf(computer, start);
  if (read(entries.fileOf(space)) === text && (mac || read(entries.linkOf(space)) === text)) return;
  try {
    if (!mac) await linger(computer);
    NodeFS.mkdirSync(mac ? entries.folder : entries.wants, { recursive: true });
    NodeFS.writeFileSync(entries.fileOf(space), text);
    if (mac) return;
    NodeFS.rmSync(entries.linkOf(space), { force: true });
    NodeFS.symlinkSync(NodePath.join("..", entries.nameOf(space)), entries.linkOf(space));
    await computer.run("systemctl", "--user", "daemon-reload");
    const { said } = await computer.run("systemctl", "--user", "is-enabled", entries.nameOf(space));
    if (said !== "enabled")
      throw new Error(`Systemd didn't take ${entries.fileOf(space)}: ${said}`);
  } catch (error) {
    await remove(computer, [space], true);
    throw error;
  }
};

/** Takes back what `turnOn` did for the space, and for spaces that are gone, while a kernel runs. */
export const turnOff = (computer: Computer, space: string) =>
  remove(
    computer,
    entriesOf(computer)
      .spaces()
      .filter((each) => each === space || !NodeFS.existsSync(spaceFolder(computer, each))),
    true,
  );

/** Takes back what `turnOn` did for every space, once no kernel runs. */
export const turnOffAll = (computer: Computer) =>
  remove(computer, entriesOf(computer).spaces(), false);

if (import.meta.main) {
  const computer = thisComputer();
  if (computer !== undefined) await turnOffAll(computer);
}
