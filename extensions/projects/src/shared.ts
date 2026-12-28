import * as NodeCrypto from "node:crypto";

import {
  ModelSelection,
  ProjectFaviconPath,
  ProjectIconOverride,
  ProjectScript,
  type RepositoryIdentity,
  ThreadEnvMode,
  TrimmedNonEmptyString,
} from "@unblock/orchestration-contracts";
import {
  hold,
  type Kind,
  type Listed,
  missingAgent,
  NEEDS_APPROVAL,
  plainly,
  point as KindPoint,
  reader,
  SyncFailed,
  toItsEnd,
  unreadable,
} from "@unblock/extension-sync/kind";
import { holdsToken, seemsSecret, textOf } from "@unblock/extension-sync/secrets";
import { Collection, ExtensionPoint, Registry, Store } from "@unblock/sdk";
import { cloneUrlForProtocol, isScpLikeCloneUrl } from "@unblock/orchestration-shared/cloneUrl";
import {
  settleProjectScript,
  setupProjectScript,
} from "@unblock/orchestration-shared/projectScripts";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FiberMap from "effect/FiberMap";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { Standing, standing } from "./standing.ts";
import * as ProjectStore from "./store.ts";

/** What a project is like wherever it is. Where it is and what it did stay on each computer. */
const Info = Schema.Struct({
  title: TrimmedNonEmptyString,
  icon: Schema.optionalKey(ProjectIconOverride),
  /** An image in the repository. */
  image: Schema.optionalKey(
    ProjectFaviconPath.check(
      Schema.isPattern(/^(?![\\/])(?!(?:.*\/)?(?:\.\.|\.git)\/)[^\\:\0]*$/i, {
        message: "an image is a file inside the project",
      }),
    ),
  ),
  model: Schema.optionalKey(ModelSelection),
  mode: Schema.optionalKey(ThreadEnvMode),
  pinned: Schema.optionalKey(Schema.Literal(true)),
});
const Scripts = Schema.Array(ProjectScript);

const Checkouts = Collection.make("checkouts", {
  schema: Schema.Struct({ repository: Schema.String, ...Standing.fields }),
  key: "repository",
});
/** Scripts that a person here let run in a repository, by hash. */
const Approvals = Collection.make("approvals", {
  schema: Schema.Struct({ key: Schema.String }),
  key: "key",
});

