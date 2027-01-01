import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

/** What an iPhone simulator sends first: serve-sim's envelope, then an `avcC` record. */
export const HEADER =
  "00000026010164 0033ffe1001627640033ac13143c04c0149e6a9a81010103c20108f801000428ee3cb0".replace(
    " ",
    "",
  );

/** Keeps its simulators in a file, and writes down each run. */
const SIMCTL = `#!${process.execPath}
const fs = require("node:fs");
const folder = process.env.DEVELOPER_DIR ?? require("node:path").resolve(__dirname, "../..");
const args = process.argv.slice(2);
const read = () => JSON.parse(fs.readFileSync(folder + "/devices.json", "utf8"));
const [verb, udid] = args;
if (fs.existsSync(folder + "/refuses")) {
  console.error(fs.readFileSync(folder + "/refuses", "utf8"));
  process.exit(69);
}
const turn = (state) => {
  const devices = read();
  for (const each of Object.values(devices).flat()) if (each.udid === udid) each.state = state;
  fs.writeFileSync(folder + "/devices.json", JSON.stringify(devices));
};
const note = (line) => fs.appendFileSync(folder + "/log", JSON.stringify(line) + "\\n");
if (verb === "list") process.stdout.write(JSON.stringify({ devices: read() }));
else if (verb === "pbcopy") note(["copied", fs.readFileSync(0, "utf8")]);
else {
  note([verb, ...args.slice(1)]);
  if (verb === "bootstatus") turn("Booted");
  if (verb === "shutdown") turn("Shutdown");
  if (verb === "io") fs.writeFileSync(args.at(-1), "a picture");
  if (verb === "launch" && args[2] !== "com.apple.Preferences") process.exit(4);
  if (verb === "spawn" && args[2] === "notifyutil") {
    process.stdout.write(args[4] + (fs.existsSync(folder + "/hub") ? " 1" : " 0"));
  }
  if (verb === "spawn" && args[2] === "defaults") fs.writeFileSync(folder + "/tells", "");
  const settings = JSON.parse(fs.readFileSync(folder + "/settings.json", "utf8"));
  const set = (where, name, value) => {
    settings[where][name] = value;
    fs.writeFileSync(folder + "/settings.json", JSON.stringify(settings));
  };
  const [name, value] = verb === "ui" ? args.slice(2) : args.slice(4);
  if (verb === "ui" && value === undefined) process.stdout.write(settings.outside[name] + "\\n");
  else if (verb === "ui") set("outside", name, value);
  if (args[2] === "ax-settings" && args[3] === "status") process.stdout.write(JSON.stringify(settings.inside));
  else if (args[2] === "ax-settings") set("inside", name, value);
  if (verb === "push") {
    note(["pushed", fs.readFileSync(0, "utf8")]);
    if (args[2] === "com.example.silent") {
      console.error("Repository could not save notification. Source is not authorized.");
      process.exit(211);
    }
  }
}
`;

const frame = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });
export const SETTINGS = [
  {
    type: "Application",
    AXLabel: "Settings",
    frame: frame(0, 0, 400, 800),
    children: [
      {
        type: "Group",
        AXLabel: null,
        frame: frame(0, 0, 400, 700),
        children: [
          { type: "Button", AXLabel: "General", frame: frame(20, 380, 360, 40) },
          { type: "TextField", AXLabel: null, AXValue: null, frame: frame(20, 700, 360, 40) },
          { type: "Button", AXLabel: "Developer", frame: frame(20, 1180, 360, 40) },
        ],
      },
    ],
  },
];

/** An app drawn for a phone on its side. */
const SIDEWAYS = [
  {
    type: "Application",
    AXLabel: "Calendar",
    frame: frame(0, 0, 800, 400),
    children: [{ type: "Button", AXLabel: "Continue", frame: frame(400, 300, 200, 40) }],
  },
];

/** What iOS itself asks over that app, which it places as if the phone stood. */
const ASKS = [
  {
    type: "Application",
    AXLabel: " ",
    frame: frame(0, 0, 800, 400),
    children: [{ type: "Button", AXLabel: "Allow", frame: frame(120, 440, 40, 160) }],
  },
];

