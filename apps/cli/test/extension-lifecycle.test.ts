import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as KernelClient from "@unblock/client";
import type { Caller } from "@unblock/contracts/caller";
import type { ExtensionStatus } from "@unblock/contracts/extension";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import { gitIn, invoke, invokeAs, why } from "./scripted-kernel.ts";
import { withShortFolder } from "./short-folder.ts";
import {
  SLOW,
  un,
  onSocket,
  startSpace,
  stopSpace,
  writeSpaceExtension,
  waitForExtension,
  active,
  gone,
  sourceOf,
  statusOf,
  simpleExtension,
} from "./extension-cli.ts";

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
