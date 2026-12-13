import { ProjectCloneStage } from "@unblock/orchestration-contracts";
import * as RepositoryClones from "@unblock/orchestration/host/repository-clones";
import { Command } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { refuse } from "./commands.ts";

export const CLONE_WAIT_DEFAULT = 30;

const CloneState = Schema.Struct({
  path: Schema.String,
  url: Schema.String,
  repository: Schema.optional(Schema.String),
  state: Schema.Literals(["cloning", "done", "failed"]),
  progress: Schema.optional(
    Schema.Struct({
      stage: ProjectCloneStage,
      percent: Schema.optional(Schema.Int),
    }),
  ),
  error: Schema.optional(Schema.String),
});

const CloneCommand = Command.make("threads.clone", {
  title: "Clone a repository here",
  description: `Clones a repository into a folder on this machine with this machine's own Git access, so a thread can move here or start in it; folder defaults to <threads.cloneFolder>/<name>. Returns once it is done or failed, or after timeoutSeconds (default ${CLONE_WAIT_DEFAULT}, max 300) with done false while it goes on; calling it again with the same input waits again, and is done at once when the checkout is already there.`,
  access: "admin",
  expose: ["palette", "cli", "agent"],
  acceptsLinks: true,
  input: Schema.Struct({
    url: Schema.String.annotate({
      description: "An https://, http:// or ssh:// URL, or user@host:path.",
    }),
    folder: Schema.optional(
      Schema.String.annotate({ description: "Where the checkout goes, absolute or under ~." }),
    ),
    timeoutSeconds: Schema.optional(
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 300 })),
    ),
  }),
  output: Schema.Struct({ clone: CloneState, done: Schema.Boolean, next: Schema.String }),
});

const CloneCancel = Command.make("threads.cloneCancel", {
  title: "Stop a clone",
  description:
    "Stops the clone running into folder, as threads.clone named it, and removes what it wrote.",
  access: "admin",
  expose: ["palette", "cli", "agent"],
  acceptsLinks: true,
  input: Schema.Struct({ folder: Schema.String }),
  output: Schema.Struct({ cancelled: Schema.Boolean, message: Schema.String }),
});

const nextAfter = (clone: RepositoryClones.Clone) => {
  switch (clone.state) {
    case "cloning":
      return "The clone goes on. Call threads.clone again with the same input to keep waiting, or threads.cloneCancel to stop it.";
    case "done":
      return `Move a thread into ${clone.path} with threads.handoff from the machine that has it, or start one there with threads.create.`;
    case "failed":
      return "Nothing was left at the folder. Call threads.clone again once the error is fixed.";
  }
};

export const register = Effect.fnUntraced(function* (options: {
  readonly cloneFolder: Effect.Effect<string>;
}) {
  const clones = yield* RepositoryClones.RepositoryClones;

  yield* Command.handle(CloneCommand, ({ url, folder, timeoutSeconds }) =>
    Effect.gen(function* () {
      const started = yield* clones
        .clone({ url, folder, base: yield* options.cloneFolder })
        .pipe(Effect.catchTag("CloneRefused", (refused) => refuse(refused.reason)));
      const clone =
        started.state === "cloning"
          ? ((yield* clones.wait(
              started.path,
              `${timeoutSeconds ?? CLONE_WAIT_DEFAULT} seconds`,
            )) ?? started)
          : started;
      return { clone, done: clone.state !== "cloning", next: nextAfter(clone) };
    }),
  );

  yield* Command.handle(CloneCancel, ({ folder }) =>
    Effect.map(clones.cancel(folder), (cancelled) => ({
      cancelled,
      message: cancelled
        ? `The clone into ${folder} stopped, and nothing was left there.`
        : `No clone into ${folder} is running.`,
    })),
  );
});
