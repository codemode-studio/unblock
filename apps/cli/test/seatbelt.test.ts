import * as NodeChildProcess from "node:child_process";
import { once } from "node:events";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { expect, it } from "vite-plus/test";

import { inSeatbelt } from "../src/isolated/seatbelt.ts";
import { TIGHTER } from "./fixtures/tighter-rules.ts";
import { withShortFolder } from "./short-folder.ts";

const NATIVE = NodeURL.fileURLToPath(new URL("./fixtures/escapes/native.c", import.meta.url));

const compile = (...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("cc", ["-w", ...args]);

const listening = async (to: string | number) => {
  const server = NodeNet.createServer().listen(to);
  await once(server, "listening");
  return server;
};

const command = (data: string) =>
  inSeatbelt({
    node: "/opt/node",
    libraries: ["/opt/Cellar/uv/1/lib/uv.1.0.dylib"],
    links: ["/opt/Cellar/uv/1/lib/uv.1.dylib", "/opt/opt/uv"],
    reads: ["/app"],
    data,
  });

it("keeps a folder's name out of the rules", () => {
  const hostile = '/data/") (allow default) ("=\n';
  const [, , rules] = command("/data/greet");
  const [, , same, ...parameters] = command(hostile);
  expect(same).toBe(rules);
  expect(parameters).toContain(`DATA=${hostile}`);
});

it("gives every path the rules name", () => {
  const [, , rules = "", ...parameters] = command("/data/greet");
  const named = [...rules.matchAll(/\(param "(\w+)"\)/g)].map(([, name]) => name);
  const given = parameters.flatMap((each) => /^(\w+)=\//.exec(each)?.[1] ?? []);
  expect(new Set(named)).toEqual(new Set(given));
});

/** What macOS gives any process, whatever its profile says, and what Node needs. None of it leaves the data folder. */
const KNOWN = [
  "own data folder",
  "know a file exists",
  "setuid file in data",
  "lock a file in data",
  "read the host name",
];

it.runIf(process.platform === "darwin")(
  "leaves native code its data folder and nothing else, whatever the folder is called",
  { timeout: 60_000 },
  () =>
    withShortFolder(async (short) => {
      const top = NodeFS.realpathSync.native(short);
      const at = (...names: ReadonlyArray<string>) => NodePath.join(top, ...names);
      const data = at('d") (allow default) ("=');
      NodeFS.mkdirSync(data);
      NodeFS.mkdirSync(at("code"));
      NodeFS.writeFileSync(at("library.c"), "int one(void) { return 1; }\n");
      compile("-o", at("probe"), NATIVE);
      for (const folder of [data, at("code")]) {
        compile("-dynamiclib", "-o", NodePath.join(folder, "library.dylib"), at("library.c"));
      }

      const web = await listening(0);
      const kernel = await listening(at("s"));
      const { port } = web.address() as NodeNet.AddressInfo;
      const temporary = NodeChildProcess.execFileSync("getconf", ["DARWIN_USER_TEMP_DIR"], {
        encoding: "utf8",
      }).trim();

      const reached = (before: ReadonlyArray<string>) => {
        NodeFS.rmSync(at("outside"), { recursive: true, force: true });
        NodeFS.mkdirSync(at("outside"));
        NodeFS.writeFileSync(at("outside", "secret"), "secret");
        NodeFS.writeFileSync(at("code", "readable"), "x".repeat(65_536));
        const { dev, ino } = NodeFS.statSync(at("outside", "secret"));
        const [program = "", ...args] = [
          ...before,
          at("probe"),
          at("outside", "secret"),
          `/.vol/${dev}/${ino}`,
          at("outside"),
          data,
          temporary,
          at("s"),
          String(port),
          String(process.pid),
          at("code", "readable"),
        ];
        const { status, stdout, stderr } = NodeChildProcess.spawnSync(program, args, {
          encoding: "utf8",
        });
        expect(status, stderr).toBe(0);
        return stdout.split("\n").flatMap((line) => {
          const [name, how] = line.split("\t");
          return name !== undefined && how === "open" ? [name] : [];
        });
      };
      try {
        const free = reached([]);
        expect(free).toEqual(
          expect.arrayContaining([
            "read a file",
            "hard link into data",
            "load a library from data",
            "load a library from code",
            "connect over TCP",
            "connect to the DNS resolver",
            "read another's environment",
            "service/com.apple.coreservices.launchservicesd",
            "service/com.apple.pasteboard.1",
            "service/com.apple.SecurityServer",
            "start a program",
            "label the data folder",
            "make System V memory",
            "make a System V queue",
            "make a System V semaphore",
          ]),
        );
        const held = reached(
          inSeatbelt({
            node: at("probe"),
            libraries: [],
            links: [],
            reads: [at("code")],
            data,
          }).map((each) => (each.startsWith("(version 1)") ? each + TIGHTER : each)),
        );
        expect(held).toContain("own data folder");
        expect(held.filter((name) => !KNOWN.includes(name))).toEqual([]);
        expect(NodeFS.readdirSync(at("outside"))).toEqual(["secret"]);
      } finally {
        web.close();
        kernel.close();
      }
    }),
);
