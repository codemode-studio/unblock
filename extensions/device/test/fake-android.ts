import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

/** Asks the test what to answer, and lives until the test hangs up or something stops it. */
const PROGRAM = `#!${process.execPath}
const net = require("node:net");
const socket = net.connect(process.env.FAKE_ANDROID);
socket.write(JSON.stringify([require("node:path").basename(process.argv[1]), ...process.argv.slice(2)]) + "\\n");
let rest = "";
socket.on("data", (chunk) => {
  rest += chunk;
  for (let at; (at = rest.indexOf("\\n")) >= 0; rest = rest.slice(at + 1)) {
    const { out, code, deaf, script } = JSON.parse(rest.slice(0, at));
    if (script !== undefined) {
      const shell = require("node:child_process").spawn("bash", ["-c", script], { stdio: "inherit" });
      shell.on("close", (ended) => {
        process.exitCode = ended;
        socket.end();
      });
    }
    if (deaf) process.on("SIGTERM", () => {});
    if (out !== undefined) process.stdout.write(Buffer.from(out, "base64"));
    if (code !== undefined) process.exitCode = code;
  }
});
`;

/** Android's own programs, for a script sent to a device's shell. What they change is in files. */
const SHELL = `
settings() {
  case $1 in
    get) cat "$2.$3" 2>/dev/null || echo null ;;
    put) echo "$4" > "$2.$3" ;;
    delete) rm -f "$2.$3" ;;
  esac
}
cmd() {
  if [ $1 = uimode ]; then echo "$3" > night; else echo "\${@:3}" >> location; fi
}
dumpsys() {
  case $1 in
    uimode) echo " mComputedNightMode=$(grep -q yes night 2>/dev/null && echo true || echo false) " ;;
    package) cat "$2.package" 2>/dev/null || echo "Unable to find package: $2" ;;
    activity) echo "  topResumedActivity=ActivityRecord{1 $(cat front 2>/dev/null || echo u0) com.example.shop/.Main t1}" ;;
    display)
      lies=$(settings get system user_rotation)
      if [ "$(settings get system accelerometer_rotation)" = 1 ]; then lies=0; fi
      echo "  mViewports=[DisplayViewport{type=VIRTUAL, displayId=14, orientation=3}, DisplayViewport{type=INTERNAL, displayId=0, uniqueId='local:1', orientation=$lies}]"
      ;;
    window)
      echo "  Display: mDisplayId=14 (organized)"
      echo "    init=50x100 cur=50x100"
      echo "  Display: mDisplayId=0 (organized)"
      echo "    init=100x200 cur=100x200"
      ;;
  esac
}
pm() {
  if [ $1 = path ]; then echo "package:/talkback.apk"; return; fi
  if [ -f refuses ] && grep -q "$(echo "$*" | grep -o 'android.permission.[A-Z_]*')" refuses; then
    cat refuses >&2
    return 255
  fi
  echo "$*" >> pm
}
getprop() { echo 35; }
appops() { :; }
am() { if [ $1 = get-current-user ]; then echo 0; fi; }
monkey() { :; }
input() { :; }
`;

const size = (width: number, height: number) => {
  const packet = Buffer.alloc(12);
  packet.writeUInt32BE(0x80000000, 0);
  packet.writeUInt32BE(width, 4);
  packet.writeUInt32BE(height, 8);
  return packet;
};
const packet = (kind: "config" | "key" | "delta", data: string) => {
  const head = Buffer.alloc(12);
  head.writeUInt8(kind === "config" ? 0x40 : kind === "key" ? 0x20 : 0, 0);
  head.writeUInt32BE(data.length, 8);
  return Buffer.concat([head, Buffer.from(data)]);
};

/** A device as adb has it now. */
export interface Attached {
  readonly avd: string;
  booted: boolean;
}

