import * as NodeCrypto from "node:crypto";
import * as NodeURL from "node:url";

import { Caller, localPerson } from "@unblock/contracts/caller";
import type { CommandExposure } from "@unblock/contracts/command";
import {
  ExtensionIcon,
  ExtensionId,
  ExtensionStatus,
  ExtensionViewSource,
} from "@unblock/contracts/extension";
import * as SyncKind from "@unblock/extension-sync/kind";
import {
  Collection,
  Command,
  DataDirectory,
  Extension,
  ExtensionPoint,
  Extensions,
  Registry,
  Setting,
  Store,
  Stream,
} from "@unblock/sdk";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as EffectStream from "effect/Stream";

import { check, Problem } from "./check.ts";
import { makeRepository } from "./git.ts";
import { writeInto } from "./bundle.ts";
import { ImportKind, importRef, importSource, stageImport } from "./import.ts";
import { type Ground, Placing, recordingAllows, recover } from "./placing.ts";
import * as Shared from "./shared.ts";
import { template } from "./template.ts";
import { makeUpdates, Source, Sources } from "./updates.ts";

const Change = Schema.Struct({
  id: Schema.String,
  extension: ExtensionId,
  title: Schema.String,
  by: Caller,
  at: Schema.String,
  added: Schema.Number,
  removed: Schema.Number,
  reviewed: Schema.Boolean,
  /** The commit of the extension's own repository an update replaced. */
  update: Schema.optional(Schema.Struct({ from: Schema.String })),
  /** The extension came from a Git server at the time, so what this changed is not the user's own code. */
  fromGit: Schema.optional(Schema.Literal(true)),
});
type Change = typeof Change.Type;
const madeByThread = ({ by }: Change) => by.thread !== undefined;

const Changes = Collection.make("changes", { schema: Change, key: "id" });

const Removal = Schema.Struct({
  change: Schema.String,
  extension: ExtensionId,
  folder: Schema.optional(Schema.String),
  at: Schema.String,
  disabled: Schema.Boolean,
  source: Schema.optional(Source),
});

const Placings = Collection.make("placings", { schema: Placing, key: "extension" });
/** The agents `threads` lists, of which only the ids matter here. */
const AgentPoint = ExtensionPoint.make<{ readonly id: string }, never>("threads/provider");

const Removals = Collection.make("removals", { schema: Removal, key: "change" });
const GUIDE = NodeURL.fileURLToPath(
  new URL("../../../docs/writing-an-extension.md", import.meta.url),
);
const REMOVED_KEPT = 20;
const REASON_CHARS = 1_000;
const UPDATE_EVERY = "6 hours";

const AutoUpdate = Setting.make("extensions.autoUpdate", {
  title: "Update extensions automatically",
  description:
    "Installs new versions of the extensions added from Git or GitHub, each as a change that can be undone.",
  schema: Schema.Boolean,
  default: true,
  ui: {
    page: "general",
    sectionKey: "section.extensions",
    sectionOrder: 90,
    order: 10,
    scopes: ["user", "space"],
    labelKey: "setting.autoUpdate.label",
    control: "switch",
  },
});

const expose: ReadonlyArray<CommandExposure> = ["palette", "cli", "agent"];
const localOnly: ReadonlyArray<CommandExposure> = ["palette", "cli"];
const OneExtension = Schema.Struct({ id: ExtensionId });
const OneChange = Schema.Struct({ change: Schema.String });

const List = Command.make("extensions.list", {
  title: "List extensions",
  description:
    "Every extension: where it comes from, its version, whether it loaded, its last error.",
  access: "read",
  expose,
  input: Schema.Struct({}),
  output: Schema.Array(ExtensionStatus),
});

const Icons = Command.make("extensions.icons", {
  title: "List extension icons",
  description: "SVG icons shipped by active extensions in their icons/ folders.",
  access: "read",
  expose: ["cli"],
  input: Schema.Struct({}),
  output: Schema.Struct({ icons: Schema.Array(ExtensionIcon) }),
});

const Views = Command.make("extensions.views", {
  title: "List extension views",
  description: "Dynamic JS view modules declared by active extensions.",
  access: "read",
  expose: ["cli"],
  input: Schema.Struct({}),
  output: Schema.Struct({
    views: Schema.Array(Schema.Struct({ ...ExtensionViewSource.fields, revision: Schema.String })),
  }),
});

const Import = Command.make("extensions.import", {
  title: "Import an extension",
  description: "Copies a folder or Git repository into this space as a disabled extension.",
  access: "admin",
  expose: localOnly,
  input: Schema.Struct({
    source: Schema.String,
    kind: Schema.optionalKey(ImportKind),
    /** The branch or tag to add and follow. The repository's default branch when left out. */
    ref: Schema.optionalKey(Schema.String),
  }),
  output: Change,
});

const OwnFile = Schema.String.check(Schema.isPattern(/^(?:src\/)?[a-z][a-z0-9-]*\.(?:json|ts)$/));

const Add = Command.make("extensions.add", {
  title: "Add an extension Unblock ships",
  description:
    "Adds the files of an extension another built-in one ships, turned on and recorded as one change, or nothing. Only a built-in extension calls it. The same files again give the change they were added with.",
  access: "write",
  expose: [],
  input: Schema.Struct({
    id: ExtensionId,
    title: Schema.String,
    files: Schema.Record(OwnFile, Schema.String),
    /** A person at this computer asked for it, so it may run here. */
    byPersonHere: Schema.optional(Schema.Boolean),
  }),
  output: Change,
});

