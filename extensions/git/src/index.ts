import * as NodeCrypto from "node:crypto";

import {
  GitRunStackedActionResult,
  ReviewBranchCommitsInput,
  ReviewBranchCommitsResult,
  ReviewDiffFileContentsInput,
  ReviewDiffFileContentsResult,
  ReviewDiffPreviewInput,
  ReviewDiffPreviewResult,
  TrimmedNonEmptyString,
  VcsCreateRefResult,
  VcsListRefsInput,
  VcsListRefsResult,
  VcsPullResult,
  VcsRefreshStatusResult,
  VcsStatusStreamEvent,
  VcsSwitchRefResult,
} from "@unblock/orchestration-contracts";
import {
  Command,
  DataDirectory,
  Extension,
  ExtensionPoint,
  Registry,
  Setting,
  Stream,
} from "@unblock/sdk";
import type { Caller } from "@unblock/contracts/caller";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as EffectStream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as Access from "./access.ts";
import * as Checkouts from "./checkouts.ts";
import * as Shown from "./shown.ts";
import * as Watch from "./watch.ts";
import * as Writer from "./writer.ts";

const FetchInterval = Setting.make("git.fetchInterval", {
  title: "Fetch in the background every (seconds)",
  description:
    "While a repository's status is open, Unblock fetches its remote this often with your own Git credentials, slower while nothing changes. 0 turns the fetch off.",
  schema: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 86_400 })),
  default: 30,
  ui: {
    page: "source-control",
    sectionKey: "section.git",
    sectionOrder: 10,
    order: 10,
    scopes: ["user", "machine"],
    labelKey: "setting.fetchInterval.label",
    hintKey: "setting.fetchInterval.hint",
    control: "select",
    options: [
      { value: 0, labelKey: "setting.fetchInterval.zero" },
      { value: 15, labelKey: "setting.fetchInterval.option.15" },
      { value: 30, labelKey: "setting.fetchInterval.option.30" },
      { value: 60, labelKey: "setting.fetchInterval.option.60" },
      { value: 300, labelKey: "setting.fetchInterval.option.300" },
      { value: 900, labelKey: "setting.fetchInterval.option.900" },
    ],
    allowCustom: "integer",
    unit: "seconds",
    zeroLabelKey: "setting.fetchInterval.zero",
  },
});

const Folder = TrimmedNonEmptyString.annotate({
  description: "An absolute path: a project folder, a thread's worktree, or a folder inside one.",
});
const BranchName = TrimmedNonEmptyString;
const Files = Schema.Array(Schema.NonEmptyString).check(Schema.isMinLength(1));
const ShownFiles = Schema.Array(Shown.File).check(Schema.isMinLength(1));
const CommitAndPush = Schema.Struct({
  commit: GitRunStackedActionResult.fields.commit,
  push: GitRunStackedActionResult.fields.push,
});

const expose = ["palette", "cli", "agent"] as const;

const Watched = Schema.TaggedStruct("watch", { coverage: Watch.Coverage });
const StatusInput = Schema.Struct({ folder: Folder, omitFiles: Schema.optional(Schema.Boolean) });

const Status = Stream.make("git.status", {
  title: "A repository's status",
  description:
    "The branch, its upstream and how far ahead and behind it is, and the changed files of the repository a folder is in: a snapshot, then each change, as files are edited, staged, committed or switched and after each background fetch. A watch item says when the files are watched only partly or not at all, so the status may be out of date until git.refresh, and again when that changes. omitFiles leaves out the file list and keeps its counts.",
  input: StatusInput,
  item: Schema.Union([VcsStatusStreamEvent, Watched]),
  access: "read",
});

const Edits = Stream.make("git.edits", {
  title: "Edits in a checkout",
  description:
    "An item now, then one after each burst of changes to the files, index or branches of the repository a folder is in, for reading git.diff again. coverage says how much of it is watched.",
  input: Schema.Struct({ folder: Folder }),
  item: Schema.Struct({ coverage: Watch.Coverage }),
  access: "read",
});

const Refresh = Command.make("git.refresh", {
  title: "Read a repository's status",
  description:
    "Refreshes the repository status locally and updates open git.status streams. Set omitFiles to get counts without the file list.",
  access: "read",
  expose,
  acceptsAutomations: true,
  input: StatusInput,
  output: VcsRefreshStatusResult,
});

