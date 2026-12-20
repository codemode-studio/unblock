import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as HostProcess from "@unblock/orchestration-shared/HostProcess";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as RepositoryClones from "./repository-clones.ts";

const SCRATCH = NodeURL.fileURLToPath(new URL("../../../../.scratch/tmp/", import.meta.url));
const MONODRIVE = "https://github.com/donnes/monodrive.git";
const MISSING = "https://github.com/donnes/vorea.git";
const HANGS = "ssh://git@hang.invalid/donnes/fsearch.git";
const DENIED = "git@denied.invalid:donnes/configs.git";

const git = (cwd: string, ...args: Array<string>) =>
  NodeChildProcess.execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

const contents = (folder: string) =>
  NodeFS.existsSync(folder) ? NodeFS.readdirSync(folder).toSorted() : [];

/**
 * A scratch folder with a bare repository behind MONODRIVE, a missing one behind MISSING, and
 * an ssh that hangs for HANGS, once it has told `started`, and refuses DENIED's key.
 */
const world = Effect.acquireRelease(
  Effect.sync(() => {
    NodeFS.mkdirSync(SCRATCH, { recursive: true });
    const root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(SCRATCH, "clones-")));
    const bare = NodePath.join(root, "monodrive.git");
    const seed = NodePath.join(root, "seed");
    NodeFS.mkdirSync(seed);
    git(root, "init", "-q", "--bare", "--initial-branch=main", bare);
    git(seed, "init", "-q", "--initial-branch=main");
    NodeFS.writeFileSync(NodePath.join(seed, "README.md"), "# monodrive\n");
    git(seed, "add", ".");
    git(seed, "commit", "-q", "-m", "start");
    git(seed, "push", "-q", bare, "main");
    const started = NodePath.join(root, "started");
    NodeChildProcess.execFileSync("mkfifo", [started]);
    const ssh = NodePath.join(root, "ssh");
    NodeFS.writeFileSync(
      ssh,
      [
        "#!/bin/sh",
        'case "$*" in',
        "  *denied.invalid*) echo 'git@denied.invalid: Permission denied (publickey).' >&2; exit 255;;",
        `  *) printf started > '${started}'; exec cat;;`,
        "esac",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const count = Number(process.env.GIT_CONFIG_COUNT ?? "0");
    const env = {
      ...process.env,
      GIT_SSH_COMMAND: ssh,
      GIT_CONFIG_COUNT: String(count + 2),
      [`GIT_CONFIG_KEY_${count}`]: `url.${bare}.insteadOf`,
      [`GIT_CONFIG_VALUE_${count}`]: MONODRIVE,
      [`GIT_CONFIG_KEY_${count + 1}`]: `url.${NodePath.join(root, "nowhere.git")}.insteadOf`,
      [`GIT_CONFIG_VALUE_${count + 1}`]: MISSING,
    };
    const home = NodePath.join(root, "home");
    NodeFS.mkdirSync(home);
    return { root, home, env, started };
  }),
  ({ root }) => Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
);

/** The clones of `world`, with its home and Git setup, recording each folder made known. */
const clonesIn = (
  setup: Effect.Success<typeof world>,
  record: (folder: string) => Effect.Effect<unknown, unknown> = () => Effect.void,
) =>
  Effect.gen(function* () {
    const known: Array<string> = [];
    const clones = yield* RepositoryClones.make({
      known: (folder) =>
        Effect.andThen(
          record(folder),
          Effect.sync(() => known.push(folder)),
        ),
    }).pipe(
      Effect.provideService(HostProcess.HomeDirectory, setup.home),
      Effect.provideService(HostProcess.Environment, setup.env),
    );
    const settled = (input: { url: string; folder?: string; base?: string }) =>
      Effect.gen(function* () {
        const started = yield* clones.clone({ base: "", ...input });
        return started.state === "cloning"
          ? ((yield* clones.wait(started.path, "1 minute")) ?? started)
          : started;
      });
    return { clones, known, settled };
  });