const Update = Command.make("extensions.update", {
  title: "Update an extension",
  description:
    "Checks the branch or tag an extension was added from and installs a new version that passes extensions.check. A version that rewrites history or asks for new capabilities waits until its commit is passed as approve.",
  access: "admin",
  expose: localOnly,
  input: Schema.Struct({ id: ExtensionId, approve: Schema.optional(Schema.String) }),
  output: Schema.Struct({ change: Schema.optional(Change), source: Source }),
});

const Create = Command.make("extensions.create", {
  title: "Create an extension",
  description:
    "The way to change or add to Unblock itself. Scaffolds an extension and returns its folder and a guide to read first. Files go live when saved. Run extensions.check, then extensions.commit.",
  access: "admin",
  expose,
  input: Schema.Struct({
    id: ExtensionId,
    name: Schema.optional(Schema.String),
    description: Schema.optional(Schema.String),
  }),
  output: Schema.Struct({
    id: ExtensionId,
    path: Schema.String,
    /** The guide to writing an extension, when this installation has it. */
    guide: Schema.optional(Schema.String),
  }),
});

const Check = Command.make("extensions.check", {
  title: "Check an extension",
  description:
    "Checks the manifest, typechecks against the SDK, refuses imports other than @unblock/sdk, @unblock/contracts and effect, and activates the extension apart from the live one.",
  access: "admin",
  expose,
  input: OneExtension,
  output: Schema.Struct({ id: ExtensionId, path: Schema.String, problems: Schema.Array(Problem) }),
});

const ReportView = Command.make("extensions.reportView", {
  title: "Report how a view draws",
  access: "admin",
  expose: ["cli"],
  input: Schema.Struct({
    view: Schema.String,
    revision: Schema.String,
    error: Schema.NullOr(Schema.String),
  }),
  output: Schema.Struct({}),
});

const Diff = Command.make("extensions.diff", {
  title: "Show changes to extensions",
  description: "Shows unrecorded extension edits or the diff of a recorded change.",
  access: "read",
  expose,
  input: Schema.Struct({ change: Schema.optional(Schema.String) }),
  output: Schema.Struct({ diff: Schema.String }),
});

const Commit = Command.make("extensions.commit", {
  title: "Record a change to an extension",
  description:
    "Records the edits to one extension as one change the user can undo or keep. Refused while extensions.check finds problems.",
  access: "admin",
  expose,
  input: Schema.Struct({ id: ExtensionId, title: Schema.optional(Schema.String) }),
  output: Change,
});

const Undo = Command.make("extensions.undo", {
  title: "Undo a change to an extension",
  description:
    "Reverts a change and reloads the extension. Undoing creation removes it. Undoing removal restores it.",
  access: "admin",
  expose,
  input: OneChange,
  output: Change,
});

const Remove = Command.make("extensions.remove", {
  title: "Remove an extension",
  description:
    "Removes a space extension and keeps its data. Use extensions.undo to restore one of the last 20 removals. Built-ins can only be disabled.",
  access: "admin",
  expose,
  input: OneExtension,
  output: Change,
});

const Keep = Command.make("extensions.keep", {
  title: "Keep a change to an extension",
  description: "Marks a recorded change as reviewed.",
  access: "admin",
  expose,
  input: OneChange,
  output: Change,
});

const SetEnabled = Command.make("extensions.setEnabled", {
  title: "Enable or disable an extension",
  description:
    "Enables or disables an extension in this space across restarts. Refuses required foundations and changes that break extension dependencies.",
  access: "admin",
  expose: localOnly,
  input: Schema.Struct({
    id: ExtensionId,
    enabled: Schema.Boolean,
  }),
  output: ExtensionStatus,
});

const SetupStatus = Command.make("extensions.setupStatus", {
  title: "Check first-run setup status",
  description: "Reports whether first-run setup has been completed for this space.",
  access: "read",
  expose: localOnly,
  input: Schema.Struct({}),
  output: Schema.Struct({ completed: Schema.Boolean }),
});

const CompleteSetup = Command.make("extensions.completeSetup", {
  title: "Complete first-run setup",
  description: "Marks first-run setup as completed for this space.",
  access: "admin",
  expose: ["cli"],
  input: Schema.Struct({}),
  output: Schema.Struct({ completed: Schema.Literal(true) }),
});

const ChangesStream = Stream.make("extensions.changes", {
  title: "Recorded changes to extensions",
  description: "Every recorded change, or with byThreads only those the agents of threads made.",
  input: Schema.Struct({ byThreads: Schema.optional(Schema.Boolean) }),
  item: Collection.Change(Change),
  access: "read",
});

const SourcesStream = Stream.make("extensions.sources", {
  title: "Where extensions were added from",
  description: "The repository, branch or tag of each extension added from Git, and its updates.",
  input: Schema.Struct({}),
  item: Collection.Change(Source),
  access: "read",
});

const LOCK = Symbol.for("unblock/extensions/repository");
const SYNC: Caller = { who: "extension", extension: "sync", level: "full-access" };

/** One for the kernel: an extension that loads again waits for work its last load still does. */
const repositoryLock: typeof globalThis & { [LOCK]?: Semaphore.Semaphore } = globalThis;
const UPDATER: Caller = { who: "extension", extension: "extensions", level: "full-access" };