const Fetch = Command.make("git.fetch", {
  title: "Fetch from the remote",
  description:
    "Fetches the repository's primary remote with your own Git credentials, then reads its status again and returns it.",
  access: "write",
  expose,
  acceptsAutomations: true,
  input: Schema.Struct({ folder: Folder }),
  output: VcsRefreshStatusResult,
});

const Refs = Command.make("git.refs", {
  title: "List branches",
  description:
    "A page of the repository's local and remote-tracking branches, the current and default ones first, with the worktree each is checked out in. Narrow with query; page with cursor.",
  access: "read",
  expose,
  input: Schema.Struct({
    folder: Folder,
    query: Schema.optional(VcsListRefsInput.fields.query),
    kind: Schema.optional(VcsListRefsInput.fields.refKind),
    cursor: Schema.optional(VcsListRefsInput.fields.cursor),
    limit: Schema.optional(VcsListRefsInput.fields.limit),
  }),
  output: VcsListRefsResult,
});

const CreateBranch = Command.make("git.createBranch", {
  title: "Create a branch",
  description:
    "Creates a branch at the checked-out commit; switch also switches to it, which is refused while another thread runs in the checkout.",
  access: "write",
  expose,
  input: Schema.Struct({
    folder: Folder,
    name: BranchName,
    switch: Schema.optional(Schema.Boolean),
  }),
  output: VcsCreateRefResult,
});

const Switch = Command.make("git.switch", {
  title: "Switch branch",
  description:
    "Checks out a local branch, or a remote-tracking one as a local branch that tracks it. Git refuses when it would overwrite uncommitted changes; Unblock refuses while another thread runs in the checkout.",
  access: "write",
  expose,
  input: Schema.Struct({ folder: Folder, name: BranchName }),
  output: VcsSwitchRefResult,
});

const Pull = Command.make("git.pull", {
  title: "Pull",
  description:
    "Fast-forwards the checked-out branch to its upstream with your own Git credentials.",
  access: "write",
  expose,
  input: Schema.Struct({ folder: Folder }),
  output: VcsPullResult,
});

const Init = Command.make("git.init", {
  title: "Make a Git repository",
  description: "Runs git init in a folder.",
  access: "write",
  expose,
  input: Schema.Struct({ folder: Folder }),
  output: Schema.Struct({}),
});

const Commit = Command.make("git.commit", {
  title: "Commit",
  description:
    "Stages every change, or only files, and commits them with message, as you with your own Git config, signing and hooks.",
  access: "write",
  expose,
  input: Schema.Struct({
    folder: Folder,
    message: TrimmedNonEmptyString,
    files: Schema.optional(Files),
    shown: Schema.optional(ShownFiles).annotate({
      description:
        "Commits only these changes, and only as git.diff showed them. blob is the second id on a patch's index line, if it has one.",
    }),
  }),
  output: CommitAndPush,
});

const Push = Command.make("git.push", {
  title: "Push",
  description:
    "Pushes the checked-out branch with your own Git credentials and hooks, setting its upstream on the primary remote when it has none. With message, commits every change, or only files, first.",
  access: "destructive",
  expose,
  input: Schema.Struct({
    folder: Folder,
    message: Schema.optional(TrimmedNonEmptyString),
    files: Schema.optional(Files),
    shown: Schema.optional(ShownFiles).annotate({ description: "As in git.commit." }),
    expectedBranch: Schema.optional(BranchName),
  }),
  output: CommitAndPush,
});

const Commits = Command.make("git.commits", {
  title: "List a branch's commits",
  description:
    "The commits on the checked-out branch since it left baseRef, or the default branch.",
  access: "read",
  expose,
  input: ReviewBranchCommitsInput.mapFields(({ cwd: _cwd, ...fields }) => ({
    folder: Folder,
    ...fields,
  })),
  output: ReviewBranchCommitsResult,
});

const Diff = Command.make("git.diff", {
  title: "Preview a diff",
  description:
    "The uncommitted changes and the branch's changes since baseRef, or one commit's with commitSha, as unified diffs with per-file counts.",
  access: "read",
  expose,
  input: ReviewDiffPreviewInput.mapFields(({ cwd: _cwd, ...fields }) => ({
    folder: Folder,
    ...fields,
  })),
  output: ReviewDiffPreviewResult,
});

