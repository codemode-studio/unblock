import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as KernelClient from "@unblock/client";
import type { Caller } from "@unblock/contracts/caller";
import type { ExtensionStatus } from "@unblock/contracts/extension";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vite-plus/test";

import {
  SLOW,
  gone,
  onSocket,
  simpleExtension,
  startSpace,
  statusOf,
  stopSpace,
  waitForExtension,
} from "./extension-cli.ts";
import { fakeGitServer, publish } from "./fake-git-server.ts";
import { credentialHelper, privateGitServer } from "./private-git-server.ts";
import { gitIn, invoke, invokeAs, why } from "./scripted-kernel.ts";
import { withShortFolder } from "./short-folder.ts";

const URL = "https://git.example.test/donnes/greet.git";

interface Source {
  readonly extension: string;
  readonly commit: string;
  readonly checkedAt?: string;
  readonly error?: string;
  readonly edited?: boolean;
  readonly held?: {
    readonly commit: string;
    readonly version?: string;
    readonly rewritten?: boolean;
    readonly capabilities?: ReadonlyArray<string>;
    readonly problem?: string;
    readonly undone?: boolean;
  };
}
interface Change {
  readonly id: string;
  readonly title: string;
  readonly by: Caller;
}
type SourceEvent =
  | { readonly _tag: "Snapshot"; readonly documents: ReadonlyArray<Source> }
  | { readonly _tag: "Put"; readonly document: Source }
  | { readonly _tag: "Deleted"; readonly key: string };

const release = (version: string, code: string, manifest: object = {}) => ({
  "src/index.ts": code,
  "extension.json": JSON.stringify({ name: "Greet", version, ...manifest }),
});
const answers = (version: string, manifest?: object) =>
  release(version, simpleExtension("greet", version), manifest);

const marked = (version: string) =>
  `console.log("ran ${version}");\n${simpleExtension("greet", version)}`;

const update = (approve?: string) =>
  invoke<{ readonly change?: Change; readonly source: Source }>("extensions.update", {
    id: "greet",
    ...(approve === undefined ? {} : { approve }),
  });
const ping = invoke<string>("greet.ping", {});
const runningVersion = Effect.map(
  invoke<ReadonlyArray<ExtensionStatus>>("extensions.list", {}),
  (all) => all.find(({ id }) => id === "greet")?.version,
);
const running = (version: string) =>
  waitForExtension((all) => {
    const greet = all.get("greet");
    return greet?.state === "active" && greet.version === version;
  });

/** Waits for what is stored about greet to match, from now on. */
const sourceWhen = (matches: (source: Source) => boolean) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    const found = yield* client["stream.subscribe"]({ id: "extensions.sources", input: {} }).pipe(
      Stream.map(({ item }) => item as SourceEvent),
      Stream.flatMap((item) =>
        Stream.fromIterable(
          item._tag === "Snapshot" ? item.documents : item._tag === "Put" ? [item.document] : [],
        ),
      ),
      Stream.filter(matches),
      Stream.runHead,
    );
    return found;
  });

/** Turns automatic updates off and on again, which checks at once, and waits for that check. */
const checkOnItsOwn = Effect.gen(function* () {
  yield* invoke("settings.set", { id: "extensions.autoUpdate", value: false });
  const since = new Date().toISOString();
  yield* invoke("settings.set", { id: "extensions.autoUpdate", value: true });
  yield* sourceWhen(
    ({ checkedAt, error }) => error !== undefined || (checkedAt !== undefined && checkedAt > since),
  );
});

interface Added {
  readonly server: ReturnType<typeof fakeGitServer>;
  readonly upstream: string;
  readonly folder: string;
  readonly first: string;
  /** What the kernel logged, once it has stopped. */
  readonly logAfterStop: Effect.Effect<string>;
}

