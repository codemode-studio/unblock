import { Caller } from "@unblock/contracts/caller";
import type { CommandExposure } from "@unblock/contracts/command";
import {
  ExtensionIcon,
  ExtensionId,
  ExtensionStatus,
  ExtensionViewSource,
} from "@unblock/contracts/extension";
import {
  Collection,
  Command,
  DataDirectory,
  Extension,
  Extensions,
  Store,
  Stream,
} from "@unblock/sdk";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { check, Problem } from "./check.ts";
import { makeRepository } from "./git.ts";
import { ImportKind, importSource, stageImport } from "./import.ts";
import { template } from "./template.ts";

const Change = Schema.Struct({
  id: Schema.String,
  extension: ExtensionId,
  title: Schema.String,
  by: Caller,
  at: Schema.String,
  added: Schema.Number,
  removed: Schema.Number,
  reviewed: Schema.Boolean,
});
type Change = typeof Change.Type;

const Changes = Collection.make("changes", { schema: Change, key: "id" });

const Removal = Schema.Struct({
  change: Schema.String,
  extension: ExtensionId,
  folder: Schema.optional(Schema.String),
  at: Schema.String,
  disabled: Schema.Boolean,
});

const Removals = Collection.make("removals", { schema: Removal, key: "change" });
const REMOVED_KEPT = 20;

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
  output: Schema.Struct({ views: Schema.Array(ExtensionViewSource) }),
});

const Import = Command.make("extensions.import", {
  title: "Import an extension",
  description: "Copies a folder or Git repository into this space as a disabled extension.",
  access: "admin",
  expose: localOnly,
  input: Schema.Struct({ source: Schema.String, kind: Schema.optionalKey(ImportKind) }),
  output: Change,
});

const Create = Command.make("extensions.create", {
  title: "Create an extension",
  description:
    "Scaffolds one command and returns the folder. Edit, run extensions.check, then extensions.commit.",
  access: "admin",
  expose,
  input: Schema.Struct({
    id: ExtensionId,
    name: Schema.optional(Schema.String),
    description: Schema.optional(Schema.String),
  }),
  output: Schema.Struct({ id: ExtensionId, path: Schema.String }),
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
  expose: localOnly,
  input: Schema.Struct({}),
  output: Schema.Struct({ completed: Schema.Literal(true) }),
});

const ChangesStream = Stream.make("extensions.changes", {
  title: "Recorded changes to extensions",
  input: Schema.Struct({}),
  item: Collection.Change(Change),
  access: "read",
});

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
    const removedFolders = path.join((yield* DataDirectory).path, "removed");
    const removedFolder = (name: string | undefined) => {
      const base = name === undefined ? "" : path.basename(name);
      return base === "" || base === "." || base === ".."
        ? undefined
        : path.join(removedFolders, base);
    };
    const setupCompleted = yield* Store.value("setupCompleted", Schema.Boolean);
    const oneAtATime = yield* Semaphore.make(1);

    const inRepository = <A, E extends { readonly message: string }, R>(
      effect: Effect.Effect<A, E, R>,
    ) =>
      Effect.andThen(repository.ensure, effect).pipe(
        oneAtATime.withPermit,
        Effect.mapError(asFailure),
      );

    const folderOf = (id: string) =>
      Effect.gen(function* () {
        const root = path.join(space, id);
        if (yield* fs.exists(root)) return root;
        return yield* failure(`No extension named ${id} in the space's extension folder.`);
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

    const store = Effect.fnUntraced(function* (
      commit: string,
      id: ExtensionId,
      title: string,
      caller: Caller,
    ) {
      const change: Change = {
        id: commit,
        extension: id,
        title,
        by: caller,
        at: DateTime.formatIso(yield* DateTime.now),
        ...(yield* repository.lineCounts(commit)),
        reviewed: false,
      };
      yield* changes.put(change);
      return change;
    });

    const record = Effect.fnUntraced(function* (id: ExtensionId, title: string, caller: Caller) {
      const commit = yield* repository.record(id, commitMessage(title, id, caller));
      return commit === undefined ? undefined : yield* store(commit, id, title, caller);
    });

    const undoing = Effect.ignore({
      log: "Warn",
      message: "Could not roll back an extension change",
    });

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
        Effect.map(extensions.views, (views) => ({
          views: views.toSorted((a, b) => a.id.localeCompare(b.id)),
        })),
      ),
    );

    yield* Command.handle(Import, ({ source, kind }, caller) =>
      Effect.gen(function* () {
        yield* requireLocalPerson(caller, "import extensions");
        const imported = yield* importSource(source, kind);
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
        const from =
          "url" in imported
            ? yield* repository.clone(imported.url, scratch, imported.protocol)
            : imported.folder;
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
            yield* fs.rename(staged, root);
            return yield* Effect.gen(function* () {
              yield* extensions.setEnabled(id, false);
              const commit = yield* repository.record(id, commitMessage(title, id, caller), true);
              if (!commit) return yield* failure(`Couldn’t record the import of ${id}.`);
              return yield* store(commit, id, title, caller).pipe(
                Effect.onError(() => undoing(repository.drop(commit))),
              );
            }).pipe(Effect.onError(() => undoing(fs.rename(root, staged))));
          }).pipe(Effect.uninterruptible),
        );
      }).pipe(Effect.scoped, Effect.mapError(asFailure)),
    );

    yield* Command.handle(Create, ({ id, name, description }) =>
      inRepository(
        Effect.gen(function* () {
          const root = path.join(space, id);
          const taken = (yield* extensions.list).find((each) => each.id === id)?.path;
          if (taken !== undefined || (yield* fs.exists(root))) {
            return yield* failure(`An extension named ${id} already exists, at ${taken ?? root}.`);
          }
          const files = template({ id, name: name ?? id, description });
          yield* fs.makeDirectory(path.join(root, "src"), { recursive: true });
          yield* fs.writeFileString(path.join(root, "src", "index.ts"), files.entry);
          yield* fs.writeFileString(path.join(root, "extension.json"), files.manifest);
          return { id, path: root };
        }),
      ),
    );

    yield* Command.handle(Check, ({ id }) =>
      Effect.gen(function* () {
        const root = yield* folderOf(id);
        return { id, path: root, problems: yield* check(id, root) };
      }).pipe(Effect.mapError(asFailure)),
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
          if (yield* fs.exists(root)) {
            const problems = yield* check(id, root);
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
          const change = yield* record(id, title ?? `Change ${id}`, caller);
          if (change === undefined) return yield* failure(`${id} has no edits to record.`);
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
                yield* removals.put({
                  change: commit,
                  extension: id,
                  folder: name,
                  at: DateTime.formatIso(now),
                  disabled: status?.enabled === false,
                });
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
            if (kept !== undefined && (yield* fs.exists(kept))) {
              yield* fs.rename(kept, root);
              yield* repository.record(change.extension, message);
            } else {
              yield* repository.revert(change.id, message);
            }
            if (removal !== undefined) yield* removals.delete(change.id);
            yield* changes.delete(change.id);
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

    yield* Command.handle(SetEnabled, ({ id, enabled }, caller) =>
      Effect.gen(function* () {
        yield* requirePerson(caller, `${enabled ? "enable" : "disable"} extensions`);
        return yield* extensions.setEnabled(id, enabled);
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

    yield* Stream.handle(ChangesStream, (_, { after }) =>
      changes.watch(after === undefined ? {} : { after }),
    );
  }),
});
