import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { CheckpointRef } from "@unblock/orchestration-contracts";
import * as ServerConfig from "../src/config.ts";
import * as ProcessRunner from "../src/processRunner.ts";
import * as GitVcsDriver from "../src/vcs/GitVcsDriver.ts";
import * as VcsProcess from "../src/vcs/VcsProcess.ts";

const platform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

const driverLayer = GitVcsDriver.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "un-git-driver-" })),
  Layer.provideMerge(platform),
);

const shapeLayer = VcsProcess.layer.pipe(Layer.provideMerge(platform));

const tempDir = Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
  Effect.flatMap(fileSystem.makeTempDirectoryScoped({ prefix: "un-git-driver-" }), (dir) =>
    fileSystem.realPath(dir),
  ),
);

const makeRepo = <E, R>(
  git: (cwd: string, args: ReadonlyArray<string>) => Effect.Effect<string, E, R>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* tempDir;
    yield* git(cwd, ["init", "--initial-branch=main"]);
    yield* git(cwd, ["config", "user.name", "Test"]);
    yield* git(cwd, ["config", "user.email", "test@test.invalid"]);
    yield* fileSystem.writeFileString(path.join(cwd, "file.txt"), "initial\n");
    yield* git(cwd, ["add", "."]);
    yield* git(cwd, ["commit", "-m", "initial"]);
    return cwd;
  });

const driverGit = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.flatMap(GitVcsDriver.GitVcsDriver, (driver) =>
    driver.execute({ operation: "test.git", cwd, args, timeoutMs: 10_000 }),
  ).pipe(Effect.map((result) => result.stdout.trim()));

const addWorktrees = (cwd: string, ...worktrees: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.GitVcsDriver;
    for (const worktree of worktrees) {
      yield* driver.createWorktree({
        cwd,
        path: worktree,
        refName: "main",
        newRefName: `feature/${path.basename(worktree)}`,
      });
    }
  });

it.layer(driverLayer)("worktree records", (layered) => {
  layered.effect("removing a gone worktree forgets only that one", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const cwd = yield* makeRepo(driverGit);
      const worktrees = yield* tempDir;
      const gone = path.join(worktrees, "gone");
      const away = path.join(worktrees, "away");
      yield* addWorktrees(cwd, gone, away);
      yield* fileSystem.remove(gone, { recursive: true });
      yield* fileSystem.remove(away, { recursive: true });

      yield* driver.removeWorktree({ cwd, path: gone });

      const registered = yield* driverGit(cwd, ["worktree", "list", "--porcelain"]);
      assert.notInclude(registered, gone);
      assert.include(registered, away);
    }),
  );

  layered.effect("pruning with a live worktree's path forgets nothing", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const cwd = yield* makeRepo(driverGit);
      const worktrees = yield* tempDir;
      const away = path.join(worktrees, "away");
      const live = path.join(worktrees, "live");
      yield* addWorktrees(cwd, away, live);
      yield* fileSystem.remove(away, { recursive: true });

      yield* driver.pruneWorktrees({ cwd, worktreePath: live });

      const registered = yield* driverGit(cwd, ["worktree", "list", "--porcelain"]);
      assert.include(registered, away);
      assert.include(registered, live);
    }),
  );

  layered.effect("pruning a gone worktree through a symlinked parent forgets it", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const cwd = yield* makeRepo(driverGit);
      const worktrees = yield* tempDir;
      const gone = path.join(worktrees, "gone");
      yield* addWorktrees(cwd, gone);
      yield* fileSystem.remove(gone, { recursive: true });
      const linked = path.join(yield* tempDir, "linked");
      yield* fileSystem.symlink(worktrees, linked);

      yield* driver.pruneWorktrees({ cwd, worktreePath: path.join(linked, "gone") });

      const registered = yield* driverGit(cwd, ["worktree", "list", "--porcelain"]);
      assert.notInclude(registered, gone);
    }),
  );
});

it.layer(shapeLayer)("the Git driver", (layered) => {
  layered.effect("signs checkpoint commits as Unblock at localhost", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const git = (cwd: string, args: ReadonlyArray<string>) =>
        driver
          .execute({ operation: "test.git", cwd, args })
          .pipe(Effect.map((result) => result.stdout.trim()));
      const cwd = yield* makeRepo(git);
      const head = yield* git(cwd, ["rev-parse", "HEAD"]);
      const clean = CheckpointRef.make("refs/un/checkpoints/clean");
      const dirty = CheckpointRef.make("refs/un/checkpoints/dirty");

      yield* driver.checkpoints.captureHeadCheckpoint({ cwd, checkpointRef: clean, head });
      yield* fileSystem.writeFileString(path.join(cwd, "file.txt"), "changed\n");
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: dirty });

      for (const ref of [clean, dirty]) {
        assert.strictEqual(
          yield* git(cwd, ["log", "-1", "--format=%an <%ae>|%cn <%ce>", ref]),
          "Unblock <unblock@localhost>|Unblock <unblock@localhost>",
          ref,
        );
      }
    }),
  );

  layered.effect("treats a missing git program as outside any repository", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const cwd = yield* tempDir;
      const missingGit = Layer.effect(
        VcsProcess.VcsProcess,
        Effect.map(VcsProcess.make, (vcsProcess) =>
          VcsProcess.VcsProcess.of({
            run: (input) => vcsProcess.run({ ...input, command: path.join(cwd, "git") }),
          }),
        ),
      ).pipe(Layer.provide(ProcessRunner.layer));
      const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(Effect.provide(missingGit));

      assert.strictEqual(yield* driver.isInsideWorkTree(cwd), false);
      assert.strictEqual(yield* driver.detectRepository(cwd), null);
    }),
  );

  layered.effect(
    "a restore that removes a nested workspace makes it again before the case-insensitive pass",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        let removed = false;
        const removingRestore = Layer.effect(
          VcsProcess.VcsProcess,
          Effect.map(VcsProcess.make, (vcsProcess) =>
            VcsProcess.VcsProcess.of({
              run: (input) =>
                vcsProcess.run(input).pipe(
                  Effect.tap(() =>
                    !removed && input.args.includes("restore") && input.args.includes("--source")
                      ? fileSystem.remove(input.cwd, { recursive: true }).pipe(
                          Effect.andThen(
                            Effect.sync(() => {
                              removed = true;
                            }),
                          ),
                          Effect.orDie,
                        )
                      : Effect.void,
                  ),
                ),
            }),
          ),
        ).pipe(Layer.provide(ProcessRunner.layer));
        const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
          Effect.provide(removingRestore),
        );
        const git = (cwd: string, args: ReadonlyArray<string>) =>
          driver
            .execute({ operation: "test.git", cwd, args })
            .pipe(Effect.map((result) => result.stdout.trim()));
        const repo = yield* makeRepo(git);
        const workspace = path.join(repo, "workspace");
        yield* fileSystem.makeDirectory(workspace);
        yield* fileSystem.writeFileString(path.join(workspace, "notes.txt"), "kept\n");
        yield* git(repo, ["add", "."]);
        yield* git(repo, ["commit", "-m", "workspace"]);
        yield* git(repo, ["config", "core.ignorecase", "true"]);
        const checkpointRef = CheckpointRef.make("refs/un/checkpoints/workspace");
        yield* driver.checkpoints.captureCheckpoint({ cwd: workspace, checkpointRef });

        assert.isTrue(
          yield* driver.checkpoints.restoreCheckpoint({ cwd: workspace, checkpointRef }),
        );
        assert.isTrue(removed);
        assert.isTrue(yield* fileSystem.exists(workspace));
      }),
  );
});