/** Runs `effect` with greet 0.1.0 added from its repository, turned on, and automatic checks off. */
const withGreet = <A, E>(
  effect: (added: Added) => Effect.Effect<A, E, KernelClient.KernelClient | Scope.Scope>,
  options: { readonly ref?: string; readonly prepare?: (upstream: string) => void } = {},
) =>
  withShortFolder(async (runtime) => {
    const home = NodePath.join(runtime, "home");
    const space = NodePath.join(home, "spaces", "default");
    const upstream = NodePath.join(runtime, "upstream");
    const first = publish(upstream, answers("0.1.0"));
    options.prepare?.(upstream);
    const server = fakeGitServer(runtime, { [URL]: upstream });
    const env = { XDG_RUNTIME_DIR: runtime, PATH: `${server.bin}:${process.env["PATH"]}` };
    try {
      const { socket, log } = await startSpace(home, env);
      return await onSocket(
        socket,
        Effect.gen(function* () {
          yield* invoke("settings.set", { id: "extensions.autoUpdate", value: false });
          yield* invoke("extensions.import", {
            source: URL,
            ...(options.ref === undefined ? {} : { ref: options.ref }),
          });
          yield* invoke("extensions.setEnabled", { id: "greet", enabled: true });
          expect(yield* ping).toBe("0.1.0");
          return yield* effect({
            server,
            upstream,
            first,
            folder: NodePath.join(space, "extensions", "greet"),
            logAfterStop: Effect.promise(async () => {
              await stopSpace(home, env);
              return NodeFS.readFileSync(log, "utf8");
            }),
          });
        }),
      );
    } finally {
      await stopSpace(home, env);
      expect(NodeFS.readdirSync(space).filter((name) => name.startsWith(".update-"))).toEqual([]);
    }
  });