/** A host and a path, which every computer spells the same. A helper, a user or a folder isn't one. */
const PLAIN = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*(?:\/(?!\.{1,2}(?:\/|$))[\w.~%!*'()-]+)+$/;
/** The repository whose top folder is `folder`, as every computer names it in a key. */
const idOf = (folder: string, identity: RepositoryIdentity | null) =>
  identity?.rootPath === folder && PLAIN.test(identity.canonicalKey)
    ? identity.canonicalKey
    : undefined;

/** Where to clone a repository from: over SSH, by the same host name, when others here are. */
const addressOf = (id: string, others: ReadonlyArray<RepositoryIdentity>) => {
  const [host, owner] = id.split("/");
  const near = others.filter((each) => isScpLikeCloneUrl(each.locator.remoteUrl));
  const like = [`${host}/${owner}/`, `${host}/`]
    .map((start) => near.find(({ canonicalKey }) => canonicalKey.startsWith(start)))
    .find((each) => each !== undefined)?.locator.remoteUrl;
  const https = `https://${id}`;
  const ssh = like && cloneUrlForProtocol(https, "ssh");
  return ssh ? like.slice(0, like.indexOf(":")) + ssh.slice(ssh.indexOf(":")) : https;
};

/** An id as a person reads it, which one from another computer need not be. */
export const plainId = (id: string) => {
  try {
    return decodeURIComponent(id);
  } catch {
    return id;
  }
};
/** Another project in the same folder is another one, as after it was removed and added again. */
const tokenOf = ({ id, createdAt }: ProjectStore.Project) => `${id} ${createdAt}`;

const encodeInfo = Schema.encodeSync(Info);
const readInfo = reader(Info);
const isImage = Schema.is(Info.fields.image.schema);
const encodeScripts = Schema.encodeSync(Scripts);
const readScripts = reader(Scripts);

const infoOf = (project: ProjectStore.Project) =>
  encodeInfo({
    title: project.title,
    ...(project.projectIcon == null ? {} : { icon: project.projectIcon }),
    ...(isImage(project.faviconPath) ? { image: project.faviconPath } : {}),
    ...(project.defaultModelSelection === null ? {} : { model: project.defaultModelSelection }),
    ...(project.defaultThreadEnvMode == null ? {} : { mode: project.defaultThreadEnvMode }),
    ...(project.pinnedAt == null ? {} : { pinned: true }),
  });
const scriptsOf = ({ scripts }: ProjectStore.Project) =>
  scripts.length === 0 ? undefined : encodeScripts(scripts);

const approvalOf = (repository: string, scripts: typeof Scripts.Encoded) =>
  NodeCrypto.createHash("sha256")
    .update(JSON.stringify([repository, scripts]))
    .digest("hex");

/** The scripts in their order, of which only the first that asks to runs by itself. */
const said = (scripts: ReadonlyArray<ProjectScript>) =>
  scripts.map((script, at) => {
    const notes = [
      script === setupProjectScript(scripts) && "by itself in each new worktree",
      script === settleProjectScript(scripts) && "by itself when a thread settles",
      script.async === true && "without waiting for it",
      script.stopOnSettle === true && "stopped when a thread settles",
      script.previewUrl !== undefined &&
        `opens ${script.previewUrl}${script.autoOpenPreview === true ? " by itself" : ""}`,
    ].filter(Boolean);
    const note = notes.length === 0 ? "" : ` (${notes.join(", ")})`;
    return plainly(`${at + 1}. ${script.name}: ${script.command}${note}`);
  });

type List = (
  known: ReadonlyArray<string>,
  isKept?: boolean,
) => Effect.Effect<ReadonlyMap<string, Listed>, { readonly message: string }>;

const failed = (error: { readonly message: string }) => new SyncFailed({ reason: error.message });

const contribute = (id: string, implementation: Kind) =>
  ExtensionPoint.contribute(KindPoint, { descriptor: { id }, implementation });

/** Shares the projects that have a repository, and their scripts. */
export const make = Effect.fnUntraced(function* (options: {
  readonly agents: Effect.Effect<ReadonlyArray<string>>;
}) {
  const registry = yield* Registry;
  const checkouts = yield* Store.collection(Checkouts);
  const approvals = yield* Store.collection(Approvals);
  const signals = yield* PubSub.sliding<void>(1);
  const signal = PubSub.publish(signals, undefined);
  const later = yield* FiberMap.make<string>();
  const alone = (yield* Semaphore.make(1)).withPermit;
  const store = Effect.map(
    registry.contributions(ProjectStore.point),
    ([first]) => first?.implementation,
  );

  /**
   * The project here that each repository is shared as, or null without one. It leaves out what it
   * can't tell for now, as with a folder on a disk that isn't there.
   */
  const stands = Effect.fnUntraced(function* (known: ReadonlyArray<string>, isKept = false) {
    const all = new Map<string, ProjectStore.Project | null>();
    const keeper = yield* store;
    if (keeper === undefined) return { all, identities: [] };
    const projects = yield* Effect.forEach(
      yield* keeper.list,
      (project) =>
        Effect.map(keeper.identity(project.workspaceRoot), (identity) => ({
          project,
          token: tokenOf(project),
          id: idOf(project.workspaceRoot, identity),
          identity,
          isUnclear: identity === null,
        })),
      { concurrency: 8 },
    );
    const ids = projects.flatMap(({ id }) => (id === undefined ? [] : [id]));
    for (const id of new Set([...known, ...ids])) {
      const last = Option.getOrUndefined(yield* checkouts.get(id));
      if (projects.some(({ isUnclear, token }) => isUnclear && token === last?.project)) {
        yield* FiberMap.run(later, id, Effect.delay(signal, "1 minute"), { onlyIfMissing: true });
        continue;
      }
      const mine = projects.filter((each) => each.id === id);
      const now = standing(
        mine.map(({ token }) => token),
        last,
      );
      if ((isKept || known.includes(id)) && now !== undefined) {
        const next = { repository: id, ...now };
        if (!Equal.equals(next, last)) yield* checkouts.put(next);
      }
      all.set(id, mine.find(({ token }) => token === now?.project)?.project ?? null);
    }
    const identities = projects.flatMap(({ identity }) => (identity === null ? [] : [identity]));
    return { all, identities };
  });

  const listInfo = Effect.fnUntraced(function* (known: ReadonlyArray<string>, isKept?: boolean) {
    const { all, identities } = yield* stands(known, isKept);
    const values = [...all.values()].map((project) => project && infoOf(project));
    const held = "Its title or icon has a secret in it, so it stays on this computer. Change it.";
    return new Map(
      [...all].map(([id, project], at): readonly [string, Listed] => {
        if (project === null) {
          const title = plainId(id.slice(id.indexOf("/") + 1));
          return [id, { title, here: null, address: addressOf(id, identities) }];
        }
        const listed = { title: project.title, here: tokenOf(project), stays: true } as const;
        const isHeld = holdsToken(textOf(values[at]));
        return [id, { ...listed, ...(isHeld ? { held } : { value: values[at] }) }];
      }),
    );
  });

  const listScripts = Effect.fnUntraced(function* (known: ReadonlyArray<string>, isKept?: boolean) {
    const found = [...(yield* stands(known, isKept)).all].map(([id, project]) => {
      const value = project === null ? undefined : scriptsOf(project);
      return { id, project, value, text: textOf(value) };
    });
    const held =
      "A script seems to have a secret in it, so they stay on this computer. Read it from the environment instead.";
    return new Map(
      found.flatMap(({ id, project, value, text }): ReadonlyArray<readonly [string, Listed]> => {
        if (value === undefined && !known.includes(id)) return [];
        const calls = (value ?? []).map((each) => textOf([each.command, each.previewUrl]));
        const isHeld = holdsToken(text) || calls.some(seemsSecret);
        const title = `Scripts for ${project?.title ?? plainId(id)}`;
        const here = project === null ? null : tokenOf(project);
        return [[id, { title, here, ...(isHeld ? { held } : value && { value }) }]];
      }),
    );
  });

  /** Puts a value in place in the project here while `expected` is still there. */
  const replacing = <A>(
    list: List,
    put: (id: string, wanted: unknown) => Effect.Effect<A, SyncFailed>,
  ) =>
    Effect.fnUntraced(function* (id: string, expected: unknown, wanted: unknown) {
      const now = (yield* list([id])).get(id);
      if (now?.here == null || now.held !== undefined || !Equal.equals(now.value, expected)) {
        return "changed" as const;
      }
      return yield* put(id, wanted);
    }, Effect.mapError(failed));

  const save = Effect.fnUntraced(function* (id: string, changes: ProjectStore.Changes) {
    const project = (yield* stands([id])).all.get(id);
    if (project == null) return "changed" as const;
    yield* (yield* store)?.update(project.id, changes) ?? Effect.void;
    return "saved" as const;
  }, Effect.mapError(failed));

  const putInfo = replacing(listInfo, (id, wanted) =>
    Effect.gen(function* () {
      const info = readInfo(wanted);
      if (info === undefined) return unreadable;
      const agent = info.model?.instanceId;
      if (agent !== undefined && !(yield* options.agents).includes(agent)) {
        return hold(missingAgent(agent));
      }
      return yield* save(id, {
        title: info.title,
        projectIcon: info.icon ?? null,
        faviconPath: info.image ?? null,
        defaultModelSelection: info.model ?? null,
        defaultThreadEnvMode: info.mode ?? null,
        pinned: info.pinned === true,
      });
    }),
  );

  const putScripts = replacing(listScripts, (id, wanted) =>
    Effect.gen(function* () {
      if (wanted === undefined) return yield* save(id, { scripts: [] });
      const scripts = readScripts(wanted);
      if (scripts === undefined) return unreadable;
      const project = (yield* stands([id])).all.get(id);
      const hash = approvalOf(id, encodeScripts(scripts));
      const hashes = project
        ? [hash, approvalOf(tokenOf(project), encodeScripts(scripts))]
        : [hash];
      const allowed = yield* Effect.forEach(hashes, approvals.get);
      return allowed.some(Option.isSome)
        ? yield* save(id, { scripts })
        : hold(NEEDS_APPROVAL, { hash, runs: said(scripts) });
    }).pipe(Effect.mapError(failed)),
  );

  const kindOf = (list: List, put: typeof putInfo): Kind => ({
    list: (known, isKept) => Effect.mapError(list(known, isKept), failed),
    replace: (id, expected, value) =>
      toItsEnd(alone(Effect.uninterruptible(put(id, expected, value)))),
    changed: Stream.merge(
      Stream.fromPubSub(signals),
      registry
        .watch(ProjectStore.point)
        .pipe(
          Stream.switchMap(([first]) =>
            Stream.concat(Stream.make(undefined), first?.implementation.changed ?? Stream.empty),
          ),
        ),
    ),
  });

  return {
    /** Keeps a person's edit and a change that arrives apart. */
    alone,
    share: Effect.andThen(
      contribute("projects", kindOf(listInfo, putInfo)),
      contribute("project-scripts", {
        ...kindOf(listScripts, putScripts),
        approve: (_, hash) => Effect.mapError(approvals.put({ key: hash }), failed),
      }),
    ),
    /** The scripts a person here gave a project may come back to it, as when a change is undone. */
    allowScripts: (project: ProjectStore.Project) =>
      approvals.put({ key: approvalOf(tokenOf(project), scriptsOf(project) ?? []) }),
    isCheckoutOf: (folder: string, repository: string) =>
      Effect.flatMap(store, (keeper) =>
        Effect.map(
          keeper?.identity(folder) ?? Effect.succeed(null),
          (identity) => idOf(folder, identity) === repository,
        ),
      ),
    /** Shares `project` as the repository's from now on. */
    choose: Effect.fnUntraced(function* (repository: string, project: ProjectStore.Project) {
      const last = Option.getOrUndefined(yield* checkouts.get(repository));
      const token = tokenOf(project);
      const others = [...(last === undefined ? [] : [last.project]), ...(last?.others ?? [])];
      yield* checkouts.put({
        repository,
        project: token,
        others: others.filter((each) => each !== token),
      });
      yield* signal;
    }),
  };
});