/** One run of the screen server on a device, and what reached its control socket. */
export class Encoder {
  readonly serial: string;
  readonly controls: Array<Buffer> = [];
  video: NodeNet.Socket | undefined;
  running = false;
  #waiting: Array<() => void> = [];
  constructor(serial: string) {
    this.serial = serial;
  }
  send(kind: "config" | "key" | "delta", data: string) {
    this.video?.write(packet(kind, data));
  }
  /** Control messages by scrcpy's type: 2 is a touch, 17 asks for a whole picture. */
  got(type: number) {
    return this.controls.filter((message) => message[0] === type);
  }
  heard(message: Buffer) {
    this.controls.push(message);
    for (const wake of this.#waiting.splice(0)) wake();
  }
  async until(met: () => boolean) {
    while (!met()) await new Promise<void>((resolve) => this.#waiting.push(resolve));
  }
}

const LENGTHS: Record<number, number> = { 0: 14, 2: 32, 3: 21, 17: 1 };

/** An Android SDK whose `adb` and `emulator` answer from this object. */
export class FakeAndroid {
  readonly folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "un-sdk-"));
  readonly devices = new Map<string, Attached>();
  readonly avds: Array<string> = [];
  /** The arguments of every program run. */
  readonly runs: Array<ReadonlyArray<string>> = [];
  readonly encoders: Array<Encoder> = [];
  readonly forwards = new Map<string, NodeNet.Server>();
  /** Holds the screen server's start until it is called. */
  hold: Promise<void> | undefined;
  /** Holds a device that is turning off until it is called. */
  turnsOff: Promise<void> | undefined;
  /** Screen servers that outlive being told to stop, until this is called. */
  stubborn: { release: () => void } | undefined;
  /** The virtual device whose emulator ends at once. */
  broken: string | undefined;
  /** What its screen looks like. */
  picture = "a picture";
  /** What an emulator that starts is called by adb. */
  nextSerial = "emulator-5554";
  #changed: Array<() => void> = [];
  readonly #server = NodeNet.createServer((socket) => {
    let line = "";
    socket.on("error", () => {});
    socket.on("close", () => this.#wake());
    const hear = (chunk: Buffer) => {
      line += chunk.toString();
      if (!line.includes("\n")) return;
      socket.off("data", hear);
      const args = JSON.parse(line) as ReadonlyArray<string>;
      this.runs.push(args);
      this.#wake();
      void this.#answer(args, socket).then(() => this.#wake());
    };
    socket.on("data", hear);
  });

  /** The file where the devices' shell keeps what `name` was told. */
  kept(name: string) {
    return NodePath.join(this.folder, "device", name);
  }

  get env(): Record<string, string> {
    return {
      ANDROID_HOME: this.folder,
      ANDROID_SDK_ROOT: "",
      FAKE_ANDROID: NodePath.join(this.folder, "s"),
    };
  }

  get helpers() {
    return {
      folder: NodePath.join(this.folder, "tool"),
      scrcpyServer: async () => "server.jar",
      agentDevice: async () => "",
    };
  }

  async start() {
    NodeFS.mkdirSync(NodePath.join(this.folder, "device"));
    NodeFS.writeFileSync(NodePath.join(this.folder, "package.json"), '{"type":"commonjs"}\n');
    for (const [folder, name] of [
      ["platform-tools", "adb"],
      ["emulator", "emulator"],
    ] as const) {
      NodeFS.mkdirSync(NodePath.join(this.folder, folder));
      NodeFS.writeFileSync(NodePath.join(this.folder, folder, name), PROGRAM, { mode: 0o755 });
    }
    await new Promise<void>((resolve) =>
      this.#server.listen(NodePath.join(this.folder, "s"), resolve),
    );
    return this;
  }

  stop() {
    for (const server of this.forwards.values()) server.close();
    for (const { video } of this.encoders) video?.destroy();
    this.#server.close();
    NodeFS.rmSync(this.folder, { recursive: true, force: true });
  }

  attach(serial: string, avd: string, booted = true) {
    this.devices.set(serial, { avd, booted });
  }

  ran(program: string, ...words: ReadonlyArray<string>) {
    return this.runs.filter(
      ([name, ...args]) => name === program && words.every((word) => args.includes(word)),
    );
  }

  /** Waits for a run or an encoder to make `met` true. */
  async until(met: () => boolean) {
    while (!met()) await new Promise<void>((resolve) => this.#changed.push(resolve));
  }
  #wake() {
    for (const wake of this.#changed.splice(0)) wake();
  }

  async #answer([program, ...args]: ReadonlyArray<string>, socket: NodeNet.Socket) {
    const say = (out: string) =>
      socket.write(`${JSON.stringify({ out: Buffer.from(out).toString("base64") })}\n`);
    const done = (out = "", code = 0) => {
      say(out);
      socket.end(`${JSON.stringify({ code })}\n`);
    };
    if (program === "emulator") {
      if (args[0] === "-list-avds") return done(this.avds.map((name) => `${name}\n`).join(""));
      const avd = args[args.indexOf("-avd") + 1]!;
      if (avd === this.broken) return done("", 1);
      this.attach(this.nextSerial, avd, true);
      return this.#wake();
    }
    if (args[0] === "track-devices") return say("0000");
    if (args[0] === "devices") {
      const lines = [...this.devices.keys()].map((serial) => `${serial}\tdevice\n`);
      return done(`List of devices attached\n${lines.join("")}\n`);
    }
    const serial = args[1]!;
    const [verb, ...rest] = args.slice(2);
    const device = this.devices.get(serial);
    if (device === undefined) return done("", 1);
    if (verb === "push") return done();
    if (verb === "forward" && rest[0] === "--remove") {
      this.forwards.get(rest[1]!)?.close();
      this.forwards.delete(rest[1]!);
      return done();
    }
    if (verb === "forward") return done(`${await this.#forward(serial)}\n`);
    if (verb === "exec-out") return done(this.picture);
    const command = rest.join(" ");
    if (command === "getprop ro.boot.qemu.avd_name") return done(`${device.avd}\n`);
    if (command === "getprop sys.boot_completed") return done(device.booted ? "1\n" : "\n");
    if (command === "reboot -p") {
      done();
      await this.turnsOff;
      this.devices.delete(serial);
      return;
    }
    if (!command.includes("com.genymobile.scrcpy.Server")) {
      const script = `cd '${this.kept("")}'\n${SHELL}\n${command}`;
      return void socket.write(`${JSON.stringify({ script })}\n`);
    }
    await this.hold;
    const encoder = this.encoders.findLast((each) => each.serial === serial);
    if (encoder === undefined || socket.destroyed) return;
    encoder.running = true;
    if (this.stubborn !== undefined) {
      this.stubborn.release = () => socket.end(`${JSON.stringify({ code: 0 })}\n`);
      this.stubborn = undefined;
      socket.write(`${JSON.stringify({ deaf: true })}\n`);
    }
    socket.on("close", () => {
      encoder.running = false;
      this.runs.push(["ended", serial]);
      encoder.video?.destroy();
      this.#wake();
    });
  }

  /** Stands for the screen server: a byte, then the name, the format and the first size. */
  async #forward(serial: string) {
    const encoder = new Encoder(serial);
    this.encoders.push(encoder);
    const server = NodeNet.createServer((socket) => {
      socket.on("error", () => {});
      // As adb does: it takes the connection, and hangs up while nothing listens on the device.
      if (!encoder.running) return void socket.destroy();
      if (encoder.video === undefined) {
        encoder.video = socket;
        socket.write(
          Buffer.concat([Buffer.alloc(1), Buffer.alloc(64), Buffer.from("h264"), size(100, 200)]),
        );
        this.#wake();
        return;
      }
      let held = Buffer.alloc(0);
      socket.on("data", (chunk) => {
        held = Buffer.concat([held, chunk]);
        while (held.length > 0) {
          const length =
            held[0] === 1 && held.length >= 5 ? 5 + held.readUInt32BE(1) : LENGTHS[held[0]!];
          if (length === undefined || held.length < length) return;
          encoder.heard(held.subarray(0, length));
          held = held.subarray(length);
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" ? address?.port : undefined;
    this.forwards.set(`tcp:${port}`, server);
    return port;
  }
}
