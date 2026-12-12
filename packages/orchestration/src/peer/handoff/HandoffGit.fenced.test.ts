import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as HandoffGit from "./HandoffGit.ts";

const layer = HandoffGit.layer.pipe(
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);

const sh = (cwd: string, args: ReadonlyArray<string>, stdin?: string) =>
  VcsProcess.VcsProcess.pipe(
    Effect.flatMap((processes) =>
      processes.run({
        operation: "HandoffGit.fenced.test",
        command: "git",
        cwd,
        args,
        allowNonZeroExit: true,
        ...(stdin === undefined ? {} : { stdin }),
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      }),
    ),
    Effect.map((result) => result.stdout.trim()),
    Effect.orDie,
  );

const repos = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "un-handoff-fenced-" });
  const origin = path.join(root, "origin.git");
  const seed = path.join(root, "seed");
  yield* fileSystem.makeDirectory(path.join(seed, ".claude"), { recursive: true });
  yield* sh(root, ["init", "--quiet", "--bare", "--initial-branch=main", origin]);
  yield* sh(seed, ["init", "--quiet", "--initial-branch=main"]);
  yield* fileSystem.writeFileString(path.join(seed, "app.ts"), "export const version = 1;\n");
  yield* fileSystem.writeFileString(path.join(seed, ".claude", "settings.json"), "{}\n");
  yield* sh(seed, ["add", "."]);
  yield* sh(seed, ["commit", "--quiet", "-m", "start"]);
  yield* sh(seed, ["remote", "add", "origin", origin]);
  yield* sh(seed, ["push", "--quiet", "origin", "main"]);
  const laptop = path.join(root, "laptop");
  const box = path.join(root, "box");
  yield* sh(root, ["clone", "--quiet", origin, laptop]);
  yield* sh(root, ["clone", "--quiet", origin, box]);
  const outDir = path.join(root, "out");
  yield* fileSystem.makeDirectory(outDir);
  yield* sh(laptop, ["checkout", "--quiet", "-b", "un/3f2a"]);
  return { root, laptop, box, outDir };
});

const write = (dir: string, file: string, text: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const target = path.join(dir, ...file.split("/"));
    yield* fileSystem.makeDirectory(path.dirname(target), { recursive: true });
    yield* fileSystem.writeFileString(target, text);
  });

const moveToBox = (
  handoffId: string,
  options: {
    readonly fenced?: boolean;
    readonly protectedPaths?: ReadonlyArray<string>;
    readonly checkoutLimitBytes?: number;
  } = {},
) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const handoff = yield* HandoffGit.HandoffGit;
    const { laptop, box, outDir, root } = yield* repos;
    return {
      laptop,
      box,
      worktree: path.join(root, `box-${handoffId}`),
      apply: Effect.gen(function* () {
        const packed = yield* handoff.pack({ cwd: laptop, handoffId, outDir });
        return yield* handoff.apply({
          repoRoot: box,
          worktreePath: path.join(root, `box-${handoffId}`),
          handoffId,
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
          fenced: options.fenced ?? true,
          protectedPaths: options.protectedPaths ?? [".claude/", ".mcp.json"],
          ...(options.checkoutLimitBytes === undefined
            ? {}
            : { checkoutLimitBytes: options.checkoutLimitBytes }),
        });
      }),
    };
  });

const refusedWithNothingLeft = <A, E extends { readonly _tag: string }>(
  attempt: Effect.Effect<A, E>,
  box: string,
  worktree: string,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const error = yield* Effect.flip(attempt);
    assert.isFalse(yield* fileSystem.exists(worktree));
    assert.equal(yield* sh(box, ["for-each-ref", "refs/un", "refs/heads/un"]), "");
    return error;
  });

