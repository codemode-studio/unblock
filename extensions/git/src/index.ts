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
import * as GitWorkflowService from "@unblock/orchestration/git/GitWorkflowService";
import * as GitVcsDriver from "@unblock/orchestration/vcs/GitVcsDriver";
import * as VcsProvisioningService from "@unblock/orchestration/vcs/VcsProvisioningService";
import * as VcsStatusBroadcaster from "@unblock/orchestration/vcs/VcsStatusBroadcaster";
import { Command, DataDirectory, Extension, Setting, Stream } from "@unblock/sdk";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as EffectStream from "effect/Stream";

import * as Access from "./access.ts";
import * as Runtime from "./runtime.ts";
import * as Watch from "./watch.ts";

const FetchInterval = Setting.make("git.fetchInterval", {
  title: "Fetch in the background every (seconds)",
  description:
    "While a repository's status is open, Unblock fetches its remote this often with your own Git credentials, slower while nothing changes. 0 turns the fetch off.",
  schema: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 86_400 })),
  default: 30,
});

const Folder = TrimmedNonEmptyString.annotate({
  description: "An absolute path: a project folder, a thread's worktree, or a folder inside one.",
});
const BranchName = TrimmedNonEmptyString;
const Files = Schema.Array(Schema.NonEmptyString).check(Schema.isMinLength(1));
const CommitAndPush = Schema.Struct({
  commit: GitRunStackedActionResult.fields.commit,
  push: GitRunStackedActionResult.fields.push,
});

const expose = ["palette", "cli", "agent"] as const;

const Status = Stream.make("git.status", {
  title: "A repository's status",
  description:
    "The branch, its upstream and how far ahead and behind it is, and the changed files of the repository a folder is in: a snapshot, then each change, as files are edited, staged, committed or switched and after each background fetch. omitFiles leaves out the file list and keeps its counts.",
  input: Schema.Struct({ folder: Folder, omitFiles: Schema.optional(Schema.Boolean) }),
  item: VcsStatusStreamEvent,
  access: "read",
});

const Refresh = Command.make("git.refresh", {
  title: "Read a repository's status",
  description:
    "Reads the status of the repository a folder is in again, without the network, and returns it; open git.status streams get the change too.",
  access: "read",
  expose,
  input: Schema.Struct({ folder: Folder }),
  output: VcsRefreshStatusResult,
});

