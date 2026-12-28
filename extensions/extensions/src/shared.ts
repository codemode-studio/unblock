import * as NodeFS from "node:fs/promises";
import * as NodePath from "node:path";

import { ExtensionId } from "@unblock/contracts/extension";
import {
  FILES_MOST,
  type Files,
  type Held,
  type Kind,
  type Listed,
  SyncFailed,
} from "@unblock/extension-sync/kind";
import { Calls, Collection, type Extension, Extensions, Store } from "@unblock/sdk";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Fiber from "effect/Fiber";
import * as FiberMap from "effect/FiberMap";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as PubSub from "effect/PubSub";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as Bundle from "./bundle.ts";
import type { Repository } from "./git.ts";
import { importRef, importSource, stageImport } from "./import.ts";
import {
  approvalOf,
  asOf,
  type Ground,
  OWN,
  place,
  type Placing,
  runsMore,
  standing,
} from "./placing.ts";
import { firstLine } from "./run.ts";
import { Source, Sources } from "./updates.ts";

const Hash = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const Origin = Schema.Struct({ url: Schema.String, ref: Source.fields.ref });

/** An extension as it syncs: the person's own by the hash of its files, one from Git by where it is. */
const Value = Schema.Union([
  Schema.Struct({ files: Hash, on: Schema.Boolean }),
  Schema.Struct({ git: Origin, on: Schema.Boolean }),
]);
type Value = typeof Value.Type;

/** What a person let run here: an extension with exact files, as what they run. */
const Approvals = Collection.make("approvals", {
  schema: Schema.Struct({ key: Schema.String, extension: ExtensionId }),
  key: "key",
});

/** The latest version that came from a Git server and isn't in place yet. */
const Downloads = Collection.make("downloads", {
  schema: Schema.Struct({
    key: Schema.String,
    extension: ExtensionId,
    hash: Hash,
    commit: Schema.String,
  }),
  key: "key",
});

/** Where a version of the person's own is recorded here, to make its files again from. */
const Versions = Collection.make("versions", {
  schema: Schema.Struct({
    hash: Hash,
    tree: Schema.String,
    /** What stands in for its project's folder. */
    project: Schema.optionalKey(Schema.String),
  }),
  key: "hash",
});

/** An extension that is off here for crashing, with what the person chose for it since. */
const Crashes = Collection.make("crashes", {
  schema: Schema.Struct({ extension: ExtensionId, on: Schema.Boolean }),
  key: "extension",
});

const Projects = Schema.Struct({
  projects: Schema.Array(
    Schema.Struct({
      workspaceRoot: Schema.String,
      repositoryIdentity: Schema.optional(
        Schema.NullOr(Schema.Struct({ canonicalKey: Schema.String })),
      ),
    }),
  ),
});
type Project = (typeof Projects.Type)["projects"][number];

/** Soon after a lost connection, then less and less often. */
const DOWNLOAD_AGAIN = Schedule.min([
  Schedule.exponential("5 seconds"),
  Schedule.spaced("5 minutes"),
]);
/** After one that arrived but can't be used, which only a change there can mend. */
const LOOK_AGAIN = Schedule.spaced("6 hours");
const FULL =
  "There's no room for its files: those that wait take up 200 MB here. Approve some of them, or keep some separate on this computer.";
const NOT_HERE = "Its files aren't here yet. Keep the computer that has them on and connected.";
const READER = { who: "automation", level: "read-only" } as const;

const isId = Schema.is(ExtensionId);
const isHash = Schema.is(Hash);
const decode = Schema.decodeUnknownOption(Value);
const failed = (error: { readonly message: string }) => new SyncFailed({ reason: error.message });
const attempt = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (error) => failed(Object(error)) });
class Unreachable extends Data.TaggedError("Unreachable")<{ readonly message: string }> {}
const NEEDS_APPROVAL = "Needs approval before it runs here.";
const DOWNLOAD = "download ";
const originOf = (value: Value) => ("git" in value ? value.git : undefined);
const downloadOf = (id: string, origin: typeof Origin.Type) => `${DOWNLOAD}${id} ${asOf(origin)}`;
const coming = ({ url }: typeof Origin.Type) => `Downloading it from ${url}.`;
const unused = (origin: typeof Origin.Type) =>
  `The version from ${addressOf(origin)} isn't in use here, so it wasn't downloaded.`;