const failure = (reason: string) => new Command.Failure({ reason });
const asFailure = (error: { readonly message: string }) =>
  error instanceof Command.Failure ? error : failure(error.message);

const requirePerson = (caller: Caller, action: string) => {
  if (caller.origin !== undefined) {
    return Effect.fail(
      failure(`Only a person on this machine can ${action}, not a linked machine.`),
    );
  }
  if (caller.thread !== undefined || (caller.who ?? "person") !== "person") {
    return Effect.fail(failure(`Only a person can ${action}.`));
  }
  return Effect.void;
};

const isPersonHere = (caller: Caller) => localPerson(caller) && caller.thread === undefined;

const requireLocalPerson = (caller: Caller, action: string) => {
  if (caller.origin !== undefined) {
    return Effect.fail(failure(`Only a local person can ${action}, not a linked machine.`));
  }
  if (caller.device !== undefined) {
    return Effect.fail(failure(`Only a local person can ${action}, not a paired device.`));
  }
  if (caller.thread !== undefined || (caller.who ?? "person") !== "person") {
    return Effect.fail(failure(`Only a local person can ${action}.`));
  }
  return Effect.void;
};

/** The kernel names the extension a call comes from; no client can. */
const requireBuiltIn = (caller: Caller, all: ReadonlyArray<typeof ExtensionStatus.Type>) =>
  caller.who === "automation" &&
  all.some((each) => each.id === caller.extension && each.source === "builtin")
    ? Effect.void
    : Effect.fail(
        failure("Only an extension that ships with Unblock adds one. Use extensions.create."),
      );

const requireOutsideThread = (caller: Caller, action: string, ask: string) =>
  caller.thread !== undefined || !["person", "agent"].includes(caller.who ?? "person")
    ? Effect.fail(failure(`A thread's agent cannot ${action}. Ask the person to ${ask}.`))
    : Effect.void;

const commitMessage = (title: string, id: string, caller: Caller) =>
  [
    title,
    "",
    `Extension: ${id}`,
    `By: ${caller.who ?? "person"} (${caller.level})`,
    ...(caller.thread === undefined ? [] : [`Thread: ${caller.thread}`]),
  ].join("\n");

