// Clones a repository into a folder on this machine with its own Git setup.
// Follows the order of T3 Code's apps/server/src/sourceControl/SourceControlRepositoryService.ts
// (prepareDestination, runClone and its redaction of credentials) and, for one clone per destination,
// apps/server/src/project/ProjectCloneTracker.ts, without a provider lookup, a protocol fallback or a deadline.

import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { ProjectCloneStage } from "@unblock/orchestration-contracts";
import {
  cloneUrlProtocol,
  cloneUrlRepositoryPath,
  isScpLikeCloneUrl,
  withoutRemoteUrlCredentials,
} from "@unblock/orchestration-shared/cloneUrl";
import { normalizeGitRemoteUrl } from "@unblock/orchestration-shared/git";
import * as HostProcess from "@unblock/orchestration-shared/HostProcess";
import { expandHomePath } from "@unblock/provider-core/server/pathExpansion";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { parseGitCloneProgressLine } from "../project/gitCloneProgress.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import { unsetInheritedRepositoryEnv } from "../vcs/VcsProcess.ts";
import * as ThreadWorkspaces from "./thread-workspaces.ts";

const CLONE_ENV = {
  GIT_PROGRESS_DELAY: "0",
  GIT_TERMINAL_PROMPT: "0",
  LANGUAGE: "C",
};
const TAIL_LINES = 4;
const PENDING_LINE_MAX = 64 * 1024;
const TEMPORARY_MARK = ".un-clone-";

export interface CloneProgress {
  readonly stage: ProjectCloneStage;
  readonly percent?: number;
}

export interface Clone {
  readonly path: string;
  /** The URL without the credentials it may carry. */
  readonly url: string;
  /** The repository's key, once it is cloned. */
  readonly repository?: string;
  readonly state: "cloning" | "done" | "failed";
  readonly progress?: CloneProgress;
  readonly error?: string;
}

export class CloneRefused extends Schema.TaggedError<CloneRefused>()("CloneRefused", {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason;
  }
}

const refuse = (reason: string) => Effect.fail(new CloneRefused({ reason }));

const ACCEPTED =
  "Pass an https://, http:// or ssh:// URL, or user@host:path as Git writes it for SSH.";

/** `user@host:path`, never a transport helper (`ext::`), a `file:` path or a host that reads as an option. */
const isScpLike = (url: string) => {
  if (!isScpLikeCloneUrl(url) || url.includes("::") || /^file:/i.test(url)) return false;
  const address = url.slice(0, url.indexOf(":"));
  return !address.startsWith("-") && !address.slice(address.lastIndexOf("@") + 1).startsWith("-");
};

/** The URL as Git gets it, when it is one this machine clones from. */
const checkUrl = (url: string) => {
  const trimmed = url.trim();
  if (trimmed === "" || trimmed.startsWith("-") || /[\p{Cc}\s]/u.test(trimmed)) {
    return refuse(`That is not a repository URL. ${ACCEPTED}`);
  }
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(trimmed)?.[1]?.toLowerCase();
  if (scheme !== undefined && scheme !== "https" && scheme !== "http" && scheme !== "ssh") {
    return refuse(`threads.clone doesn't clone from ${scheme}:// URLs. ${ACCEPTED}`);
  }
  if (scheme === undefined && !isScpLike(trimmed)) {
    return refuse(`threads.clone clones only from a server. ${ACCEPTED}`);
  }
  if (/^[a-z]+:\/\/(?:[^/@]*@)?-/i.test(trimmed) || cloneUrlProtocol(trimmed) === null) {
    return refuse(`${withoutRemoteUrlCredentials(trimmed)} names no repository. ${ACCEPTED}`);
  }
  return Effect.succeed(trimmed);
};

/** The folder a clone gets when none is named: the URL's last path segment without `.git`. */
const folderName = (url: string) => cloneUrlRepositoryPath(url)?.split("/").at(-1) ?? "";

