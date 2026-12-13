import * as GitWriter from "@unblock/extension-git/writer";
import {
  type ModelSelection,
  ProviderInstanceId,
  type TextGenerationError,
  ThreadId,
  TrimmedNonEmptyString,
} from "@unblock/orchestration-contracts";
import * as OrchestrationRuntime from "@unblock/orchestration/host/OrchestrationRuntime";
import * as ThreadFolders from "@unblock/orchestration/host/thread-folders";
import * as ProjectionStore from "@unblock/orchestration/orchestration-v2/ProjectionStore";
import { repositoryConventionsTextGenerationPolicy } from "@unblock/orchestration/textGeneration/TextGenerationPresets";
import { Command, ExtensionPoint, Setting } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import type * as Provider from "./provider.ts";
import * as Writer from "./writer.ts";

export const WriterSetting = Setting.make("threads.writer", {
  title: "Agent that writes commit messages, pull requests and branch names",
  description:
    "The agent from threads.providers, and optionally its model, that git.writeCommitMessage, source-control.writePullRequest and threads.writeBranchName send changes or a thread's first message to, with your own sign-in. Empty means the first agent there that can write and is signed in, on the small model it picks.",
  schema: Schema.NullOr(
    Schema.Struct({
      agent: ProviderInstanceId,
      model: Schema.optional(TrimmedNonEmptyString),
    }),
  ),
  default: null,
});

const WriteBranchName = Command.make("threads.writeBranchName", {
  title: "Write a branch name",
  description:
    "Has the agent threads.writer names write a Git branch name from a thread's first message, for git.createBranch. Sends that message to the agent and changes nothing.",
  access: "write",
  expose: ["palette", "cli"],
  input: Schema.Struct({
    threadId: ThreadId,
    timeoutSeconds: Schema.optional(GitWriter.TimeoutSeconds),
  }),
  output: Schema.Struct({ branch: Schema.String, writtenBy: GitWriter.WrittenBy }),
});

const refuse = (reason: string) => new Command.Failure({ reason });

const canWrite = (descriptor: Provider.Descriptor) =>
  descriptor.available &&
  descriptor.textGeneration === true &&
  descriptor.installed !== false &&
  descriptor.auth?.status !== "unauthenticated";

const policyFor = (conventions: string | undefined) =>
  conventions === undefined || conventions === ""
    ? repositoryConventionsTextGenerationPolicy
    : {
        ...repositoryConventionsTextGenerationPolicy,
        commitInstructions: `${repositoryConventionsTextGenerationPolicy.commitInstructions}\n\n${conventions}`,
        changeRequestInstructions: `${repositoryConventionsTextGenerationPolicy.changeRequestInstructions}\n\n${conventions}`,
      };

