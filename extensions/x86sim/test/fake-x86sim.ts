import * as NodeFS from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { FakeServeSim } from "../../device/test/fake-serve-sim.ts";

/** Says where the test serves its hub, and stays unless the person already runs one. */
const PROGRAM = `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const at = (name) => __dirname + "/" + name;
const log = fs.openSync(at("log"), "a");
fs.writeSync(log, JSON.stringify(args) + "\\n");
const command = args[0] === "--phone" ? args[2] : args[0];
if (command === "serve") {
  console.log("x86sim serve: pid 1, listening on " + fs.readFileSync(at("address"), "utf8"));
  if (!fs.existsSync(at("own"))) {
    process.on("SIGTERM", () => { fs.writeSync(log, '["ended"]\\n'); process.exit(); });
    setInterval(() => {}, 1000);
  }
}
if (command === "snapshot") process.stdout.write(fs.readFileSync(at("screen.json"), "utf8"));
if (command === "screenshot") fs.writeFileSync(args[3], "a picture");
if (command === "launch" && args[3] !== "com.apple.Preferences") process.exit(4);
if (command === "tap" && args[3] === "@e9") {
  console.error("x86sim: no element @e9 on screen now");
  process.exit(1);
}
`;

const phone = (id: string, name: string, model: string, state = "off") => ({
  id,
  name,
  model,
  platform: "ios",
  installed: true,
  state,
  home: state === "running",
  paused: false,
});

/** An x86sim with an iPhone running, two iPads of one model, and what isn't shown. */
export class FakeX86sim {
  readonly folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "un-x86-"));
  readonly program = NodePath.join(this.folder, "x86sim");
  readonly env = { ...process.env, UNBLOCK_X86SIM: this.program };
  readonly hub = new FakeServeSim();
  phones = [
    phone("one", "work", "iPhone 18 Pro", "running"),
    phone("two", "a", "iPad Air"),
    phone("three", "b", "iPad Air"),
    { ...phone("four", "watch", "Apple Watch"), platform: "watchos" },
    { ...phone("five", "half", "iPhone 17"), installed: false },
  ];
  /** The states a phone goes through once it is asked to start, one for each look. */
  boot = ["off", "starting", "running"];
  refuses: string | undefined;

  async start() {
    await this.hub.start();
    this.hub.other = (request, response) => void this.#answer(request, response);
    this.write("package.json", '{"type":"commonjs"}');
    this.write("log", "");
    this.write("address", this.hub.address);
    this.write("x86sim", PROGRAM);
    NodeFS.chmodSync(this.program, 0o755);
    this.write(
      "screen.json",
      JSON.stringify({
        front: ["com.apple.Preferences"],
        elements: [
          { ref: "e1", role: "text", label: "9:41", layer: "status" },
          { ref: "e2", role: "button", label: "General", layer: "app" },
          { ref: "e3", role: "button", label: "Behind", layer: "app", covered: true },
          { ref: "e4", role: "searchfield", value: "Search", layer: "app" },
        ],
      }),
    );
    return this;
  }

  readonly #booting = new Map<string, Array<string>>();
  async #answer(request: IncomingMessage, response: ServerResponse) {
    const answer = (body: object) => response.end(JSON.stringify(body));
    if (request.url === "/readyz") return response.end("ok");
    if (request.url === "/api/phones") {
      for (const [id, states] of this.#booting) {
        const each = this.phones.find((one) => one.id === id)!;
        each.state = states.shift() ?? each.state;
        each.home = each.state === "running";
      }
      return answer({ phones: this.phones });
    }
    if (request.headers["x-x86sim"] === undefined) return response.writeHead(403).end();
    let sent = "";
    for await (const part of request) sent += part;
    const { id } = JSON.parse(sent) as { id: string };
    if (this.refuses !== undefined) return answer({ ok: false, error: this.refuses });
    if (request.url === "/api/devices/boot") this.#booting.set(id, [...this.boot]);
    else this.#booting.set(id, ["running", "off"]);
    answer({ ok: true });
  }

  write(name: string, contents: string) {
    NodeFS.writeFileSync(NodePath.join(this.folder, name), contents);
  }
  /** What the program was run with. */
  get log() {
    return NodeFS.readFileSync(NodePath.join(this.folder, "log"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as ReadonlyArray<string>);
  }
  remove() {
    this.hub.stop();
    NodeFS.rmSync(this.folder, { recursive: true, force: true });
  }
}