export default Extension.make({
  activate: Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const extensions = yield* Extensions.Extensions;
    const space = extensions.sources.find(({ source }) => source === "space")?.directory;
    if (space === undefined) return yield* failure("This kernel has no space extension folder.");
    const repository = yield* makeRepository(space);
    const changes = yield* Store.collection(Changes);
    const removals = yield* Store.collection(Removals);
    const placings = yield* Store.collection(Placings);
    const sources = yield* Store.collection(Sources);
    const removedFolders = path.join((yield* DataDirectory).path, "removed");
    const removedFolder = (name: string | undefined) => {
      const base = name === undefined ? "" : path.basename(name);
      return base === "" || base === "." || base === ".."
        ? undefined
        : path.join(removedFolders, base);
    };
    const setupCompleted = yield* Store.value("setupCompleted", Schema.Boolean);
    const oneAtATime = (repositoryLock[LOCK] ??= Semaphore.makeUnsafe(1));

    /** Finishes or takes back what a stopped kernel was putting in place, before anything else. */
    const settled = Effect.suspend(() =>
      Effect.flatMap(placings.query(), (all) =>
        Effect.forEach(all, (placing) =>
          Effect.ignore(Effect.uninterruptible(recover(ground, placing)), {
            log: "Warn",
            message: `Could not settle ${placing.extension}, which was on its way in`,
          }),
        ),
      ),
    );
    const inRepository = <A, E extends { readonly message: string }, R>(
      effect: Effect.Effect<A, E, R>,
      withFolders = true,
    ) =>
      Effect.andThen(repository.ensure(withFolders), Effect.andThen(settled, effect)).pipe(
        oneAtATime.withPermit,
        Effect.mapError(asFailure),
      );

    const folderOf = (id: string) =>
      Effect.gen(function* () {
        const root = path.join(space, id);
        if (yield* fs.exists(root)) return root;
        return yield* failure(`No extension named ${id} in the space's extension folder.`);
      });

    const started = NodeCrypto.randomUUID();
    /** The views running now. A revision changes when its extension reloads. */
    const currentViews = Effect.gen(function* () {
      const generations = new Map(
        (yield* extensions.list).map((each) => [each.id, each.generation]),
      );
      return (yield* extensions.views)
        .map((view) => ({
          ...view,
          revision: NodeCrypto.createHash("sha256")
            .update(`${started}:${generations.get(view.extensionId)}:${view.source}`)
            .digest("base64url")
            .slice(0, 16),
        }))
        .toSorted((a, b) => a.id.localeCompare(b.id));
    });
    const failures = new Map<string, { readonly revision: string; readonly error: string }>();

    /** What `check` finds, and why the views running now fail to draw where the app shows them. */
    const problemsOf = Effect.fnUntraced(function* (id: string, root: string) {
      const problems = yield* check(id, root);
      for (const { id: view, extensionId, entry, revision } of yield* currentViews) {
        const found = failures.get(view);
        if (extensionId !== id || found?.revision !== revision) continue;
        const file = path.join(root, entry);
        if (problems.some((problem) => problem.file === file)) continue;
        const line = Number.parseInt(found.error.split(`${entry}:`)[1] ?? "", 10);
        problems.push({
          file,
          ...(Number.isSafeInteger(line) && line > 0 ? { line } : {}),
          message: `${view} fails to draw: ${found.error}`,
        });
      }
      return problems;
    });

    const kindOf = (file: string) =>
      fs.lstat(file).pipe(
        Effect.map((info) => info.type),
        Effect.catchTag("PlatformError", (error) =>
          error.reason._tag === "NotFound" ? Effect.succeed(undefined) : Effect.fail(error),
        ),
      );

    const hasBuiltIn = (id: string) =>
      Effect.forEach(
        extensions.sources.filter(({ source }) => source === "builtin"),
        ({ directory }) =>
          fs.stat(path.join(directory, id)).pipe(
            Effect.map((info) => info.type === "Directory"),
            Effect.catch(() => Effect.succeed(false)),
          ),
      ).pipe(Effect.map((found) => found.includes(true)));

    const disable = Effect.fnUntraced(function* (id: ExtensionId) {
      yield* (yield* hasBuiltIn(id))
        ? extensions.setEnabled(id, false)
        : extensions.disableMissing(id);
    });

    const recorded = (id: string) =>
      Effect.flatMap(changes.get(id), (change) =>
        Option.isSome(change)
          ? Effect.succeed(change.value)
          : Effect.fail(failure(`No recorded change ${id}. extensions.changes lists them.`)),
      );

    const sourceOf = (id: ExtensionId) => Effect.map(sources.get(id), Option.getOrUndefined);

    /** What a person here records while it is on already runs, by their hand. */
    const allowIfOn = Effect.fnUntraced(function* (id: ExtensionId, caller: Caller) {
      const status = (yield* extensions.list).find((each) => each.id === id);
      if (recordingAllows(isPersonHere(caller), status?.enabled === true)) {
        yield* shared.allowRecorded(id);
      }
    });

    const store = Effect.fnUntraced(function* (
      commit: string,
      id: ExtensionId,
      title: string,
      caller: Caller,
      update?: Change["update"],
    ) {
      const change: Change = {
        id: commit,
        extension: id,
        title,
        by: caller,
        at: DateTime.formatIso(yield* DateTime.now),
        ...(yield* repository.lineCounts(commit)),
        reviewed: false,
        ...(update === undefined ? {} : { update }),
        ...((yield* sourceOf(id)) === undefined ? {} : { fromGit: true }),
      };
      yield* changes.put(change);
      yield* allowIfOn(id, caller);
      return change;
    });

    const record = Effect.fnUntraced(function* (id: ExtensionId, title: string, caller: Caller) {
      const commit = yield* repository.record(id, commitMessage(title, id, caller));
      return commit === undefined ? undefined : yield* store(commit, id, title, caller);
    });

    /** Records one that was only there when recording started, which nobody asked for by itself. */
    const recordFromStart = Effect.fnUntraced(function* (
      id: ExtensionId,
      title: string,
      caller: Caller,
    ) {
      const isKnown = (yield* changes.query()).some(({ extension }) => extension === id);
      const tree = (yield* repository.trees).get(id);
      if (isKnown || tree === undefined || tree !== (yield* repository.start).get(id)) {
        return undefined;
      }
      const commit = yield* repository.recordAsIs(id, commitMessage(title, id, caller));
      return commit === undefined ? undefined : yield* store(commit, id, title, caller);
    });

    const undoing = Effect.ignore({
      log: "Warn",
      message: "Could not roll back an extension change",
    });

    const updates = yield* makeUpdates({
      space,
      repository,
      put: sources.put,
      find: sourceOf,
      inRepository,
      record: Effect.fnUntraced(function* (id, title, caller, update) {
        const commit = yield* repository.record(id, commitMessage(title, id, caller), true);
        if (commit === undefined) return undefined;
        return yield* store(commit, id, title, caller, update).pipe(
          Effect.onError(() => undoing(repository.drop(commit))),
        );
      }),
    });

    const context = yield* Effect.context<Extension.Services>();
    const step = <A, E extends { readonly message: string }>(
      effect: Effect.Effect<A, E, Extension.Services>,
    ) => Effect.provideContext(effect, context);
    const data = (yield* DataDirectory).path;
    const placingIn = (id: string) => path.join(data, "placing", id);
    const swapStaged = (id: ExtensionId) =>
      Effect.map(extensions.swap(id, placingIn(id)), ({ enabled, error }) =>
        enabled === false ? undefined : error,
      );
    const recordedTree = (id: ExtensionId) =>
      step(Effect.map(repository.trees, (trees) => trees.get(id)));
    const ground: Ground = {
      note: placings.put,
      forget: (id) =>
        Effect.andThen(
          fs.remove(placingIn(id), { recursive: true, force: true }),
          placings.delete(id),
        ),
      recorded: recordedTree,
      present: (id) =>
        step(
          Effect.flatMap(kindOf(path.join(space, id)), (kind) =>
            kind === "Directory" ? repository.treeIn(path.join(space, id)) : Effect.undefined,
          ),
        ),
      stageRecorded: (id) =>
        step(
          Effect.gen(function* () {
            const files = yield* repository.filesOf(yield* repository.treeOf(id));
            if (typeof files === "string") return yield* failure(`${files} can't be put back.`);
            yield* Effect.tryPromise({
              try: () => writeInto(placingIn(id), files),
              catch: (error) => failure(`Couldn't put ${id} back: ${Object(error).message}`),
            });
          }),
        ),
      swap: swapStaged,
      moveIn: (id) =>
        Effect.andThen(
          extensions.disableMissing(id),
          fs.rename(placingIn(id), path.join(space, id)),
        ),
      moveOut: ({ extension: id, aside }) =>
        Effect.andThen(
          fs.makeDirectory(removedFolders, { recursive: true }),
          fs.rename(path.join(space, id), path.join(removedFolders, aside ?? id)),
        ),
      discard: (id) => fs.remove(path.join(space, id), { recursive: true }),
      turn: extensions.setEnabled,
      leaveOff: (id, on) => Effect.suspend(() => shared.leaveOff(id, on)),
      lift: (id) => Effect.suspend(() => shared.lift(id)),
      setSource: (id, source) => (source === undefined ? sources.delete(id) : sources.put(source)),
      record: ({ extension: id, title, tree }) =>
        step(
          Effect.gen(function* () {
            const commit = yield* repository.record(id, commitMessage(title, id, SYNC), true);
            if ((yield* recordedTree(id)) === tree) return;
            if (commit !== undefined) yield* repository.drop(commit);
            return yield* failure("Its files can't be kept here exactly as they were sent.");
          }),
        ),
      list: ({ extension: id, title, tree, aside, was }) =>
        step(
          Effect.gen(function* () {
            const commit = yield* repository.latest(id);
            if (tree === was.tree || Option.isSome(yield* changes.get(commit))) return;
            const change = yield* store(commit, id, title, SYNC);
            yield* changes.put({ ...change, reviewed: true });
            if (tree !== undefined) return;
            const { source } = was;
            yield* removals.put({
              change: commit,
              extension: id,
              ...(aside === undefined ? {} : { folder: aside }),
              at: change.at,
              disabled: !was.on,
              ...(source === undefined ? {} : { source }),
            });
            yield* prune;
          }),
        ),
    };

    const prune = Effect.gen(function* () {
      const kept = (yield* removals.query())
        .filter((each) => each.folder !== undefined)
        .toSorted((a, b) => b.at.localeCompare(a.at));
      yield* Effect.forEach(
        kept.slice(REMOVED_KEPT),
        ({ folder: old, ...pruned }) => {
          const stale = removedFolder(old);
          return Effect.andThen(
            stale === undefined ? Effect.void : fs.remove(stale, { recursive: true, force: true }),
            removals.put(pruned),
          );
        },
        { discard: true },
      );
    }).pipe(Effect.ignore({ log: "Warn", message: "Could not prune removed extensions" }));

    yield* Command.handle(List, () =>
      Effect.map(extensions.list, (all) => all.toSorted((a, b) => a.id.localeCompare(b.id))),
    );

    yield* Command.handle(Icons, (_, caller) =>
      Effect.andThen(
        requireLocalPerson(caller, "read extension icons"),
        Effect.map(extensions.icons, (icons) => ({
          icons: icons.toSorted((a, b) => a.name.localeCompare(b.name)),
        })),
      ),
    );

    yield* Command.handle(Views, (_, caller) =>
      Effect.andThen(
        requireLocalPerson(caller, "read extension views"),
        Effect.map(currentViews, (views) => ({ views })),
      ),
    );

    yield* Command.handle(Import, ({ source, kind, ref }, caller) =>
      Effect.gen(function* () {
        yield* requireLocalPerson(caller, "import extensions");
        const imported = yield* importSource(source, kind);
        const wanted = yield* importRef(ref);
        if (wanted !== undefined && !("url" in imported)) {
          return yield* failure("A folder has no branch or tag to follow. Leave it out.");
        }
        const { id, title } = imported;
        const root = path.join(space, id);
        const available = Effect.gen(function* () {
          if ((yield* kindOf(root)) !== undefined || (yield* hasBuiltIn(id))) {
            return yield* failure(`An extension named ${id} already exists.`);
          }
        });
        yield* available;
        const scratch = yield* fs.makeTempDirectoryScoped({
          directory: path.dirname(space),
          prefix: ".import-",
        });
        const staged = path.join(scratch, "extension");
        const checkout =
          "url" in imported
            ? yield* repository.clone({ ...imported, ref: wanted }, scratch)
            : undefined;
        const from = "url" in imported ? checkout!.folder : imported.folder;
        yield* stageImport(from, staged).pipe(
          Effect.catchTag("PlatformError", () =>
            Effect.fail(
              failure(
                "Couldn’t copy the extension. Check that each file is readable and there’s enough disk space.",
              ),
            ),
          ),
        );
        return yield* inRepository(
          Effect.gen(function* () {
            yield* available;
            if (yield* repository.tracks(id)) {
              return yield* failure(`Record the deletion of ${id} before importing it again.`);
            }
            yield* extensions.disableMissing(id);
            const origin =
              "url" in imported && checkout !== undefined
                ? { extension: id, url: imported.url, ref: checkout.ref, commit: checkout.commit }
                : undefined;
            yield* origin === undefined ? sources.delete(id) : sources.put({ ...origin, tree: "" });
            yield* fs.rename(staged, root);
            return yield* Effect.gen(function* () {
              yield* extensions.setEnabled(id, false);
              const commit = yield* repository.record(id, commitMessage(title, id, caller), true);
              if (!commit) return yield* failure(`Couldn’t record the import of ${id}.`);
              return yield* Effect.gen(function* () {
                if (origin !== undefined) {
                  yield* sources.put({ ...origin, tree: yield* repository.treeOf(id) });
                }
                return yield* store(commit, id, title, caller);
              }).pipe(Effect.onError(() => undoing(repository.drop(commit))));
            }).pipe(
              Effect.onError(() =>
                undoing(Effect.andThen(fs.rename(root, staged), sources.delete(id))),
              ),
            );
          }).pipe(Effect.uninterruptible),
        );
      }).pipe(Effect.scoped, Effect.mapError(asFailure)),
    );

    const holds = (root: string, files: Readonly<Record<string, string>>) =>
      Effect.gen(function* () {
        const found = (yield* fs.readDirectory(root, { recursive: true })).filter(
          (file) => file !== "src",
        );
        if (found.length !== Object.keys(files).length) return false;
        for (const [file, text] of Object.entries(files)) {
          if (!found.includes(file)) return false;
          if ((yield* fs.readFileString(path.join(root, file))) !== text) return false;
        }
        return true;
      });

    yield* Command.handle(Add, ({ id, title, files, byPersonHere }, caller) =>
      Effect.gen(function* () {
        yield* requireBuiltIn(caller, yield* extensions.list);
        return yield* inRepository(
          Effect.gen(function* () {
            const root = path.join(space, id);
            const placed = yield* kindOf(root);
            const scratch = yield* fs.makeTempDirectoryScoped({
              directory: path.dirname(space),
              prefix: ".add-",
            });
            const staged = path.join(scratch, "extension");
            if (placed === undefined) {
              if (yield* hasBuiltIn(id)) {
                return yield* failure(`An extension named ${id} already exists.`);
              }
              if (yield* repository.tracks(id)) {
                return yield* failure(`Record the deletion of ${id} before adding it again.`);
              }
              yield* fs.makeDirectory(path.join(staged, "src"), { recursive: true });
              for (const [file, text] of Object.entries(files)) {
                yield* fs.writeFileString(path.join(staged, file), text);
              }
              yield* sources.delete(id);
              yield* fs.rename(staged, root);
            } else if (placed !== "Directory" || !(yield* holds(root, files))) {
              return yield* failure(`An extension named ${id} already exists.`);
            }
            return yield* Effect.gen(function* () {
              const made = yield* repository.record(id, commitMessage(title, id, caller), true);
              return yield* Effect.gen(function* () {
                yield* extensions.setEnabled(id, true);
                if (byPersonHere) yield* shared.allowRecorded(id);
                const commit = made ?? (yield* repository.latest(id));
                const known = yield* changes.get(commit);
                return Option.isSome(known) ? known.value : yield* store(commit, id, title, caller);
              }).pipe(Effect.onError(() => (made ? undoing(repository.drop(made)) : Effect.void)));
            }).pipe(
              Effect.onError(() =>
                placed === undefined ? undoing(fs.rename(root, staged)) : Effect.void,
              ),
            );
          }).pipe(Effect.scoped, Effect.uninterruptible),
        );
      }).pipe(Effect.mapError(asFailure)),
    );

    yield* Command.handle(Update, ({ id, approve }, caller) =>
      Effect.gen(function* () {
        yield* requireLocalPerson(caller, "update extensions");
        const change = yield* updates.update(id, caller, { byHand: true, approved: approve });
        const source = yield* sourceOf(id);
        if (source === undefined) return yield* failure(`${id} was removed while it updated.`);
        return { source, ...(change === undefined ? {} : { change }) };
      }).pipe(Effect.mapError(asFailure)),
    );

    yield* Command.handle(Create, ({ id, name, description }) =>
      inRepository(
        Effect.gen(function* () {
          const root = path.join(space, id);
          const taken = (yield* extensions.list).find((each) => each.id === id)?.path;
          if (taken !== undefined || (yield* fs.exists(root))) {
            return yield* failure(`An extension named ${id} already exists, at ${taken ?? root}.`);
          }
          if (yield* repository.tracks(id)) {
            return yield* failure(`Record the deletion of ${id} before creating it again.`);
          }
          const files = template({ id, name: name ?? id, description });
          yield* sources.delete(id);
          yield* fs.makeDirectory(path.join(root, "src"), { recursive: true });
          yield* fs.writeFileString(path.join(root, "src", "index.ts"), files.entry);
          yield* fs.writeFileString(path.join(root, "extension.json"), files.manifest);
          return { id, path: root, ...((yield* fs.exists(GUIDE)) ? { guide: GUIDE } : {}) };
        }),
      ),
    );

    yield* Command.handle(Check, ({ id }) =>
      Effect.gen(function* () {
        const root = yield* folderOf(id);
        return { id, path: root, problems: yield* problemsOf(id, root) };
      }).pipe(Effect.mapError(asFailure)),
    );

    yield* Command.handle(ReportView, ({ view, revision, error }, caller) =>
      Effect.gen(function* () {
        yield* requireLocalPerson(caller, "report how a view draws");
        const current = (yield* currentViews).find((each) => each.id === view);
        if (current?.revision !== revision) return {};
        if (error === null) failures.delete(view);
        else failures.set(view, { revision, error: error.slice(0, REASON_CHARS) });
        return {};
      }),
    );

    yield* Command.handle(Diff, ({ change }) =>
      Effect.gen(function* () {
        if (change !== undefined) yield* recorded(change);
        return { diff: yield* repository.diff(change) };
      }).pipe(oneAtATime.withPermit, Effect.mapError(asFailure)),
    );

    yield* Command.handle(Commit, ({ id, title }, caller) =>
      inRepository(
        Effect.gen(function* () {
          const root = path.join(space, id);
          const exists = yield* fs.exists(root);
          if (exists) {
            const problems = yield* problemsOf(id, root);
            if (problems.length > 0) {
              const list = problems.map(
                (problem) =>
                  `${problem.file}${problem.line === undefined ? "" : `:${problem.line}`}: ${problem.message}`,
              );
              return yield* failure(
                `${id} has problems to fix before it can be recorded:\n${list.join("\n")}`,
              );
            }
          }
          const named = title ?? `Change ${id}`;
          const change =
            (yield* record(id, named, caller)) ?? (yield* recordFromStart(id, named, caller));
          if (change === undefined) return yield* failure(`${id} has no edits to record.`);
          if (!exists) {
            const source = yield* sourceOf(id);
            yield* removals.put({
              change: change.id,
              extension: id,
              at: change.at,
              disabled: false,
              ...(source === undefined ? {} : { source }),
            });
            yield* sources.delete(id);
          }
          return change;
        }),
      ),
    );

    yield* Command.handle(Remove, ({ id }, caller) =>
      Effect.andThen(
        requireOutsideThread(caller, "remove an extension", "remove it"),
        inRepository(
          Effect.gen(function* () {
            const root = path.join(space, id);
            const kind = yield* kindOf(root);
            if (kind === undefined) {
              const builtIn = (yield* extensions.list).some(
                (each) => each.id === id && each.source === "builtin",
              );
              return yield* failure(
                builtIn
                  ? `${id} is built in, so it cannot be removed. Disable it instead.`
                  : `No extension named ${id} in the space's extension folder.`,
              );
            }
            if (kind !== "Directory") {
              return yield* failure(
                `${root} is not a folder, so it is not an extension. Delete it yourself.`,
              );
            }
            const status = (yield* extensions.list).find((each) => each.id === id);
            if (status?.canDisable === false && !(yield* hasBuiltIn(id))) {
              return yield* failure(
                `${id} cannot be removed while an enabled extension requires it. Disable or remove that extension first.`,
              );
            }
            yield* repository.record(
              id,
              commitMessage(`Record ${id} before removing it`, id, caller),
            );
            if (!(yield* repository.tracks(id))) {
              return yield* failure(
                `${id} holds no files to record, so removing it could not be undone. Delete ${root} yourself.`,
              );
            }
            const now = yield* DateTime.now;
            const name = `${id}-${DateTime.toEpochMillis(now)}`;
            const folder = path.join(removedFolders, name);
            yield* fs.makeDirectory(removedFolders, { recursive: true });
            yield* fs.rename(root, folder);
            const title = `Remove ${id}`;
            const change = yield* Effect.gen(function* () {
              const commit = yield* repository.record(id, commitMessage(title, id, caller));
              if (commit === undefined) {
                return yield* failure(`Removing ${id} could not be recorded, so it stays.`);
              }
              return yield* Effect.gen(function* () {
                const stored = yield* store(commit, id, title, caller);
                const source = yield* sourceOf(id);
                yield* removals.put({
                  change: commit,
                  extension: id,
                  folder: name,
                  at: DateTime.formatIso(now),
                  disabled: status?.enabled === false,
                  ...(source === undefined ? {} : { source }),
                });
                yield* sources.delete(id);
                return stored;
              }).pipe(
                Effect.onError(() =>
                  Effect.andThen(undoing(changes.delete(commit)), undoing(repository.drop(commit))),
                ),
              );
            }).pipe(
              Effect.onError(() =>
                Effect.andThen(
                  status?.enabled === false ? undoing(disable(id)) : Effect.void,
                  undoing(fs.rename(folder, root)),
                ),
              ),
            );
            yield* prune;
            yield* shared.lift(id);
            for (const view of failures.keys())
              if (view.startsWith(`${id}.`)) failures.delete(view);
            return change;
          }),
        ),
      ),
    );

    yield* Command.handle(Undo, ({ change: id }, caller) =>
      Effect.andThen(
        requireOutsideThread(caller, "undo a change", "undo it"),
        inRepository(
          Effect.gen(function* () {
            const change = yield* recorded(id);
            const root = path.join(space, change.extension);
            const removal = Option.getOrUndefined(yield* removals.get(change.id));
            if (removal !== undefined && (yield* kindOf(root)) !== undefined) {
              return yield* failure(`${change.extension} exists again. Remove it before undoing.`);
            }
            if (!(yield* repository.isClean(change.extension))) {
              return yield* failure(
                `${change.extension} has edits that are not recorded. Record them with extensions.commit before undoing.`,
              );
            }
            const message = commitMessage(`Undo: ${change.title}`, change.extension, caller);
            const kept = removedFolder(removal?.folder);
            if (removal?.disabled === true) yield* disable(change.extension);
            if (removal !== undefined) {
              yield* removal.source === undefined
                ? sources.delete(change.extension)
                : sources.put(removal.source);
            }
            if (change.fromGit && (yield* sourceOf(change.extension)) === undefined) {
              return yield* failure(
                `This change is from when ${change.extension} was added from Git, which it no longer is. Add it from Git again instead.`,
              );
            }
            if (kept !== undefined && (yield* fs.exists(kept))) {
              yield* fs.rename(kept, root);
              yield* repository.record(change.extension, message);
            } else {
              yield* repository.revert(change.id, message);
            }
            if (removal !== undefined) yield* removals.delete(change.id);
            else if (!(yield* fs.exists(root))) yield* sources.delete(change.extension);
            else if (change.update !== undefined) {
              const source = yield* sourceOf(change.extension);
              const updated = yield* repository.treeOf(change.extension, change.id);
              if (source?.tree === updated) {
                yield* sources.put({
                  ...source,
                  commit: change.update.from,
                  tree: yield* repository.treeOf(change.extension, `${change.id}^`),
                  held: source.held?.undone ? source.held : { commit: source.commit, undone: true },
                });
              }
            }
            yield* changes.delete(change.id);
            yield* allowIfOn(change.extension, caller);
            return change;
          }),
        ),
      ),
    );

    yield* Command.handle(Keep, ({ change: id }, caller) =>
      Effect.gen(function* () {
        yield* requireOutsideThread(caller, "mark a change reviewed", "review it");
        const change = { ...(yield* recorded(id)), reviewed: true };
        yield* changes.put(change);
        return change;
      }).pipe(Effect.mapError(asFailure)),
    );

    const registry = yield* Registry;
    const shared = yield* Shared.make({
      space,
      folder: data,
      repository,
      ground,
      staged: placingIn,
      placings: placings.query(),
      agents: Effect.map(registry.descriptors(AgentPoint), (all) =>
        all.map(({ descriptor }) => descriptor.id),
      ),
      alone: (effect) => inRepository(effect, false),
      recorded: Effect.map(changes.query(), (all) => new Set(all.map((each) => each.extension))),
    });
    yield* ExtensionPoint.contribute(SyncKind.point, {
      descriptor: { id: "extensions" },
      implementation: {
        ...shared.kind,
        changed: EffectStream.merge(
          shared.kind.changed,
          EffectStream.orDie(changes.watch({ changesOnly: true })),
        ),
      },
    });
    yield* extensions.started.pipe(
      Effect.andThen(placings.query()),
      Effect.flatMap((all) =>
        all.length === 0 ? Effect.void : SyncKind.toItsEnd(inRepository(Effect.void)),
      ),
      Effect.andThen(shared.clear),
      Effect.andThen(shared.signal),
      Effect.ignore({ log: "Warn", message: "Could not settle an extension that was arriving" }),
      Effect.forkScoped,
    );

    yield* Command.handle(SetEnabled, ({ id, enabled }, caller) =>
      Effect.gen(function* () {
        yield* requirePerson(caller, `${enabled ? "enable" : "disable"} extensions`);
        yield* shared.turn(id, enabled, true);
        if (enabled && isPersonHere(caller)) yield* shared.allowRecorded(id);
        yield* shared.signal;
        const status = (yield* extensions.list).find((each) => each.id === id);
        return status ?? (yield* failure(`No extension named ${id}.`));
      }).pipe(Effect.mapError(asFailure)),
    );

    yield* Command.handle(SetupStatus, (_, caller) =>
      Effect.gen(function* () {
        yield* requireLocalPerson(caller, "read setup status");
        const completed = yield* setupCompleted.get;
        return { completed: Option.getOrElse(completed, () => false) };
      }).pipe(Effect.mapError(asFailure)),
    );

    yield* Command.handle(CompleteSetup, (_, caller) =>
      Effect.gen(function* () {
        yield* requireLocalPerson(caller, "complete setup");
        yield* setupCompleted.set(true);
        return { completed: true as const };
      }).pipe(Effect.mapError(asFailure)),
    );

    yield* Stream.handle(ChangesStream, ({ byThreads }, { after }) => {
      const all = changes.watch(after === undefined ? {} : { after });
      if (!byThreads) return all;
      return all.pipe(
        EffectStream.map(({ sequence, item }) => ({
          sequence,
          item:
            item._tag === "Snapshot"
              ? { ...item, documents: item.documents.filter(madeByThread) }
              : item,
        })),
        EffectStream.filter(({ item }) => item._tag !== "Put" || madeByThread(item.document)),
      );
    });

    yield* Stream.handle(SourcesStream, (_, { after }) =>
      sources.watch(after === undefined ? {} : { after }),
    );

    yield* Setting.declare(AutoUpdate);
    const updateAll = Effect.gen(function* () {
      if (!(yield* Setting.get(AutoUpdate))) return;
      for (const { extension: id } of yield* sources.query()) {
        if (yield* updates.isOff(id)) continue;
        yield* Effect.ignore(updates.update(id, UPDATER, { byHand: false }));
      }
    }).pipe(Effect.ignore({ log: "Warn", message: "Could not update extensions" }));
    yield* extensions.started.pipe(
      Effect.andThen(Effect.repeat(updateAll, Schedule.spaced(UPDATE_EVERY))),
      Effect.forkScoped,
    );
    yield* EffectStream.unwrap(Setting.changes()).pipe(
      EffectStream.filter(
        ({ item }) => item._tag === "Changed" && item.setting.id === AutoUpdate.id,
      ),
      EffectStream.runForEach(() => updateAll),
      Effect.forkScoped,
    );
  }),
});