const services = Layer.provideMerge(RepositoryIdentityResolver.layer, NodeServices.layer);

const refusal = <A>(effect: Effect.Effect<A, RepositoryClones.CloneRefused>) =>
  Effect.map(Effect.flip(effect), (error) => error.reason);

it.live(
  "clones into the home folder or a named one, records it, and answers a repeat at once",
  () =>
    Effect.gen(function* () {
      const setup = yield* world;
      const { clones, known, settled } = yield* clonesIn(setup);
      const home = NodePath.join(setup.home, "monodrive");
      const named = NodePath.join(setup.home, "work", "monodrive-copy");

      const first = yield* settled({ url: MONODRIVE });
      const second = yield* settled({ url: MONODRIVE, folder: "~/work/monodrive-copy" });
      NodeFS.writeFileSync(NodePath.join(home, "notes.md"), "kept\n");
      const repeat = yield* clones.clone({ url: MONODRIVE, base: "" });

      const done = {
        url: MONODRIVE,
        repository: "github.com/donnes/monodrive",
        state: "done" as const,
      };
      assert.deepStrictEqual(first, { ...done, path: home });
      assert.deepStrictEqual(second, { ...done, path: named });
      assert.deepStrictEqual(repeat, { ...done, path: home });
      assert.deepStrictEqual(known, [home, named, home]);
      assert.deepStrictEqual(contents(setup.home), ["monodrive", "work"]);
      assert.deepStrictEqual(contents(home), [".git", "README.md", "notes.md"]);
      assert.strictEqual(git(named, "log", "--format=%s"), "start");
    }).pipe(Effect.provide(services)),
);

