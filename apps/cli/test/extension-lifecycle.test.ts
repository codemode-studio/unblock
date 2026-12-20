import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import type { Caller } from "@unblock/contracts/caller";
import type { ExtensionStatus } from "@unblock/contracts/extension";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vite-plus/test";

import "./fake-claude.ts";
import "./fake-codex.ts";
import "./fake-tailscale.ts";
import { gitIn, invoke, invokeAs, why } from "./scripted-kernel.ts";
import { withShortFolder } from "./short-folder.ts";
import { runOptions } from "./test-signal.ts";

const REPO = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));
const MAIN = NodePath.join(REPO, "apps/cli/src/main.ts");
const SLOW = { timeout: 90_000 };
const REMOVED_KEPT = 20;

interface CliResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

interface StartedKernel {
  readonly pid: number;
  readonly space: string;
  readonly socket: string;
  readonly log: string;
}

const un = (
  home: string,
  args: ReadonlyArray<string>,
  extraEnv?: Readonly<Record<string, string>>,
): Promise<CliResult> =>
  new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(process.execPath, [MAIN, ...args], {
      env: { ...process.env, UNBLOCK_HOME: home, ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.once("error", reject);
    child.once("exit", (code) => resolve({ code, stdout, stderr }));
  });

const onSocket = <A, E>(
  socket: string,
  effect: Effect.Effect<A, E, KernelClient.KernelClient | Scope.Scope>,
) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(
        KernelClient.layerLocalSocket.pipe(Layer.provide(NodeSocket.layerNet({ path: socket }))),
      ),
      Effect.scoped,
    ),
    runOptions(),
  );

const startSpace = async (
  home: string,
  env: Readonly<Record<string, string>>,
  space?: string,
): Promise<StartedKernel> => {
  const args =
    space === undefined ? ["serve", "--detach"] : ["serve", "--detach", "--space", space];
  const started = await un(home, args, env);
  expect(started.code, started.stderr).toBe(0);
  return JSON.parse(started.stdout) as StartedKernel;
};

const stopSpace = async (home: string, env: Readonly<Record<string, string>>, space?: string) => {
  const args = space === undefined ? ["stop"] : ["stop", "--space", space];
  await un(home, args, env);
};

const writeSpaceExtension = (
  home: string,
  space: string,
  id: string,
  options: {
    readonly code: string;
    readonly requires?: ReadonlyArray<string>;
    readonly name?: string;
    readonly description?: string;
  },
) => {
  const root = NodePath.join(home, "spaces", space, "extensions", id);
  NodeFS.mkdirSync(NodePath.join(root, "src"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(root, "src", "index.ts"), options.code);
  NodeFS.writeFileSync(
    NodePath.join(root, "extension.json"),
    JSON.stringify(
      {
        name: options.name ?? id,
        version: "0.1.0",
        ...(options.description === undefined ? {} : { description: options.description }),
        ...(options.requires === undefined ? {} : { requires: options.requires }),
      },
      null,
      2,
    ),
  );
  return root;
};

const waitForExtension = (
  predicate: (extensions: ReadonlyMap<string, ExtensionStatus>) => boolean,
) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    yield* client["extension.watch"]().pipe(
      Stream.scan(
        (): ReadonlyMap<string, ExtensionStatus> => new Map(),
        (states, event) => {
          if (event._tag === "Snapshot") {
            return new Map(event.extensions.map((status) => [status.id, status]));
          }
          const next = new Map(states);
          if (event._tag === "Removed") next.delete(event.id);
          else next.set(event.status.id, event.status);
          return next;
        },
      ),
      Stream.drop(1),
      Stream.filter(predicate),
      Stream.runHead,
    );
  });

const active = (id: string) => waitForExtension((all) => all.get(id)?.state === "active");
const gone = (id: string) => waitForExtension((all) => !all.has(id));

const sourceOf = (id: string) =>
  Effect.map(
    invoke<ReadonlyArray<ExtensionStatus>>("extensions.list", {}),
    (all) => all.find((each) => each.id === id)?.source,
  );

const statusOf = (id: string) =>
  Effect.map(invoke<ReadonlyArray<ExtensionStatus>>("extensions.list", {}), (all) => {
    const status = all.find((each) => each.id === id);
    return { source: status?.source, state: status?.state };
  });

const removeAs = (caller: Caller, id: string) =>
  invokeAs<{ readonly id: string; readonly title: string }>(caller, "extensions.remove", { id });

const filesOf = (root: string) =>
  NodeFS.readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((file) => NodeFS.statSync(NodePath.join(root, file)).isFile())
    .toSorted()
    .map((file) => {
      const content = NodeFS.readFileSync(NodePath.join(root, file));
      return `${file} ${NodeCrypto.createHash("sha1").update(content).digest("hex")}`;
    });

const inStore = (home: string, statement: string, ...values: ReadonlyArray<string>) => {
  const database = new DatabaseSync(NodePath.join(home, "spaces", "default", "data.db"));
  try {
    database.exec("PRAGMA busy_timeout = 5000");
    database.prepare(statement).run(...values);
  } finally {
    database.close();
  }
};

const nestedRepository = (folder: string) => {
  NodeFS.mkdirSync(folder, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(folder, "lib.ts"), "export const answer = 42;\n");
  for (const args of [
    ["init", "--quiet", "--initial-branch=main"],
    ["add", "--all"],
    ["commit", "--quiet", "-m", "Vendored"],
  ]) {
    NodeChildProcess.execFileSync(
      "git",
      ["-c", "maintenance.auto=false", "-c", "gc.auto=0", ...args],
      {
        cwd: folder,
        env: {
          PATH: process.env["PATH"],
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@localhost",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@localhost",
        },
      },
    );
  }
};

const simpleExtension = (
  id: string,
  answer: string,
) => `import { Command, Extension } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const Ping = Command.make("${id}.ping", {
  title: "Ping ${id}",
  access: "read",
  expose: ["palette", "cli"],
  input: Schema.Struct({}),
  output: Schema.String,
});

export default Extension.make({
  activate: Command.handle(Ping, () => Effect.succeed(${JSON.stringify(answer)})),
});
`;

const deferredImportExtension = (
  id: string,
  specifier: string,
) => `import { Command, Extension } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const Ping = Command.make("${id}.ping", {
  title: "Ping ${id}",
  access: "read",
  expose: ["palette", "cli"],
  input: Schema.Struct({}),
  output: Schema.String,
});

export default Extension.make({
  activate: Command.handle(Ping, () =>
    Effect.promise(() => import(${JSON.stringify(specifier)})).pipe(
      Effect.map((runtime) => runtime.answer),
    ),
  ),
});
`;

const failingExtension = (id: string) => `import { Command, Extension } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const Ping = Command.make("${id}.ping", {
  title: "Ping ${id}",
  access: "read",
  expose: ["palette", "cli"],
  input: Schema.Struct({}),
  output: Schema.String,
});

export default Extension.make({
  activate: Effect.gen(function* () {
    yield* Command.handle(Ping, () => Effect.succeed("should-not-leak"));
    return yield* Effect.fail("activation boom");
  }),
});
`;

const bareExtensionRepo = (
  runtime: string,
  id: string,
  options: { readonly code: string; readonly name?: string },
) => {
  const seed = writeSpaceExtension(runtime, "seed", id, options);
  NodeFS.writeFileSync(NodePath.join(seed, ".env"), "ignored");
  const bare = NodePath.join(runtime, "remotes", `${id}.git`);
  NodeFS.mkdirSync(NodePath.dirname(bare), { recursive: true });
  const env = {
    PATH: process.env["PATH"],
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@localhost",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@localhost",
  };
  for (const args of [
    ["init", "--quiet", "--initial-branch=main"],
    ["add", "--all"],
    ["commit", "--quiet", "-m", "Seed"],
  ]) {
    NodeChildProcess.execFileSync("git", args, { cwd: seed, env });
  }
  NodeChildProcess.execFileSync("git", ["clone", "--quiet", "--bare", seed, bare], {
    cwd: runtime,
    env,
  });
  return bare;
};

