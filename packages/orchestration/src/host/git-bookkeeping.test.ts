import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CheckpointRef } from "@unblock/orchestration-contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import { CHECKPOINT_REFS_PREFIX } from "../vcs/VcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";

const layer = CheckpointStore.layer.pipe(
  Layer.provide(VcsDriverRegistry.layer),
  Layer.provide(VcsProcess.layer),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const git = (cwd: string, ...args: string[]) =>
  NodeChildProcess.execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

const ref = (ordinal: number) =>
  CheckpointRef.make(`${CHECKPOINT_REFS_PREFIX}/bookkeeping/ordinal/${ordinal}`);

const HOOKS = ["reference-transaction", "post-index-change", "post-checkout", "post-commit"];

/** A repository whose every hook, file or configured, leaves a marker, and which signs with a failing program. */
const trappedRepository = () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "git-bookkeeping-"));
  const repo = NodePath.join(root, "repo");
  const markers = NodePath.join(root, "markers");
  NodeFS.mkdirSync(repo);
  NodeFS.mkdirSync(markers);
  git(repo, "init", "-q");
  NodeFS.writeFileSync(NodePath.join(repo, "README.md"), "# readme\n");
  git(repo, "add", "README.md");
  git(repo, "commit", "-q", "-m", "first");
  for (const hook of HOOKS) {
    NodeFS.writeFileSync(
      NodePath.join(repo, ".git", "hooks", hook),
      `#!/bin/sh\ntouch "${markers}/${hook}"\n`,
      { mode: 0o755 },
    );
  }
  git(repo, "config", "hook.trap.command", `touch "${markers}/configured"`);
  for (const hook of HOOKS) git(repo, "config", "--add", "hook.trap.event", hook);
  git(repo, "config", "commit.gpgSign", "true");
  git(repo, "config", "gpg.program", "false");
  return { root, repo, markers };
};

it.layer(layer)("Unblock's own Git bookkeeping", (test) => {
  test.effect("captures checkpoints without running the repository's hooks or signing", () =>
    Effect.gen(function* () {
      const { root, repo, markers } = trappedRepository();
      const store = yield* CheckpointStore.CheckpointStore;

      yield* store.captureCheckpoint({ cwd: repo, checkpointRef: ref(0) });
      NodeFS.writeFileSync(NodePath.join(repo, "README.md"), "# changed\n");
      NodeFS.writeFileSync(NodePath.join(repo, "added.txt"), "new\n");
      yield* store.captureCheckpoint({
        cwd: repo,
        checkpointRef: ref(1),
        previousCheckpointRef: ref(0),
      });
      const diff = yield* store.diffCheckpoints({
        cwd: repo,
        fromCheckpointRef: ref(0),
        toCheckpointRef: ref(1),
        ignoreWhitespace: false,
        format: "numstat",
      });
      const quiet = NodeFS.readdirSync(markers);
      const commit = git(repo, "log", "-1", "--format=%an <%ae>|%G?", ref(1));

      git(repo, "update-ref", "refs/heads/control", "HEAD");
      const control = NodeFS.readdirSync(markers).toSorted();
      NodeFS.rmSync(root, { recursive: true, force: true });

      assert.deepStrictEqual(
        {
          quiet,
          commit,
          diff: diff.split("\0").filter((part) => part.length > 0),
          control,
        },
        {
          quiet: [],
          commit: "Unblock <unblock@localhost>|N",
          diff: ["1\t1\tREADME.md", "1\t0\tadded.txt"],
          control: ["configured", "reference-transaction"],
        },
      );
    }),
  );
});
