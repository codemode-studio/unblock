import * as NodeFS from "node:fs/promises";
import * as NodePath from "node:path";

import * as GitWriter from "@unblock/extension-git/writer";
import {
  type ModelSelection,
  ProviderInstanceId,
  type TextGenerationError,
  ThreadId,
  TrimmedNonEmptyString,
} from "@unblock/orchestration-contracts";
import * as OrchestrationRuntime from "@unblock/orchestration/host/OrchestrationRuntime";
import * as ProjectionStore from "@unblock/orchestration/orchestration/ProjectionStore";
import { repositoryConventionsTextGenerationPolicy } from "@unblock/orchestration/textGeneration/TextGenerationPresets";
import { Command, ExtensionPoint, Setting } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type * as Provider from "./provider.ts";
import * as Writer from "./writer.ts";

export const WriterSetting = Setting.make("threads.writer", {
  title: "Agent that writes commit messages, pull requests and branch names",
  description:
    "The agent from threads.providers, and optionally its model, that git.writeCommitMessage, source-control.writePullRequest and threads.writeBranchName send changes or a thread's first message to, with your own sign-in. Only an agent that writes without running commands can be named. Without a model it writes on the small model it picks.",
  schema: Schema.Struct({
    agent: ProviderInstanceId,
    model: Schema.optional(TrimmedNonEmptyString),
  }),
  default: { agent: ProviderInstanceId.make("claudeAgent") },
  ui: {
    page: "source-control",
    sectionKey: "section.textGeneration",
    sectionOrder: 20,
    order: 10,
    scopes: ["user", "space"],
    labelKey: "setting.writer.label",
    hintKey: "setting.writer.hint",
    searchTitleKey: "setting.writer.searchTitle",
    hidden: true,
  },
});

/** Writers running at once across the kernel; one more is refused. */
const MOST_AT_ONCE = 4;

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
  descriptor.textFromCode === true &&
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
  dataFolder: string,
) {
  const settings = yield* Setting.Settings;
  const writers = yield* OrchestrationRuntime.Writers;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const emptyFolder = NodePath.join(dataFolder, "writer");
  let running = 0;

  const choose = Effect.gen(function* () {
    const chosen = yield* Setting.get(WriterSetting).pipe(
      Effect.provideService(Setting.Settings, settings),
      Effect.orElseSucceed(() => WriterSetting.default),
    );
    const listed = yield* list;
    const ready = listed.filter(
      (descriptor) => canWrite(descriptor) && writers.get(descriptor.id) !== undefined,
    );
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
    if (named.textFromCode !== true) {
      return yield* refuse(
        `${named.name}, which threads.writer names, writes only thread titles: it does not declare that it writes without running commands, so Unblock sends it no code. Set threads.writer to another agent. ${others}`,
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

  const slot = Effect.acquireRelease(
    Effect.suspend(() => {
      if (running >= MOST_AT_ONCE) {
        return Effect.fail(
          refuse(
            `${MOST_AT_ONCE} texts are being written already, the most at once. Try again once one is done.`,
          ),
        );
      }
      running += 1;
      return Effect.void;
    }),
    () =>
      Effect.sync(() => {
        running -= 1;
      }),
  );

  const write = <I, A>(
    what: string,
    timeoutSeconds: number,
    read: GitWriter.Read<I>,
    run: (
      writer: OrchestrationRuntime.TextWriter,
      cwd: string,
      modelSelection: ModelSelection | undefined,
      read: { readonly input: I; readonly conventions: string },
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
      yield* slot;
      const written = yield* Effect.gen(function* () {
        const cwd = yield* Effect.tryPromise(() =>
          NodeFS.mkdir(emptyFolder, { recursive: true }),
        ).pipe(
          Effect.as(emptyFolder),
          Effect.mapError(() => refuse(`Unblock could not make ${emptyFolder} to write in.`)),
        );
        const sent = yield* read;
        return yield* run(
          writer,
          cwd,
          model === undefined ? undefined : { instanceId: descriptor.id, model },
          sent,
        ).pipe(
          Effect.mapError((error) =>
            refuse(`${descriptor.name} could not write ${what}: ${error.detail}`),
          ),
        );
      }).pipe(
        Effect.timeoutOrElse({
          duration: `${timeoutSeconds} seconds`,
          orElse: () =>
            Effect.fail(
              refuse(
                `Unblock stopped writing ${what} after ${timeoutSeconds} seconds: reading what to send and ${descriptor.name}'s writing took longer. Try again, allow longer with timeoutSeconds (up to ${GitWriter.MAX_TIMEOUT_SECONDS}), or set threads.writer to another agent.`,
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
    }).pipe(Effect.scoped);

  const implementation: GitWriter.Implementation = {
    commitMessage: (read, { timeoutSeconds }) =>
      Effect.map(
        write(
          "a commit message",
          timeoutSeconds,
          read,
          (writer, cwd, modelSelection, { input, conventions }) =>
            writer.generateCommitMessage({
              ...input,
              cwd,
              policy: policyFor(conventions),
              ...(modelSelection === undefined ? {} : { modelSelection }),
            }),
        ),
        ({ written, writtenBy }) => ({ subject: written.subject, body: written.body, writtenBy }),
      ),
    pullRequest: (read, { timeoutSeconds }) =>
      Effect.map(
        write(
          "a pull request",
          timeoutSeconds,
          read,
          (writer, cwd, modelSelection, { input, conventions }) =>
            writer.generatePrContent({
              ...input,
              cwd,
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
      const missing = refuse(`There is no thread ${threadId}.`);
      const read = Effect.gen(function* () {
        yield* projections.getThread(threadId).pipe(Effect.mapError(() => missing));
        const { messages } = yield* projections
          .getThreadRecords(threadId, ["messages"])
          .pipe(Effect.mapError(() => missing));
        const first = messages
          .filter((message) => message.role === "user" && message.text.trim() !== "")
          .toSorted((a, b) => a.createdAt.epochMilliseconds - b.createdAt.epochMilliseconds)[0];
        if (first === undefined) {
          return yield* refuse(
            `Thread ${threadId} has no message yet to name a branch after. Send it one with threads.send first.`,
          );
        }
        return { input: first.text, conventions: "" };
      });
      const { written, writtenBy } = yield* write(
        "a branch name",
        timeoutSeconds ?? GitWriter.DEFAULT_TIMEOUT_SECONDS,
        read,
        (writer, cwd, modelSelection, { input }) =>
          writer.generateBranchName({
            cwd,
            message: input,
            naming: { mode: "semantic", prefix: "", instructions: "" },
            ...(modelSelection === undefined ? {} : { modelSelection }),
          }),
      );
      return { branch: written.branch, writtenBy };
    }),
  );
});