const URL_WITH_USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#]+@/gi;
const QUOTED_URL_QUERY = /(['"])([a-z][a-z0-9+.-]*:\/\/[^\s?]*)\?.*\1(?=[\s:]|$)/gi;
const URL_QUERY = /\b([a-z][a-z0-9+.-]*:\/\/[^\s?]*)\?[^\s]*/gi;

const redacted = (text: string) =>
  text
    .replace(QUOTED_URL_QUERY, "$1$2$1")
    .replace(URL_QUERY, "$1")
    .replace(URL_WITH_USERINFO, "$1");

const NO_ACCESS =
  /authentication failed|could not read (?:username|password)|terminal prompts disabled|permission denied \(|permission denied, please try again|host key verification failed/i;

const keyOf = (url: string) => normalizeGitRemoteUrl(withoutRemoteUrlCredentials(url));

const hostOf = (url: string) => cloneUrlRepositoryPath(url)?.split("/")[0] ?? "that server";

const realFolder = (folder: string): string => {
  try {
    return NodeFS.realpathSync.native(folder);
  } catch {
    const parent = NodePath.dirname(folder);
    return parent === folder
      ? folder
      : NodePath.join(realFolder(parent), NodePath.basename(folder));
  }
};

/**
 * The destination with its parent's real path, as the folder a thread names it by, whether or
 * not the parent exists yet.
 */
const real = (destination: string) =>
  NodePath.join(realFolder(NodePath.dirname(destination)), NodePath.basename(destination));

const isDirectory = (folder: string) => {
  try {
    return NodeFS.statSync(folder).isDirectory();
  } catch {
    return false;
  }
};

/** What is left to say when `folder` could not be removed. */
const removeFolder = (folder: string) =>
  Effect.try(() => NodeFS.rmSync(folder, { recursive: true, force: true })).pipe(
    Effect.match({
      onSuccess: () => "",
      onFailure: () => ` This machine could not remove ${folder}; remove it by hand.`,
    }),
  );

interface Running {
  readonly key: string;
  readonly done: Deferred.Deferred<Clone>;
  fiber: Fiber.Fiber<void> | undefined;
  clone: Clone;
}

export class RepositoryClones extends Context.Service<
  RepositoryClones,
  {
    /**
     * Starts cloning `url` into `folder`, or into `<base>/<name>` without one, or joins the clone
     * of the same URL running there. A checkout of that repository already there is done at once.
     */
    readonly clone: (input: {
      readonly url: string;
      readonly folder?: string | undefined;
      readonly base: string;
    }) => Effect.Effect<Clone, CloneRefused>;
    /** The clone into `path` once it is done or failed, or as it is after `timeout`. */
    readonly wait: (path: string, timeout: Duration.Input) => Effect.Effect<Clone | null>;
    /** Stops the clone running into `folder` and removes what it wrote; false when none runs or Git already finished. */
    readonly cancel: (folder: string) => Effect.Effect<boolean>;
  }
>()("unblock/orchestration/host/RepositoryClones") {}

export const make = Effect.fnUntraced(function* (options: {
  /** Makes a finished checkout known, as a thread's folder is. */
  readonly known: (folder: string) => Effect.Effect<unknown, unknown>;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const identities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const home = yield* HostProcess.HomeDirectory;
  const hostEnv = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  const scope = yield* Effect.scope;
  const lock = yield* Semaphore.make(1);
  const running = new Map<string, Running>();

  const env = { ...hostEnv, ...unsetInheritedRepositoryEnv(hostEnv, platform), ...CLONE_ENV };

  const absolute = (folder: string, what: string) => {
    const expanded = expandHomePath(folder.trim(), home);
    return NodePath.isAbsolute(expanded)
      ? Effect.succeed(NodePath.resolve(expanded))
      : refuse(`${what} must be an absolute path or start with ~, not ${folder}.`);
  };

  const destinationOf = (url: string, folder: string | undefined, base: string) =>
    Effect.gen(function* () {
      if (folder !== undefined) return real(yield* absolute(folder, "The folder"));
      const name = folderName(url);
      if (name === "") {
        return yield* refuse(
          `${withoutRemoteUrlCredentials(url)} doesn't end in a repository name. Pass folder.`,
        );
      }
      const parent = yield* absolute(base === "" ? "~" : base, "threads.cloneFolder");
      return real(NodePath.join(parent, name));
    });

  /** The repository's key when `path` is the root of a checkout of `url`'s repository. */
  const sameRepository = (path: string, url: string) =>
    Effect.gen(function* () {
      const identity = yield* identities
        .resolve(path, { refresh: true })
        .pipe(Effect.orElseSucceed(() => null));
      if (identity === null || identity.rootPath === undefined) return null;
      const root = yield* Effect.sync(() => NodeFS.realpathSync.native(identity.rootPath!)).pipe(
        Effect.orElseSucceed(() => identity.rootPath),
      );
      if (root !== NodeFS.realpathSync.native(path)) return null;
      const shown = withoutRemoteUrlCredentials(url);
      return identity.canonicalKey === sourceControlDefinitions.repositoryKeyFromRemote(shown) ||
        normalizeGitRemoteUrl(identity.locator.remoteUrl) === keyOf(url)
        ? identity.canonicalKey
        : null;
    });

  const runGit = (entry: Running, url: string, temporary: string) =>
    Effect.gen(function* () {
      const tail: Array<string> = [];
      let noAccess = false;
      let pending = "";
      const onLine = (line: string) => {
        const progress = parseGitCloneProgressLine(line);
        if (progress !== null) {
          entry.clone = {
            ...entry.clone,
            progress: {
              stage: progress.stage,
              ...(progress.percent === null ? {} : { percent: progress.percent }),
            },
          };
          return;
        }
        const trimmed = line.trim();
        if (trimmed === "" || trimmed.startsWith("Cloning into")) return;
        if (NO_ACCESS.test(trimmed)) noAccess = true;
        tail.push(redacted(trimmed));
        if (tail.length > TAIL_LINES) tail.shift();
      };
      const lines = (text: string, flush: boolean) => {
        pending += text;
        const parts = pending.split(/\r\n|\r|\n/);
        pending = flush ? "" : (parts.pop() ?? "");
        if (pending.length > PENDING_LINE_MAX) pending = "";
        for (const part of parts) onLine(part);
      };
      const decoder = new TextDecoder();
      const exitCode = yield* Effect.scoped(
        Effect.gen(function* () {
          const child = yield* spawner.spawn(
            ChildProcess.make(
              "git",
              ["clone", "--progress", "--", url, NodePath.basename(temporary)],
              {
                cwd: NodePath.dirname(temporary),
                env,
                stdin: "ignore",
                forceKillAfter: "1 second",
              },
            ),
          );
          const [, , code] = yield* Effect.all(
            [
              Stream.runDrain(child.stdout),
              Stream.runForEach(child.stderr, (chunk) =>
                Effect.sync(() => lines(decoder.decode(chunk, { stream: true }), false)),
              ),
              child.exitCode,
            ],
            { concurrency: "unbounded" },
          );
          return code;
        }),
      ).pipe(Effect.orElseSucceed(() => null));
      lines(decoder.decode(), true);
      if (exitCode === 0) return null;
      const said = tail.length === 0 ? "" : ` Git said: ${tail.join(" ")}`;
      return `Git could not clone ${entry.clone.url} into ${entry.clone.path}.${said}${
        noAccess
          ? ` This machine needs Git access to ${hostOf(url)}, an SSH key or a credential helper. Set it up, then run threads.clone again.`
          : ""
      }`;
    });

  const run = (entry: Running, url: string, temporary: string) =>
    Effect.gen(function* () {
      const failed = yield* runGit(entry, url, temporary);
      if (failed !== null) return yield* Effect.fail(failed);
      yield* place(entry, temporary).pipe(Effect.uninterruptible);
    }).pipe(
      Effect.onExit((exit) =>
        Effect.gen(function* () {
          if (entry.clone.state === "cloning") {
            const left = yield* removeFolder(temporary);
            const error =
              exit._tag === "Failure"
                ? exit.cause.reasons.find((reason) => reason._tag === "Fail")?.error
                : undefined;
            entry.clone = {
              path: entry.clone.path,
              url: entry.clone.url,
              state: "failed",
              error: `${error ?? "The clone was cancelled."}${left}`,
            };
          }
          yield* Deferred.succeed(entry.done, entry.clone);
        }),
      ),
      Effect.ignore,
    );

  /** Puts the checkout Git finished at its destination; from then on the clone is done. */
  const place = (entry: Running, temporary: string) =>
    Effect.gen(function* () {
      const { path, url } = entry.clone;
      yield* Effect.try({
        try: () => NodeFS.renameSync(temporary, path),
        catch: () => `Git cloned it, but it could not be put at ${path}.`,
      });
      const identity = yield* identities
        .resolve(path, { refresh: true })
        .pipe(Effect.orElseSucceed(() => null));
      const recorded = yield* options.known(path).pipe(
        Effect.match({
          onSuccess: () => ({}),
          onFailure: () => ({
            error: `This machine could not record ${path}. Call threads.clone again to record it.`,
          }),
        }),
      );
      entry.clone = {
        path,
        url,
        state: "done",
        ...(identity === null ? {} : { repository: identity.canonicalKey }),
        ...recorded,
      };
    });

  const clone: RepositoryClones["Service"]["clone"] = (input) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const url = yield* checkUrl(input.url);
        const path = yield* destinationOf(url, input.folder, input.base);
        const shown = withoutRemoteUrlCredentials(url);
        const current = running.get(path);
        if (current?.clone.state === "cloning") {
          if (current.key === keyOf(url)) return current.clone;
          return yield* refuse(
            `${current.clone.url} is being cloned into ${path}. Wait for it, or stop it with threads.cloneCancel.`,
          );
        }
        if (NodeFS.existsSync(path)) {
          if (!isDirectory(path)) return yield* refuse(`${path} is a file. Pass another folder.`);
          if (NodeFS.readdirSync(path).length > 0) {
            const repository = yield* sameRepository(path, url);
            if (repository === null) {
              return yield* refuse(`${path} already has files in it. Pass another folder.`);
            }
            yield* options
              .known(path)
              .pipe(
                Effect.mapError(
                  () => new CloneRefused({ reason: `This machine could not record ${path}.` }),
                ),
              );
            return { path, url: shown, repository, state: "done" as const };
          }
        }
        const parent = NodePath.dirname(path);
        const name = NodePath.basename(path);
        yield* Effect.try({
          try: () => {
            NodeFS.mkdirSync(parent, { recursive: true });
            for (const entry of NodeFS.readdirSync(parent)) {
              if (entry.startsWith(`.${name}${TEMPORARY_MARK}`)) {
                NodeFS.rmSync(NodePath.join(parent, entry), { recursive: true, force: true });
              }
            }
          },
          catch: () => new CloneRefused({ reason: `This machine can't write in ${parent}.` }),
        });
        const temporary = NodePath.join(
          parent,
          `.${name}${TEMPORARY_MARK}${NodeCrypto.randomBytes(4).toString("hex")}`,
        );
        const entry: Running = {
          key: keyOf(url),
          done: yield* Deferred.make<Clone>(),
          fiber: undefined,
          clone: { path, url: shown, state: "cloning" },
        };
        running.set(path, entry);
        entry.fiber = yield* run(entry, url, temporary).pipe(Effect.forkIn(scope));
        return entry.clone;
      }),
    );

  const wait: RepositoryClones["Service"]["wait"] = (path, timeout) =>
    Effect.gen(function* () {
      const entry = running.get(path);
      if (entry === undefined) return null;
      yield* Deferred.await(entry.done).pipe(Effect.timeoutOption(timeout));
      return entry.clone;
    });

  const cancel: RepositoryClones["Service"]["cancel"] = (folder) =>
    Effect.gen(function* () {
      const expanded = expandHomePath(folder.trim(), home);
      const entry = running.get(real(NodePath.resolve(expanded))) ?? running.get(expanded);
      if (entry?.clone.state !== "cloning" || entry.fiber === undefined) return false;
      yield* Fiber.interrupt(entry.fiber);
      const settled = yield* Deferred.await(entry.done);
      return settled.state === "failed";
    });

  return RepositoryClones.of({ clone, wait, cancel });
});

export const layer = Layer.effect(
  RepositoryClones,
  Effect.gen(function* () {
    const workspaces = yield* ThreadWorkspaces.ThreadWorkspaces;
    return yield* make({
      known: workspaces.ensureProject,
    });
  }),
);
