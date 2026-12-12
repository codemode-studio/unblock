import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs/promises";
import * as NodePath from "node:path";

import type { Caller } from "@unblock/contracts/caller";
import { PullRequestListState, TrimmedNonEmptyString } from "@unblock/orchestration-contracts";
import { sourceControlDefinitions } from "@unblock/orchestration/sourceControl/sourceControlDefinitions";
import type { ProviderCheckReference } from "@unblock/source-control-core/server/PullRequestProvider";
import * as SourceControlHost from "@unblock/source-control-core/server/SourceControlHost";
import type { SourceControlProviderContext } from "@unblock/source-control-core/server/SourceControlProvider";
import * as Checkouts from "@unblock/extension-git/Checkouts";
import { parseGitRemoteHost } from "@unblock/source-control-core/shared/definition";
import { Command, DataDirectory, Extension, ExtensionPoint, Setting, Stream } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as EffectStream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as Accounts from "./accounts.ts";
import * as Provider from "./Provider.ts";
import * as Schedule from "./schedule.ts";
import { Detail, detailOf, Entry, entryOf } from "./schemas.ts";

const Folder = TrimmedNonEmptyString.annotate({
  description: "An absolute path: a project folder, a thread's worktree, or a folder inside one.",
});
const Number = Schema.Int.check(Schema.isGreaterThan(0));
const Branch = TrimmedNonEmptyString;
const human = ["palette", "cli"] as const;
const agents = ["palette", "cli", "agent"] as const;

const Summary = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  url: Schema.String,
  state: Schema.Literals(["open", "closed", "merged"]),
  isDraft: Schema.Boolean,
  headBranch: Schema.String,
  baseBranch: Schema.String,
});
type Summary = typeof Summary.Type;

const Hosts = Command.make("source-control.hosts", {
  title: "List code hosts",
  description: "The code hosts Unblock can reach, each with the hosts it serves.",
  access: "read",
  expose: human,
  input: Schema.Struct({}),
  output: Schema.Array(Provider.Descriptor),
});

const AccountsOf = Command.make("source-control.accounts", {
  title: "List accounts",
  description:
    "The accounts on a host: those its command is signed in to and a saved token's, and which one Unblock acts as, for folder's repository when given.",
  access: "read",
  expose: human,
  input: Schema.Struct({
    host: Schema.optional(TrimmedNonEmptyString),
    folder: Schema.optional(Folder),
  }),
  output: Schema.Struct({
    host: Schema.String,
    repository: Schema.optional(Schema.String),
    accounts: Schema.Array(
      Schema.Struct({
        login: Schema.String,
        source: Schema.Literals(["command", "saved"]),
        active: Schema.Boolean,
      }),
    ),
    unavailable: Schema.optional(Schema.String),
    chosen: Schema.NullOr(
      Schema.Struct({
        login: Schema.String,
        source: Schema.Literals(["command", "saved"]),
        by: Accounts.Chooser,
      }),
    ),
  }),
});

const ChooseAccount = Command.make("source-control.chooseAccount", {
  title: "Choose an account",
  description:
    "Sets the login Unblock acts as on host, or only for folder's repository when given. A null login clears the choice.",
  access: "admin",
  expose: human,
  input: Schema.Struct({
    host: TrimmedNonEmptyString,
    login: Schema.NullOr(TrimmedNonEmptyString),
    folder: Schema.optional(Folder),
  }),
  output: Schema.Struct({ repository: Schema.optional(Schema.String) }),
});

const List = Command.make("source-control.list", {
  title: "List pull requests",
  description: "The pull requests of folder's repository, recently updated first.",
  access: "read",
  expose: human,
  input: Schema.Struct({
    folder: Folder,
    state: Schema.optional(PullRequestListState),
    limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
  }),
  output: Schema.Struct({ pullRequests: Schema.Array(Entry), truncated: Schema.Boolean }),
});

const Read = Command.make("source-control.read", {
  title: "Read a pull request",
  description:
    "A pull request's state, checks, reviews and review threads. Default: the checked-out branch's.",
  access: "read",
  expose: agents,
  input: Schema.Struct({ folder: Folder, number: Schema.optional(Number) }),
  output: Detail,
});