const fakeSsh = (
  runtime: string,
  expected: { readonly home: string; readonly authSock: string },
  routes: ReadonlyArray<{
    readonly target: string;
    readonly port?: string;
    readonly repoPath: string;
    readonly bare: string;
  }>,
) => {
  const bin = NodePath.join(runtime, "ssh-bin");
  const calls = NodePath.join(runtime, "ssh-calls");
  NodeFS.mkdirSync(bin);
  const cases = routes
    .map(
      ({ target, port = "", repoPath, bare }) =>
        `  ${JSON.stringify(`${target}|${port}|git-upload-pack '${repoPath}'`)}) exec git-upload-pack ${JSON.stringify(bare)} ;;`,
    )
    .join("\n");
  NodeFS.writeFileSync(
    NodePath.join(bin, "ssh"),
    `#!/bin/sh
PATH=${JSON.stringify(process.env["PATH"] ?? "")}
test "$GIT_CONFIG_GLOBAL" = /dev/null || { echo "bad GIT_CONFIG_GLOBAL" >&2; exit 2; }
test "$GIT_CONFIG_NOSYSTEM" = 1 || { echo "bad GIT_CONFIG_NOSYSTEM" >&2; exit 2; }
test "$GIT_TERMINAL_PROMPT" = 0 || { echo "bad GIT_TERMINAL_PROMPT" >&2; exit 2; }
test "$GIT_ALLOW_PROTOCOL" = ssh || { echo "bad GIT_ALLOW_PROTOCOL=$GIT_ALLOW_PROTOCOL" >&2; exit 2; }
test "$SSH_ASKPASS_REQUIRE" = never || { echo "bad SSH_ASKPASS_REQUIRE" >&2; exit 2; }
test "$HOME" = ${JSON.stringify(expected.home)} || { echo "bad HOME=$HOME" >&2; exit 2; }
test "$SSH_AUTH_SOCK" = ${JSON.stringify(expected.authSock)} || { echo "bad SSH_AUTH_SOCK=$SSH_AUTH_SOCK" >&2; exit 2; }
test -z "$GITHUB_TOKEN" && test -z "$GIT_ASKPASS" && test -z "$SSH_ASKPASS" && test -z "$GIT_SSH" || { echo "leaked env" >&2; exit 2; }
batch=0
no_update=0
port=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o)
      if [ "$2" = "BatchMode=yes" ]; then batch=1; fi
      if [ "$2" = "UpdateHostKeys=no" ]; then no_update=1; fi
      shift 2
      ;;
    -oBatchMode=yes)
      batch=1
      shift
      ;;
    -oUpdateHostKeys=no)
      no_update=1
      shift
      ;;
    -p)
      port="$2"
      shift 2
      ;;
    --)
      shift
      break
      ;;
    -*)
      shift
      ;;
    *)
      break
      ;;
  esac
done
test "$batch" = 1 || { echo "missing BatchMode=yes" >&2; exit 2; }
test "$no_update" = 1 || { echo "missing UpdateHostKeys=no" >&2; exit 2; }
target="$1"
cmd="$2"
entry="$target|$port|$cmd"
printf '%s\\n' "$entry" >> ${JSON.stringify(calls)}
case "$target" in
  git@unknown.invalid)
    echo "Host key verification failed." >&2
    exit 255
    ;;
  git@denied.invalid)
    echo "git@denied.invalid: Permission denied (publickey). leaked-stderr-marker" >&2
    exit 255
    ;;
esac
case "$entry" in
${cases}
  *)
    echo "fatal: repository not found" >&2
    exit 128
    ;;
esac
`,
    { mode: 0o700 },
  );
  return { bin, calls };
};

const fakeGit = (runtime: string, remotes: Readonly<Record<string, string>>) => {
  const bin = NodePath.join(runtime, "bin");
  const clones = NodePath.join(runtime, "clones");
  NodeFS.mkdirSync(bin);
  const cases = Object.entries(remotes)
    .map(([url, folder]) => `      ${JSON.stringify(url)}) cp -R ${JSON.stringify(folder)} "$2" ;;`)
    .join("\n");
  NodeFS.writeFileSync(
    NodePath.join(bin, "git"),
    `#!/bin/sh
PATH="${process.env["PATH"]}"
for arg do
  if [ "$arg" = clone ]; then
    test "$GIT_CONFIG_GLOBAL" = /dev/null && test "$GIT_CONFIG_NOSYSTEM" = 1 && test "$GIT_TERMINAL_PROMPT" = 0 && test "$GIT_ALLOW_PROTOCOL" = https || exit 1
    while [ "$#" -gt 2 ]; do shift; done
    printf '%s\\n' "$1" >> ${JSON.stringify(clones)}
    case "$1" in
${cases}
      *) exit 128 ;;
    esac
    mkdir "$2/.git"
    exit $?
  fi
done
exec git "$@"
`,
    { mode: 0o700 },
  );
  return { bin, clones };
};