const lost = (file: string) =>
  `${file} isn't recorded here and would be lost. Record or remove it.`;
/** The files as they travel. */
const packed = (files: ReadonlyArray<Bundle.File>, project: string | undefined) =>
  Bundle.pack(project === undefined ? files : Bundle.withProject(files, { repository: project }));
const isHeld = (answer: object): answer is Held => "held" in answer;
const hold = (held: string, approval?: Held["approval"]): Held => ({ held, approval });
const addressOf = ({ url, ref }: typeof Origin.Type) => `${url}, ${ref.kind} ${ref.name}`;
const unreadable = hold("This version of Unblock can't read it. Update Unblock here.");

/**
 * Runs `effect` in a fiber of its own. Unloading an extension waits for the fibers it interrupts
 * and holds up every load meanwhile, so one that is loading something would never end.
 */
export const toItsEnd = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Effect.forkDetach(effect), Fiber.join);

/** Shares the extensions a person wrote or added from Git, and puts those that arrive in place. */
export const make = Effect.fnUntraced(function* (options: {
  readonly space: string;
  /** Where versions are kept and staged. */
  readonly folder: string;
  readonly repository: Repository;
  readonly ground: Ground;
  readonly staged: (id: string) => string;
  readonly placings: Effect.Effect<ReadonlyArray<Placing>, { readonly message: string }>;
  /** The ids of the extensions somebody recorded a change to. */
  readonly recorded: Effect.Effect<ReadonlySet<string>, { readonly message: string }>;
  /** The ids of the agents on this computer. */
  readonly agents: Effect.Effect<ReadonlyArray<string>>;
  /** Runs with the repository to itself, after what a stopped kernel left is settled. */
  readonly alone: <A, E extends { readonly message: string }>(
    effect: Effect.Effect<A, E, Extension.Services>,
  ) => Effect.Effect<A, { readonly message: string }, Extension.Services>;
}) {
  const { space, folder, repository, ground, staged, agents } = options;
  const extensions = yield* Extensions.Extensions;
  const calls = yield* Calls.Calls;
  const context = yield* Effect.context<Extension.Services>();
  const sources = yield* Store.collection(Sources);
  const approvals = yield* Store.collection(Approvals);
  const downloads = yield* Store.collection(Downloads);
  const versions = yield* Store.collection(Versions);
  const crashes = yield* Store.collection(Crashes);
  const signals = yield* PubSub.sliding<void>(1);
  const signal = PubSub.publish(signals, undefined);
  const kept = NodePath.join(folder, "versions");
  const scratch = NodePath.join(folder, "scratch");
  const oneDownload = yield* Semaphore.make(1);
  let isFull = false;

  const projectOf = new Map<string, string | undefined>();
  const seen = new Map<string, string | typeof Versions.schema.Type>();
  const titles = new Map<string, string>();
  const waiting = new Set<string>();
  /** What didn't start, and which others were running: a different company is worth another try. */
  const broken = new Map<string, Held & { readonly value: Value; readonly among: string }>();
  const inBackground = yield* FiberMap.make<string>();
  const problems = new Map<string, string>();

  const inScratch = Effect.acquireRelease(
    attempt(async () => {
      await NodeFS.mkdir(scratch, { recursive: true });
      return NodeFS.mkdtemp(NodePath.join(scratch, "a-"));
    }),
    (made) => Effect.promise(() => NodeFS.rm(made, { recursive: true, force: true })),
  );

  /** The files that arrived, or those of a version recorded here, made again from its tree. */
  const read = Effect.fnUntraced(function* (hash: string) {
    if (!isHash(hash)) return undefined;
    const bytes = yield* attempt(() =>
      NodeFS.readFile(NodePath.join(kept, hash)).catch(() => undefined),
    );
    if (bytes !== undefined && Bundle.hashOf(bytes) === hash) return bytes;
    const known = Option.getOrUndefined(yield* versions.get(hash));
    const files = known === undefined ? undefined : yield* repository.filesOf(known.tree);
    if (!Array.isArray(files)) return undefined;
    const again = packed(files, known?.project);
    if (Bundle.hashOf(again) !== hash) return undefined;
    yield* keep(hash, again);
    return again;
  });

  const keep = (hash: string, bytes: Uint8Array) =>
    attempt(async () => {
      await NodeFS.mkdir(kept, { recursive: true });
      const partial = NodePath.join(kept, `.${hash}`);
      await NodeFS.writeFile(partial, bytes);
      await NodeFS.rename(partial, NodePath.join(kept, hash));
    });

  const isAllowed = (id: string, files: string, as: string) =>
    Effect.map(approvals.get(`${id}@${approvalOf(files, as)}`), Option.isSome);
  const allow = (extension: ExtensionId, files: string, as: string) =>
    approvals.put({ key: `${extension}@${approvalOf(files, as)}`, extension });
  const asHere = (id: ExtensionId) =>
    Effect.map(sources.get(id), (source) => asOf(Option.getOrUndefined(source)));

  /** A person here let what is recorded run. With edits beside it, that isn't what runs. */
  const allowRecorded = Effect.fnUntraced(function* (id: ExtensionId) {
    const tree = (yield* repository.trees).get(id);
    if (tree === undefined || (yield* repository.unrecorded(id)) !== undefined) return;
    yield* allow(id, tree, yield* asHere(id));
  });

  /** Its crash here, if that is why it doesn't run: only a new version or a person here lifts it. */
  const crashOf = Effect.fnUntraced(function* (id: ExtensionId) {
    const known = Option.getOrUndefined(yield* crashes.get(id));
    const status = (yield* extensions.list).find((each) => each.id === id);
    if (status?.state === "active") return undefined;
    const hasError = status?.error !== undefined;
    // One that never got to run failed to load, which another try may mend.
    const isDown = status?.enabled === false ? hasError : hasError && status.generation > 0;
    return known ?? (isDown ? { extension: id, on: true } : undefined);
  });
  const leaveOff = Effect.fnUntraced(function* (id: ExtensionId, on: boolean) {
    const status = (yield* extensions.list).find((each) => each.id === id);
    yield* crashes.put({ extension: id, on });
    // Turning it off here also settles the error it was left with.
    const isOff = status?.enabled === false && (on || status.error === undefined);
    if (!isOff && !(status?.state === "failed" && on)) yield* extensions.setEnabled(id, false);
  });
  /** Takes over a choice made on another computer, or here, where it also lifts a crash. */
  const turn = Effect.fnUntraced(function* (id: ExtensionId, on: boolean, isHere: boolean) {
    const crash = yield* crashOf(id);
    if (crash !== undefined && !(on && isHere)) return yield* leaveOff(id, on);
    yield* extensions.setEnabled(id, on);
    yield* crashes.delete(id);
  });

  const projectsNow = calls.run("projects.list", {}, READER).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Projects)),
    Effect.map(({ projects }) => projects),
  );

  /** Settles what is half done, if anything is, and looks again. */
  const tryAgain = toItsEnd(options.alone(Effect.void)).pipe(
    Effect.ignore,
    Effect.andThen(signal),
    Effect.delay("5 seconds"),
    Effect.provideContext(context),
    FiberMap.run(inBackground, "again", { onlyIfMissing: true }),
  );

  /** Asks again once a project something waits for is here. */
  const awaitProject = calls.watch("threads.shell", {}, READER).pipe(
    Stream.filter(({ item }) => /^(?:snapshot$|project\.)/.test(String(Object(item).kind))),
    Stream.mapEffect(() => projectsNow),
    Stream.filter((projects) =>
      projects.some(({ repositoryIdentity: at }) => at != null && waiting.delete(at.canonicalKey)),
    ),
    Stream.runHead,
    Effect.andThen(signal),
    Effect.retry(Schedule.spaced("1 minute")),
  );

  /** The recorded version of a person's own extension as it travels, or why it can't. */
  const recorded = Effect.fnUntraced(function* (
    id: ExtensionId,
    tree: string,
    projects: Effect.Effect<ReadonlyArray<Project>, { readonly message: string }>,
  ) {
    let files: ReadonlyArray<Bundle.File> | undefined;
    if (!projectOf.has(tree)) {
      const found = yield* repository.filesOf(tree);
      if (typeof found === "string") {
        return `${found} is a link or a repository of its own, which can't be sent. Put plain files there and record the change.`;
      }
      files = found;
      const { project } = Bundle.settingsOf(files);
      const isFolder = typeof project === "string" && NodePath.isAbsolute(project);
      projectOf.set(tree, isFolder ? project : undefined);
    }
    const project = projectOf.get(tree);
    const at =
      project === undefined
        ? undefined
        : (yield* projects).find(({ workspaceRoot }) => workspaceRoot === project);
    const named = at?.repositoryIdentity?.canonicalKey;
    if (project !== undefined && named === undefined) {
      return at === undefined
        ? `Its project ${project} isn't in Unblock anymore, so other computers can't find it. Add it here again.`
        : `Its project ${project} has no Git remote, so other computers can't find it. Add one.`;
    }
    const key = `${id} ${tree} ${named}`;
    const known = seen.get(key);
    if (known !== undefined) return known;
    files ??= (yield* repository.filesOf(tree)) as ReadonlyArray<Bundle.File>;
    let problem = Bundle.problemWith(files);
    for (const file of problem === undefined ? files : []) {
      if (!(yield* extensions.holdsSecret(Buffer.from(file.bytes).toString()))) continue;
      problem = Bundle.secretIn(file);
      break;
    }
    const version = {
      hash: Bundle.hashOf(packed(files, named)),
      tree,
      ...(named === undefined ? {} : { project: named }),
    };
    seen.set(key, problem ?? version);
    return problem ?? version;
  });

  const list = Effect.fnUntraced(function* (known: ReadonlyArray<string>) {
    const trees = yield* repository.trees;
    const start = yield* repository.start;
    const recordedHere = yield* options.recorded;
    const entries = yield* attempt(() => NodeFS.readdir(space, { withFileTypes: true }));
    const folders = new Set(entries.flatMap((each) => (each.isDirectory() ? [each.name] : [])));
    const unsettled = new Set((yield* options.placings).map(({ extension }) => extension));
    const origins = new Map((yield* sources.query()).map((each) => [each.extension, each]));
    const statuses = new Map((yield* extensions.list).map((each) => [each.id, each]));
    const projects = yield* Effect.cached(projectsNow);
    const all = new Map<string, Listed>();
    for (const id of new Set([...known, ...trees.keys()])) {
      if (!isId(id)) continue;
      const tree = trees.get(id);
      const status = statuses.get(id);
      const title = status?.name ?? titles.get(id) ?? id;
      const stands = standing({
        // What was there before anything was recorded is recorded by nobody.
        recorded: tree !== undefined && (tree !== start.get(id) || recordedHere.has(id)),
        folder: folders.has(id),
        loaded: status?.source === "space",
        placing: unsettled.has(id),
      });
      if (stands === "none") all.set(id, { title });
      if (stands === "unrecorded" && known.includes(id)) {
        const held = `Another extension called ${id} is here and isn't recorded. Record it or remove it.`;
        all.set(id, { title, held });
      }
      if (stands === "unclear" && unsettled.has(id)) {
        all.set(id, { title, held: "It is on its way in here. This is tried again by itself." });
        yield* tryAgain;
      } else if (stands === "unclear" && !folders.has(id)) {
        const held = "Its folder is gone here. Put it back, or record that it was removed.";
        all.set(id, { title, held });
      } else if (stands === "unclear") yield* tryAgain;
      if (stands !== "here" || tree === undefined) continue;
      titles.set(id, title);
      const on = (yield* crashOf(id))?.on ?? status?.enabled !== false;
      const origin = origins.get(id);
      if (origin !== undefined) {
        all.set(id, { title, value: { git: { url: origin.url, ref: origin.ref }, on } });
        continue;
      }
      const version = yield* Effect.result(recorded(id, tree, projects));
      if (version._tag === "Failure") {
        all.set(id, { title, held: `Couldn't read it to share it. ${version.failure.message}` });
        yield* tryAgain;
      } else if (typeof version.success === "string") {
        all.set(id, { title, held: version.success });
      } else all.set(id, { title, value: { files: version.success.hash, on } });
    }
    return all;
  });

  const download = Effect.fnUntraced(function* (id: ExtensionId, origin: typeof Origin.Type) {
    const { url, ref } = origin;
    const parsed = yield* importSource(url, "git");
    const branch = yield* importRef(ref.name);
    if (!("url" in parsed) || parsed.url !== url || parsed.id !== id) {
      return yield* new SyncFailed({ reason: `${url} isn't an address ${id} can come from.` });
    }
    const made = yield* inScratch;
    const checkout = yield* Effect.mapError(
      repository.clone({ url, ref: branch }, made),
      ({ message }) => new Unreachable({ message }),
    );
    if (!Equal.equals(checkout.ref, ref)) {
      return yield* new SyncFailed({ reason: `The repository has no ${ref.kind} ${ref.name}.` });
    }
    const into = NodePath.join(made, "extension");
    yield* stageImport(checkout.folder, into);
    const files = yield* attempt(() => Bundle.readFrom(into));
    const tooLarge = Bundle.tooLarge(files);
    if (tooLarge !== undefined) return yield* new SyncFailed({ reason: tooLarge });
    const bytes = Bundle.pack(files);
    const hash = Bundle.hashOf(bytes);
    yield* keep(hash, bytes);
    const { commit } = checkout;
    yield* downloads.put({ key: downloadOf(id, origin), extension: id, hash, commit });
  });

  const downloaded = Effect.fnUntraced(function* (id: ExtensionId, origin: typeof Origin.Type) {
    const key = downloadOf(id, origin);
    const found = Option.getOrUndefined(yield* downloads.get(key));
    if (found !== undefined && (yield* read(found.hash)) !== undefined) return found;
    if (isFull) return hold(FULL);
    yield* download(id, origin).pipe(
      Effect.scoped,
      oneDownload.withPermit,
      Effect.tapError(({ message }) =>
        Effect.andThen(
          Effect.sync(() => problems.set(key, message)),
          signal,
        ),
      ),
      Effect.retry({ schedule: DOWNLOAD_AGAIN, while: (error) => error instanceof Unreachable }),
      Effect.retry(LOOK_AGAIN),
      Effect.andThen(Effect.sync(() => problems.delete(key))),
      Effect.andThen(signal),
      Effect.provideContext(context),
      FiberMap.run(inBackground, key, { onlyIfMissing: true }),
    );
    return hold(problems.get(key) ?? coming(origin));
  });

  /** The version in place, as it would arrive here. */
  const inPlace = Effect.fnUntraced(function* (id: ExtensionId, value: Value) {
    const tree = yield* repository.treeOf(id);
    if ("files" in value) return { hash: value.files, tree };
    const files = yield* repository.filesOf(tree);
    if (typeof files === "string") return hold(`${files} is a link, so it can't be approved.`);
    return { hash: Bundle.hashOf(Bundle.pack(files)), tree };
  });

  /** Asks a person to let files run here, with what they run as and where that changed. */
  const ask = (hash: string, value: Value, here: Value | undefined) => {
    const token = approvalOf(hash, asOf(originOf(value)));
    if (!("git" in value)) return hold(NEEDS_APPROVAL, { hash: token });
    const address = addressOf(value.git);
    const before = here !== undefined && "git" in here ? addressOf(here.git) : address;
    return hold(NEEDS_APPROVAL, {
      hash: token,
      git: { address, ...(before === address ? {} : { before }) },
    });
  };

  /** The files a value names, as they go in place here once a person let them, or why not yet. */
  const ready = Effect.fnUntraced(function* (
    id: ExtensionId,
    value: Value,
    here: Value | undefined,
  ) {
    const version = "git" in value ? yield* downloaded(id, value.git) : { hash: value.files };
    if (isHeld(version)) return version;
    const { hash } = version;
    const bytes = yield* read(hash);
    if (bytes === undefined) return hold(isFull ? FULL : NOT_HERE);
    const files = Bundle.unpack(bytes);
    if (files === undefined) return unreadable;
    titles.set(id, Bundle.nameOf(files) ?? id);
    const local = yield* localized(files);
    if (isHeld(local)) return local;
    return (yield* isAllowed(id, hash, asOf(originOf(value))))
      ? { version, files: local.files }
      : ask(hash, value, here);
  });

  /** The files with the project's folder here in place of its repository. */
  const localized = Effect.fnUntraced(function* (files: ReadonlyArray<Bundle.File>) {
    const known = yield* agents;
    for (const model of Object.values(Bundle.settingsOf(files))) {
      const agent = Predicate.isObject(model) ? model["instanceId"] : undefined;
      if (typeof agent === "string" && !known.includes(agent)) {
        return hold(`The agent ${agent} isn't on this computer. Add it here under that id.`);
      }
    }
    const named = Bundle.repositoryOf(files);
    if (named === undefined) return { files };
    const at = (yield* projectsNow).find(
      ({ repositoryIdentity }) => repositoryIdentity?.canonicalKey === named,
    );
    if (at !== undefined) return { files: Bundle.withProject(files, at.workspaceRoot) };
    waiting.add(named);
    yield* FiberMap.run(inBackground, "projects", awaitProject, { onlyIfMissing: true });
    return hold(`Its project ${named} isn't on this computer. Add it here to use it.`);
  });

  /** Runs `start` unless this value already didn't start in the same company, and holds what fails. */
  const starting = Effect.fnUntraced(function* <E extends { readonly message: string }, R>(
    id: ExtensionId,
    value: Value,
    start: Effect.Effect<string | undefined, E, R>,
  ) {
    const among = (yield* extensions.list)
      .flatMap((each) => (each.state === "active" && each.id !== id ? [each.id] : []))
      .toSorted()
      .join(" ");
    const before = broken.get(id);
    if (before?.among === among && Equal.equals(before.value, value)) return hold(before.held);
    broken.delete(id);
    const problem = yield* start;
    if (problem === undefined) return "saved";
    const held = `It didn't start here: ${firstLine(problem)} Fix it where it was changed, or keep it separate on this computer.`;
    broken.set(id, { value, among, held });
    return hold(held);
  });

  const put = Effect.fnUntraced(function* (id: ExtensionId, expected: unknown, wanted: unknown) {
    const now = (yield* list([id])).get(id);
    if (now === undefined || now.held !== undefined || !Equal.equals(now.value, expected)) {
      return "changed";
    }
    const here = Option.getOrUndefined(decode(now.value));
    const value = Option.getOrUndefined(decode(wanted));
    if (value === undefined && wanted !== undefined) return unreadable;
    const status = (yield* extensions.list).find((each) => each.id === id);
    if (value === undefined && status?.canDisable === false) {
      return hold("Another extension here needs it. Turn that one off first.");
    }
    if (here !== undefined && value !== undefined) {
      if (Equal.equals({ ...here, on: value.on }, value)) {
        const crash = yield* crashOf(id);
        if (crash === undefined && runsMore(here, value, true)) {
          const edits = yield* repository.unrecorded(id);
          if (edits !== undefined) return hold(lost(edits));
          const version = yield* inPlace(id, value);
          if (isHeld(version)) return version;
          const as = asOf(originOf(value));
          const allowed = yield* Effect.all([
            isAllowed(id, version.hash, as),
            isAllowed(id, version.tree, as),
          ]);
          if (!allowed.includes(true)) return ask(version.hash, value, here);
        }
        const turning = turn(id, value.on, false);
        if (value.on) {
          const problem = Effect.match(turning, {
            onFailure: ({ message }) => message,
            onSuccess: () => undefined,
          });
          return yield* starting(id, value, problem);
        }
        yield* turning;
        return "saved";
      }
      if ("git" in here !== "git" in value) {
        return hold(`Another extension called ${id} is here. Remove it to take this one.`);
      }
    }
    const unrecorded = here === undefined ? undefined : yield* repository.unrecorded(id);
    if (unrecorded !== undefined) return hold(lost(unrecorded));
    if (here === undefined && status?.source === "builtin") {
      return hold(
        `Unblock here comes with an extension called ${id}. Rename the one that arrived.`,
      );
    }
    const was = {
      on: here?.on ?? false,
      crashed: here !== undefined && (yield* crashOf(id)) !== undefined,
      ...Option.match(yield* sources.get(id), {
        onNone: () => ({}),
        onSome: (source) => ({ source }),
      }),
      ...(here === undefined ? {} : { tree: yield* repository.treeOf(id) }),
    };
    if (value === undefined) {
      const placing = { extension: id, on: false, title: `Remove ${now.title}`, was };
      const problem = yield* place(ground, { ...placing, aside: `${id}-${Date.now()}` });
      return problem === undefined ? "saved" : yield* new SyncFailed({ reason: problem });
    }

    const arrived = yield* ready(id, value, here);
    if (isHeld(arrived)) return arrived;
    const { version, files } = arrived;
    const placing = Effect.gen(function* () {
      yield* attempt(() => Bundle.writeInto(staged(id), files));
      const tree = yield* repository.treeIn(staged(id));
      const problem = yield* place(ground, {
        extension: id,
        tree,
        on: value.on,
        title: `${here === undefined ? "Add" : "Update"} ${titles.get(id) ?? id} from another computer`,
        was,
        ...("git" in value && "commit" in version
          ? { source: { extension: id, ...value.git, commit: version.commit, tree } }
          : {}),
      });
      if (problem !== undefined) return problem;
      yield* allow(id, tree, asOf(originOf(value)));
      if ("git" in value) yield* downloads.delete(downloadOf(id, value.git));
      return undefined;
    });
    return yield* starting(id, value, placing);
  });

  /** Keeps what `values` name and nothing that waits for no one, and answers what is missing. */
  const want = Effect.fnUntraced(function* (values: Parameters<Files["want"]>[0]) {
    const needed = new Set<string>();
    const running = new Set<string>();
    const missing: Array<string> = [];
    const names = yield* attempt(() => NodeFS.readdir(kept).catch((): Array<string> => []));
    for (const { id, value: wanted } of values) {
      const value = Option.getOrUndefined(decode(wanted));
      if (value === undefined || !isId(id)) continue;
      if ("git" in value) {
        running.add(downloadOf(id, value.git));
        continue;
      }
      const hash = value.files;
      const mine = [...seen.values()].find((each) => Object(each).hash === hash);
      if (typeof mine === "object" && Option.isNone(yield* versions.get(hash))) {
        yield* versions.put(mine);
      }
      const known = Option.getOrUndefined(yield* versions.get(hash));
      if (known === undefined) {
        needed.add(hash);
        if (!names.includes(hash)) missing.push(hash);
      } else if (!(yield* isAllowed(id, hash, OWN)) && (yield* isAllowed(id, known.tree, OWN))) {
        yield* allow(id, hash, OWN);
      }
    }
    for (const { key, hash } of yield* downloads.query()) {
      if (running.has(key)) needed.add(hash);
      else yield* downloads.delete(key);
    }
    for (const [key] of inBackground) {
      if (values.length > 0 && (!key.startsWith(DOWNLOAD) || running.has(key))) continue;
      yield* FiberMap.remove(inBackground, key);
      problems.delete(key);
    }
    const all = yield* attempt(() =>
      Promise.all(
        names.map(async (name) => {
          const { size, mtimeMs } = await NodeFS.stat(NodePath.join(kept, name));
          return { name, size, at: mtimeMs };
        }),
      ),
    );
    const { drop, room } = Bundle.tidy(all, needed);
    for (const name of drop) yield* attempt(() => NodeFS.rm(NodePath.join(kept, name)));
    isFull = room < FILES_MOST;
    return isFull ? [] : missing;
  });

  /** The tree a value's files would have here. A removal has none. */
  const treeOfValue = Effect.fnUntraced(function* (id: ExtensionId, wanted: unknown) {
    if (wanted === undefined) return undefined;
    const value = Option.getOrUndefined(decode(wanted));
    if (value === undefined) return yield* new SyncFailed({ reason: unreadable.held });
    const as = asOf(originOf(value));
    if ("git" in value && (yield* asHere(id)) === as) {
      const here = (yield* repository.trees).get(id);
      if (here !== undefined) return here;
    }
    const found =
      "git" in value
        ? Option.getOrUndefined(yield* downloads.get(downloadOf(id, value.git)))?.hash
        : value.files;
    const bytes = found === undefined ? undefined : yield* read(found);
    const files = bytes === undefined ? undefined : Bundle.unpack(bytes);
    if (files === undefined) {
      if (!("git" in value)) return yield* new SyncFailed({ reason: NOT_HERE });
      const isComing = FiberMap.hasUnsafe(inBackground, downloadOf(id, value.git));
      return yield* new SyncFailed({ reason: isComing ? coming(value.git) : unused(value.git) });
    }
    const local = yield* localized(files);
    const shown = yield* inScratch;
    yield* attempt(() => Bundle.writeInto(shown, isHeld(local) ? files : local.files));
    return yield* repository.treeIn(shown);
  }, Effect.scoped);

  const kind = {
    list: (known) => Effect.mapError(Effect.provideContext(list(known), context), failed),
    replace: (id, expected, value) =>
      isId(id)
        ? options.alone(Effect.uninterruptible(put(id, expected, value))).pipe(
            // Whoever asked may have been unloaded, and looks again after this.
            Effect.tap((outcome) => (outcome === "saved" ? signal : Effect.void)),
            toItsEnd,
            Effect.provideContext(context),
            Effect.mapError(failed),
          )
        : Effect.succeed(unreadable),
    changed: Stream.fromPubSub(signals),
    files: {
      want: (values) => Effect.mapError(Effect.provideContext(want(values), context), failed),
      read: (hash) => Effect.mapError(Effect.provideContext(read(hash), context), failed),
      write: (hash, bytes) =>
        Bundle.hashOf(bytes) === hash
          ? Effect.andThen(keep(hash, bytes), signal)
          : new SyncFailed({
              reason: "The files that came in aren't the ones that were asked for.",
            }),
      approve: (id, hash) =>
        isId(id)
          ? Effect.mapError(approvals.put({ key: `${id}@${hash}`, extension: id }), failed)
          : new SyncFailed({ reason: `${id} isn't an extension.` }),
      diff: (id, value, against) =>
        isId(id)
          ? Effect.gen(function* () {
              const next = yield* treeOfValue(id, value);
              const here = (yield* repository.trees).get(id);
              // The version here that only waits to be turned on is shown whole.
              const base = here === next ? undefined : here;
              return yield* repository.compare(
                against === undefined ? base : yield* treeOfValue(id, against.value),
                next,
              );
            }).pipe(options.alone, Effect.provideContext(context), Effect.mapError(failed))
          : new SyncFailed({ reason: `${id} isn't an extension.` }),
    },
  } satisfies Kind;

  return {
    kind,
    signal,
    turn,
    leaveOff,
    lift: crashes.delete,
    allowRecorded,
    clear: attempt(() => NodeFS.rm(scratch, { recursive: true, force: true })),
  };
});