it.live("clones under threads.cloneFolder's base, and removes only its own stale folders", () =>
  Effect.gen(function* () {
    const setup = yield* world;
    const { settled } = yield* clonesIn(setup);
    const base = NodePath.join(setup.root, "repos");
    const stale = NodePath.join(base, ".monodrive.un-clone-0badf00d");
    NodeFS.mkdirSync(NodePath.join(stale, ".git"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(base, ".fsearch.un-clone-0badf00d"));
    NodeFS.mkdirSync(NodePath.join(base, ".monodrive-notes"));

    const cloned = yield* settled({ url: MONODRIVE, base });

    assert.strictEqual(cloned.state, "done");
    assert.deepStrictEqual(contents(base), [
      ".fsearch.un-clone-0badf00d",
      ".monodrive-notes",
      "monodrive",
    ]);
  }).pipe(Effect.provide(services)),
);

it.live("refuses URLs it doesn't clone from and folders it would clobber", () =>
  Effect.gen(function* () {
    const setup = yield* world;
    const { clones } = yield* clonesIn(setup);
    const busy = NodePath.join(setup.home, "busy");
    NodeFS.mkdirSync(busy);
    NodeFS.writeFileSync(NodePath.join(busy, "draft.md"), "mine\n");
    const file = NodePath.join(setup.home, "file");
    NodeFS.writeFileSync(file, "mine\n");
    const ask = (url: string, folder?: string) =>
      refusal(clones.clone({ url, base: "", ...(folder === undefined ? {} : { folder }) }));

    const urls = yield* Effect.forEach(
      [
        setup.root,
        "./monodrive",
        `file://${setup.root}/monodrive.git`,
        "file:monodrive.git",
        "ext::sh -c touch% /tmp/pwned",
        "ext::git-remote-helper",
        "--upload-pack=touch /tmp/pwned",
        "-oProxyCommand=x:repo",
        "ssh://-oProxyCommand=x/repo",
        "git://github.com/donnes/monodrive.git",
        "https://github.com/",
      ],
      (url) => ask(url),
    );
    const folders = {
      relative: yield* ask(MONODRIVE, "work/monodrive"),
      busy: yield* ask(MONODRIVE, busy),
      file: yield* ask(MONODRIVE, file),
      nameless: yield* ask("https://git.example.invalid/donnes/mono:drive"),
    };

    for (const reason of urls) {
      assert.match(reason, /Pass an https:\/\/, http:\/\/ or ssh:\/\/ URL, or user@host:path/);
    }
    assert.deepStrictEqual(folders, {
      relative: "The folder must be an absolute path or start with ~, not work/monodrive.",
      busy: `${busy} already has files in it. Pass another folder.`,
      file: `${file} is a file. Pass another folder.`,
      nameless:
        "https://git.example.invalid/donnes/mono:drive doesn't end in a repository name. Pass folder.",
    });
    assert.deepStrictEqual(contents(busy), ["draft.md"]);
    assert.deepStrictEqual(contents(setup.home), ["busy", "file"]);
  }).pipe(Effect.provide(services)),
);

it.live(
  "joins the clone running into a folder, refuses another URL there, and cancel leaves nothing",
  () =>
    Effect.gen(function* () {
      const setup = yield* world;
      const { clones } = yield* clonesIn(setup);
      const folder = NodePath.join(setup.home, "fsearch");

      const started = yield* clones.clone({ url: HANGS, base: "" });
      yield* Effect.promise(() => NodeFS.promises.readFile(setup.started));
      const during = contents(setup.home);
      const joined = yield* clones.clone({ url: HANGS, base: "" });
      const other = yield* refusal(clones.clone({ url: MONODRIVE, folder, base: "" }));
      const cancelled = yield* clones.cancel("~/fsearch");
      const after = yield* clones.wait(folder, "1 minute");
      const again = yield* clones.cancel(folder);

      assert.deepStrictEqual(started, { path: folder, url: HANGS, state: "cloning" });
      assert.lengthOf(during, 1);
      assert.match(during[0] ?? "", /^\.fsearch\.un-clone-[0-9a-f]{8}$/);
      assert.deepStrictEqual(joined, started);
      assert.strictEqual(
        other,
        `${HANGS} is being cloned into ${folder}. Wait for it, or stop it with threads.cloneCancel.`,
      );
      assert.isTrue(cancelled);
      assert.deepStrictEqual(after, {
        path: folder,
        url: HANGS,
        state: "failed",
        error: "The clone was cancelled.",
      });
      assert.isFalse(again);
      assert.deepStrictEqual(contents(setup.home), []);
    }).pipe(Effect.provide(services)),
);

it.live("a failed clone says why without credentials and leaves nothing behind", () =>
  Effect.gen(function* () {
    const setup = yield* world;
    const { known, settled } = yield* clonesIn(setup);

    const missing = yield* settled({ url: MISSING });
    const denied = yield* settled({ url: DENIED });
    const secret = yield* settled({
      url: "http://donnes:s3cret-token@127.0.0.1:1/donnes/bot-box.git?token=s3cret-query",
    });

    assert.strictEqual(missing.state, "failed");
    assert.match(
      missing.error ?? "",
      /^Git could not clone https:\/\/github\.com\/donnes\/vorea\.git into .+\/vorea\. Git said: /,
    );
    assert.notMatch(missing.error ?? "", /Git access/);
    assert.strictEqual(denied.state, "failed");
    assert.match(
      denied.error ?? "",
      /Permission denied \(publickey\)\..* This machine needs Git access to denied\.invalid, an SSH key or a credential helper\. Set it up, then run threads\.clone again\.$/,
    );
    assert.strictEqual(secret.url, "http://127.0.0.1:1/donnes/bot-box.git");
    assert.strictEqual(secret.state, "failed");
    assert.notInclude(JSON.stringify(secret), "s3cret");
    assert.deepStrictEqual(known, []);
    assert.deepStrictEqual(contents(setup.home), []);
  }).pipe(Effect.provide(services)),
);

it.live("keys a clone by one folder while a base through a symlink comes into being", () =>
  Effect.gen(function* () {
    const setup = yield* world;
    const { clones } = yield* clonesIn(setup);
    const target = NodePath.join(setup.root, "target");
    NodeFS.mkdirSync(target);
    NodeFS.symlinkSync(target, NodePath.join(setup.root, "link"));
    const base = NodePath.join(setup.root, "link", "code");

    const first = yield* clones.clone({ url: MONODRIVE, base });
    const repeat = yield* clones.clone({ url: MONODRIVE, base });
    const settled = yield* clones.wait(first.path, "1 minute");

    const folder = NodePath.join(target, "code", "monodrive");
    assert.strictEqual(repeat.path, first.path);
    assert.strictEqual(first.path, folder);
    assert.strictEqual(settled?.state, "done");
    assert.deepStrictEqual(contents(NodePath.join(target, "code")), ["monodrive"]);
    assert.deepStrictEqual(contents(folder), [".git", "README.md"]);
  }).pipe(Effect.provide(services)),
);

it.live("a clone Git finished is done, even when a cancel comes then or recording it fails", () =>
  Effect.gen(function* () {
    const setup = yield* world;
    const recording = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const kept = NodePath.join(setup.home, "kept");
    const unrecorded = NodePath.join(setup.home, "unrecorded");
    const { clones } = yield* clonesIn(setup, (folder) =>
      folder === unrecorded
        ? Effect.fail("no room")
        : Effect.andThen(Deferred.succeed(recording, undefined), Deferred.await(release)),
    );

    yield* clones.clone({ url: MONODRIVE, folder: kept, base: "" });
    yield* Deferred.await(recording);
    const cancelling = yield* Effect.forkChild(clones.cancel(kept), { startImmediately: true });
    const waiting = cancelling.pollUnsafe() === undefined;
    yield* Deferred.succeed(release, undefined);
    const cancelled = yield* Fiber.join(cancelling);
    const afterCancel = yield* clones.wait(kept, "1 minute");
    yield* clones.clone({ url: MONODRIVE, folder: unrecorded, base: "" });
    const afterRecording = yield* clones.wait(unrecorded, "1 minute");

    const done = {
      url: MONODRIVE,
      repository: "github.com/donnes/monodrive",
      state: "done" as const,
    };
    assert.isTrue(waiting);
    assert.isFalse(cancelled);
    assert.deepStrictEqual(afterCancel, { ...done, path: kept });
    assert.deepStrictEqual(afterRecording, {
      ...done,
      path: unrecorded,
      error: `This machine could not record ${unrecorded}. Call threads.clone again to record it.`,
    });
    assert.deepStrictEqual(contents(setup.home), ["kept", "unrecorded"]);
    assert.deepStrictEqual(contents(unrecorded), [".git", "README.md"]);
  }).pipe(Effect.provide(services)),
);

it.live("a clone settles when its temporary folder can't be removed, and names it", () =>
  Effect.gen(function* () {
    const setup = yield* world;
    const { clones } = yield* clonesIn(setup);
    const base = NodePath.join(setup.root, "locked");

    const started = yield* clones.clone({ url: HANGS, base });
    yield* Effect.promise(() => NodeFS.promises.readFile(setup.started));
    const temporary = NodePath.join(base, contents(base)[0] ?? "");
    NodeFS.chmodSync(base, 0o555);
    const cancelled = yield* clones
      .cancel(started.path)
      .pipe(Effect.ensuring(Effect.sync(() => NodeFS.chmodSync(base, 0o755))));
    const after = yield* clones.wait(started.path, "1 minute");

    assert.isTrue(cancelled);
    assert.deepStrictEqual(after, {
      path: started.path,
      url: HANGS,
      state: "failed",
      error: `The clone was cancelled. This machine could not remove ${temporary}; remove it by hand.`,
    });
  }).pipe(Effect.provide(services)),
);