const Find = Command.make("source-control.find", {
  title: "Find a branch's pull request",
  description: "The pull request of a branch, open first. Default: the checked-out branch.",
  access: "read",
  expose: agents,
  input: Schema.Struct({ folder: Folder, branch: Schema.optional(Branch) }),
  output: Schema.Struct({ pullRequest: Schema.NullOr(Summary) }),
});

const Create = Command.make("source-control.create", {
  title: "Open a pull request",
  description:
    "Opens a pull request from a pushed branch, default the checked-out one, into base, default the repository's default branch. Returns the open one when the branch already has it.",
  access: "destructive",
  expose: agents,
  input: Schema.Struct({
    folder: Folder,
    title: TrimmedNonEmptyString,
    body: Schema.optional(Schema.String),
    base: Schema.optional(Branch),
    head: Schema.optional(Branch),
    draft: Schema.optional(Schema.Boolean),
  }),
  output: Schema.Struct({ created: Schema.Boolean, pullRequest: Summary }),
});

const CheckLogs = Command.make("source-control.checkLogs", {
  title: "Read check logs",
  description: "The tail of a pull request's failing checks' logs, or one named check's.",
  access: "read",
  expose: agents,
  input: Schema.Struct({
    folder: Folder,
    number: Schema.optional(Number),
    check: Schema.optional(TrimmedNonEmptyString),
    lines: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2_000 }))),
  }),
  output: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      url: Schema.NullOr(Schema.String),
      log: Schema.NullOr(Schema.String),
      truncated: Schema.Boolean,
      detail: Schema.NullOr(Schema.String),
    }),
  ),
});

const Refresh = Command.make("source-control.refresh", {
  title: "Read a pull request again",
  description:
    "Reads a followed pull request now, so its source-control.pullRequest streams get any change.",
  access: "read",
  expose: human,
  input: Schema.Struct({ folder: Folder, number: Number }),
  output: Schema.Struct({}),
});

const Followed = Schema.Union([
  Schema.TaggedStruct("pullRequest", { pullRequest: Detail }),
  Schema.TaggedStruct("unavailable", { reason: Schema.String }),
]);
type Followed = typeof Followed.Type;

const PullRequest = Stream.make("source-control.pullRequest", {
  title: "A pull request as it changes",
  description:
    "A pull request with its checks, reviews and review threads: a snapshot, then each change, read while someone follows it (each minute while it is active, every five when quiet, every fifteen once closed, never once merged). An unavailable item says why a read failed.",
  input: Schema.Struct({ folder: Folder, number: Number }),
  item: Followed,
  access: "read",
});

const explain = (error: { readonly message: string; readonly detail?: unknown }) =>
  new Command.Failure({
    reason: typeof error.detail === "string" ? error.detail : error.message,
  });

const failure = (error: { readonly message: string }) =>
  new Command.Failure({ reason: error.message });

const ownsWork = (caller: Caller) => {
  const who = caller.who ?? "person";
  return who === "agent" || who === "bot" || who === "automation";
};

type Provided = ExtensionPoint.Contribution<Provider.Descriptor, Provider.Implementation>;

const turnedOff = (provider: Provided) =>
  new Command.Failure({
    reason: `The ${provider.extensionId} extension that reaches ${provider.descriptor.hosts.join(", ")} was turned off or reloaded. Try again once it is on.`,
  });

/**
 * The providers that serve their hosts. A host two extensions claim is served
 * by neither, whichever loaded first, so the account chosen for it never goes
 * to an extension the user did not mean to give it to.
 */
const serving = (providers: ReadonlyArray<Provided>) => {
  const claims = new Map<string, Array<Provided>>();
  for (const provider of providers) {
    for (const host of provider.descriptor.hosts) {
      claims.set(host, [...(claims.get(host) ?? []), provider]);
    }
  }
  const contested = [...claims].filter(([, claimants]) => claimants.length > 1);
  return {
    accepted: providers.filter((provider) =>
      contested.every(([, claimants]) => !claimants.includes(provider)),
    ),
    contested: contested.map(([host, claimants]) => ({
      host,
      extensions: claimants.map((each) => each.extensionId),
    })),
  };
};