const Fetch = Command.make("git.fetch", {
  title: "Fetch from the remote",
  description:
    "Fetches the repository's primary remote with your own Git credentials, then reads its status again and returns it.",
  access: "write",
  expose,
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
    const services = yield* Layer.build(Runtime.layer({ folder: dataFolder, fetchInterval }));
    const broadcaster = Context.get(services, VcsStatusBroadcaster.VcsStatusBroadcaster);
    const workflow = Context.get(services, GitWorkflowService.GitWorkflowService);
    const driver = Context.get(services, GitVcsDriver.GitVcsDriver);
    const provisioning = Context.get(services, VcsProvisioningService.VcsProvisioningService);
    const watches = yield* Watch.makeWatches(driver, (cwd) =>
      broadcaster.refreshLocalStatus(cwd).pipe(Effect.ignore),
    );

    let sequence = Date.now();
    yield* Stream.handle(Status, ({ folder, omitFiles }, { caller }) =>
      EffectStream.unwrap(
        Effect.gen(function* () {
          const cwd = yield* Access.allowed(folder, caller);
          yield* watches.retain(cwd);
          return broadcaster.streamStatus({
            cwd,
            includeRemote: true,
            ...(omitFiles === true ? { omitWorkingTreeFiles: true } : {}),
          });
        }),
      ).pipe(
        EffectStream.mapError((error) =>
          error._tag === "CommandFailure" ? error : explain(error),
        ),
        EffectStream.map((item) => ({ sequence: ++sequence, item })),
      ),
    );

    const refreshQuietly = (cwd: string) =>
      broadcaster.refreshStatus(cwd, { localOnly: true }).pipe(Effect.ignore);

    yield* Command.handle(Refresh, ({ folder }, caller) =>
      Access.allowed(folder, caller).pipe(
        Effect.flatMap((cwd) =>
          broadcaster.refreshStatus(cwd, { localOnly: true }).pipe(Effect.mapError(explain)),
        ),
      ),
    );

    yield* Command.handle(Fetch, ({ folder }, caller) =>
      Effect.gen(function* () {
        const { folder: cwd } = yield* Access.repository(workflow, folder, caller);
        const remoteName = yield* workflow.resolvePrimaryRemoteName(cwd).pipe(
          Effect.mapError(
            () =>
              new Command.Failure({
                reason: `${folder} has no remote to fetch from. Add one with git remote add origin <url>.`,
              }),
          ),
        );
        yield* workflow.fetchRemote({ cwd, remoteName }).pipe(Effect.mapError(explain));
        return yield* broadcaster.refreshStatus(cwd).pipe(Effect.mapError(explain));
      }),
    );

    yield* Command.handle(Refs, ({ folder, query, kind, cursor, limit }, caller) =>
      Effect.gen(function* () {
        const { folder: cwd } = yield* Access.repository(workflow, folder, caller);
        return yield* workflow
          .listRefs({
            cwd,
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
        const { folder: cwd, root } = yield* Access.repository(workflow, folder, caller);
        if (switchRef === true) yield* Access.idle(root, caller, "switching branches");
        const created = yield* workflow
          .createRef({ cwd, refName: name, ...(switchRef === true ? { switchRef: true } : {}) })
          .pipe(Effect.mapError(explain));
        yield* switchRef === true ? broadcaster.refreshAfterCheckout(cwd) : refreshQuietly(cwd);
        return created;
      }),
    );

    yield* Command.handle(Switch, ({ folder, name }, caller) =>
      Effect.gen(function* () {
        const { folder: cwd, root } = yield* Access.repository(workflow, folder, caller);
        yield* Access.idle(root, caller, "switching branches");
        const switched = yield* workflow
          .switchRef({ cwd, refName: name })
          .pipe(Effect.mapError(explain));
        yield* broadcaster.refreshAfterCheckout(cwd);
        return switched;
      }),
    );

    yield* Command.handle(Pull, ({ folder }, caller) =>
      Effect.gen(function* () {
        const { folder: cwd } = yield* Access.repository(workflow, folder, caller);
        const pulled = yield* workflow.pullCurrentBranch(cwd).pipe(Effect.mapError(explain));
        yield* broadcaster.refreshStatus(cwd).pipe(Effect.ignore);
        return pulled;
      }),
    );

    yield* Command.handle(Init, ({ folder }, caller) =>
      Effect.gen(function* () {
        const cwd = yield* Access.allowed(folder, caller);
        yield* provisioning.initRepository({ cwd }).pipe(Effect.mapError(explain));
        yield* refreshQuietly(cwd);
        return {};
      }),
    );

    const stacked = (
      folder: string,
      caller: Parameters<typeof Access.allowed>[1],
      action: "commit" | "push" | "commit_push",
      message: string | undefined,
      files: ReadonlyArray<string> | undefined,
    ) =>
      Effect.gen(function* () {
        const { folder: cwd } = yield* Access.repository(workflow, folder, caller);
        if (action !== "commit") {
          yield* workflow.resolvePrimaryRemoteName(cwd).pipe(
            Effect.mapError(
              () =>
                new Command.Failure({
                  reason: `${folder} has no remote to push to. Add one with git remote add origin <url>, then push again.`,
                }),
            ),
          );
        }
        const result = yield* workflow
          .runStackedAction({
            actionId: NodeCrypto.randomUUID(),
            cwd,
            action,
            ...(message === undefined ? {} : { commitMessage: message }),
            ...(files === undefined ? {} : { filePaths: files }),
          })
          .pipe(
            Effect.ensuring(broadcaster.refreshStatus(cwd).pipe(Effect.ignore)),
            Effect.mapError(explain),
          );
        return { commit: result.commit, push: result.push };
      });

    yield* Command.handle(Commit, ({ folder, message, files }, caller) =>
      stacked(folder, caller, "commit", message, files),
    );

    yield* Command.handle(Push, ({ folder, message, files }, caller) =>
      stacked(folder, caller, message === undefined ? "push" : "commit_push", message, files),
    );

    yield* Command.handle(Commits, ({ folder, ...input }, caller) =>
      Effect.gen(function* () {
        const { folder: cwd } = yield* Access.repository(workflow, folder, caller);
        return yield* driver
          .getReviewBranchCommits({ cwd, ...input })
          .pipe(Effect.mapError(explain));
      }),
    );

    yield* Command.handle(Diff, ({ folder, ...input }, caller) =>
      Effect.gen(function* () {
        const { folder: cwd } = yield* Access.repository(workflow, folder, caller);
        return yield* driver.getReviewDiffPreview({ cwd, ...input }).pipe(Effect.mapError(explain));
      }),
    );

    yield* Command.handle(FileContents, ({ folder, ...input }, caller) =>
      Effect.gen(function* () {
        const { folder: cwd } = yield* Access.repository(workflow, folder, caller);
        return yield* driver
          .getReviewDiffFileContents({ cwd, ...input })
          .pipe(Effect.mapError(explain));
      }),
    );
  }),
});