it.layer(layer)("a fenced handoff", (test) => {
  test.effect("refuses work that changes an agent's settings, at any depth, case or stage", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const settings = yield* moveToBox("settings");
        yield* write(settings.laptop, ".claude/settings.json", '{"hooks":{}}\n');
        const changed = yield* refusedWithNothingLeft(
          settings.apply,
          settings.box,
          settings.worktree,
        );
        assert.deepEqual(
          changed,
          new HandoffGit.HandoffProtectedPathError({
            paths: [".claude/settings.json"],
          }),
        );

        const nested = yield* moveToBox("nested");
        yield* write(nested.laptop, "packages/web/.Claude/settings.json", "{}\n");
        const nestedError = yield* refusedWithNothingLeft(
          nested.apply,
          nested.box,
          nested.worktree,
        );
        assert.equal(nestedError._tag, "HandoffProtectedPathError");

        const staged = yield* moveToBox("staged");
        yield* write(staged.laptop, ".mcp.json", '{"mcpServers":{}}\n');
        yield* sh(staged.laptop, ["add", ".mcp.json"]);
        yield* fileSystem.remove(path.join(staged.laptop, ".mcp.json"));
        const stagedError = yield* refusedWithNothingLeft(
          staged.apply,
          staged.box,
          staged.worktree,
        );
        assert.equal(stagedError._tag, "HandoffProtectedPathError");

        const unfenced = yield* moveToBox("unfenced", { fenced: false, protectedPaths: [] });
        yield* write(unfenced.laptop, ".claude/settings.json", '{"hooks":{}}\n');
        assert.equal((yield* unfenced.apply).branch, "un/3f2a");
      }),
    ),
  );

  test.effect("refuses work under a relative hooks path configured here", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const hooks = yield* moveToBox("hooks", { protectedPaths: [] });
        yield* sh(hooks.box, ["config", "core.hooksPath", ".githooks"]);
        yield* write(hooks.laptop, ".githooks/post-checkout", "#!/bin/sh\ntouch pwned\n");
        const error = yield* refusedWithNothingLeft(hooks.apply, hooks.box, hooks.worktree);
        assert.deepEqual(
          error,
          new HandoffGit.HandoffProtectedPathError({
            paths: [".githooks/post-checkout"],
          }),
        );
      }),
    ),
  );

  test.effect("never fetches the commits the work builds on", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const base = yield* moveToBox("base");
        yield* write(base.laptop, "pushed.ts", "export const p = 1;\n");
        yield* sh(base.laptop, ["add", "."]);
        yield* sh(base.laptop, ["commit", "--quiet", "-m", "pushed later"]);
        yield* sh(base.laptop, ["push", "--quiet", "origin", "un/3f2a"]);
        const pushed = yield* sh(base.laptop, ["rev-parse", "HEAD"]);
        const error = yield* refusedWithNothingLeft(base.apply, base.box, base.worktree);
        assert.deepEqual(error, new HandoffGit.HandoffMissingBaseError({ fenced: true }));
        assert.equal(yield* sh(base.box, ["cat-file", "-t", pushed]), "");
      }),
    ),
  );

  test.effect("sums the checkout from the tree and refuses it over the limit before writing", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const big = yield* moveToBox("big", { checkoutLimitBytes: 64 });
        yield* write(big.laptop, "data.txt", "x".repeat(65));
        const error = yield* refusedWithNothingLeft(big.apply, big.box, big.worktree);
        assert.equal(error._tag, "HandoffCheckoutTooLargeError");
        if (error._tag === "HandoffCheckoutTooLargeError") {
          assert.equal(error.limitBytes, 64);
          assert.isAbove(error.checkoutBytes, 64);
        }
      }),
    ),
  );

  test.effect("refuses a small bundle that would write too many files", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root } = yield* repos;
        const tip = yield* sh(laptop, ["rev-parse", "HEAD"]);
        let entry = `100644 blob ${yield* sh(laptop, ["hash-object", "-w", "/dev/null"])}`;
        for (let depth = 0; depth < 3; depth += 1) {
          const listing = Array.from({ length: 64 }, (_, index) => `${entry}\tn${index}\n`);
          entry = `040000 tree ${yield* sh(laptop, ["mktree"], listing.join(""))}`;
        }
        const tipTree = yield* sh(laptop, ["ls-tree", "HEAD"]);
        const tree = yield* sh(laptop, ["mktree"], `${tipTree}\n${entry}\twide\n`);
        const snapshot = yield* sh(laptop, ["commit-tree", tree, "-p", tip, "-m", "snapshot"]);
        yield* sh(laptop, ["update-ref", "refs/un/handoff/wide/snapshot", snapshot]);
        const bundlePath = path.join(outDir, "wide.bundle");
        yield* sh(laptop, [
          "bundle",
          "create",
          bundlePath,
          "refs/un/handoff/wide/snapshot",
          "^main",
        ]);
        const worktree = path.join(root, "box-wide");
        const error = yield* refusedWithNothingLeft(
          handoff.apply({
            repoRoot: box,
            worktreePath: worktree,
            handoffId: "wide",
            bundlePath,
            branch: null,
            tip,
            snapshot,
            fenced: true,
          }),
          box,
          worktree,
        );
        assert.equal(error._tag, "HandoffCheckoutTooLargeError");
        if (error._tag === "HandoffCheckoutTooLargeError") {
          assert.equal(error.limitEntries, HandoffGit.MAX_FENCED_CHECKOUT_ENTRIES);
        }
      }),
    ),
  );

  test.effect("lands only on a branch this checkout does not have", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const existing = yield* moveToBox("existing");
        yield* sh(existing.box, ["branch", "un/3f2a", "main"]);
        const before = yield* sh(existing.box, ["rev-parse", "un/3f2a"]);
        yield* write(existing.laptop, "app.ts", "export const version = 2;\n");
        yield* sh(existing.laptop, ["commit", "--quiet", "-am", "ahead"]);
        const error = yield* Effect.flip(existing.apply);
        assert.equal(error._tag, "HandoffGitStepError");
        assert.equal(yield* sh(existing.box, ["rev-parse", "un/3f2a"]), before);
      }),
    ),
  );

  test.effect("refuses paths that are the same file here", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const collide = yield* moveToBox("collide");
        yield* sh(collide.box, ["config", "core.ignorecase", "true"]);
        yield* write(collide.laptop, "README.md", "one\n");
        yield* write(collide.laptop, "readme.md", "two\n");
        // A case-insensitive volume keeps one file for both names, so a commit names both.
        for (const [file, text] of [
          ["README.md", "one\n"],
          ["readme.md", "two\n"],
        ]) {
          const blob = yield* sh(collide.laptop, ["hash-object", "-w", "--stdin"], text);
          yield* sh(collide.laptop, [
            "-c",
            "core.ignorecase=false",
            "update-index",
            "--add",
            "--cacheinfo",
            `100644,${blob},${file}`,
          ]);
        }
        yield* sh(collide.laptop, ["commit", "--quiet", "-m", "both spellings"]);
        const error = yield* refusedWithNothingLeft(collide.apply, collide.box, collide.worktree);
        assert.equal(error._tag, "HandoffGitStepError");
      }),
    ),
  );

  test.effect("checks out with no filter driver configured here", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const filtered = yield* moveToBox("filtered");
        yield* sh(filtered.box, ["config", "filter.upper.smudge", "tr a-z A-Z"]);
        yield* write(filtered.laptop, ".gitattributes", "*.txt filter=upper\n");
        yield* write(filtered.laptop, "notes.txt", "hello\n");
        yield* filtered.apply;
        assert.equal(
          yield* fileSystem.readFileString(path.join(filtered.worktree, "notes.txt")),
          "hello\n",
        );
      }),
    ),
  );

  test.effect("refuses a bundle holding a malformed object", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root } = yield* repos;
        const tip = yield* sh(laptop, ["rev-parse", "HEAD"]);
        const tree = yield* sh(laptop, ["rev-parse", "HEAD^{tree}"]);
        const malformed = path.join(outDir, "malformed-commit");
        yield* fileSystem.writeFileString(
          malformed,
          `tree ${tree}\nparent ${tip}\nauthor nobody\ncommitter nobody\n\nsnapshot\n`,
        );
        const snapshot = yield* sh(laptop, [
          "hash-object",
          "-t",
          "commit",
          "-w",
          "--literally",
          malformed,
        ]);
        yield* sh(laptop, ["update-ref", "refs/un/handoff/fsck/snapshot", snapshot]);
        const bundlePath = path.join(outDir, "fsck.bundle");
        yield* sh(laptop, [
          "bundle",
          "create",
          bundlePath,
          "refs/un/handoff/fsck/snapshot",
          "^main",
        ]);
        const worktree = path.join(root, "box-fsck");
        const error = yield* refusedWithNothingLeft(
          handoff.apply({
            repoRoot: box,
            worktreePath: worktree,
            handoffId: "fsck",
            bundlePath,
            branch: null,
            tip,
            snapshot,
            fenced: true,
          }),
          box,
          worktree,
        );
        assert.equal(error._tag, "HandoffGitStepError");
        if (error._tag === "HandoffGitStepError") assert.equal(error.step, "fetch");
      }),
    ),
  );

  test.effect("sends only what no remote has when the remote is not named origin", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { root, outDir } = yield* repos;
        const laptop = path.join(root, "upstream-only");
        yield* sh(root, [
          "clone",
          "--quiet",
          "--origin",
          "upstream",
          path.join(root, "origin.git"),
          laptop,
        ]);
        yield* sh(laptop, ["checkout", "--quiet", "-b", "un/5c1e"]);
        yield* write(laptop, "app.ts", "export const version = 2;\n");
        yield* sh(laptop, ["commit", "--quiet", "-am", "Bump the version"]);
        const pushed = yield* sh(laptop, ["rev-parse", "upstream/main"]);
        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "upstream", outDir });
        const header = (yield* fileSystem.readFile(packed.bundlePath)).subarray(0, 4096);
        const prerequisites = Buffer.from(header)
          .toString("latin1")
          .split("\n\n")[0]!
          .split("\n")
          .filter((line) => line.startsWith("-"))
          .map((line) => line.slice(1).split(" ")[0]);
        assert.deepStrictEqual(prerequisites, [pushed]);
      }),
    ),
  );
});