interface Following {
  readonly implementation: Provider.Implementation;
  readonly latest: SubscriptionRef.SubscriptionRef<Option.Option<Followed>>;
  readonly wake: Queue.Queue<void>;
  readonly stopped: string;
  users: number;
  readonly scope: Scope.Closeable;
}

export default Extension.make({
  activate: Effect.gen(function* () {
    yield* Setting.declare(Accounts.HostAccounts);
    yield* Setting.declare(Accounts.ProjectAccounts);
    yield* Setting.declare(Accounts.SavedToken);
    const settings = yield* Setting.Settings;
    const scope = yield* Effect.scope;
    const { path: dataFolder } = yield* DataDirectory;
    const services = yield* Effect.cached(
      Effect.promise(() => import("./runtime.ts")).pipe(
        Effect.flatMap((runtime) => runtime.make(dataFolder)),
        Effect.provideService(Scope.Scope, scope),
        Effect.mapError(
          (error) =>
            new Command.Failure({
              reason: `Unblock could not start reading repositories: ${error.message}`,
            }),
        ),
      ),
    );

    const withSettings = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.provideService(effect, Setting.Settings, settings);

    interface Open {
      readonly implementation: Provider.Implementation;
      readonly source: Provider.Account["source"];
      readonly scope: Scope.Closeable;
      readonly connection: Effect.Effect<Provider.Connection>;
    }
    const opened = new Map<string, Open>();
    const opening = yield* Semaphore.make(1);
    const close = (keep: (each: Open) => boolean) =>
      Effect.forEach(
        [...opened].filter(([, each]) => !keep(each)),
        ([key, each]) =>
          Effect.suspend(() => {
            if (opened.get(key) === each) opened.delete(key);
            return Scope.close(each.scope, Exit.void);
          }),
        { discard: true },
      );
    const connectionFor = Effect.fnUntraced(function* (
      provider: Provided,
      account: Provider.Account,
    ) {
      const { host } = yield* services;
      const key = `${provider.extensionId}\u0000${account.host}\u0000${account.login}\u0000${account.source}`;
      const entry = yield* Semaphore.withPermits(
        opening,
        1,
      )(
        Effect.gen(function* () {
          const { accepted: providers } = serving(
            yield* ExtensionPoint.contributions(Provider.point),
          );
          if (!providers.some((each) => each.implementation === provider.implementation)) {
            return yield* turnedOff(provider);
          }
          const existing = opened.get(key);
          if (existing?.implementation === provider.implementation) return existing;
          if (existing !== undefined) yield* close((each) => each !== existing);
          const own = yield* Scope.fork(scope);
          const made: Open = {
            implementation: provider.implementation,
            source: account.source,
            scope: own,
            connection: yield* Effect.cached(
              provider.implementation
                .connect(account)
                .pipe(
                  Effect.provideService(Scope.Scope, own),
                  Effect.provideService(SourceControlHost.SourceControlHost, host),
                ),
            ),
          };
          opened.set(key, made);
          return made;
        }),
      );
      return yield* entry.connection;
    });

    const following = new Map<string, Following>();
    const stopFollowing = (gone: (implementation: Provider.Implementation) => boolean) =>
      Effect.forEach(
        [...following].filter(([, entry]) => gone(entry.implementation)),
        ([key, entry]) =>
          Effect.gen(function* () {
            following.delete(key);
            yield* Scope.close(entry.scope, Exit.void);
            yield* SubscriptionRef.set(
              entry.latest,
              Option.some<Followed>({ _tag: "unavailable", reason: entry.stopped }),
            );
          }),
        { discard: true },
      );

    yield* ExtensionPoint.watch(Provider.point).pipe(
      EffectStream.runForEach((all) => {
        const { accepted: providers, contested } = serving(all);
        const gone = (implementation: Provider.Implementation) =>
          !providers.some((each) => each.implementation === implementation);
        return Effect.forEach(
          contested,
          ({ host, extensions }) =>
            Effect.logWarning(
              `source-control reaches ${host} through none of the extensions ${extensions.join(", ")}, as each of them claims it. Turn all but one of them off.`,
            ),
          { discard: true },
        ).pipe(
          Effect.andThen(
            Semaphore.withPermits(opening, 1)(close((each) => !gone(each.implementation))),
          ),
          Effect.andThen(stopFollowing(gone)),
        );
      }),
      Effect.forkIn(scope),
    );

    yield* EffectStream.unwrap(Setting.changes()).pipe(
      EffectStream.filter(
        ({ item }) => item._tag === "Changed" && item.setting.id === Accounts.SavedToken.id,
      ),
      EffectStream.runForEach(() => close((each) => each.source !== "saved")),
      withSettings,
      Effect.forkIn(scope),
    );

    const providerFor = Effect.fnUntraced(function* (kind: string | undefined, host: string) {
      const { accepted: providers, contested } = serving(
        yield* ExtensionPoint.contributions(Provider.point),
      );
      const claimed = contested.find((each) => each.host === host);
      if (claimed !== undefined) {
        return yield* new Command.Failure({
          reason: `The extensions ${claimed.extensions.join(", ")} each claim ${host}, so Unblock reaches it through none of them. Turn all but one of them off.`,
        });
      }
      const found = providers.find(
        (provider) =>
          (kind === undefined || provider.descriptor.kind === kind) &&
          provider.descriptor.hosts.includes(host),
      );
      if (found === undefined) {
        return yield* new Command.Failure({
          reason: `${host} is not a code host Unblock can reach. Turn on the extension for it, such as github.`,
        });
      }
      return found;
    });

    const checkouts = Effect.gen(function* () {
      const [first] = yield* ExtensionPoint.contributions(Checkouts.point);
      if (first === undefined) {
        return yield* new Command.Failure({
          reason:
            "The git extension is off, so Unblock cannot read repositories. Turn it on with extensions.enable.",
        });
      }
      return first.implementation;
    });

    const identityOf = Effect.fnUntraced(function* (folder: string, caller: Caller) {
      const { root } = yield* (yield* checkouts).repository(folder, caller);
      const identity = yield* (yield* services).identity(root);
      const resolved =
        identity === null ? null : parseGitRemoteHost(`https://${identity.canonicalKey}`);
      if (identity === null || resolved === null) {
        return yield* new Command.Failure({
          reason: `The repository at ${root} has no remote on a code host. Add one with git remote add origin <url>.`,
        });
      }
      return {
        root,
        identity,
        host: resolved.hostname.toLowerCase(),
        info: sourceControlDefinitions.recognizeRemote(resolved.remoteUrl),
      };
    });

    const repositoryAt = Effect.fnUntraced(function* (folder: string, caller: Caller) {
      const { root, identity, host, info } = yield* identityOf(folder, caller);
      const provider = yield* providerFor(info?.kind, host);
      const account = yield* withSettings(Accounts.choose(provider, host, identity.canonicalKey));
      const connection = yield* connectionFor(provider, account);
      const context: SourceControlProviderContext | undefined =
        info === null
          ? undefined
          : {
              provider: info,
              remoteName: identity.locator.remoteName,
              remoteUrl: identity.locator.remoteUrl,
            };
      return {
        root,
        host,
        provider,
        key: identity.canonicalKey,
        repository:
          identity.displayName ??
          [identity.owner, identity.name].filter((part) => part !== undefined).join("/"),
        account,
        connection,
        ...(context === undefined ? {} : { context }),
      };
    });
    type Repository = Effect.Success<ReturnType<typeof repositoryAt>>;

    const ref = (repository: Repository) => ({
      cwd: repository.root,
      repository: repository.repository,
      host: repository.host,
    });

    const currentBranch = Effect.fnUntraced(function* (root: string) {
      const { host } = yield* services;
      const output = yield* host.git
        .execute({
          operation: "source-control.branch",
          cwd: root,
          args: ["symbolic-ref", "--quiet", "--short", "HEAD"],
        })
        .pipe(
          Effect.mapError(
            () =>
              new Command.Failure({
                reason: `${root} has no branch checked out. Name one with branch.`,
              }),
          ),
        );
      return output.stdout.trim();
    });

    const findFor = Effect.fnUntraced(function* (repository: Repository, branch: string) {
      const list = (state: "open" | "all", limit: number) =>
        repository.connection.sourceControl
          .listChangeRequests({
            cwd: repository.root,
            ...(repository.context === undefined ? {} : { context: repository.context }),
            headSelector: branch,
            state,
            limit,
          })
          .pipe(Effect.mapError(explain));
      const open = yield* list("open", 1);
      const found = open[0] ?? (yield* list("all", 20)).toSorted((a, b) => b.number - a.number)[0];
      if (found === undefined) return null;
      return {
        number: found.number,
        title: found.title,
        url: found.url,
        state: found.state,
        isDraft: found.isDraft ?? false,
        headBranch: found.headRefName,
        baseBranch: found.baseRefName,
      } satisfies Summary;
    });

    const numberFor = Effect.fnUntraced(function* (
      repository: Repository,
      number: number | undefined,
    ) {
      if (number !== undefined) return number;
      const branch = yield* currentBranch(repository.root);
      const found = yield* findFor(repository, branch);
      if (found === null) {
        return yield* new Command.Failure({
          reason: `Branch ${branch} has no pull request. Open one with source-control.create, or name one with number.`,
        });
      }
      return found.number;
    });

    const readDetail = (repository: Repository, number: number) =>
      Effect.all(
        [
          repository.connection.pullRequests.getChangeRequest({ ...ref(repository), number }),
          repository.connection.pullRequests.getChangeRequestActivity({
            ...ref(repository),
            number,
          }),
        ],
        { concurrency: 2 },
      ).pipe(
        Effect.map(([detail, activity]) => detailOf(detail, activity)),
        Effect.mapError(explain),
      );

    yield* Command.handle(Hosts, () =>
      ExtensionPoint.contributions(Provider.point).pipe(
        Effect.map((all) => serving(all).accepted.map((each) => each.descriptor)),
      ),
    );

    yield* Command.handle(AccountsOf, ({ host: named, folder }, caller) =>
      Effect.gen(function* () {
        const found = folder === undefined ? undefined : yield* identityOf(folder, caller);
        const host = found?.host ?? named ?? "github.com";
        const provider = yield* providerFor(found?.info?.kind, host);
        const signedIn = yield* provider.implementation.signedIn(host).pipe(Effect.result);
        const saved = yield* withSettings(Setting.get(Accounts.SavedToken)).pipe(
          Effect.orElseSucceed(() => Accounts.SavedToken.default),
        );
        const chosen = yield* withSettings(
          Accounts.choose(provider, host, found?.identity.canonicalKey),
        ).pipe(Effect.option);
        return {
          host,
          ...(found === undefined ? {} : { repository: found.identity.canonicalKey }),
          accounts: [
            ...(Result.isSuccess(signedIn) ? signedIn.success : []).map((account) => ({
              login: account.login,
              source: "command" as const,
              active: account.active,
            })),
            ...(saved.host === host && saved.login !== "" && saved.token !== undefined
              ? [{ login: saved.login, source: "saved" as const, active: false }]
              : []),
          ],
          ...(Result.isFailure(signedIn) ? { unavailable: signedIn.failure.reason } : {}),
          chosen: Option.match(chosen, {
            onNone: () => null,
            onSome: ({ login, source, by }) => ({ login, source, by }),
          }),
        };
      }),
    );

    yield* Command.handle(ChooseAccount, ({ host, login, folder }, caller) =>
      Effect.gen(function* () {
        if (folder === undefined) {
          const current = yield* withSettings(Setting.get(Accounts.HostAccounts)).pipe(
            Effect.mapError(failure),
          );
          const { [host]: _previous, ...others } = current;
          yield* withSettings(
            Setting.set(
              Accounts.HostAccounts.id,
              login === null ? others : { ...others, [host]: login },
              "user",
            ),
          ).pipe(Effect.mapError(failure));
          return {};
        }
        const { identity } = yield* identityOf(folder, caller);
        const current = yield* withSettings(Setting.get(Accounts.ProjectAccounts)).pipe(
          Effect.mapError(failure),
        );
        const { [identity.canonicalKey]: _previous, ...others } = current;
        yield* withSettings(
          Setting.set(
            Accounts.ProjectAccounts.id,
            login === null ? others : { ...others, [identity.canonicalKey]: login },
            "user",
          ),
        ).pipe(Effect.mapError(failure));
        return { repository: identity.canonicalKey };
      }),
    );

    yield* Command.handle(List, ({ folder, state, limit }, caller) =>
      Effect.gen(function* () {
        const repository = yield* repositoryAt(folder, caller);
        const pullRequests = repository.connection.pullRequests;
        const viewer = yield* pullRequests
          .getViewer({ cwd: repository.root, host: repository.host })
          .pipe(Effect.mapError(explain));
        const page = yield* pullRequests
          .listChangeRequests({
            ...ref(repository),
            state: state ?? "open",
            involvement: "all",
            viewer,
            limit: limit ?? 30,
          })
          .pipe(Effect.mapError(explain));
        return {
          pullRequests: page.items.map(entryOf),
          truncated: page.truncated || page.continues,
        };
      }),
    );

    yield* Command.handle(Read, ({ folder, number }, caller) =>
      Effect.gen(function* () {
        const repository = yield* repositoryAt(folder, caller);
        return yield* readDetail(repository, yield* numberFor(repository, number));
      }),
    );

    yield* Command.handle(Find, ({ folder, branch }, caller) =>
      Effect.gen(function* () {
        const repository = yield* repositoryAt(folder, caller);
        const name = branch ?? (yield* currentBranch(repository.root));
        return { pullRequest: yield* findFor(repository, name) };
      }),
    );

    yield* Command.handle(Create, ({ folder, title, body, base, head, draft }, caller) =>
      Effect.gen(function* () {
        const repository = yield* repositoryAt(folder, caller);
        const current = yield* currentBranch(repository.root).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        const branch = head ?? current;
        if (branch === undefined) {
          return yield* new Command.Failure({
            reason: `${folder} has no branch checked out. Name the branch to open it from with head.`,
          });
        }
        if (ownsWork(caller)) {
          const running = yield* (yield* checkouts).running(repository.root);
          if (
            caller.thread === undefined ||
            !running.includes(caller.thread) ||
            branch !== current
          ) {
            return yield* new Command.Failure({
              reason:
                "An agent may open a pull request only from its own thread's branch, checked out in the folder its thread works in. Ask a person to open this one.",
            });
          }
        }
        const existing = yield* findFor(repository, branch);
        if (existing !== null && existing.state === "open") {
          return { created: false, pullRequest: existing };
        }
        const baseBranch =
          base ??
          (yield* repository.connection.sourceControl
            .getDefaultBranch({
              cwd: repository.root,
              ...(repository.context === undefined ? {} : { context: repository.context }),
            })
            .pipe(Effect.mapError(explain)));
        if (baseBranch === null) {
          return yield* new Command.Failure({
            reason: `${repository.repository} has no default branch. Name the branch to merge into with base.`,
          });
        }
        const bodyFile = NodePath.join(dataFolder, `body-${NodeCrypto.randomUUID()}.md`);
        yield* Effect.acquireUseRelease(
          Effect.tryPromise({
            try: () => NodeFS.writeFile(bodyFile, body ?? "", { mode: 0o600 }),
            catch: () =>
              new Command.Failure({ reason: "Unblock could not write the description down." }),
          }),
          () =>
            repository.connection.sourceControl
              .createChangeRequest({
                cwd: repository.root,
                ...(repository.context === undefined ? {} : { context: repository.context }),
                baseRefName: baseBranch,
                headSelector: branch,
                title,
                bodyFile,
                ...(draft === undefined ? {} : { draft }),
              })
              .pipe(Effect.mapError(explain)),
          () => Effect.promise(() => NodeFS.rm(bodyFile, { force: true })),
        );
        const created = yield* findFor(repository, branch);
        if (created === null) {
          return yield* new Command.Failure({
            reason: `GitHub accepted the pull request from ${branch}, but does not list it yet. Find it with source-control.find in a moment.`,
          });
        }
        return { created: true, pullRequest: created };
      }),
    );

    yield* Command.handle(CheckLogs, ({ folder, number, check, lines }, caller) =>
      Effect.gen(function* () {
        const repository = yield* repositoryAt(folder, caller);
        const pullRequests = repository.connection.pullRequests;
        const getCheckLogs = pullRequests.getCheckLogs;
        if (getCheckLogs === undefined) {
          return yield* new Command.Failure({
            reason: `${repository.host} does not give check logs.`,
          });
        }
        const detail = yield* pullRequests
          .getChangeRequest({ ...ref(repository), number: yield* numberFor(repository, number) })
          .pipe(Effect.mapError(explain));
        const wanted: ReadonlyArray<ProviderCheckReference> = detail.checks.filter((each) =>
          check === undefined
            ? each.status === "failure" || each.status === "cancelled"
            : each.name === check,
        );
        if (wanted.length === 0) {
          return yield* new Command.Failure({
            reason:
              check === undefined
                ? "No check has failed on this pull request."
                : `This pull request has no check named ${check}.`,
          });
        }
        return yield* getCheckLogs({
          ...ref(repository),
          checks: wanted.map(({ name, url, nativeId }) =>
            nativeId === undefined ? { name, url } : { name, url, nativeId },
          ),
          tailLines: lines ?? 200,
        }).pipe(Effect.mapError(explain));
      }),
    );

    const followKey = (repository: Repository, number: number) =>
      `${repository.host}/${repository.repository}#${number}\u0000${repository.account.login}`;

    const follow = (repository: Repository, number: number) =>
      Effect.acquireRelease(
        Effect.gen(function* () {
          const key = followKey(repository, number);
          const existing = following.get(key);
          if (existing !== undefined) {
            existing.users++;
            return existing;
          }
          const own = yield* Scope.fork(scope);
          const latest = yield* SubscriptionRef.make(Option.none<Followed>());
          const wake = yield* Queue.sliding<void>(1);
          const entry: Following = {
            implementation: repository.provider.implementation,
            stopped: `The ${repository.provider.extensionId} extension that reaches ${repository.host} was turned off or reloaded, so Unblock stopped following this pull request. Subscribe again once it is on.`,
            latest,
            wake,
            users: 1,
            scope: own,
          };
          following.set(key, entry);
          const publish = (item: Followed) =>
            SubscriptionRef.update(latest, (previous) =>
              Option.isSome(previous) && JSON.stringify(previous.value) === JSON.stringify(item)
                ? previous
                : Option.some(item),
            );
          let failedWait: number | undefined;
          const once = connectionFor(repository.provider, repository.account).pipe(
            Effect.flatMap((connection) => readDetail({ ...repository, connection }, number)),
            Effect.matchEffect({
              onFailure: (error) =>
                Effect.as(publish({ _tag: "unavailable", reason: error.reason }), () => {
                  failedWait = Schedule.backoff(failedWait);
                  return failedWait;
                }),
              onSuccess: (pullRequest) =>
                Effect.as(publish({ _tag: "pullRequest", pullRequest }), () => {
                  failedWait = undefined;
                  return Schedule.nextRead(pullRequest, Date.now());
                }),
            }),
          );
          yield* Effect.forkIn(
            Effect.forever(
              Effect.gen(function* () {
                const wait = (yield* once)();
                const woken = Queue.take(wake);
                yield* wait === null ? woken : Effect.raceFirst(woken, Effect.sleep(wait));
              }),
            ),
            own,
          );
          return entry;
        }),
        (entry) =>
          Effect.suspend(() => {
            entry.users--;
            if (entry.users > 0) return Effect.void;
            for (const [key, value] of following) {
              if (value === entry) following.delete(key);
            }
            return Scope.close(entry.scope, Exit.void);
          }),
      );

    yield* Command.handle(Refresh, ({ folder, number }, caller) =>
      Effect.gen(function* () {
        const repository = yield* repositoryAt(folder, caller);
        const entry = following.get(followKey(repository, number));
        if (entry !== undefined) yield* Queue.offer(entry.wake, undefined);
        return {};
      }),
    );

    let sequence = Date.now();
    yield* Stream.handle(PullRequest, ({ folder, number }, { caller }) =>
      EffectStream.unwrap(
        Effect.gen(function* () {
          const repository = yield* repositoryAt(folder, caller);
          const entry = yield* follow(repository, number);
          return SubscriptionRef.changes(entry.latest).pipe(
            EffectStream.filter(Option.isSome),
            EffectStream.map((item) => item.value),
            EffectStream.map((item) => ({ sequence: ++sequence, item })),
          );
        }),
      ),
    );
  }),
});
