import type { Caller } from "@unblock/contracts/caller";
import { ExtensionId, ExtensionManifest } from "@unblock/contracts/extension";
import { Collection, Command, Extensions } from "@unblock/sdk";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { check } from "./check.ts";
import type { Repository } from "./git.ts";
import { stageImport } from "./import.ts";

/** The commit an update would install, and what keeps it from being installed on its own. */
const Held = Schema.Struct({
  commit: Schema.String,
  version: Schema.optional(Schema.String),
  /** The new commit does not build on the installed one, or the chosen tag moved. */
  rewritten: Schema.optional(Schema.Boolean),
  /** Capabilities the installed version does not have. */
  capabilities: Schema.optional(Schema.Array(Schema.String)),
  /** Why the new version did not pass the check or load. */
  problem: Schema.optional(Schema.String),
  undone: Schema.optional(Schema.Boolean),
});

/** Where an extension added from a Git server came from. */
export const Source = Schema.Struct({
  extension: ExtensionId,
  url: Schema.String,
  ref: Schema.Struct({ kind: Schema.Literals(["branch", "tag"]), name: Schema.String }),
  commit: Schema.String,
  /** The Git tree of the files as installed. Anything else in the folder is the user's edits. */
  tree: Schema.String,
  checkedAt: Schema.optional(Schema.String),
  /** Why the last check could not finish. */
  error: Schema.optional(Schema.String),
  edited: Schema.optional(Schema.Boolean),
  held: Schema.optional(Held),
});
export type Source = typeof Source.Type;

export const Sources = Collection.make(Extensions.SOURCES, { schema: Source, key: "extension" });

const fail = (reason: string) => new Command.Failure({ reason });
const changed = (id: ExtensionId) => fail(`${id} changed while its update was checked. Try again.`);
const manifest = Schema.decodeUnknownEffect(Schema.fromJsonString(ExtensionManifest));

const settled = ({ error: _error, edited: _edited, held: _held, ...source }: Source): Source =>
  source;