describe("extension lifecycle and per-space setup", () => {
  it(
    "imports a folder as one disabled, undoable extension without running its code",
    SLOW,
    async () => {
      await withShortFolder(async (runtime) => {
        const home = NodePath.join(runtime, "home");
        const env = { XDG_RUNTIME_DIR: runtime };
        const marker = NodePath.join(runtime, "ran");
        const source = writeSpaceExtension(runtime, "library", "greeting", {
          name: "Greeting",
          code:
            `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "yes");\n` +
            simpleExtension("greeting", "Hello"),
        });
        gitIn(source, "init", "-q");
        NodeFS.writeFileSync(NodePath.join(source, ".env"), "ignored");
        NodeFS.mkdirSync(NodePath.join(source, "empty"));
        NodeFS.mkdirSync(NodePath.join(source, "node_modules"));
        NodeFS.writeFileSync(NodePath.join(source, "node_modules", "ignored"), "ignored");
        const root = NodePath.join(home, "spaces", "default", "extensions", "greeting");
        try {
          const { socket } = await startSpace(home, env);
          const imported = await un(
            home,
            ["run", "extensions.import", "--input", JSON.stringify({ source })],
            env,
          );
          expect(imported.code, imported.stderr).toBe(0);
          const change = JSON.parse(imported.stdout);
          expect(change).toMatchObject({ extension: "greeting", reviewed: false });
          expect(NodeFS.existsSync(NodePath.join(root, ".env"))).toBe(false);
          expect(NodeFS.existsSync(NodePath.join(root, "node_modules"))).toBe(false);
          await onSocket(
            socket,
            Effect.gen(function* () {
              expect(yield* statusOf("greeting")).toEqual({ source: "space", state: "disabled" });
              expect(NodeFS.existsSync(marker)).toBe(false);
              expect(yield* why(invoke("extensions.import", { source }))).toContain("already");
              const { diff } = yield* invoke<{ diff: string }>("extensions.diff", {
                change: change.id,
              });
              expect(diff).toContain("greeting.ping");
              yield* invoke("extensions.setEnabled", { id: "greeting", enabled: true });
              expect(yield* invoke("greeting.ping", {})).toBe("Hello");
              yield* invoke("extensions.undo", { change: change.id });
              expect(NodeFS.existsSync(root)).toBe(false);
              yield* gone("greeting");
            }),
          );
          expect(NodeFS.existsSync(marker)).toBe(true);
          expect(NodeFS.existsSync(NodePath.join(source, "extension.json"))).toBe(true);
        } finally {
          await stopSpace(home, env);
        }
      });
    },
  );

  it(
    "imports from GitHub and other HTTPS Git hosts without borrowing the user's Git settings or copying checkout metadata",
    SLOW,
    async () => {
      await withShortFolder(async (runtime) => {
        const home = NodePath.join(runtime, "home");
        const library = (id: string) =>
          writeSpaceExtension(runtime, "library", id, { code: simpleExtension(id, id) });
        const { bin, clones } = fakeGit(runtime, {
          "https://github.com/donnes/welcome.git": library("welcome"),
          "https://github.com/donnes/Greeter.git": library("greeter"),
          "https://github.com/donnes/notes.git": library("notes"),
          "https://git.example.test:8443/team/tools/kit.git": library("kit"),
          "https://code.example.test/~alice/My%20Project/_git/widgets": library("widgets"),
        });
        const env = { XDG_RUNTIME_DIR: runtime, PATH: `${bin}:${process.env["PATH"]}` };
        try {
          const { socket } = await startSpace(home, env);
          await onSocket(
            socket,
            Effect.gen(function* () {
              const change = yield* invoke("extensions.import", {
                source: "https://github.com/donnes/welcome/",
              });
              expect(change).toMatchObject({
                extension: "welcome",
                title: expect.stringContaining("donnes/welcome"),
                reviewed: false,
              });
              expect(yield* statusOf("welcome")).toEqual({ source: "space", state: "disabled" });
              const folder = NodePath.join(home, "spaces", "default", "extensions", "welcome");
              expect(NodeFS.readdirSync(folder).toSorted()).toEqual(["extension.json", "src"]);
              expect(
                yield* invoke("extensions.import", {
                  kind: "github",
                  source: " donnes/Greeter.git ",
                }),
              ).toMatchObject({ extension: "greeter", title: expect.stringContaining("GitHub") });
              expect(
                yield* invoke("extensions.import", {
                  kind: "github",
                  source: "https://github.com/donnes/notes",
                }),
              ).toMatchObject({ extension: "notes" });
              expect(
                yield* invoke("extensions.import", {
                  kind: "git",
                  source: "https://git.example.test:8443/team/tools/kit.git",
                }),
              ).toMatchObject({
                extension: "kit",
                title: expect.stringContaining("git.example.test:8443/team/tools/kit"),
              });
              expect(
                yield* invoke("extensions.import", {
                  source: "https://code.example.test/~alice/My Project/_git/widgets/",
                }),
              ).toMatchObject({ extension: "widgets" });
              for (const id of ["greeter", "notes", "kit", "widgets"]) {
                expect(yield* statusOf(id)).toEqual({ source: "space", state: "disabled" });
              }
            }),
          );
          expect(NodeFS.readFileSync(clones, "utf8").trim().split("\n")).toEqual([
            "https://github.com/donnes/welcome.git",
            "https://github.com/donnes/Greeter.git",
            "https://github.com/donnes/notes.git",
            "https://git.example.test:8443/team/tools/kit.git",
            "https://code.example.test/~alice/My%20Project/_git/widgets",
          ]);
        } finally {
          await stopSpace(home, env);
        }
      });
    },
  );

  it(
    "imports from SSH Git URLs (SCP-like and ssh://) non-interactively with local SSH agent access, disabled by default and undoable",
    SLOW,
    async () => {
      await withShortFolder(async (runtime) => {
        const home = NodePath.join(runtime, "home");
        const userHome = NodePath.join(runtime, "user-home");
        NodeFS.mkdirSync(userHome, { recursive: true });
        const authSock = NodePath.join(runtime, "agent.sock");
        const marker = NodePath.join(runtime, "ssh-ran");
        const alpha = bareExtensionRepo(runtime, "alpha", {
          name: "Alpha",
          code:
            `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "yes");\n` +
            simpleExtension("alpha", "from-ssh"),
        });
        const beta = bareExtensionRepo(runtime, "beta", {
          code: simpleExtension("beta", "beta"),
        });
        const gamma = bareExtensionRepo(runtime, "gamma", {
          code: simpleExtension("gamma", "gamma"),
        });
        const secretExt = bareExtensionRepo(runtime, "secret-ext", {
          code: simpleExtension("secret-ext", "private-ok"),
        });
        const { bin, calls } = fakeSsh(runtime, { home: userHome, authSock }, [
          { target: "git@example.test", repoPath: "team/alpha.git", bare: alpha },
          {
            target: "git@git.example.test",
            port: "2222",
            repoPath: "/team/tools/beta.git",
            bare: beta,
          },
          { target: "code.example.test", repoPath: "/group/gamma", bare: gamma },
          { target: "git@private.test", repoPath: "org/secret-ext.git", bare: secretExt },
        ]);
        const env = {
          XDG_RUNTIME_DIR: runtime,
          HOME: userHome,
          SSH_AUTH_SOCK: authSock,
          GITHUB_TOKEN: "must-not-leak-token",
          GIT_ASKPASS: "/bin/false",
          SSH_ASKPASS: "/bin/false",
          GIT_SSH: "/bin/false",
          PATH: `${bin}:${process.env["PATH"]}`,
        };
        try {
          const { socket } = await startSpace(home, env);
          await onSocket(
            socket,
            Effect.gen(function* () {
              const agent: Caller = { who: "agent", level: "full-access" };
              expect(
                yield* why(
                  invokeAs(agent, "extensions.import", {
                    kind: "git",
                    source: "git@example.test:team/alpha.git",
                  }),
                ),
              ).toContain("not available to agents");
              const threaded: Caller = {
                who: "person",
                level: "full-access",
                thread: "thread-1",
              };
              expect(
                yield* why(
                  invokeAs(threaded, "extensions.import", {
                    kind: "git",
                    source: "ssh://git@git.example.test:2222/team/tools/beta.git",
                  }),
                ),
              ).toContain("local person");
              const automation: Caller = { who: "automation", level: "full-access" };
              expect(
                yield* why(
                  invokeAs(automation, "extensions.import", {
                    source: "git@example.test:team/alpha.git",
                  }),
                ),
              ).toContain("local person");
              const autoCaller: Caller = { who: "person", level: "auto" };
              expect(
                (yield* Effect.flip(
                  invokeAs(autoCaller, "extensions.import", {
                    source: "git@example.test:team/alpha.git",
                  }),
                ))._tag,
              ).toBe("CommandNotAllowed");
              const reader: Caller = { who: "person", level: "read-only" };
              expect(
                (yield* Effect.flip(
                  invokeAs(reader, "extensions.import", {
                    source: "git@example.test:team/alpha.git",
                  }),
                ))._tag,
              ).toBe("CommandNotAllowed");
              expect(NodeFS.existsSync(calls)).toBe(false);

              const first = yield* invoke<{ readonly id: string; readonly extension: string }>(
                "extensions.import",
                {
                  kind: "git",
                  source: "git@example.test:team/alpha.git",
                },
              );
              expect(first).toMatchObject({
                extension: "alpha",
                title: "Import example.test/team/alpha from Git",
                reviewed: false,
              });
              expect(yield* statusOf("alpha")).toEqual({ source: "space", state: "disabled" });
              expect(NodeFS.existsSync(marker)).toBe(false);
              const alphaFolder = NodePath.join(home, "spaces", "default", "extensions", "alpha");
              expect(NodeFS.readdirSync(alphaFolder).toSorted()).toEqual(["extension.json", "src"]);
              expect(NodeFS.existsSync(NodePath.join(alphaFolder, ".env"))).toBe(false);

              expect(
                yield* invoke("extensions.import", {
                  kind: "git",
                  source: "ssh://git@git.example.test:2222/team/tools/beta.git",
                }),
              ).toMatchObject({
                extension: "beta",
                title: "Import git.example.test:2222/team/tools/beta from Git",
              });
              expect(
                yield* invoke("extensions.import", {
                  source: "ssh://code.example.test/group/gamma/",
                }),
              ).toMatchObject({
                extension: "gamma",
                title: "Import code.example.test/group/gamma from Git",
              });
              expect(
                yield* invoke("extensions.import", {
                  source: "git@private.test:org/secret-ext.git",
                }),
              ).toMatchObject({
                extension: "secret-ext",
                title: "Import private.test/org/secret-ext from Git",
              });
              for (const id of ["beta", "gamma", "secret-ext"]) {
                expect(yield* statusOf(id)).toEqual({ source: "space", state: "disabled" });
              }

              yield* invoke("extensions.setEnabled", { id: "alpha", enabled: true });
              expect(yield* invoke("alpha.ping", {})).toBe("from-ssh");
              expect(NodeFS.existsSync(marker)).toBe(true);
              yield* invoke("extensions.undo", { change: first.id });
              expect(NodeFS.existsSync(alphaFolder)).toBe(false);
              yield* gone("alpha");

              const hostKeyError = yield* why(
                invoke("extensions.import", {
                  source: "git@unknown.invalid:team/blocked.git",
                }),
              );
              expect(hostKeyError).toContain("known_hosts");
              const authError = yield* why(
                invoke("extensions.import", {
                  source: "git@denied.invalid:team/private.git",
                }),
              );
              expect(authError).toContain("SSH key");
              expect(authError).not.toContain("leaked-stderr-marker");
              expect(yield* sourceOf("blocked")).toBeUndefined();
              expect(yield* sourceOf("private")).toBeUndefined();
            }),
          );
          expect(NodeFS.readFileSync(calls, "utf8").trim().split("\n")).toEqual([
            "git@example.test||git-upload-pack 'team/alpha.git'",
            "git@git.example.test|2222|git-upload-pack '/team/tools/beta.git'",
            "code.example.test||git-upload-pack '/group/gamma'",
            "git@private.test||git-upload-pack 'org/secret-ext.git'",
            "git@unknown.invalid||git-upload-pack 'team/blocked.git'",
            "git@denied.invalid||git-upload-pack 'team/private.git'",
          ]);
        } finally {
          await stopSpace(home, env);
        }
      });
    },
  );

  it("refuses unsafe extension imports before publishing files or running code", SLOW, async () => {
    await withShortFolder(async (runtime) => {
      const home = NodePath.join(runtime, "home");
      const env: Record<string, string> = { XDG_RUNTIME_DIR: runtime };
      const source = writeSpaceExtension(runtime, "library", "sample", {
        code: simpleExtension("sample", "example"),
      });
      const link = NodePath.join(source, "outside");
      NodeFS.symlinkSync(home, link);
      const { bin, clones } = fakeGit(runtime, {});
      env.PATH = `${bin}:${process.env["PATH"]}`;
      try {
        const { socket } = await startSpace(home, env);
        await onSocket(
          socket,
          Effect.gen(function* () {
            const agent: Caller = { who: "agent", level: "full-access" };
            expect(yield* why(invokeAs(agent, "extensions.import", { source }))).toContain(
              "not available to agents",
            );
            const threaded: Caller = { who: "person", level: "full-access", thread: "example" };
            expect(yield* why(invokeAs(threaded, "extensions.import", { source }))).toContain(
              "local person",
            );
            const reader: Caller = { who: "person", level: "read-only" };
            expect(
              (yield* Effect.flip(invokeAs(reader, "extensions.import", { source })))._tag,
            ).toBe("CommandNotAllowed");
            expect(
              yield* why(
                invoke("extensions.import", { source: NodePath.join(runtime, "threads") }),
              ),
            ).toContain("already");
            for (const [kind, input, reason] of [
              [undefined, "http://example.test/user/repo", "HTTPS"],
              [undefined, "donnes/sample", "absolute folder path"],
              [undefined, "git@example.test:team/sample.git?ref=main", "query"],
              ["folder", "https://github.com/donnes/sample", "absolute folder path"],
              ["folder", "donnes/sample", "absolute folder path"],
              ["git", source, "Git URL"],
              ["git", "donnes/sample", "Git URL"],
              ["git", "http://example.test/team/sample.git", "HTTPS"],
              ["git", "git://example.test/team/sample.git", "HTTPS"],
              ["git", "file:///srv/team/sample.git", "HTTPS"],
              ["git", "ext::sh -c touch% /tmp/pwned", "HTTPS"],
              ["git", "--upload-pack=touch /tmp/pwned", "Git URL"],
              ["git", "-oProxyCommand=x:team/sample.git", "Git URL"],
              ["git", "ssh://-oProxyCommand=x/team/sample.git", "Git URL"],
              ["git", "ssh://-user@example.test/team/sample.git", "Git URL"],
              ["git", "ssh://git@-example.test/team/sample.git", "Git URL"],
              ["git", "git@-example.test:team/sample.git", "Git URL"],
              ["git", "git@example.test:-oProxyCommand=x/sample.git", "Git URL"],
              ["git", "git@example.test:team/../sample.git", "Git URL"],
              ["git", "ssh://git@example.test/team/../sample.git", "Git URL"],
              ["git", "https://user:s3cret-token@example.test/team/sample.git", "username"],
              ["git", "https://s3cret-token@example.test/team/sample.git", "username"],
              ["git", "ssh://git:s3cret-pass@example.test/team/sample.git", "password"],
              ["git", "ssh://git:@example.test/team/sample.git", "password"],
              ["git", "git:s3cret-pass@example.test:team/sample.git", "password"],
              ["git", "https://example.test/team/sample.git?token=s3cret-query", "query"],
              ["git", "ssh://git@example.test/team/sample.git?token=s3cret-query", "query"],
              ["git", "git@example.test:team/sample.git?token=s3cret-query", "query"],
              ["git", "git@example.test:team/sample.git#main", "query"],
              ["git", "https://example.test/", "repository path"],
              ["git", "ssh://git@example.test/", "repository path"],
              ["git", "git@example.test:", "repository path"],
              ["github", source, "owner/repo"],
              ["github", "https://example.test/donnes/sample", "owner/repo"],
              ["github", "https://github.com/donnes/sample/tree/main", "owner/repo"],
              ["github", "donnes/sample/extra", "owner/repo"],
              ["github", "-donnes/sample", "owner/repo"],
            ] as const) {
              const call = kind === undefined ? { source: input } : { kind, source: input };
              const message = yield* why(invoke("extensions.import", call));
              expect(message, `${kind} ${input}`).toContain(reason);
              expect(message, `${kind} ${input}`).not.toContain("s3cret");
            }
            expect(
              yield* why(
                invoke("extensions.import", {
                  source: "https://github.com/donnes/my_extension.git",
                }),
              ),
            ).toContain("folder name");
            expect(yield* why(invoke("extensions.import", { source }))).toContain("symbolic link");
            NodeFS.unlinkSync(link);
            NodeFS.writeFileSync(
              NodePath.join(source, "extension.json"),
              JSON.stringify({
                name: "Sample",
                version: "1.0.0",
                entry: "../elsewhere.ts",
              }),
            );
            expect(yield* why(invoke("extensions.import", { source }))).toContain("entry");
            expect(yield* sourceOf("sample")).toBeUndefined();
            expect(
              NodeFS.existsSync(NodePath.join(home, "spaces", "default", "extensions", "sample")),
            ).toBe(false);
          }),
        );
        expect(NodeFS.existsSync(clones)).toBe(false);
      } finally {
        await stopSpace(home, env);
      }
    });
  });

  it(
    "removes an extension added by hand, whether or not it was ever recorded, as a change undo brings back with its ignored files and nested repositories, and refuses built-ins, files, thread agents and callers below full access",
    SLOW,
    async () => {
      await withShortFolder(async (runtime) => {
        const home = NodePath.join(runtime, "home");
        const env = { XDG_RUNTIME_DIR: runtime };
        const beforeRecording = writeSpaceExtension(home, "default", "handmade", {
          code: simpleExtension("handmade", "pong"),
          description: "Answers pong",
        });
        const ignored = NodePath.join(beforeRecording, "node_modules", "dep");
        NodeFS.mkdirSync(ignored, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(ignored, "index.js"), "module.exports = 1;\n");
        nestedRepository(NodePath.join(beforeRecording, "vendor", "lib"));
        const original = filesOf(beforeRecording);
        const strayFile = NodePath.join(home, "spaces", "default", "extensions", "stray");
        NodeFS.writeFileSync(strayFile, "not an extension");

        try {
          const info = await startSpace(home, env);
          const result = await onSocket(
            info.socket,
            Effect.gen(function* () {
              const person: Caller = { who: "person", level: "full-access" };

              yield* active("handmade");
              const listed = (yield* invoke<ReadonlyArray<ExtensionStatus>>(
                "extensions.list",
                {},
              )).find(({ id }) => id === "handmade");
              const threadAgent: Caller = {
                who: "agent",
                level: "full-access",
                thread: "thread-1",
              };
              const refusals = {
                threadAgent: yield* why(removeAs(threadAgent, "handmade")),
                threadAgentKeep: yield* why(
                  invokeAs(threadAgent, "extensions.keep", { change: "0".repeat(40) }),
                ),
                threadAgentUndo: yield* why(
                  invokeAs(threadAgent, "extensions.undo", { change: "0".repeat(40) }),
                ),
                recordingStarted: NodeFS.existsSync(
                  NodePath.join(home, "spaces", "default", "extensions", ".git"),
                ),
                builtIn: yield* why(removeAs(person, "themes")),
                belowFullAccess: (yield* Effect.flip(
                  removeAs({ who: "person", level: "auto" }, "handmade"),
                ))._tag,
                unknown: yield* why(removeAs(person, "no-such-extension")),
                notAFolder: yield* why(removeAs(person, "stray")),
                fileKept: NodeFS.existsSync(strayFile),
                folderKept: NodeFS.existsSync(beforeRecording),
              };

              const removal = yield* removeAs({ who: "agent", level: "full-access" }, "handmade");
              yield* gone("handmade");
              const afterRemoval = {
                folder: NodeFS.existsSync(beforeRecording),
                command: (yield* Effect.flip(invoke("handmade.ping", {})))._tag,
              };
              yield* invoke("extensions.undo", { change: removal.id });
              yield* active("handmade");
              const afterUndo = {
                files: filesOf(beforeRecording),
                command: yield* invoke<string>("handmade.ping", {}),
              };

              const neverRecorded = writeSpaceExtension(home, "default", "unrecorded", {
                code: simpleExtension("unrecorded", "still here"),
              });
              yield* active("unrecorded");
              const second = yield* removeAs(person, "unrecorded");
              yield* gone("unrecorded");
              const unrecordedFolderAfterRemoval = NodeFS.existsSync(neverRecorded);
              yield* invoke("extensions.undo", { change: second.id });
              yield* active("unrecorded");

              const removedFolders = NodePath.join(
                home,
                "spaces",
                "default",
                "data",
                "extensions",
                "removed",
              );
              const emptyAfterUndo = NodeFS.readdirSync(removedFolders);
              const bulk = Array.from({ length: 21 }, (_, index) => `bulk-${index + 10}`);
              for (const id of bulk) {
                const root = NodePath.join(home, "spaces", "default", "extensions", id);
                NodeFS.mkdirSync(root);
                NodeFS.writeFileSync(NodePath.join(root, "notes.md"), id);
                yield* removeAs(person, id);
              }
              const keptFolders = NodeFS.readdirSync(removedFolders)
                .map((name) => name.slice(0, "bulk-00".length))
                .toSorted();

              return {
                emptyAfterUndo,
                keptFolders: { all: keptFolders, expected: bulk.slice(1) },
                description: listed?.description,
                refusals,
                title: removal.title,
                afterRemoval,
                afterUndo,
                unrecordedFolderAfterRemoval,
                unrecordedAfterUndo: yield* invoke<string>("unrecorded.ping", {}),
              };
            }),
          );

          expect(result.keptFolders.all).toEqual(result.keptFolders.expected);
          expect(result).toMatchObject({
            emptyAfterUndo: [],
            description: "Answers pong",
            refusals: {
              builtIn:
                "extensions.remove failed: themes is built in, so it cannot be removed. Disable it instead.",
              threadAgent:
                "extensions.remove failed: A thread's agent cannot remove an extension. Ask the person to remove it.",
              threadAgentKeep:
                "extensions.keep failed: A thread's agent cannot mark a change reviewed. Ask the person to review it.",
              threadAgentUndo:
                "extensions.undo failed: A thread's agent cannot undo a change. Ask the person to undo it.",
              recordingStarted: false,
              belowFullAccess: "CommandNotAllowed",
              unknown:
                "extensions.remove failed: No extension named no-such-extension in the space's extension folder.",
              notAFolder: `extensions.remove failed: ${strayFile} is not a folder, so it is not an extension. Delete it yourself.`,
              fileKept: true,
              folderKept: true,
            },
            title: "Remove handmade",
            afterRemoval: { folder: false, command: "CommandNotFound" },
            afterUndo: { files: original, command: "pong" },
            unrecordedFolderAfterRemoval: false,
            unrecordedAfterUndo: "still here",
          });
        } finally {
          await stopSpace(home, env);
        }
      });
    },
  );

  it(
    "refuses to remove an extension an enabled one requires unless a built-in takes its place",
    SLOW,
    async () => {
      await withShortFolder(async (runtime) => {
        const home = NodePath.join(runtime, "home");
        const env = { XDG_RUNTIME_DIR: runtime };
        const baseRoot = writeSpaceExtension(home, "default", "dep-base", {
          code: simpleExtension("dep-base", "base"),
        });
        writeSpaceExtension(home, "default", "dep-child", {
          code: simpleExtension("dep-child", "child"),
          requires: ["dep-base"],
        });
        writeSpaceExtension(home, "default", "machines", {
          code: simpleExtension("machines", "override"),
        });

        try {
          const info = await startSpace(home, env);
          const result = await onSocket(
            info.socket,
            Effect.gen(function* () {
              const person: Caller = { who: "person", level: "full-access" };
              yield* active("dep-child");

              const required = yield* why(removeAs(person, "dep-base"));
              const requiredFolderKept = NodeFS.existsSync(baseRoot);

              const overriding = yield* sourceOf("machines");
              yield* removeAs(person, "machines");
              yield* waitForExtension((all) => all.get("machines")?.source === "builtin");

              yield* invoke("extensions.setEnabled", { id: "dep-child", enabled: false });
              yield* removeAs(person, "dep-base");

              return {
                required,
                requiredFolderKept,
                overriding,
                afterOverrideRemoved: yield* sourceOf("machines"),
                removedOnceNothingRequiresIt: !NodeFS.existsSync(baseRoot),
              };
            }),
          );

          expect(result).toEqual({
            required:
              "extensions.remove failed: dep-base cannot be removed while an enabled extension requires it. Disable or remove that extension first.",
            requiredFolderKept: true,
            overriding: "space",
            afterOverrideRemoved: "builtin",
            removedOnceNothingRequiresIt: true,
          });
        } finally {
          await stopSpace(home, env);
        }
      });
    },
  );

  it(
    "reaches a removed extension's folder only inside the space's removal folder, to prune it or to bring it back",
    SLOW,
    async () => {
      await withShortFolder(async (runtime) => {
        const home = NodePath.join(runtime, "home");
        const env = { XDG_RUNTIME_DIR: runtime };
        const extensions = NodePath.join(home, "spaces", "default", "extensions");
        writeSpaceExtension(home, "default", "pruned", { code: simpleExtension("pruned", "one") });
        const undone = writeSpaceExtension(home, "default", "undone", {
          code: simpleExtension("undone", "two"),
        });
        const outside = (name: string) => {
          const folder = NodePath.join(runtime, "outside", name);
          NodeFS.mkdirSync(folder, { recursive: true });
          NodeFS.writeFileSync(NodePath.join(folder, "keep.txt"), name);
          return folder;
        };
        const prunedTarget = outside("pruned-target");
        const undoneTarget = outside("undone-target");
        const pointAt = (change: string, folder: string) =>
          inStore(
            home,
            `UPDATE store_documents SET data = json_set(data, '$.folder', ?)
              WHERE extension_id = 'extensions' AND collection = 'removals' AND key = ?`,
            folder,
            change,
          );

        try {
          const info = await startSpace(home, env);
          const result = await onSocket(
            info.socket,
            Effect.gen(function* () {
              const person: Caller = { who: "person", level: "full-access" };
              yield* active("undone");

              pointAt((yield* removeAs(person, "pruned")).id, prunedTarget);
              for (let index = 0; index < REMOVED_KEPT - 1; index++) {
                const root = NodePath.join(extensions, `bulk-${index + 10}`);
                NodeFS.mkdirSync(root);
                NodeFS.writeFileSync(NodePath.join(root, "notes.md"), "notes");
                yield* removeAs(person, `bulk-${index + 10}`);
              }
              const last = yield* removeAs(person, "undone");
              pointAt(last.id, undoneTarget);
              yield* invoke("extensions.undo", { change: last.id });

              return {
                prunedTargetKept: NodeFS.existsSync(NodePath.join(prunedTarget, "keep.txt")),
                undoneTargetKept: NodeFS.existsSync(NodePath.join(undoneTarget, "keep.txt")),
                broughtBack: NodeFS.readdirSync(undone).toSorted(),
              };
            }),
          );

          expect(result).toEqual({
            prunedTargetKept: true,
            undoneTargetKept: true,
            broughtBack: ["extension.json", "src"],
          });
        } finally {
          await stopSpace(home, env);
        }
      });
    },
  );

  it(
    "brings a disabled extension back disabled when its removal is undone, also over the built-in it replaced and after its folder was pruned",
    SLOW,
    async () => {
      await withShortFolder(async (runtime) => {
        const home = NodePath.join(runtime, "home");
        const env = { XDG_RUNTIME_DIR: runtime };
        const extensions = NodePath.join(home, "spaces", "default", "extensions");
        for (const id of ["quiet", "tailscale", "pruned"]) {
          writeSpaceExtension(home, "default", id, { code: simpleExtension(id, "pong") });
        }

        try {
          const info = await startSpace(home, env);
          const result = await onSocket(
            info.socket,
            Effect.gen(function* () {
              const person: Caller = { who: "person", level: "full-access" };
              const removeDisabled = Effect.fnUntraced(function* (id: string) {
                yield* active(id);
                yield* invoke("extensions.setEnabled", { id, enabled: false });
                return yield* removeAs(person, id);
              });

              const removal = yield* removeDisabled("quiet");
              yield* invoke("extensions.undo", { change: removal.id });
              yield* waitForExtension((all) => all.has("quiet"));
              const back = yield* statusOf("quiet");
              const command = (yield* Effect.flip(invoke("quiet.ping", {})))._tag;
              const enabledAgain = (yield* invoke<ExtensionStatus>("extensions.setEnabled", {
                id: "quiet",
                enabled: true,
              })).state;

              const replacing = yield* removeDisabled("tailscale");
              yield* invoke("extensions.undo", { change: replacing.id });
              yield* waitForExtension((all) => all.get("tailscale")?.source === "space");
              const overBuiltIn = yield* statusOf("tailscale");

              const pruned = yield* removeDisabled("pruned");
              yield* gone("pruned");
              for (let index = 0; index < REMOVED_KEPT; index++) {
                const root = NodePath.join(extensions, `bulk-${index + 10}`);
                NodeFS.mkdirSync(root);
                NodeFS.writeFileSync(NodePath.join(root, "notes.md"), "notes");
                yield* removeAs(person, `bulk-${index + 10}`);
              }
              yield* invoke("extensions.undo", { change: pruned.id });
              yield* waitForExtension((all) => all.has("pruned"));

              return {
                state: back.state,
                command,
                enabledAgain,
                overBuiltIn,
                afterPruning: yield* statusOf("pruned"),
              };
            }),
          );

          expect(result).toEqual({
            state: "disabled",
            command: "CommandNotFound",
            enabledAgain: "active",
            overBuiltIn: { source: "space", state: "disabled" },
            afterPruning: { source: "space", state: "disabled" },
          });
        } finally {
          await stopSpace(home, env);
        }
      });
    },
  );

  it(
    "refuses to undo a removal while an extension with that id exists again, and undoes it once that one is removed",
    SLOW,
    async () => {
      await withShortFolder(async (runtime) => {
        const home = NodePath.join(runtime, "home");
        const env = { XDG_RUNTIME_DIR: runtime };
        writeSpaceExtension(home, "default", "twice", { code: simpleExtension("twice", "first") });

        try {
          const info = await startSpace(home, env);
          const result = await onSocket(
            info.socket,
            Effect.gen(function* () {
              const person: Caller = { who: "person", level: "full-access" };
              yield* active("twice");
              const removal = yield* removeAs(person, "twice");
              yield* gone("twice");

              writeSpaceExtension(home, "default", "twice", {
                code: simpleExtension("twice", "second"),
              });
              yield* active("twice");
              const recreated = yield* removeAs(person, "twice");
              yield* gone("twice");
              yield* invoke("extensions.undo", { change: recreated.id });
              yield* active("twice");
              const refused = yield* why(invoke("extensions.undo", { change: removal.id }));
              const stillThere = yield* invoke<string>("twice.ping", {});

              yield* removeAs(person, "twice");
              yield* gone("twice");
              yield* invoke("extensions.undo", { change: removal.id });
              yield* active("twice");

              return { refused, stillThere, undone: yield* invoke<string>("twice.ping", {}) };
            }),
          );

          expect(result).toEqual({
            refused: "extensions.undo failed: twice exists again. Remove it before undoing.",
            stillThere: "second",
            undone: "first",
          });
        } finally {
          await stopSpace(home, env);
        }
      });
    },
  );

  it(
    "leaves an extension and its history as they were when its removal cannot be stored",
    SLOW,
    async () => {
      await withShortFolder(async (runtime) => {
        const home = NodePath.join(runtime, "home");
        const env = { XDG_RUNTIME_DIR: runtime };
        const extensions = NodePath.join(home, "spaces", "default", "extensions");
        const root = writeSpaceExtension(home, "default", "stays", {
          code: simpleExtension("stays", "pong"),
        });
        const original = filesOf(root);
        writeSpaceExtension(home, "default", "stays-off", {
          code: simpleExtension("stays-off", "pong"),
        });

        try {
          const info = await startSpace(home, env);
          const result = await onSocket(
            info.socket,
            Effect.gen(function* () {
              const person: Caller = { who: "person", level: "full-access" };
              yield* active("stays");
              yield* active("stays-off");
              yield* invoke("extensions.setEnabled", { id: "stays-off", enabled: false });

              inStore(
                home,
                `CREATE TRIGGER refuse_removals BEFORE INSERT ON store_documents
                  WHEN NEW.collection = 'removals'
                  BEGIN SELECT RAISE(ABORT, 'refused by the test'); END`,
              );
              const refused = yield* why(removeAs(person, "stays"));
              yield* Effect.flip(removeAs(person, "stays-off"));
              yield* waitForExtension((all) => all.get("stays-off")?.state === "disabled");
              const afterRefusal = {
                files: filesOf(root),
                keptFolders: NodeFS.readdirSync(
                  NodePath.join(home, "spaces", "default", "data", "extensions", "removed"),
                ),
                history: gitIn(extensions, "log", "--format=%s").split("\n"),
                unrecorded: (yield* invoke<{ diff: string }>("extensions.diff", {})).diff,
                disabledOne: yield* statusOf("stays-off"),
              };

              inStore(home, "DROP TRIGGER refuse_removals");
              const removal = yield* removeAs(person, "stays");
              yield* gone("stays");
              yield* invoke("extensions.undo", { change: removal.id });
              yield* active("stays");

              return { refused, afterRefusal, later: yield* invoke<string>("stays.ping", {}) };
            }),
          );

          expect(result).toEqual({
            refused: "extensions.remove failed: The store failed: Failed to execute statement",
            afterRefusal: {
              files: original,
              keptFolders: [],
              history: ["Start recording changes"],
              unrecorded: "",
              disabledOne: { source: "space", state: "disabled" },
            },
            later: "pong",
          });
        } finally {
          await stopSpace(home, env);
        }
      });
    },
  );

  it(
    "enforces foundations, dependency integrity, restart persistence, safe rollback and space isolation",
    SLOW,
    async () => {
      await withShortFolder(async (runtime) => {
        const home = NodePath.join(runtime, "home");
        const env = { XDG_RUNTIME_DIR: runtime };

        try {
          let defaultInfo = await startSpace(home, env);

          // 1. Verify extensions.list additive fields and foundation/dependency guards.
          const initial = await onSocket(
            defaultInfo.socket,
            Effect.gen(function* () {
              const list = yield* invoke<ReadonlyArray<ExtensionStatus>>("extensions.list", {});
              const byId = new Map<string, ExtensionStatus>(list.map((each) => [each.id, each]));

              const foundationRefusals = yield* Effect.forEach(
                [
                  "browser",
                  "extensions",
                  "settings",
                  "spaces",
                  "themes",
                  "threads",
                  "projects",
                  "git",
                ],
                (id) =>
                  Effect.map(
                    why(invoke("extensions.setEnabled", { id, enabled: false })),
                    (message) => [id, message] as const,
                  ),
              );

              const machinesBlocked = yield* why(
                invoke("extensions.setEnabled", { id: "machines", enabled: false }),
              );
              const sourceControlBlocked = yield* why(
                invoke("extensions.setEnabled", { id: "source-control", enabled: false }),
              );

              // Disable tailscale first, then machines becomes disableable.
              const tailscaleDisabled = yield* invoke<ExtensionStatus>("extensions.setEnabled", {
                id: "tailscale",
                enabled: false,
              });
              const afterTailscale = new Map<string, ExtensionStatus>(
                (yield* invoke<ReadonlyArray<ExtensionStatus>>("extensions.list", {})).map(
                  (each) => [each.id, each],
                ),
              );
              const machinesDisabled = yield* invoke<ExtensionStatus>("extensions.setEnabled", {
                id: "machines",
                enabled: false,
              });
              const machinesCmdGone = yield* Effect.flip(invoke("machines.status", {}));
              const tailscaleEnableBlocked = yield* why(
                invoke("extensions.setEnabled", { id: "tailscale", enabled: true }),
              );

              // Re-enable in dependency order: machines first, then tailscale.
              const machinesEnabled = yield* invoke<ExtensionStatus>("extensions.setEnabled", {
                id: "machines",
                enabled: true,
              });
              const tailscaleEnabled = yield* invoke<ExtensionStatus>("extensions.setEnabled", {
                id: "tailscale",
                enabled: true,
              });
              const afterRestore = new Map<string, ExtensionStatus>(
                (yield* invoke<ReadonlyArray<ExtensionStatus>>("extensions.list", {})).map(
                  (each) => [each.id, each],
                ),
              );

              return {
                allHaveFlags: list.every(
                  (each) =>
                    typeof each.enabled === "boolean" && typeof each.canDisable === "boolean",
                ),
                foundations: [
                  "browser",
                  "extensions",
                  "settings",
                  "spaces",
                  "themes",
                  "threads",
                  "projects",
                  "git",
                ].map((id) => ({
                  id,
                  enabled: byId.get(id)?.enabled,
                  canDisable: byId.get(id)?.canDisable,
                })),
                failed: list.filter((each) => each.state === "failed").map((each) => each.id),
                machinesInitialCanDisable: byId.get("machines")?.canDisable,
                sourceControlInitialCanDisable: byId.get("source-control")?.canDisable,
                tailscaleInitialCanDisable: byId.get("tailscale")?.canDisable,
                inboxInitialCanDisable: byId.get("inbox")?.canDisable,
                foundationRefusals: Object.fromEntries(foundationRefusals),
                machinesBlocked,
                sourceControlBlocked,
                tailscaleDisabled,
                machinesAfterTailscaleCanDisable: afterTailscale.get("machines")?.canDisable,
                machinesDisabled,
                machinesCmdGoneTag: machinesCmdGone._tag,
                tailscaleEnableBlocked,
                machinesEnabled,
                tailscaleEnabled,
                machinesAfterRestoreCanDisable: afterRestore.get("machines")?.canDisable,
              };
            }),
          );

          expect(initial.allHaveFlags).toBe(true);
          expect(initial.failed).toEqual([]);
          for (const entry of initial.foundations) {
            expect(entry).toEqual({ id: entry.id, enabled: true, canDisable: false });
          }
          expect(initial.machinesInitialCanDisable).toBe(false);
          expect(initial.sourceControlInitialCanDisable).toBe(false);
          expect(initial.tailscaleInitialCanDisable).toBe(true);
          expect(initial.inboxInitialCanDisable).toBe(true);
          expect(initial.foundationRefusals["browser"]).toContain("required foundation");
          expect(initial.foundationRefusals["extensions"]).toContain("required foundation");
          expect(initial.foundationRefusals["spaces"]).toContain("required foundation");
          expect(initial.foundationRefusals["themes"]).toContain("required foundation");
          expect(initial.foundationRefusals["threads"]).toContain("required foundation");
          expect(initial.foundationRefusals["projects"]).toContain("threads");
          expect(initial.foundationRefusals["git"]).toContain("threads");
          expect(initial.machinesBlocked).toContain("tailscale");
          expect(initial.sourceControlBlocked).toContain("github");
          expect(initial.tailscaleDisabled.state).toBe("disabled");
          expect(initial.tailscaleDisabled.enabled).toBe(false);
          expect(initial.machinesAfterTailscaleCanDisable).toBe(true);
          expect(initial.machinesDisabled.state).toBe("disabled");
          expect(initial.machinesDisabled.enabled).toBe(false);
          expect(initial.machinesCmdGoneTag).toBe("CommandNotFound");
          expect(initial.tailscaleEnableBlocked).toContain("machines");
          expect(initial.machinesEnabled.state).toBe("active");
          expect(initial.machinesEnabled.enabled).toBe(true);
          expect(initial.tailscaleEnabled.state).toBe("active");
          expect(initial.tailscaleEnabled.enabled).toBe(true);
          expect(initial.machinesAfterRestoreCanDisable).toBe(false);

          // 2. Add space extensions with manifest `requires` and test disable, edit-while-disabled,
          //    non-destructive files, restart persistence, and safe rollback.
          const baseRoot = writeSpaceExtension(home, "default", "dep-base", {
            code: simpleExtension("dep-base", "base-v1"),
          });
          writeSpaceExtension(home, "default", "dep-child", {
            code: simpleExtension("dep-child", "child-v1"),
            requires: ["dep-base"],
          });

          await onSocket(
            defaultInfo.socket,
            waitForExtension(
              (all) =>
                all.get("dep-base")?.state === "active" && all.get("dep-child")?.state === "active",
            ),
          );

          const beforeRestart = await onSocket(
            defaultInfo.socket,
            Effect.gen(function* () {
              const baseBefore = (yield* invoke<ReadonlyArray<ExtensionStatus>>(
                "extensions.list",
                {},
              )).find((each) => each.id === "dep-base");
              const baseBlocked = yield* why(
                invoke("extensions.setEnabled", { id: "dep-base", enabled: false }),
              );
              const childDisabled = yield* invoke<ExtensionStatus>("extensions.setEnabled", {
                id: "dep-child",
                enabled: false,
              });
              const baseDisabled = yield* invoke<ExtensionStatus>("extensions.setEnabled", {
                id: "dep-base",
                enabled: false,
              });
              const inboxDisabled = yield* invoke<ExtensionStatus>("extensions.setEnabled", {
                id: "inbox",
                enabled: false,
              });
              const inboxCmdGone = yield* Effect.flip(invoke("inbox.list", {}));
              const childReenableBlocked = yield* why(
                invoke("extensions.setEnabled", { id: "dep-child", enabled: true }),
              );

              // Break dep-base on disk; trying to enable it must fail and roll back cleanly.
              NodeFS.writeFileSync(
                NodePath.join(baseRoot, "src", "index.ts"),
                failingExtension("dep-base"),
              );
              // Editing manifest while disabled updates metadata without activating the extension.
              NodeFS.writeFileSync(
                NodePath.join(baseRoot, "extension.json"),
                JSON.stringify({ name: "dep-base", version: "0.2.0" }, null, 2),
              );
              yield* waitForExtension((all) => all.get("dep-base")?.version === "0.2.0");
              const baseWhileDisabledEdit = (yield* invoke<ReadonlyArray<ExtensionStatus>>(
                "extensions.list",
                {},
              )).find((each) => each.id === "dep-base");
              const disabledIdempotent = yield* invoke<ExtensionStatus>("extensions.setEnabled", {
                id: "dep-base",
                enabled: false,
              });
              const unknownRefused = yield* why(
                invoke("extensions.setEnabled", { id: "no-such-ext", enabled: false }),
              );

              const brokenEnable = yield* why(
                invoke("extensions.setEnabled", { id: "dep-base", enabled: true }),
              );
              const leakedPing = yield* Effect.flip(invoke("dep-base.ping", {}));
              const baseAfterRollback = (yield* invoke<ReadonlyArray<ExtensionStatus>>(
                "extensions.list",
                {},
              )).find((each) => each.id === "dep-base");

              return {
                baseCanDisableWhileChildEnabled: baseBefore?.canDisable,
                baseBlocked,
                childDisabled,
                baseDisabled,
                inboxDisabled,
                inboxCmdGoneTag: inboxCmdGone._tag,
                childReenableBlocked,
                baseWhileDisabledEdit,
                disabledIdempotent,
                unknownRefused,
                brokenEnable,
                leakedPingTag: leakedPing._tag,
                baseAfterRollback,
              };
            }),
          );

          expect(beforeRestart.baseCanDisableWhileChildEnabled).toBe(false);
          expect(beforeRestart.baseBlocked).toContain("dep-child");
          expect(beforeRestart.childDisabled.state).toBe("disabled");
          expect(beforeRestart.baseDisabled.state).toBe("disabled");
          expect(beforeRestart.inboxDisabled.state).toBe("disabled");
          expect(beforeRestart.inboxCmdGoneTag).toBe("CommandNotFound");
          expect(beforeRestart.childReenableBlocked).toContain("dep-base");
          expect(beforeRestart.baseWhileDisabledEdit?.state).toBe("disabled");
          expect(beforeRestart.baseWhileDisabledEdit?.enabled).toBe(false);
          expect(beforeRestart.baseWhileDisabledEdit?.version).toBe("0.2.0");
          expect(beforeRestart.disabledIdempotent.state).toBe("disabled");
          expect(beforeRestart.disabledIdempotent.generation).toBe(
            beforeRestart.baseDisabled.generation,
          );
          expect(beforeRestart.unknownRefused).toContain("No extension named no-such-ext");
          expect(beforeRestart.brokenEnable).toContain("activation boom");
          expect(beforeRestart.leakedPingTag).toBe("CommandNotFound");
          expect(beforeRestart.baseAfterRollback?.state).toBe("disabled");
          expect(beforeRestart.baseAfterRollback?.enabled).toBe(false);

          // Files on disk were never deleted or moved.
          expect(NodeFS.existsSync(NodePath.join(baseRoot, "extension.json"))).toBe(true);
          expect(NodeFS.existsSync(NodePath.join(baseRoot, "src", "index.ts"))).toBe(true);

          // Create a second space to verify disabled state and setup flag are per-space.
          await onSocket(defaultInfo.socket, invoke("spaces.create", { id: "work", name: "Work" }));
          const workInfo = await startSpace(home, env, "work");

          // Restart default kernel and verify disabled extensions stay disabled across restart.
          await stopSpace(home, env);
          defaultInfo = await startSpace(home, env);

          // Verify CLI `un ext list` reports disabled state cleanly.
          const cliExtList = await un(home, ["ext", "list"], env);
          expect(cliExtList.code, cliExtList.stderr).toBe(0);
          expect(cliExtList.stdout).toMatch(/inbox\s+\S+\s+disabled\s+builtin/);
          expect(cliExtList.stdout).toMatch(/dep-base\s+0\.2\.0\s+disabled\s+space/);

          const afterRestart = await onSocket(
            defaultInfo.socket,
            Effect.gen(function* () {
              const list = yield* invoke<ReadonlyArray<ExtensionStatus>>("extensions.list", {});
              const byId = new Map<string, ExtensionStatus>(list.map((each) => [each.id, each]));
              const inboxCmdStillGone = yield* Effect.flip(invoke("inbox.list", {}));
              const baseCmdStillGone = yield* Effect.flip(invoke("dep-base.ping", {}));

              // Fix dep-base, then re-enable inbox, dep-base, and dep-child.
              NodeFS.writeFileSync(
                NodePath.join(baseRoot, "src", "index.ts"),
                simpleExtension("dep-base", "base-v2"),
              );
              const inboxEnabled = yield* invoke<ExtensionStatus>("extensions.setEnabled", {
                id: "inbox",
                enabled: true,
              });
              const baseEnabled = yield* invoke<ExtensionStatus>("extensions.setEnabled", {
                id: "dep-base",
                enabled: true,
              });
              const childEnabled = yield* invoke<ExtensionStatus>("extensions.setEnabled", {
                id: "dep-child",
                enabled: true,
              });
              const basePing = yield* invoke<string>("dep-base.ping", {});
              const childPing = yield* invoke<string>("dep-child.ping", {});

              return {
                inboxAfterRestart: byId.get("inbox"),
                baseAfterRestart: byId.get("dep-base"),
                childAfterRestart: byId.get("dep-child"),
                inboxCmdStillGoneTag: inboxCmdStillGone._tag,
                baseCmdStillGoneTag: baseCmdStillGone._tag,
                inboxEnabled,
                baseEnabled,
                childEnabled,
                basePing,
                childPing,
              };
            }),
          );

          expect(afterRestart.inboxAfterRestart?.state).toBe("disabled");
          expect(afterRestart.inboxAfterRestart?.enabled).toBe(false);
          expect(afterRestart.baseAfterRestart?.state).toBe("disabled");
          expect(afterRestart.baseAfterRestart?.enabled).toBe(false);
          expect(afterRestart.childAfterRestart?.state).toBe("disabled");
          expect(afterRestart.childAfterRestart?.enabled).toBe(false);
          expect(afterRestart.inboxCmdStillGoneTag).toBe("CommandNotFound");
          expect(afterRestart.baseCmdStillGoneTag).toBe("CommandNotFound");
          expect(afterRestart.inboxEnabled.state).toBe("active");
          expect(afterRestart.inboxEnabled.enabled).toBe(true);
          expect(afterRestart.baseEnabled.state).toBe("active");
          expect(afterRestart.childEnabled.state).toBe("active");
          expect(afterRestart.basePing).toBe("base-v2");
          expect(afterRestart.childPing).toBe("child-v1");

          // Verify work space never had inbox disabled.
          const workInbox = await onSocket(
            workInfo.socket,
            Effect.map(invoke<ReadonlyArray<ExtensionStatus>>("extensions.list", {}), (list) =>
              list.find((each) => each.id === "inbox"),
            ),
          );
          expect(workInbox?.state).toBe("active");
          expect(workInbox?.enabled).toBe(true);

          await stopSpace(home, env, "work");
          await stopSpace(home, env);
        } finally {
          await stopSpace(home, env, "work").catch(() => {});
          await stopSpace(home, env).catch(() => {});
        }
      });
    },
  );

  it(
    "persists per-space first-run setup completion across restarts and enforces admin and local-person scopes",
    SLOW,
    async () => {
      await withShortFolder(async (runtime) => {
        const home = NodePath.join(runtime, "home");
        const env = { XDG_RUNTIME_DIR: runtime };

        try {
          let defaultInfo = await startSpace(home, env);

          // Verify command exposure (palette + cli, NOT agent) and access rules.
          const scopeChecks = await onSocket(
            defaultInfo.socket,
            Effect.gen(function* () {
              const client = yield* KernelClient.KernelClient;
              const commands = yield* client["command.list"]();
              const byId = new Map<string, (typeof commands)[number]>(
                commands.map((each) => [each.id, each]),
              );

              const readOnlyCaller: Caller = { who: "person", level: "read-only" };
              const writeCaller: Caller = { who: "person", level: "auto-accept-edits" };
              const autoCaller: Caller = { who: "person", level: "auto" };
              const agentCaller: Caller = { who: "agent", level: "full-access" };
              const automationCaller: Caller = { who: "automation", level: "full-access" };
              const botCaller: Caller = { who: "bot", level: "full-access" };
              const threadCaller: Caller = {
                who: "person",
                level: "full-access",
                thread: "thread-1",
              };

              const initialStatus = yield* invoke<{ readonly completed: boolean }>(
                "extensions.setupStatus",
                {},
              );
              const readOnlySetupStatus = yield* invokeAs<{ readonly completed: boolean }>(
                readOnlyCaller,
                "extensions.setupStatus",
                {},
              );

              return {
                exposures: {
                  setEnabled: byId.get("extensions.setEnabled")?.expose,
                  setupStatus: byId.get("extensions.setupStatus")?.expose,
                  completeSetup: byId.get("extensions.completeSetup")?.expose,
                },
                access: {
                  setEnabled: byId.get("extensions.setEnabled")?.access,
                  setupStatus: byId.get("extensions.setupStatus")?.access,
                  completeSetup: byId.get("extensions.completeSetup")?.access,
                },
                initialStatus,
                readOnlySetupStatus,
                setEnabledReadOnly: (yield* Effect.flip(
                  invokeAs(readOnlyCaller, "extensions.setEnabled", {
                    id: "inbox",
                    enabled: false,
                  }),
                ))._tag,
                setEnabledWrite: (yield* Effect.flip(
                  invokeAs(writeCaller, "extensions.setEnabled", { id: "inbox", enabled: false }),
                ))._tag,
                setEnabledAuto: (yield* Effect.flip(
                  invokeAs(autoCaller, "extensions.setEnabled", { id: "inbox", enabled: false }),
                ))._tag,
                setEnabledAgent: (yield* Effect.flip(
                  invokeAs(agentCaller, "extensions.setEnabled", { id: "inbox", enabled: false }),
                ))._tag,
                setEnabledAutomation: (yield* Effect.flip(
                  invokeAs(automationCaller, "extensions.setEnabled", {
                    id: "inbox",
                    enabled: false,
                  }),
                ))._tag,
                setEnabledBot: (yield* Effect.flip(
                  invokeAs(botCaller, "extensions.setEnabled", { id: "inbox", enabled: false }),
                ))._tag,
                setupStatusAgent: (yield* Effect.flip(
                  invokeAs(agentCaller, "extensions.setupStatus", {}),
                ))._tag,
                setupStatusAutomation: (yield* Effect.flip(
                  invokeAs(automationCaller, "extensions.setupStatus", {}),
                ))._tag,
                setupStatusThread: (yield* Effect.flip(
                  invokeAs(threadCaller, "extensions.setupStatus", {}),
                ))._tag,
                completeSetupReadOnly: (yield* Effect.flip(
                  invokeAs(readOnlyCaller, "extensions.completeSetup", {}),
                ))._tag,
                completeSetupAgent: (yield* Effect.flip(
                  invokeAs(agentCaller, "extensions.completeSetup", {}),
                ))._tag,
                completeSetupBot: (yield* Effect.flip(
                  invokeAs(botCaller, "extensions.completeSetup", {}),
                ))._tag,
                completeSetupThread: (yield* Effect.flip(
                  invokeAs(threadCaller, "extensions.completeSetup", {}),
                ))._tag,
              };
            }),
          );

          expect(scopeChecks.exposures).toEqual({
            setEnabled: ["palette", "cli"],
            setupStatus: ["palette", "cli"],
            completeSetup: ["palette", "cli"],
          });
          expect(scopeChecks.access).toEqual({
            setEnabled: "admin",
            setupStatus: "read",
            completeSetup: "admin",
          });
          expect(scopeChecks.initialStatus).toEqual({ completed: false });
          expect(scopeChecks.readOnlySetupStatus).toEqual({ completed: false });
          expect(scopeChecks.setEnabledReadOnly).toBe("CommandNotAllowed");
          expect(scopeChecks.setEnabledWrite).toBe("CommandNotAllowed");
          expect(scopeChecks.setEnabledAuto).toBe("CommandNotAllowed");
          expect(scopeChecks.setEnabledAgent).toBe("CommandNotExposed");
          expect(scopeChecks.setEnabledAutomation).toBe("CommandFailed");
          expect(scopeChecks.setEnabledBot).toBe("CommandFailed");
          expect(scopeChecks.setupStatusAgent).toBe("CommandNotExposed");
          expect(scopeChecks.setupStatusAutomation).toBe("CommandFailed");
          expect(scopeChecks.setupStatusThread).toBe("CommandFailed");
          expect(scopeChecks.completeSetupReadOnly).toBe("CommandNotAllowed");
          expect(scopeChecks.completeSetupAgent).toBe("CommandNotExposed");
          expect(scopeChecks.completeSetupBot).toBe("CommandFailed");
          expect(scopeChecks.completeSetupThread).toBe("CommandFailed");

          // Exercise through `un run` CLI (setupStatus, completeSetup, setEnabled).
          const cliDisable = await un(
            home,
            ["run", "extensions.setEnabled", "--input", '{"id":"inbox","enabled":false}'],
            env,
          );
          expect(cliDisable.code, cliDisable.stderr).toBe(0);
          expect(JSON.parse(cliDisable.stdout)).toMatchObject({
            id: "inbox",
            state: "disabled",
            enabled: false,
            canDisable: true,
          });
          const cliEnable = await un(
            home,
            ["run", "extensions.setEnabled", "--input", '{"id":"inbox","enabled":true}'],
            env,
          );
          expect(cliEnable.code, cliEnable.stderr).toBe(0);
          expect(JSON.parse(cliEnable.stdout)).toMatchObject({
            id: "inbox",
            state: "active",
            enabled: true,
            canDisable: true,
          });

          const cliBefore = await un(home, ["run", "extensions.setupStatus"], env);
          expect(cliBefore.code, cliBefore.stderr).toBe(0);
          expect(JSON.parse(cliBefore.stdout)).toEqual({ completed: false });

          const cliComplete = await un(home, ["run", "extensions.completeSetup"], env);
          expect(cliComplete.code, cliComplete.stderr).toBe(0);
          expect(JSON.parse(cliComplete.stdout)).toEqual({ completed: true });

          const cliAfter = await un(home, ["run", "extensions.setupStatus"], env);
          expect(cliAfter.code, cliAfter.stderr).toBe(0);
          expect(JSON.parse(cliAfter.stdout)).toEqual({ completed: true });

          // Create a second space and verify setup completion is isolated per space.
          await onSocket(defaultInfo.socket, invoke("spaces.create", { id: "work", name: "Work" }));
          const workInfo = await startSpace(home, env, "work");

          const workBefore = await onSocket(
            workInfo.socket,
            invoke<{ readonly completed: boolean }>("extensions.setupStatus", {}),
          );
          expect(workBefore).toEqual({ completed: false });

          // Restart default kernel and verify setup completion persists.
          await stopSpace(home, env);
          defaultInfo = await startSpace(home, env);

          const defaultAfterRestart = await onSocket(
            defaultInfo.socket,
            invoke<{ readonly completed: boolean }>("extensions.setupStatus", {}),
          );
          expect(defaultAfterRestart).toEqual({ completed: true });

          // Idempotent second call.
          const completeAgain = await onSocket(
            defaultInfo.socket,
            invoke<{ readonly completed: true }>("extensions.completeSetup", {}),
          );
          expect(completeAgain).toEqual({ completed: true });

          // Complete setup in work space too and verify persistence across restart.
          const workComplete = await onSocket(
            workInfo.socket,
            invoke<{ readonly completed: true }>("extensions.completeSetup", {}),
          );
          expect(workComplete).toEqual({ completed: true });

          await stopSpace(home, env, "work");
          await stopSpace(home, env);
        } finally {
          await stopSpace(home, env, "work").catch(() => {});
          await stopSpace(home, env).catch(() => {});
        }
      });
    },
  );

  it(
    "finds no problems in a valid space extension whose home has no package.json above it",
    SLOW,
    async () => {
      await withShortFolder(async (runtime) => {
        const home = NodePath.join(runtime, "home");
        const env = { XDG_RUNTIME_DIR: runtime };
        writeSpaceExtension(home, "default", "outside", {
          code: simpleExtension("outside", "pong"),
        });

        try {
          const info = await startSpace(home, env);
          const checked = await onSocket(
            info.socket,
            Effect.gen(function* () {
              yield* active("outside");
              return yield* invoke<{ problems: ReadonlyArray<unknown> }>("extensions.check", {
                id: "outside",
              });
            }),
          );

          expect(checked.problems).toEqual([]);
        } finally {
          await stopSpace(home, env);
        }
      });
    },
  );

  it(
    "reports a command's deferred import that names no file extension, which Node cannot resolve",
    SLOW,
    async () => {
      await withShortFolder(async (runtime) => {
        const home = NodePath.join(runtime, "home");
        const env = { XDG_RUNTIME_DIR: runtime };
        const root = writeSpaceExtension(home, "default", "deferred", {
          code: deferredImportExtension("deferred", "./runtime"),
        });
        NodeFS.writeFileSync(
          NodePath.join(root, "src", "runtime.ts"),
          'export const answer = "pong";\n',
        );

        try {
          const info = await startSpace(home, env);
          const checked = await onSocket(
            info.socket,
            Effect.gen(function* () {
              yield* active("deferred");
              return yield* invoke<{ problems: ReadonlyArray<unknown> }>("extensions.check", {
                id: "deferred",
              });
            }),
          );

          expect(checked.problems).toEqual([
            expect.objectContaining({
              file: NodePath.join(root, "src", "index.ts"),
              message: expect.stringMatching(/^TS2835: /),
            }),
          ]);
        } finally {
          await stopSpace(home, env);
        }
      });
    },
  );

  it(
    "checks and loads a space extension as ES modules under a project that says commonjs",
    SLOW,
    async () => {
      await withShortFolder(async (runtime) => {
        const project = NodePath.join(runtime, "project");
        const home = NodePath.join(project, "home");
        const env = { XDG_RUNTIME_DIR: runtime };
        NodeFS.mkdirSync(project);
        NodeFS.writeFileSync(NodePath.join(project, "package.json"), '{"type":"commonjs"}\n');
        writeSpaceExtension(home, "default", "nested", { code: simpleExtension("nested", "pong") });

        try {
          const info = await startSpace(home, env);
          const result = await onSocket(
            info.socket,
            Effect.gen(function* () {
              yield* waitForExtension((all) => all.has("nested"));
              const checked = yield* invoke<{ problems: ReadonlyArray<unknown> }>(
                "extensions.check",
                { id: "nested" },
              );
              return {
                problems: checked.problems,
                answer: yield* Effect.result(invoke<string>("nested.ping", {})),
              };
            }),
          );

          expect(result.problems).toEqual([]);
          expect(result.answer).toMatchObject({ _tag: "Success", success: "pong" });
        } finally {
          await stopSpace(home, env);
        }
      });
    },
  );
});