const FileContents = Command.make("git.fileContents", {
  title: "Read a file on both sides of a diff",
  description: "A changed file's whole contents before and after, for a diff from git.diff.",
  access: "read",
  expose,
  input: ReviewDiffFileContentsInput.mapFields(({ cwd: _cwd, ...fields }) => ({
    folder: Folder,
    ...fields,
  })),
  output: ReviewDiffFileContentsResult,
});

const WriteCommitMessage = Command.make("git.writeCommitMessage", {
  title: "Write a commit message",
  description:
    "Has the agent threads.writer names write a message for committing every change, or only files, as git.commit would. Sends the changes to that agent and commits nothing.",
  access: "write",
  expose: ["cli", "link"],
  input: Schema.Struct({
    folder: Folder,
    files: Schema.optional(Files),
    timeoutSeconds: Schema.optional(Writer.TimeoutSeconds),
  }),
  output: Schema.Struct({ message: Schema.String, writtenBy: Writer.WrittenBy }),
});

const explain = (error: { readonly message: string; readonly detail?: unknown }) =>
  new Command.Failure({
    reason: typeof error.detail === "string" ? error.detail : error.message,
  });

export default Extension.make({
  activate: Effect.gen(function* () {
    yield* Setting.declare(FetchInterval);
    const settings = yield* Setting.Settings;
    const fetchInterval = Setting.get(FetchInterval).pipe(
      Effect.map((seconds) => Duration.seconds(seconds)),
      Effect.orElseSucceed(() => Duration.seconds(FetchInterval.default)),
      Effect.provideService(Setting.Settings, settings),
    );
    const { path: dataFolder } = yield* DataDirectory;
    const outer = yield* Effect.scope;
    const platform = yield* Effect.context<
      ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
    >();
    const git = yield* Effect.cached(
      Effect.gen(function* () {
        const Runtime = yield* Effect.promise(() => import("./runtime.ts"));
        const services = yield* Runtime.make({ folder: dataFolder, fetchInterval }).pipe(
          Effect.provide(platform),
        );
        const watches = yield* Watch.makeWatches(services.driver, (cwd) =>
          services.broadcaster.refreshLocalStatus(cwd).pipe(Effect.ignore),
        );
        return { ...services, watches };
      }).pipe(Effect.orDie, Scope.provide(outer), Effect.uninterruptible),
    );

    const registry = yield* Registry;
    yield* ExtensionPoint.offer(Checkouts.point, {
      descriptor: { title: "Git" },
      implementation: {
        repository: (folder, caller) =>
          Effect.flatMap(git, ({ driver }) =>
            Access.repository(driver, folder, caller, "read"),
          ).pipe(Effect.provideService(Registry, registry)),
        running: (root) =>
          Access.runningIn(root).pipe(
            Effect.map((work) => work.map((each) => each.thread)),
            Effect.provideService(Registry, registry),
          ),
        exclusive: (root, caller, action, effect) =>
          Access.exclusive({
            root,
            caller,
            action,
            running: (checkout) =>
              Access.runningIn(checkout).pipe(Effect.provideService(Registry, registry)),
            effect,
          }).pipe(
            Effect.tap(() =>
              git.pipe(
                Effect.flatMap(({ broadcaster }) => broadcaster.refreshAfterCheckout(root)),
                Effect.ignore,
              ),
            ),
          ),
      },
    });

    const upstreamOf = (root: string) =>
      Effect.flatMap(git, ({ driver }) =>
        driver.execute({
          operation: "git.upstream",
          cwd: root,
          args: ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"],
          allowNonZeroExit: true,
        }),
      ).pipe(
        Effect.map((result) => (result.exitCode === 0 ? result.stdout.trim() : "")),
        Effect.orElseSucceed(() => ""),
      );

    let sequence = Date.now();
    yield* Stream.handle(Edits, ({ folder }, { caller }) =>
      EffectStream.unwrap(
        Effect.gen(function* () {
          const { driver, watches } = yield* git;
          const found = yield* Access.checkout(driver, folder, caller, "read");
          const { coverage, edits } = yield* watches.retain(found.root ?? found.folder);
          return EffectStream.zipLatestWith(
            SubscriptionRef.changes(coverage),
            SubscriptionRef.changes(edits),
            (covered) => ({ sequence: ++sequence, item: { coverage: covered } }),
          );
        }),
      ).pipe(
        EffectStream.mapError((error) =>
          error._tag === "CommandFailure" ? error : explain(error),
        ),
      ),
    );

    yield* Stream.handle(Status, ({ folder, omitFiles }, { caller }) =>
      EffectStream.unwrap(
        Effect.gen(function* () {
          const { driver, broadcaster, watches } = yield* git;
          const found = yield* Access.checkout(driver, folder, caller, "read");
          const cwd = found.root ?? found.folder;
          const { coverage } = yield* watches.retain(cwd);
          const now = yield* SubscriptionRef.get(coverage);
          const later = SubscriptionRef.changes(coverage).pipe(
            EffectStream.changes,
            EffectStream.drop(1),
          );
          return EffectStream.concat(
            now === "full" ? EffectStream.empty : EffectStream.make(now),
            later,
          ).pipe(
            EffectStream.map((covered) => ({ _tag: "watch" as const, coverage: covered })),
            EffectStream.merge(
              broadcaster.streamStatus({
                cwd,
                includeRemote: true,
                ...(omitFiles === true ? { omitWorkingTreeFiles: true } : {}),
              }),
            ),
          );
        }),
      ).pipe(
        EffectStream.mapError((error) =>
          error._tag === "CommandFailure" ? error : explain(error),
        ),
        EffectStream.map((item) => ({ sequence: ++sequence, item })),
      ),
    );

    const refreshQuietly = (cwd: string) =>
      Effect.flatMap(git, ({ broadcaster }) =>
        broadcaster.refreshStatus(cwd, { localOnly: true }).pipe(Effect.ignore),
      );

    yield* Command.handle(Refresh, ({ folder, omitFiles }, caller) =>
      Effect.gen(function* () {
        const { driver, broadcaster } = yield* git;
        const found = yield* Access.checkout(driver, folder, caller, "read");
        const status = yield* broadcaster
          .refreshStatus(found.root ?? found.folder, { localOnly: true })
          .pipe(Effect.mapError(explain));
        if (!omitFiles) return status;
        const { workingTree } = status;
        return {
          ...status,
          workingTree: {
            ...workingTree,
            fileCount: workingTree.files.length,
            filesOmitted: true,
            files: [],
          },
        };
      }),
    );

    yield* Command.handle(Fetch, ({ folder }, caller) =>
      Effect.gen(function* () {
        const { driver, workflow, broadcaster } = yield* git;
        const { root } = yield* Access.repository(driver, folder, caller, "write");
        const remoteName = yield* workflow.resolvePrimaryRemoteName(root).pipe(
          Effect.mapError(
            () =>
              new Command.Failure({
                reason: `${folder} has no remote to fetch from. Add one with git remote add origin <url>.`,
              }),
          ),
        );
        yield* workflow
          .fetchRemote({ cwd: root, remoteName })
          .pipe(
            Effect.mapError(explain),
            Access.withDeadline("Fetching from", remoteName),
            Access.withoutHooksFor(caller),
          );
        return yield* broadcaster.refreshStatus(root).pipe(Effect.mapError(explain));
      }),
    );

    yield* Command.handle(Refs, ({ folder, query, kind, cursor, limit }, caller) =>
      Effect.gen(function* () {
        const { driver, workflow } = yield* git;
        const { root } = yield* Access.repository(driver, folder, caller, "read");
        return yield* workflow
          .listRefs({
            cwd: root,
            ...(query === undefined ? {} : { query }),
            ...(kind === undefined ? {} : { refKind: kind }),
            ...(cursor === undefined ? {} : { cursor }),
            ...(limit === undefined ? {} : { limit }),
          })
          .pipe(Effect.mapError(explain));
      }),
    );

    yield* Command.handle(CreateBranch, ({ folder, name, switch: switchRef }, caller) =>
      Effect.gen(function* () {
        const { driver, workflow, broadcaster } = yield* git;
        const { root } = yield* Access.repository(driver, folder, caller, "write");
        if (switchRef !== true) {
          const created = yield* workflow
            .createRef({ cwd: root, refName: name })
            .pipe(Effect.mapError(explain), Access.withoutHooksFor(caller));
          yield* refreshQuietly(root);
          return created;
        }
        yield* Access.runsHooks(caller, "Switching branches", `git switch -c ${name}`);
        const created = yield* Access.exclusive({
          root,
          caller,
          action: "switching branches",
          running: Access.runningIn,
          effect: driver
            .createRef({ cwd: root, refName: name, switchRef: true })
            .pipe(Effect.mapError(explain)),
        });
        yield* broadcaster.refreshAfterCheckout(root);
        return created;
      }),
    );

    yield* Command.handle(Switch, ({ folder, name }, caller) =>
      Effect.gen(function* () {
        const { driver, broadcaster } = yield* git;
        const { root } = yield* Access.repository(driver, folder, caller, "write");
        yield* Access.runsHooks(caller, "Switching branches", `git switch ${name}`);
        const switched = yield* Access.exclusive({
          root,
          caller,
          action: "switching branches",
          running: Access.runningIn,
          effect: Effect.scoped(driver.switchRef({ cwd: root, refName: name })).pipe(
            Effect.mapError(explain),
          ),
        });
        yield* broadcaster.refreshAfterCheckout(root);
        return switched;
      }),
    );

    yield* Command.handle(Pull, ({ folder }, caller) =>
      Effect.gen(function* () {
        const { driver, broadcaster } = yield* git;
        const { root } = yield* Access.repository(driver, folder, caller, "write");
        yield* Access.runsHooks(caller, "Pulling", "git pull --ff-only");
        const upstream = yield* upstreamOf(root);
        const pulled = yield* Access.exclusive({
          root,
          caller,
          action: "pulling",
          running: Access.runningIn,
          effect: driver.pullCurrentBranch(root).pipe(Effect.mapError(explain)),
        }).pipe(Access.withDeadline("Pulling from", upstream || "the upstream"));
        yield* broadcaster.refreshStatus(root).pipe(Effect.ignore);
        return pulled;
      }),
    );

    yield* Command.handle(Init, ({ folder }, caller) =>
      Effect.gen(function* () {
        const { driver, provisioning } = yield* git;
        const cwd = yield* Access.allowed(folder, caller, "write");
        yield* provisioning.initRepository({ cwd }).pipe(Effect.mapError(explain));
        yield* Access.repository(driver, folder, caller, "write").pipe(
          Effect.flatMap(({ root }) => refreshQuietly(root)),
          Effect.ignore,
        );
        return {};
      }),
    );

    const stacked = (
      folder: string,
      caller: Caller,
      action: "commit" | "push" | "commit_push",
      message: string | undefined,
      files: ReadonlyArray<string> | undefined,
      shown: ReadonlyArray<Shown.File> | undefined,
      expectedBranch?: string,
    ) =>
      Effect.gen(function* () {
        const { driver, workflow, broadcaster } = yield* git;
        const { folder: real, root } = yield* Access.repository(driver, folder, caller, "write");
        if (action !== "push") yield* Access.runsHooks(caller, "Committing", "git commit");
        const filePaths =
          (yield* Access.filesFromRoot(real, root, files)) ??
          (shown === undefined
            ? undefined
            : yield* Shown.paths(driver, root, shown).pipe(Effect.mapError(explain)));
        let remote = "";
        if (action !== "commit") {
          const primary = yield* workflow.resolvePrimaryRemoteName(root).pipe(
            Effect.mapError(
              () =>
                new Command.Failure({
                  reason: `${folder} has no remote to push to. Add one with git remote add origin <url>, then push again.`,
                }),
            ),
          );
          remote = (yield* upstreamOf(root)) || primary;
        }
        const unchanged = filePaths?.length === 0;
        const nothing = { status: "skipped_no_changes" } as const;
        if (unchanged && action === "commit") {
          return { commit: nothing, push: { status: "skipped_not_requested" } as const };
        }
        const run = workflow
          .runStackedAction({
            actionId: NodeCrypto.randomUUID(),
            cwd: root,
            action: unchanged ? "push" : action,
            ...(message === undefined ? {} : { commitMessage: message }),
            ...(filePaths === undefined ? {} : { filePaths }),
            ...(expectedBranch === undefined ? {} : { expectedBranch }),
          })
          .pipe(Shown.only(driver, shown, filePaths), Effect.mapError(explain));
        const result = yield* (
          action === "commit" ? run : run.pipe(Access.withDeadline("Pushing to", remote))
        ).pipe(Effect.ensuring(broadcaster.refreshStatus(root).pipe(Effect.ignore)));
        return { commit: unchanged ? nothing : result.commit, push: result.push };
      });

    yield* Command.handle(Commit, ({ folder, message, files, shown }, caller) =>
      stacked(folder, caller, "commit", message, files, shown),
    );

    yield* Command.handle(Push, ({ folder, message, files, shown, expectedBranch }, caller) =>
      stacked(
        folder,
        caller,
        message === undefined ? "push" : "commit_push",
        message,
        files,
        shown,
        expectedBranch,
      ),
    );

    yield* Command.handle(WriteCommitMessage, ({ folder, files, timeoutSeconds }, caller) =>
      Effect.gen(function* () {
        const writer = yield* Writer.only(
          yield* ExtensionPoint.contributions(Writer.point),
          "No extension writes text for Git. Turn the threads extension on.",
        );
        const { driver } = yield* git;
        const { folder: real, root } = yield* Access.repository(driver, folder, caller, "read");
        const filePaths = yield* Access.filesFromRoot(real, root, files);
        const read = Effect.gen(function* () {
          const context = yield* driver
            .prepareCommitContext(root, filePaths)
            .pipe(Effect.mapError(explain));
          if (context === null) {
            return yield* new Command.Failure({ reason: `${folder} has no changes to commit.` });
          }
          const branch = yield* driver
            .execute({
              operation: "git.writeCommitMessage.branch",
              cwd: root,
              args: ["symbolic-ref", "--quiet", "--short", "HEAD"],
              allowNonZeroExit: true,
            })
            .pipe(
              Effect.map((result) => (result.exitCode === 0 ? result.stdout.trim() : null)),
              Effect.orElseSucceed(() => null),
            );
          const subjects = yield* driver
            .execute({
              operation: "git.writeCommitMessage.subjects",
              cwd: root,
              args: [...Writer.RECENT_SUBJECTS_ARGS],
              allowNonZeroExit: true,
            })
            .pipe(
              Effect.map((result) =>
                result.exitCode === 0 ? Writer.subjectsOf(result.stdout) : [],
              ),
              Effect.orElseSucceed(() => []),
            );
          return {
            input: {
              branch,
              stagedSummary: Writer.limitContext(
                context.stagedSummary,
                Writer.limits.stagedSummary,
              ),
              stagedPatch: Writer.limitContext(context.stagedPatch, Writer.limits.stagedPatch),
            },
            conventions: yield* Writer.conventions(root, subjects),
          };
        });
        const written = yield* writer.implementation.commitMessage(read, {
          timeoutSeconds: timeoutSeconds ?? Writer.DEFAULT_TIMEOUT_SECONDS,
        });
        return {
          message: Writer.cut(
            written.body === "" ? written.subject : `${written.subject}\n\n${written.body}`,
            Writer.textLimits.commitMessage,
          ),
          writtenBy: written.writtenBy,
        };
      }),
    );

    yield* Command.handle(Commits, ({ folder, ...input }, caller) =>
      Effect.gen(function* () {
        const { driver } = yield* git;
        const { root } = yield* Access.repository(driver, folder, caller, "read");
        return yield* driver
          .getReviewBranchCommits({ cwd: root, ...input })
          .pipe(Effect.mapError(explain));
      }),
    );

    yield* Command.handle(Diff, ({ folder, ...input }, caller) =>
      Effect.gen(function* () {
        const { driver } = yield* git;
        const { root } = yield* Access.repository(driver, folder, caller, "read");
        return yield* driver
          .getReviewDiffPreview({ cwd: root, ...input })
          .pipe(Effect.mapError(explain));
      }),
    );

    yield* Command.handle(FileContents, ({ folder, ...input }, caller) =>
      Effect.gen(function* () {
        const { driver } = yield* git;
        const { root } = yield* Access.repository(driver, folder, caller, "read");
        return yield* driver
          .getReviewDiffFileContents({ cwd: root, ...input })
          .pipe(Effect.mapError(explain));
      }),
    );
  }),
});