describe("updates of an extension added from Git", () => {
  it(
    "installs new versions of its branch on its own as changes, and leaves an undone one out until the next",
    SLOW,
    () =>
      withGreet(({ server, upstream, folder }) =>
        Effect.gen(function* () {
          gitIn(upstream, "checkout", "-q", "-b", "next");
          publish(upstream, answers("9.0.0"));
          gitIn(upstream, "checkout", "-q", "main");
          const second = publish(upstream, answers("0.2.0"));
          yield* checkOnItsOwn;
          expect(yield* ping).toBe("0.2.0");
          const { change } = yield* update();
          expect(change).toBeUndefined();
          const applied = yield* sourceWhen(({ commit }) => commit === second);
          expect(applied).toMatchObject({ _tag: "Some" });
          const log = gitIn(NodePath.dirname(folder), "log", "-1", "--format=%s %b");
          expect(log).toContain("Update greet to 0.2.0");
          expect(log).toContain("By: extension");

          yield* invoke("extensions.undo", {
            change: gitIn(NodePath.dirname(folder), "rev-parse", "HEAD"),
          });
          yield* running("0.1.0");
          yield* checkOnItsOwn;
          expect(yield* runningVersion).toBe("0.1.0");
          expect(yield* sourceWhen(({ held }) => held?.undone === true)).toMatchObject({
            _tag: "Some",
          });

          publish(upstream, answers("0.3.0"));
          yield* checkOnItsOwn;
          expect(yield* ping).toBe("0.3.0");

          publish(upstream, answers("0.4.0"));
          const asked = server.calls().length;
          yield* invoke("settings.set", { id: "extensions.autoUpdate", value: false });
          expect((yield* update()).change).toMatchObject({ title: "Update greet to 0.4.0" });
          expect(server.calls().slice(asked)).toEqual([`ls-remote ${URL}`, `clone ${URL}`]);
        }),
      ),
  );

  it(
    "asks before following rewritten history or granting a capability, without running the new code",
    SLOW,
    () =>
      withGreet(({ upstream, folder, logAfterStop }) =>
        Effect.gen(function* () {
          gitIn(upstream, "checkout", "-q", "--orphan", "fresh");
          const rewritten = publish(upstream, release("0.2.0", marked("0.2.0")));
          gitIn(upstream, "branch", "-q", "-M", "main");

          yield* checkOnItsOwn;
          const held = (yield* update()).source.held;
          expect(held).toMatchObject({ commit: rewritten, version: "0.2.0", rewritten: true });
          expect((yield* update("0".repeat(40))).change).toBeUndefined();
          expect(yield* ping).toBe("0.1.0");
          expect((yield* update(rewritten)).change).toMatchObject({
            title: "Update greet to 0.2.0",
          });
          expect(yield* ping).toBe("0.2.0");

          const asking = publish(
            upstream,
            release("0.3.0", marked("0.3.0"), { capabilities: ["secrets"] }),
          );
          yield* checkOnItsOwn;
          expect((yield* update()).source.held).toMatchObject({
            commit: asking,
            rewritten: false,
            capabilities: ["secrets"],
          });
          expect(NodeFS.readFileSync(NodePath.join(folder, "extension.json"), "utf8")).toContain(
            "0.2.0",
          );
          yield* update(asking);
          expect(yield* ping).toBe("0.3.0");
          // Once for the check and once for the installed version, both after the approval.
          expect((yield* logAfterStop).match(/ran 0\.\d\.0/g)).toEqual([
            "ran 0.2.0",
            "ran 0.2.0",
            "ran 0.3.0",
            "ran 0.3.0",
          ]);
        }),
      ),
  );

  it(
    "keeps the running version and its files when the new one fails the check or cannot load",
    SLOW,
    () =>
      withGreet(({ upstream, folder }) =>
        Effect.gen(function* () {
          const broken = publish(
            upstream,
            release("0.2.0", `const wrong: string = 1;\n${simpleExtension("greet", "0.2.0")}`),
          );
          yield* checkOnItsOwn;
          const failed = (yield* update()).source;
          expect(failed.held).toMatchObject({ commit: broken, version: "0.2.0" });
          expect(failed.held?.problem).toContain("src/index.ts:1");
          expect(yield* ping).toBe("0.1.0");

          publish(
            upstream,
            release(
              "0.3.0",
              `import { DataDirectory } from "@unblock/sdk";\n${simpleExtension(
                "greet",
                "0.3.0",
              ).replace(
                'activate: Command.handle(Ping, () => Effect.succeed("0.3.0")),',
                `activate: Effect.gen(function* () {
    if (!(yield* DataDirectory).path.includes(".trial-")) yield* Effect.die("only fails live");
    yield* Command.handle(Ping, () => Effect.succeed("0.3.0"));
  }),`,
              )}`,
            ),
          );
          const unloadable = (yield* update()).source;
          expect(unloadable.held?.problem).toContain("only fails live");
          expect(yield* ping).toBe("0.1.0");
          expect(yield* statusOf("greet")).toEqual({ source: "space", state: "active" });
          expect(NodeFS.readFileSync(NodePath.join(folder, "extension.json"), "utf8")).toContain(
            "0.1.0",
          );
          expect(yield* invoke("extensions.diff", {})).toEqual({ diff: "" });
        }),
      ),
  );

  it(
    "follows a commit that changes none of its files, and leaves out every version undone in a row",
    SLOW,
    () =>
      withGreet(({ upstream }) =>
        Effect.gen(function* () {
          const quiet = publish(upstream, { ".github/ci.yml": "on: push" });
          expect(yield* update()).toMatchObject({ source: { commit: quiet } });

          publish(upstream, answers("0.2.0"));
          const second = (yield* update()).change;
          publish(upstream, answers("0.3.0"));
          const third = (yield* update()).change;
          publish(upstream, { ".github/ci.yml": "on: pull_request" });
          expect((yield* update()).change).toBeUndefined();
          yield* invoke("extensions.undo", { change: third?.id });
          yield* running("0.2.0");
          yield* invoke("extensions.undo", { change: second?.id });
          yield* running("0.1.0");
          yield* checkOnItsOwn;
          expect(yield* runningVersion).toBe("0.1.0");

          publish(upstream, answers("0.4.0"));
          yield* checkOnItsOwn;
          expect(yield* runningVersion).toBe("0.4.0");
        }),
      ),
  );

  it(
    "never replaces the user's edits, recorded or not, and resumes once they are undone",
    SLOW,
    () =>
      withGreet(({ upstream, folder }) =>
        Effect.gen(function* () {
          const mine = simpleExtension("greet", "mine");
          const entry = NodePath.join(folder, "src", "index.ts");
          NodeFS.writeFileSync(entry, mine);
          NodeFS.writeFileSync(
            NodePath.join(folder, "extension.json"),
            JSON.stringify({ name: "Greet", version: "0.1.1" }),
          );
          yield* running("0.1.1");
          publish(upstream, answers("0.2.0"));
          yield* checkOnItsOwn;
          expect((yield* update()).source).toMatchObject({ edited: true });
          expect(NodeFS.readFileSync(entry, "utf8")).toBe(mine);

          const recorded = yield* invoke<Change>("extensions.commit", { id: "greet" });
          expect((yield* update()).source).toMatchObject({ edited: true });
          expect(yield* runningVersion).toBe("0.1.1");

          yield* invoke("extensions.undo", { change: recorded.id });
          const resumed = yield* update();
          expect(resumed.change).toMatchObject({ title: "Update greet to 0.2.0" });
          expect(resumed.source.edited).toBeUndefined();
          expect(yield* ping).toBe("0.2.0");

          const notes = NodePath.join(folder, "src", "notes.ts");
          NodeFS.writeFileSync(notes, "export const notes = 1;\n");
          yield* invoke("extensions.commit", { id: "greet" });
          yield* invoke("extensions.undo", { change: resumed.change?.id });
          yield* running("0.1.0");
          publish(upstream, answers("0.3.0"));
          expect((yield* update()).source).toMatchObject({ edited: true });
          expect(NodeFS.existsSync(notes)).toBe(true);
        }),
      ),
  );

  it("keeps where its files came from with them, however they go and come back", SLOW, () =>
    withGreet(({ upstream, folder }) =>
      Effect.gen(function* () {
        const deleteByHand = Effect.gen(function* () {
          NodeFS.rmSync(folder, { recursive: true });
          yield* gone("greet");
          return yield* invoke<Change>("extensions.commit", { id: "greet" });
        });
        const apart = Effect.map(
          invoke<ReadonlyArray<ExtensionStatus>>("extensions.list", {}),
          (all) => all.find(({ id }) => id === "greet")?.isolation !== undefined,
        );
        NodeFS.writeFileSync(NodePath.join(folder, "notes.md"), "mine\n");
        const edited = yield* invoke<Change>("extensions.commit", { id: "greet" });
        yield* invoke("extensions.undo", { change: (yield* deleteByHand).id });
        yield* running("0.1.0");
        expect(yield* apart).toBe(true);

        NodeFS.rmSync(folder, { recursive: true });
        yield* gone("greet");
        expect(yield* why(invoke("extensions.create", { id: "greet" }))).toContain(
          "Record the deletion",
        );
        const deleted = yield* invoke<Change>("extensions.commit", { id: "greet" });
        const mine = NodePath.join(NodePath.dirname(upstream), "mine", "greet");
        publish(mine, { ...answers("0.1.0"), "notes.md": "mine\n" });
        yield* invoke("extensions.import", { source: mine });
        yield* invoke("extensions.setEnabled", { id: "greet", enabled: true });
        expect(yield* apart).toBe(false);
        expect(yield* why(invoke("extensions.undo", { change: edited.id }))).toContain(
          "Add it from Git again",
        );
        const removed = yield* invoke<Change>("extensions.remove", { id: "greet" });
        yield* gone("greet");
        yield* invoke("extensions.undo", { change: deleted.id });
        yield* running("0.1.0");
        expect(yield* apart).toBe(true);

        yield* deleteByHand;
        yield* invoke("extensions.undo", { change: removed.id });
        yield* running("0.1.0");
        expect(yield* apart).toBe(false);
        expect(yield* why(update())).toContain("not added from a Git repository");
      }),
    ),
  );

  it("leaves an extension that took its place alone when it was removed during a check", SLOW, () =>
    withGreet(({ server, upstream }) =>
      Effect.gen(function* () {
        const checking = yield* Effect.forkChild(why(update()), { startImmediately: true });
        const go = yield* Effect.promise(() => server.during("ls-remote"));
        yield* invoke("extensions.remove", { id: "greet" });
        const mine = NodePath.join(NodePath.dirname(upstream), "mine", "greet");
        publish(mine, answers("0.1.0"));
        yield* invoke("extensions.import", { source: mine });
        yield* Effect.promise(go);
        expect(yield* Fiber.join(checking)).toContain("changed while its update was checked");
        expect(yield* why(update())).toContain("not added from a Git repository");
      }),
    ),
  );

  it("changes nothing when the server goes away, and updates once it is back", SLOW, () =>
    withGreet(({ server, upstream }) =>
      Effect.gen(function* () {
        publish(upstream, answers("0.2.0"));
        for (const call of ["ls-remote", "clone"] as const) {
          server.away(call);
          const reason = yield* why(update());
          expect(reason).toContain("Couldn’t download from git.example.test");
          expect(reason).not.toContain("secret-marker");
          expect(
            yield* sourceWhen(({ error }) => error !== undefined && reason.endsWith(error)),
          ).toMatchObject({
            _tag: "Some",
          });
          expect(yield* ping).toBe("0.1.0");
          expect(yield* invoke("extensions.diff", {})).toEqual({ diff: "" });
        }
        server.away(undefined);
        const { source } = yield* update();
        expect(source.error).toBeUndefined();
        expect(yield* ping).toBe("0.2.0");

        gitIn(upstream, "branch", "-q", "-M", "renamed");
        expect(yield* why(update())).toContain("no longer has the branch main");
        expect(yield* ping).toBe("0.2.0");
      }),
    ),
  );

  it(
    "stays on the tag it was added at until a moved tag is approved, for a local person only",
    SLOW,
    () =>
      withGreet(
        ({ upstream, first }) =>
          Effect.gen(function* () {
            const second = publish(upstream, answers("0.2.0"));
            const { source, change } = yield* update();
            expect(change).toBeUndefined();
            expect(source).toMatchObject({ commit: first, ref: { kind: "tag", name: "v1" } });
            gitIn(upstream, "tag", "-f", "-a", "-m", "moved", "v1");
            expect((yield* update()).source.held).toMatchObject({
              commit: second,
              rewritten: true,
            });

            for (const caller of [
              { who: "person", level: "full-access", thread: "example" },
              { who: "automation", level: "full-access" },
            ] satisfies ReadonlyArray<Caller>) {
              expect(
                yield* why(invokeAs(caller, "extensions.update", { id: "greet", approve: second })),
              ).toContain("local person");
            }
            expect(
              yield* why(
                invokeAs({ who: "agent", level: "full-access" }, "extensions.update", {
                  id: "greet",
                  approve: second,
                }),
              ),
            ).toContain("not available to agents");
            expect(
              (yield* Effect.flip(
                invokeAs({ who: "person", level: "auto" }, "extensions.update", { id: "greet" }),
              ))._tag,
            ).toBe("CommandNotAllowed");
            expect(yield* ping).toBe("0.1.0");
            yield* update(second);
            expect(yield* ping).toBe("0.2.0");

            yield* invoke("extensions.setEnabled", { id: "greet", enabled: false });
            expect(yield* why(update())).toContain("Turn greet on");
            const removed = yield* invoke<Change>("extensions.remove", { id: "greet" });
            yield* gone("greet");
            expect(yield* why(update())).toContain("not added from a Git repository");
            yield* invoke("extensions.undo", { change: removed.id });
            expect(yield* sourceWhen(({ commit }) => commit === second)).toMatchObject({
              _tag: "Some",
            });
          }),
        { ref: "v1", prepare: (upstream) => gitIn(upstream, "tag", "v1") },
      ),
  );

  it(
    "adds and updates a private HTTPS repository with the sign-in the user's Git has, and keeps it out of everything else",
    SLOW,
    async () => {
      await withShortFolder(async (runtime) => {
        const home = NodePath.join(runtime, "home");
        const served = NodePath.join(runtime, "served");
        const upstream = NodePath.join(served, "greet.git");
        publish(upstream, answers("0.1.0"));
        await using server = await privateGitServer(served, { ana: "s3cret-right" });
        const git = credentialHelper(NodePath.join(runtime, "user"), server.host);
        const env = { XDG_RUNTIME_DIR: runtime, GIT_CONFIG_GLOBAL: git.config };
        const said: Array<string> = [];
        try {
          const { socket, log } = await startSpace(home, env);
          await onSocket(
            socket,
            Effect.gen(function* () {
              yield* invoke("settings.set", { id: "extensions.autoUpdate", value: false });
              const refused = Effect.fnUntraced(function* (repository: string) {
                const reason = yield* why(
                  invoke("extensions.import", { source: server.url(repository) }),
                );
                said.push(reason);
                return reason;
              });
              expect(yield* refused("greet.git")).toContain(`no saved sign-in for ${server.host}`);
              git.signInAs("ana", "s3cret-wrong");
              expect(yield* refused("greet.git")).toContain("refused Git’s saved sign-in");
              git.signInAs("ana", "s3cret-right");
              expect(yield* refused("forbidden/greet.git")).toContain("can’t read this repository");
              expect(yield* refused("missing.git")).toContain("no such repository");
              expect(yield* refused("moved/greet.git")).toContain("somewhere else");
              expect(yield* statusOf("greet")).toEqual({ source: undefined, state: undefined });

              yield* invoke("extensions.import", { source: server.url("greet.git") });
              yield* invoke("extensions.setEnabled", { id: "greet", enabled: true });
              publish(upstream, answers("0.2.0"));
              said.push(JSON.stringify(yield* update()));
              expect(yield* runningVersion).toBe("0.2.0");

              publish(upstream, answers("0.3.0"));
              git.signInAs("ana", "s3cret-wrong");
              expect(yield* why(update())).toContain("refused Git’s saved sign-in");
              expect(yield* runningVersion).toBe("0.2.0");
              said.push(JSON.stringify(yield* sourceWhen(({ error }) => error !== undefined)));
              said.push(NodeFS.readFileSync(log, "utf8"));
            }),
          );
        } finally {
          await stopSpace(home, env);
        }
        expect(server.signIns).toContain("ana:s3cret-right");
        const { stdout } = NodeChildProcess.spawnSync("grep", ["-rl", "s3cret", home]);
        expect(stdout.toString()).toBe("");
        expect(said.filter((text) => text.includes("s3cret"))).toEqual([]);
      });
    },
  );
});
