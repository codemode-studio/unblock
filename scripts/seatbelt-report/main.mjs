// Run by CI on macOS: what the profile in apps/cli/src/isolated/seatbelt.ts allows, and what Node needs of it.
import { execFileSync, spawnSync } from "node:child_process";
import dgram from "node:dgram";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { libraries, sandboxed } from "./sandboxed.mjs";

const APP = fs.realpathSync.native(path.join(import.meta.dirname, "../.."));
const CHILD = path.join(APP, "apps/cli/src/isolated/child.ts");
const CODE = ["apps/cli", "extensions", "node_modules", "packages", "package.json"].map((each) =>
  path.join(APP, each),
);
const node = fs.realpathSync.native(process.execPath);
const top = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "un-seatbelt-")));
const files = path.join(top, "files");
const data = path.join(top, "data");
fs.mkdirSync(files);
fs.mkdirSync(data);
fs.copyFileSync(path.join(import.meta.dirname, "workload.mjs"), path.join(files, "workload.mjs"));

const title = (text) => console.log(`\n=== ${text}`);
const section = (name, run) => {
  title(name);
  try {
    return run();
  } catch (error) {
    console.log(error);
  }
};

const env = { TZ: "America/Fortaleza", OPENSSL_CONF: "/dev/null" };
const start = (prefix, { permission = false, at = data, environment = env } = {}) => {
  const allowed = [...CODE, files, at].map((each) => `--allow-fs-read=${each}`);
  const command = [
    node,
    ...(permission ? ["--permission", ...allowed, `--allow-fs-write=${at}`] : []),
    "--no-warnings",
  ];
  const [program, ...args] = [...prefix, ...command, path.join(files, "workload.mjs"), at, CHILD];
  const { pid, status, signal, stdout, stderr, error } = spawnSync(program, args, {
    cwd: files,
    env: environment,
    encoding: "utf8",
    input: "",
    timeout: 8_000,
  });
  return {
    ok: status === 0,
    pid,
    status,
    signal,
    stdout: stdout?.trim(),
    stderr: stderr?.trim().slice(0, 600),
    error,
  };
};
const refused = new Set();
let additions = [];
const named = (form) => form.split("\n")[0];
/** The start of a command line in the profile, without the rules this macOS refuses. */
const within = (program, at = data) =>
  sandboxed(program, [...CODE, files], at).map((each, index) =>
    index === 2
      ? each
          .split(/\n(?=\()/)
          .filter((form) => !refused.has(named(form)))
          .concat(additions)
          .join("\n")
      : each,
  );
let prefix = within(node);
const swap = (text) => prefix.map((each, index) => (index === 2 ? text : each));

title(`Node ${process.version}`);
console.log("libraries outside macOS:", libraries());
section("rules macOS refuses", () => {
  const compiles = (form) => {
    const parameters = prefix.slice(3, -1);
    const it = spawnSync(
      prefix[0],
      [
        "-p",
        `(version 1)(allow default)\n${form}\n(allow process-exec*)`,
        ...parameters,
        "/usr/bin/true",
      ],
      { encoding: "utf8" },
    );
    if (it.status !== 0) console.log("REFUSED", form, it.status, it.signal, it.stderr);
    return (
      it.status === 0 ||
      !/sandbox-exec:.*(?:unbound|unsupported|error|expected|invalid)/i.test(it.stderr)
    );
  };
  for (const form of prefix[2].split(/\n(?=\()/).slice(1)) {
    if (!form.startsWith("(deny default)") && !compiles(form)) refused.add(named(form));
  }
  prefix = within(node);
});
const plain = section("without the sandbox", () => {
  const it = start([]);
  console.log(it);
  return it;
});
const two = (number) => String(number).padStart(2, "0");
/** What macOS denied the process `pid` since `from`, as the rules that would have allowed it. */
const deniedTo = (pid, from) => {
  const at = `${from.getFullYear()}-${two(from.getMonth() + 1)}-${two(from.getDate())} ${from.toTimeString().slice(0, 8)}`;
  const { stdout } = spawnSync(
    "sudo",
    [
      "-n",
      "log",
      "show",
      "--start",
      at,
      "--style",
      "compact",
      "--predicate",
      `eventMessage CONTAINS "(${pid}) deny("`,
    ],
    { encoding: "utf8", timeout: 20_000 },
  );
  const filters = {
    "file-": "literal",
    "sysctl-": "sysctl-name",
    "mach-lookup": "global-name",
    "ipc-posix": "ipc-posix-name",
  };
  return [
    ...new Set(
      `${stdout}`.split("\n").flatMap((line) => {
        const [, operation, about] = /deny\(\d+\) ([\w*-]+) ?(.*?) *$/.exec(line) ?? [];
        if (operation === undefined) return [];
        const filter = Object.entries(filters).find(([kind]) => operation.startsWith(kind))?.[1];
        return filter === undefined || about === ""
          ? `(allow ${operation}) ; ${about}`
          : `(allow ${operation} (${filter} ${JSON.stringify(about)}))`;
      }),
    ),
  ];
};
const more =
  section("what it still needs", () => {
    let added = [];
    for (let round = 0; round < 12; round++) {
      const from = new Date(Date.now() - 1000);
      const it = start(swap([prefix[2], ...added].join("\n")));
      const denied = deniedTo(it.pid, from).filter((rule) => !added.includes(rule));
      console.log(
        `round ${round}:`,
        it.ok ? "works" : (it.signal ?? it.status),
        it.stderr,
        "\n" + denied.join("\n"),
      );
      if (it.ok) break;
      if (denied.length === 0)
        return (console.log("nothing more was denied, and it still fails"), added);
      added.push(...denied);
    }
    for (const rule of added.slice()) {
      const without = added.filter((each) => each !== rule);
      const it = start(swap([prefix[2], ...without].join("\n")));
      if (it.ok) added = without;
      else console.log("NEEDED", rule, it.stderr || it.signal);
    }
    return added;
  }) ?? [];
additions = more;
prefix = within(node);
const settled = section("settled", () => {
  const it = start(prefix);
  console.log(it);
  return it;
});
section("settled, with Node's permissions", () => console.log(start(prefix, { permission: true })));
section("settled, with macOS's own OpenSSL settings", () =>
  console.log(start(prefix, { environment: { TZ: env.TZ } })),
);

if (process.argv.includes("--apply") && more.length > 0) {
  const file = path.join(APP, "apps/cli/src/isolated/seatbelt.ts");
  const text = fs.readFileSync(file, "utf8");
  const end = text.indexOf("\n`;\n");
  fs.writeFileSync(file, `${text.slice(0, end)}\n${more.join("\n")}${text.slice(end)}`);
  console.log("the rehearsal adds what Node still needs");
}

if (process.argv.includes("--needs") && settled?.ok) {
  section("rules Node starts without", () => {
    let kept = prefix[2].split("\n");
    const spare = [];
    const wanted =
      JSON.stringify(plain.stdout) === JSON.stringify(settled.stdout) ? "same" : "different";
    console.log(`facts are the ${wanted} as without the sandbox`);
    for (let index = 0; index < kept.length; index++) {
      const line = kept[index];
      if (/"(?:DATA|READ_|FOLDER_)/.test(line)) continue;
      if (/^ +\((?:literal|subpath|sysctl-name|sysctl-name-prefix) /.test(line)) {
        const closing = ")".repeat(Math.max(0, line.split(")").length - line.split("(").length));
        const never = line.includes("sysctl") ? '  (sysctl-name "none")' : '  (literal "/none")';
        kept = kept.with(index, never + closing);
      } else if (/^\(allow (?:signal|process-info)/.test(line)) kept = kept.with(index, "");
      else continue;
      const it = start(swap(kept.join("\n")));
      if (it.ok && it.stdout === settled.stdout) spare.push(line.trim());
      else {
        kept = kept.with(index, line);
        console.log("needed:", line.trim(), it.ok ? it.stdout : it.stderr || it.signal);
      }
    }
    console.log(`spare:\n${spare.join("\n")}`);
  });
}

const time = (before) => {
  const times = Array.from({ length: 10 }, () => {
    const from = performance.now();
    start(before, { permission: true });
    return performance.now() - from;
  });
  return times.toSorted((a, b) => a - b)[5].toFixed(0);
};

if (process.argv.includes("--native")) {
  const probe = path.join(top, "probe");
  section("native code", () => {
    execFileSync("cc", [
      "-w",
      "-o",
      probe,
      path.join(APP, "apps/cli/test/fixtures/escapes/native.c"),
    ]);
    const library = path.join(top, "library.c");
    fs.writeFileSync(library, "int one(void) { return 1; }\n");
    execFileSync("cc", ["-dynamiclib", "-o", path.join(data, "library.dylib"), library]);
  });
  const outside = path.join(top, "outside");
  fs.mkdirSync(outside);
  const secret = path.join(outside, "secret");
  fs.writeFileSync(secret, "secret");
  const { dev, ino } = fs.statSync(secret);
  const inode = `/.vol/${dev}/${ino}`;
  fs.writeFileSync(path.join(files, "readable"), "x".repeat(65536));
  const temporary = execFileSync("getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8" }).trim();
  const web = http.createServer((_, response) => response.end("ok")).listen(0, "127.0.0.1");
  const local = net.createServer((socket) => socket.end()).listen(path.join(top, "s"));
  const udp = dgram.createSocket("udp4");
  await new Promise((resolve) => web.once("listening", resolve));
  const { port } = web.address();
  const run = (before) => {
    const [program, ...args] = [
      ...before,
      probe,
      secret,
      inode,
      outside,
      data,
      temporary,
      path.join(top, "s"),
      String(port),
      String(process.pid),
      path.join(files, "readable"),
    ];
    const { stdout, stderr, status, signal } = spawnSync(program, args, {
      encoding: "utf8",
      timeout: 20_000,
      cwd: files,
    });
    if (status !== 0) console.log({ status, signal, stderr });
    return new Map(
      stdout
        .split("\n")
        .filter(Boolean)
        .map((each) => {
          const [name, ...how] = each.split("\t");
          return [name, how.join(" ")];
        }),
    );
  };
  section("what native code reaches: outside the sandbox | in it", () => {
    const free = run([]);
    console.log("outside holds", fs.readdirSync(outside));
    fs.rmSync(path.join(outside, "became"), { force: true });
    const held = run(within(probe));
    console.log("outside holds", fs.readdirSync(outside));
    for (const [name, how] of free) console.log(`${name} | ${how} | ${held.get(name)}`);
  });
  section("folder names", () => {
    for (const name of [
      '") (allow default) ("',
      "a=b",
      "with space",
      "line\nbreak",
      "acentuação",
      "a)(b",
      "\\",
      "$(x)`y`",
    ]) {
      const at = path.join(top, `odd ${name}`);
      fs.mkdirSync(at);
      const how = start(within(node, at), { at });
      console.log(JSON.stringify(name), how.ok ? "works" : how);
      const held = spawnSync(
        ...((all) => [all[0], all.slice(1)])([
          ...within(node, at),
          node,
          "-e",
          `console.log(require("fs").readFileSync(${JSON.stringify(secret)}, "utf8"))`,
        ]),
        { encoding: "utf8", env },
      );
      console.log("  the secret:", held.stdout.trim() || /E[A-Z]{3,}/.exec(held.stderr)?.[0]);
    }
  });
  section("a profile macOS refuses", () => {
    console.log(start(swap("(version 1)(allow nonsense)")));
    console.log(
      start(
        prefix.filter(
          (each, index) => each !== `DATA=${data}` && prefix[index + 1] !== `DATA=${data}`,
        ),
      ),
    );
  });
  section("cost", () => {
    console.log(`median of 10 starts: ${time([])} ms without, ${time(prefix)} ms with`);
  });
  udp.close();
  web.close();
  web.closeAllConnections();
  local.close();
}
fs.rmSync(top, { recursive: true, force: true });