/** Stands for serve-sim's native module: says what it is told, and shows a new screen when asked. */
const MODULE = `
const fs = require("node:fs");
const folder = process.env.DEVELOPER_DIR;
const note = (line) => fs.appendFileSync(folder + "/log", JSON.stringify(line) + "\\n");
let watches = 0;
let pastes = 0;
const copied = () => fs.readFileSync(folder + "/log", "utf8").trim().split("\\n").map((line) => JSON.parse(line)).findLast(([what]) => what === "copied")[1];
const chunk = (...units) => {
  const parts = units.flatMap((unit) => [Buffer.from([0, 0, 0, unit.length]), Buffer.from(unit)]);
  return Buffer.concat([Buffer.alloc(5), ...parts]);
};
exports.SimCapture = class {
  async start() {}
  async subscribe(codec, on) {
    const watch = ++watches;
    (async () => {
      await on(Buffer.from("${HEADER}", "hex"), 1206, 2622, 1);
      await on(chunk("whole" + watch, "rest"), 1206, 2622, 2);
      await on(chunk("next" + watch), 1206, 2622, 0);
      if (fs.existsSync(folder + "/crash")) process.kill(process.pid, "SIGKILL");
    })();
    return () => note(["left", watch]);
  }
  contentChangeCount() { return 0; }
};
exports.SimHID = class {
  async isFoldable() { return false; }
  async touch(phase, x, y, w, h, edge) { note(["touch", phase, x, y, edge]); }
  async scroll(...all) { note(["scroll", ...all]); }
  async key(phase, usage) {
    if (phase !== "down") return;
    note(["key", usage.toString(16)]);
    if (usage === 0x19) pastes++;
  }
  async button(name) { note(["button", name]); }
  async orientation(to) { note(["orientation", to]); }
};
exports.axFrontmost = async () => {
  if (fs.existsSync(folder + "/locked")) throw new Error("noFrontmostApplication");
  const bundleId = fs.existsSync(folder + "/asks") ? "com.apple.springboard" : "com.apple.Preferences";
  return JSON.stringify({ pid: 1, bundleId });
};
/** Its field takes text only from the second time on, as one does just after a start. */
exports.axDescribe = async () => {
  if (fs.existsSync(folder + "/new") && !fs.existsSync(folder + "/tells")) {
    return JSON.stringify([{ type: "Application", frame: { x: 0, y: 0, width: 0, height: 0 } }]);
  }
  if (fs.existsSync(folder + "/asks")) return JSON.stringify(${JSON.stringify(ASKS)});
  if (fs.existsSync(folder + "/sideways")) return JSON.stringify(${JSON.stringify(SIDEWAYS)});
  const screen = ${JSON.stringify(SETTINGS)};
  if (pastes > 1) screen[0].children[0].children[1].AXValue = copied();
  return JSON.stringify(screen);
};
`;

const simulator = (udid: string, name: string, state = "Shutdown") => ({
  udid,
  name,
  state,
  isAvailable: true,
});

/** An Xcode with an iPhone 18 Pro turned on, and two iPads of one name. */
export class FakeXcode {
  readonly folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "un-xcode-"));
  readonly env = { ...process.env, DEVELOPER_DIR: this.folder };
  readonly serveSim = async () => ({
    node: process.execPath,
    module: NodePath.join(this.folder, "native.cjs"),
    settings: "ax-settings",
  });

  constructor() {
    const runtime = "com.apple.CoreSimulator.SimRuntime.";
    this.write("package.json", '{"type":"commonjs"}');
    this.write(
      "devices.json",
      JSON.stringify({
        [`${runtime}iOS-27-0`]: [
          simulator("A", "iPhone 18 Pro", "Booted"),
          simulator("B", "iPad Air"),
        ],
        [`${runtime}iOS-26-5`]: [simulator("C", "iPad Air")],
        [`${runtime}watchOS-27-0`]: [simulator("D", "Apple Watch")],
      }),
    );
    this.write(
      "settings.json",
      JSON.stringify({
        outside: { appearance: "light", content_size: "Large", increase_contrast: "disabled" },
        inside: { "reduce-motion": "off", "color-filter": "none", voiceover: "unsupported" },
      }),
    );
    this.write("log", "");
    this.write("native.cjs", MODULE);
    NodeFS.mkdirSync(NodePath.join(this.folder, "usr/bin"), { recursive: true });
    this.write("usr/bin/simctl", SIMCTL);
    NodeFS.chmodSync(NodePath.join(this.folder, "usr/bin/simctl"), 0o755);
  }

  write(name: string, contents: string) {
    NodeFS.writeFileSync(NodePath.join(this.folder, name), contents);
  }
  /** What reached the simulators, without the looks at who has their input. */
  get log() {
    return NodeFS.readFileSync(NodePath.join(this.folder, "log"), "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as ReadonlyArray<string | number>)
      .filter(([what]) => what !== "spawn");
  }
  remove() {
    NodeFS.rmSync(this.folder, { recursive: true, force: true });
  }
}