export const register = Effect.fnUntraced(function* (
  list: Effect.Effect<ReadonlyArray<Provider.Descriptor>>,
) {
  const settings = yield* Setting.Settings;
  const writers = yield* OrchestrationRuntime.Writers;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sql = yield* SqlClient.SqlClient;

  const choose = Effect.gen(function* () {
    const chosen = yield* Setting.get(WriterSetting).pipe(
      Effect.provideService(Setting.Settings, settings),
      Effect.orElseSucceed(() => null),
    );
    const listed = yield* list;
    const ready = listed.filter(
      (descriptor) => canWrite(descriptor) && writers.get(descriptor.id) !== undefined,
    );
    if (chosen === null) {
      const first = ready[0];
      if (first === undefined) {
        return yield* refuse(
          "No agent can write this: none in threads.providers that writes text is available and signed in. Turn one on and sign in, or set threads.writer to one that can.",
        );
      }
      return { descriptor: first, model: undefined };
    }
    const named = listed.find((descriptor) => descriptor.id === chosen.agent);
    const others =
      ready.length === 0
        ? "None that can is available now."
        : `These can: ${ready.map((each) => `${each.name} (${each.id})`).join(", ")}.`;
    if (named === undefined) {
      return yield* refuse(
        `threads.writer names ${chosen.agent}, which no extension offers. Set it to an agent from threads.providers. ${others}`,
      );
    }
    if (named.textGeneration !== true) {
      return yield* refuse(
        `${named.name}, which threads.writer names, cannot write text. Set threads.writer to another agent. ${others}`,
      );
    }
    if (!ready.includes(named)) {
      return yield* refuse(
        `${named.name}, which threads.writer names, cannot write now: ${named.reason ?? (named.auth?.status === "unauthenticated" ? "it is not signed in" : "it is not available")}. ${others}`,
      );
    }
    const model = named.models?.find((each) => each.slug === chosen.model);
    if (chosen.model !== undefined && named.models !== undefined) {
      if (model === undefined) {
        return yield* refuse(
          `${named.name} has no model ${chosen.model}. Set threads.writer's model to one threads.providers lists for it, or leave it out.`,
        );
      }
      if (model.supportsTextGeneration === false) {
        return yield* refuse(
          `${named.name}'s model ${chosen.model} cannot write text. Set threads.writer's model to another, or leave it out.`,
        );
      }
    }
    return { descriptor: named, model: chosen.model };
  });

  const write = <A>(
    what: string,
    timeoutSeconds: number,
    run: (
      writer: OrchestrationRuntime.TextWriter,
      modelSelection: ModelSelection | undefined,
    ) => Effect.Effect<A, TextGenerationError>,
  ) =>
    Effect.gen(function* () {
      const { descriptor, model } = yield* choose;
      const writer = writers.get(descriptor.id);
      if (writer === undefined) {
        return yield* refuse(
          `${descriptor.name} stopped before it could write ${what}. Try again.`,
        );
      }
      const written = yield* run(
        writer,
        model === undefined ? undefined : { instanceId: descriptor.id, model },
      ).pipe(
        Effect.mapError((error) =>
          refuse(`${descriptor.name} could not write ${what}: ${error.detail}`),
        ),
        Effect.timeoutOrElse({
          duration: `${timeoutSeconds} seconds`,
          orElse: () =>
            Effect.fail(
              refuse(
                `${descriptor.name} did not write ${what} within ${timeoutSeconds} seconds, so Unblock stopped it. Try again, allow longer with timeoutSeconds, or set threads.writer to another agent.`,
              ),
            ),
        }),
      );
      return {
        written,
        writtenBy: {
          agent: descriptor.id,
          name: descriptor.name,
          ...(model === undefined ? {} : { model }),
        },
      };
    });

  const implementation: GitWriter.Implementation = {
    commitMessage: (input, { conventions, timeoutSeconds }) =>
      Effect.map(
        write("a commit message", timeoutSeconds, (writer, modelSelection) =>
          writer.generateCommitMessage({
            ...input,
            policy: policyFor(conventions),
            ...(modelSelection === undefined ? {} : { modelSelection }),
          }),
        ),
        ({ written, writtenBy }) => ({ subject: written.subject, body: written.body, writtenBy }),
      ),
    pullRequest: (input, { conventions, timeoutSeconds }) =>
      Effect.map(
        write("a pull request", timeoutSeconds, (writer, modelSelection) =>
          writer.generatePrContent({
            ...input,
            policy: policyFor(conventions),
            ...(modelSelection === undefined ? {} : { modelSelection }),
          }),
        ),
        ({ written, writtenBy }) => ({ title: written.title, body: written.body, writtenBy }),
      ),
  };
  yield* ExtensionPoint.contribute(GitWriter.point, {
    descriptor: { title: "Threads' agents" },
    implementation,
  });
  yield* ExtensionPoint.offer(Writer.point, {
    descriptor: { title: "Threads' agents" },
    implementation,
  });

  yield* Command.handle(WriteBranchName, ({ threadId, timeoutSeconds }) =>
    Effect.gen(function* () {
      const failed = () => refuse(`There is no thread ${threadId}.`);
      yield* projections.getThread(threadId).pipe(Effect.mapError(failed));
      const { messages } = yield* projections
        .getThreadRecords(threadId, ["messages"])
        .pipe(Effect.mapError(failed));
      const first = messages
        .filter((message) => message.role === "user" && message.text.trim() !== "")
        .toSorted((a, b) => a.createdAt.epochMilliseconds - b.createdAt.epochMilliseconds)[0];
      if (first === undefined) {
        return yield* refuse(
          `Thread ${threadId} has no message yet to name a branch after. Send it one with threads.send first.`,
        );
      }
      const [cwd] = yield* ThreadFolders.ofThread(threadId).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.mapError(failed),
      );
      if (cwd === undefined) return yield* failed();
      const { written, writtenBy } = yield* write(
        "a branch name",
        timeoutSeconds ?? GitWriter.DEFAULT_TIMEOUT_SECONDS,
        (writer, modelSelection) =>
          writer.generateBranchName({
            cwd,
            message: first.text,
            naming: { mode: "semantic", prefix: "", instructions: "" },
            ...(modelSelection === undefined ? {} : { modelSelection }),
          }),
      );
      return { branch: written.branch, writtenBy };
    }),
  );
});