export const makeUpdates = Effect.fnUntraced(function* <Change>(options: {
  readonly space: string;
  readonly repository: Repository;
  readonly put: (source: Source) => Effect.Effect<void, { readonly message: string }>;
  readonly find: (
    id: ExtensionId,
  ) => Effect.Effect<Source | undefined, { readonly message: string }>;
  /** Runs with the space's repository to itself. */
  readonly inRepository: <A, E extends { readonly message: string }, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, Command.Failure, R | ChildProcessSpawner.ChildProcessSpawner>;
  readonly record: (
    id: ExtensionId,
    title: string,
    caller: Caller,
    update: { readonly from: string },
  ) => Effect.Effect<
    Change | undefined,
    { readonly message: string },
    ChildProcessSpawner.ChildProcessSpawner
  >;
}) {
  const { space, repository, put, find, inRepository, record } = options;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const extensions = yield* Extensions.Extensions;
  const oneAtATime = yield* Semaphore.make(1);

  const readManifest = (folder: string) =>
    fs.readFileString(path.join(folder, "extension.json")).pipe(
      Effect.flatMap(manifest),
      Effect.mapError(() => fail("The extension needs a valid extension.json.")),
    );

  const isEdited = Effect.fnUntraced(function* (source: Source) {
    return (
      !(yield* repository.isClean(source.extension)) ||
      (yield* repository.treeOf(source.extension)) !== source.tree
    );
  });

  /** One not listed yet is on: it loads after the kernel has started, and those that are off are listed by then. */
  const isOff = (id: ExtensionId) =>
    Effect.map(extensions.list, (all) => all.find((each) => each.id === id)?.enabled === false);

  /** Whether what is installed is still what `source` said when it was read. */
  const isInstalled = ({ extension, url, ref, commit }: Source) =>
    Effect.map(
      find(extension),
      (now) => now?.url === url && now.ref.name === ref.name && now.commit === commit,
    );

  const hasChanged = Effect.fnUntraced(function* (source: Source) {
    return !(yield* isInstalled(source)) || (yield* isOff(source.extension));
  });

  /** Stores what a check of `source` found, unless something else was installed meanwhile. */
  const note = (source: Source, found: Source) =>
    inRepository(
      Effect.gen(function* () {
        if (!(yield* isInstalled(source))) return yield* changed(source.extension);
        yield* put(found);
      }),
    );

  const install = Effect.fnUntraced(function* (
    source: Source,
    staged: string,
    commit: string,
    version: string,
    caller: Caller,
  ) {
    const id = source.extension;
    if ((yield* isEdited(source)) || (yield* hasChanged(source))) {
      return yield* changed(id);
    }
    const status = yield* extensions.swap(id, staged);
    if (!status.enabled || status.error !== undefined) {
      yield* extensions.swap(id, staged);
      return status.enabled ? { problem: status.error } : yield* changed(id);
    }
    const change = yield* record(id, `Update ${id} to ${version}`, caller, {
      from: source.commit,
    }).pipe(Effect.onError(() => Effect.ignore(extensions.swap(id, staged))));
    yield* put({
      ...settled(source),
      commit,
      tree: yield* repository.treeOf(id),
      checkedAt: DateTime.formatIso(yield* DateTime.now),
    });
    return { change };
  });

  /** `byHand` tries again what an automatic check leaves alone. `approved` is a held commit. */
  const advance = Effect.fnUntraced(function* (
    source: Source,
    caller: Caller,
    byHand: boolean,
    approved: string | undefined,
  ) {
    const id = source.extension;
    const checked: Source = {
      ...settled(source),
      checkedAt: DateTime.formatIso(yield* DateTime.now),
    };
    if (yield* inRepository(isEdited(source))) {
      yield* note(source, { ...source, checkedAt: checked.checkedAt, edited: true });
      return undefined;
    }
    const tip = yield* repository.tip(source);
    if (tip === source.commit) {
      yield* note(source, checked);
      return undefined;
    }
    if (!byHand && tip === source.held?.commit) {
      yield* note(source, { ...checked, held: source.held });
      return undefined;
    }

    const scratch = yield* fs.makeTempDirectoryScoped({
      directory: path.dirname(space),
      prefix: ".update-",
    });
    const staged = path.join(scratch, "extension");
    const { folder, commit } = yield* repository.clone(
      { ...source, ref: source.ref.name },
      scratch,
      true,
    );
    const rewritten =
      source.ref.kind === "tag" || !(yield* repository.contains(folder, source.commit));
    const hold = (held: Omit<typeof Held.Type, "commit">) =>
      Effect.as(note(source, { ...checked, held: { commit, ...held } }), undefined);

    const stage = yield* Effect.result(stageImport(folder, staged));
    if (stage._tag === "Failure") return yield* hold({ rewritten, problem: stage.failure.message });
    const next = yield* readManifest(staged);
    const { version } = next;
    const installed = (yield* readManifest(path.join(space, id))).capabilities ?? [];
    const capabilities = (next.capabilities ?? []).filter((each) => !installed.includes(each));
    if ((rewritten || capabilities.length > 0) && approved !== commit) {
      return yield* hold({ version, rewritten, capabilities });
    }

    const [problem] = yield* check(id, staged);
    if (yield* hasChanged(source)) return yield* changed(id);
    if (problem !== undefined) {
      const file = path.relative(staged, problem.file);
      const line = problem.line === undefined ? "" : `:${problem.line}`;
      return yield* hold({
        version,
        rewritten,
        capabilities,
        problem: `${file}${line} · ${problem.message}`,
      });
    }
    const outcome = yield* inRepository(
      Effect.uninterruptible(install(source, staged, commit, version, caller)),
    );
    if ("change" in outcome) return outcome.change;
    return yield* hold({ version, rewritten, capabilities, problem: outcome.problem });
  });

  const update = Effect.fnUntraced(function* (
    id: ExtensionId,
    caller: Caller,
    how: { readonly byHand: boolean; readonly approved?: string | undefined },
  ) {
    const source = yield* find(id);
    if (source === undefined) {
      return yield* fail(`${id} was not added from a Git repository, so it has no updates.`);
    }
    if (yield* isOff(id)) {
      return yield* fail(`Turn ${id} on before updating it. Checking a new version runs its code.`);
    }
    return yield* advance(source, caller, how.byHand, how.approved).pipe(
      Effect.scoped,
      Effect.tapError((error) =>
        Effect.ignore(
          Effect.flatMap(find(id), (current) =>
            note(source, { ...(current ?? source), error: error.message }),
          ),
        ),
      ),
    );
  }, oneAtATime.withPermit);

  return { update, isOff };
});
