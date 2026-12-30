import { StoredTrigger } from "@unblock/extension-automations/model";
import * as Trigger from "@unblock/extension-automations/trigger";
import type * as Provider from "@unblock/extension-source-control/provider";
import { Collection, ExtensionPoint, Store } from "@unblock/sdk";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as Events from "./events.ts";

const { HOST } = Events;

const EVERY_MS = 60_000;
/** At most half of what an account's background reads share. */
const READS_PER_MINUTE = 10;
const MOST_BACKOFF_MS = 5 * 60_000;
const NO_READS_LEFT_MS = 10_000;
/** A gap between reads longer than this is time the machine was off, asleep or offline. */
const AWAY_MS = 5 * 60_000;
/** GitHub can show an event a little after newer ones. */
const LATE_MS = 10 * 60_000;
const CHECK_TIMEOUT_MS = 4_000;

const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/;

const source = { id: "github", title: "GitHub", icon: "github", settingsPage: "source-control" };

const repositoryField: Trigger.FieldDescriptor = {
  name: "repository",
  label: "Repository",
  kind: "select",
  required: true,
  emptyLabel: "Choose a repository",
  placeholder: "Search repositories",
  dynamicOptions: true,
  allowCustom: true,
  projectRepositoryOn: HOST,
};

const chosen = (name: "label" | "branch", label: string): Trigger.FieldDescriptor => ({
  name,
  label,
  kind: "select",
  required: true,
  emptyLabel: `Choose a ${name}`,
  placeholder: name === "label" ? "Search labels" : "Search branches",
  dynamicOptions: true,
  allowCustom: true,
});

const WHERE = [
  { value: "mine", label: "Your pull requests" },
  { value: "any", label: "Any pull request" },
  { value: "default-branch", label: "Default branch" },
] as const;

interface Kind {
  readonly descriptor: Trigger.Descriptor;
  readonly watched: (trigger: Trigger.Trigger) => Events.Watched;
}

const kind = (
  on: Events.Watched["on"],
  descriptor: Omit<Trigger.Descriptor, "kind" | "source" | "fields">,
  fields: ReadonlyArray<Trigger.FieldDescriptor>,
  watched: Kind["watched"],
): Kind => ({
  descriptor: {
    kind: `github.${on}`,
    source,
    ...descriptor,
    fields: [repositoryField, ...fields],
  },
  watched,
});

const KINDS: ReadonlyArray<Kind> = [
  kind(
    "pullRequestOpened",
    {
      icon: "github",
      title: "Pull request opened",
      when: "When a pull request is opened",
      description: "When someone opens a pull request in the repository, drafts included.",
    },
    [],
    () => ({ on: "pullRequestOpened" }),
  ),
  kind(
    "pullRequestLabeled",
    {
      icon: "github",
      title: "Pull request labeled",
      named: "Pull request labeled {label}",
      when: "When a pull request is labeled {label}",
      description: "When a pull request in the repository gets the label.",
    },
    [chosen("label", "Label")],
    ({ label }) => ({ on: "pullRequestLabeled", label: String(label) }),
  ),
  kind(
    "reviewRequested",
    {
      icon: "github",
      title: "Review requested",
      when: "When your review is requested",
      description: "When a pull request in the repository asks for your review or your team's.",
    },
    [],
    () => ({ on: "reviewRequested" }),
  ),
  kind(
    "checkFailed",
    {
      icon: "github",
      title: "Check failed",
      when: "When a check fails",
      description:
        "When the checks of an open pull request or the default branch turn red. It fires again only after they have passed, so a fix that fails starts nothing.",
    },
    [
      {
        name: "where",
        label: "On",
        kind: "select",
        required: true,
        options: WHERE,
        defaultValue: "mine",
      },
    ],
    ({ where }) => ({
      on: "checkFailed",
      where: WHERE.find(({ value }) => value === where)?.value ?? "mine",
    }),
  ),
  kind(
    "issueOpened",
    {
      icon: "github",
      title: "Issue opened",
      when: "When an issue is opened",
      description: "When someone opens an issue in the repository.",
    },
    [],
    () => ({ on: "issueOpened" }),
  ),
  kind(
    "issueLabeled",
    {
      icon: "github",
      title: "Issue labeled",
      named: "Issue labeled {label}",
      when: "When an issue is labeled {label}",
      description: "When an issue in the repository gets the label.",
    },
    [chosen("label", "Label")],
    ({ label }) => ({ on: "issueLabeled", label: String(label) }),
  ),
  kind(
    "pushed",
    {
      icon: "branch",
      title: "Push to a branch",
      named: "Push to {branch}",
      when: "When {branch} gets a push",
      description:
        "When the branch moves to another commit. Pushes within the same minute count as one.",
    },
    [chosen("branch", "Branch")],
    ({ branch }) => ({ on: "pushed", branch: String(branch) }),
  ),
  kind(
    "releasePublished",
    {
      icon: "github",
      title: "Release published",
      when: "When a release is published",
      description: "When a release of the repository is published, prereleases included.",
    },
    [],
    () => ({ on: "releasePublished" }),
  ),
];

/** What one trigger of one automation has seen, so a restart neither repeats an event nor loses one. */
const Watch = Schema.Struct({
  id: Schema.String,
  automationId: Schema.String,
  trigger: StoredTrigger,
  /** Who read it last. */
  account: Schema.optional(Schema.String),
  /** Events before it are not this trigger's. */
  since: Schema.Number,
  readAt: Schema.NullOr(Schema.Number),
  seen: Schema.Record(Schema.String, Schema.Number),
});
type Watch = typeof Watch.Type;

interface Wanted {
  readonly watch: Watch;
  readonly watched: Events.Watched;
  readonly fire: (firing: Trigger.Firing) => Effect.Effect<void>;
}

const Watches = Collection.make("triggers", { schema: Watch, key: "id" });

/** What `answer` holds that `watch` has not seen, oldest first, and what it has seen by then. */
const fresh = (
  watch: Pick<Watch, "since" | "readAt" | "seen">,
  answer: Events.Answer,
): {
  readonly events: ReadonlyArray<Events.Happened>;
  readonly since: number;
  readonly seen: Readonly<Record<string, number>>;
} => {
  if (answer._tag === "now") {
    return {
      events: answer.now.filter(
        ({ id, at }) =>
          !Object.hasOwn(watch.seen, id) && (watch.readAt !== null || at >= watch.since),
      ),
      since: watch.since,
      seen: Object.fromEntries([
        ...answer.unsettled
          .filter((id) => Object.hasOwn(watch.seen, id))
          .map((id) => [id, watch.seen[id] ?? 0]),
        ...answer.now.map(({ id, at }) => [id, at]),
      ]),
    };
  }
  const events = answer.events
    .toReversed()
    .filter(({ id, at }) => at >= watch.since && !Object.hasOwn(watch.seen, id))
    .toSorted((a, b) => a.at - b.at);
  const all = [...Object.entries(watch.seen), ...events.map(({ id, at }) => [id, at] as const)];
  const since = Math.max(watch.since, ...all.map(([, at]) => at - LATE_MS));
  return { events, since, seen: Object.fromEntries(all.filter(([, at]) => at >= since)) };
};

const same = (a: Trigger.Trigger, b: Trigger.Trigger) =>
  Object.keys({ ...a, ...b }).every((field) => a[field] === b[field]);

const invalid = (message: string) => Effect.fail(new Trigger.Invalid({ message }));

const textOf = (trigger: Trigger.Trigger, field: string) => {
  const value = trigger[field];
  return typeof value === "string" ? value.trim() : "";
};

export const make = Effect.fnUntraced(function* (options: {
  readonly apiUrl: Effect.Effect<string>;
  readonly repositories: (
    account: Provider.Account,
    query?: string,
  ) => Effect.Effect<Provider.RepositoryList, Provider.Unavailable>;
}) {
  const scope = yield* Effect.scope;
  const watches = yield* Store.collection(Watches);
  const applying = yield* Semaphore.make(1);
  const wake = yield* Queue.dropping<void>(1);
  const following = new Map<string, (firing: Trigger.Firing) => Effect.Effect<void>>();
  const readings = new Map<string, { readonly dueAt: number; readonly failures: number }>();
  let recent: Array<number> = [];
  let lent: Provider.Lent | undefined;

  const accountFor = (repository?: string) =>
    Effect.suspend(() =>
      lent === undefined
        ? Effect.fail({ reason: "The source-control extension is off, so GitHub can't be read." })
        : lent.accountFor(HOST, repository),
    );
  const nudge = Queue.offer(wake, undefined);

  let hasAccount = false;
  const checkAccount = accountFor().pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
    Effect.tap((found) =>
      Effect.sync(() => {
        hasAccount = found;
      }),
    ),
  );
  /** Answers at once while there was an account, and looks again for next time. */
  const connected = Effect.suspend(() =>
    hasAccount ? Effect.as(Effect.forkIn(checkAccount, scope), true) : checkAccount,
  );

  const lend = (given: Provider.Lent) =>
    Effect.acquireRelease(
      Effect.suspend(() => {
        lent = given;
        return Effect.andThen(Effect.forkIn(checkAccount, scope), nudge);
      }),
      () =>
        Effect.sync(() => {
          if (lent !== given) return;
          lent = undefined;
          hasAccount = false;
        }),
    ).pipe(Effect.asVoid);

  /** GitHub's times are whole seconds. */
  const fromNow = Effect.map(Clock.currentTimeMillis, (now) => ({
    since: Math.floor(now / 1_000) * 1_000,
    readAt: null,
    seen: {},
  }));

  /** Starts watching for what is newly armed, and forgets what no longer is. */
  const arm = (kindId: string, armed: ReadonlyArray<Trigger.Armed>) =>
    applying.withPermit(
      Effect.gen(function* () {
        const started = yield* fromNow;
        const kept = new Map(
          (yield* watches.query())
            .filter(({ trigger }) => trigger.kind === kindId)
            .map((watch) => [watch.id, watch]),
        );
        for (const { automationId, trigger } of armed) {
          const id = `${automationId}:${trigger.id}`;
          const before = kept.get(id);
          kept.delete(id);
          if (before !== undefined && same(trigger, before.trigger)) continue;
          yield* watches.put({ id, automationId, trigger, ...started });
          readings.delete(textOf(trigger, "repository").toLowerCase());
        }
        for (const id of kept.keys()) yield* watches.delete(id);
        yield* nudge;
      }),
    );

  const apply = ({ watch, watched, fire }: Wanted, answer: Events.Answer, account: string) =>
    applying.withPermit(
      Effect.gen(function* () {
        const stored = Option.getOrUndefined(yield* watches.get(watch.id));
        if (stored === undefined || !same(watch.trigger, stored.trigger)) return;
        const switched =
          Events.isPersonal(watched) && stored.account !== undefined && stored.account !== account;
        const current: Watch = switched ? { ...stored, ...(yield* fromNow) } : stored;
        const now = yield* Clock.currentTimeMillis;
        const { events, since, seen } = fresh(current, answer);
        const lastSeen = current.readAt ?? current.since;
        const away = now - lastSeen > AWAY_MS;
        for (const { eventKey, cause, data, at, trace } of events) {
          yield* fire({
            automationId: current.automationId,
            triggerId: current.trigger.id,
            eventKey,
            cause,
            data,
            each: true,
            trace,
            expectedTrigger: current.trigger,
            ...(away ? { missedAt: Math.max(at, lastSeen) } : {}),
          });
        }
        yield* watches.put({ ...current, account, since, seen, readAt: now });
      }),
    );

  /** Reads a repository for all that watch it, false when the account has no reads left now. */
  const readRepository = (repository: string, watching: ReadonlyArray<Watch>) =>
    Effect.gen(function* () {
      const account = yield* accountFor(repository);
      if (lent === undefined || !(yield* lent.spend(account))) return false;
      recent.push(yield* Clock.currentTimeMillis);
      const wanted = watching.flatMap((watch): ReadonlyArray<Wanted> => {
        const found = KINDS.find(({ descriptor }) => descriptor.kind === watch.trigger.kind);
        const fire = following.get(watch.trigger.kind);
        return found === undefined || fire === undefined
          ? []
          : [{ watch, fire, watched: found.watched(watch.trigger) }];
      });
      const answerFor = yield* Events.read(
        account,
        yield* options.apiUrl,
        repository,
        wanted.map(({ watched }) => watched),
      ).pipe(
        Effect.tapError((error) =>
          error.limitedUntil === undefined || lent === undefined
            ? Effect.void
            : lent.pause(account, error.limitedUntil),
        ),
      );
      for (const each of wanted) {
        const answer = answerFor(each.watched);
        if (answer !== undefined) yield* apply(each, answer, account.login);
      }
      yield* Effect.logDebug(`Read ${repository} for automations`);
      return true;
    });

  const waitFor = (ms: number) => Effect.raceFirst(Effect.sleep(Math.max(ms, 0)), Queue.take(wake));

  /** Reads the watched repository that has waited longest once it is due, or waits for that. */
  const pollOnce = Effect.gen(function* () {
    const byRepository = new Map<string, Array<Watch>>();
    if (lent !== undefined) {
      for (const watch of yield* watches.query()) {
        if (!following.has(watch.trigger.kind)) continue;
        const repository = textOf(watch.trigger, "repository").toLowerCase();
        byRepository.set(repository, [...(byRepository.get(repository) ?? []), watch]);
      }
    }
    for (const repository of readings.keys()) {
      if (!byRepository.has(repository)) readings.delete(repository);
    }
    const [next] = [...byRepository]
      .map(([repository, watching]) => ({
        repository,
        watching,
        dueAt: readings.get(repository)?.dueAt ?? 0,
        failures: readings.get(repository)?.failures ?? 0,
      }))
      .toSorted((a, b) => a.dueAt - b.dueAt);
    if (next === undefined) return yield* Queue.take(wake);
    const now = yield* Clock.currentTimeMillis;
    recent = recent.filter((at) => now - at < EVERY_MS);
    const [oldest] = recent;
    const allowedAt =
      recent.length < READS_PER_MINUTE || oldest === undefined ? 0 : oldest + EVERY_MS;
    const wait = Math.max(next.dueAt, allowedAt) - now;
    if (wait > 0) return yield* waitFor(wait);
    const { repository, watching, failures } = next;
    const reading = { dueAt: now + EVERY_MS, failures };
    readings.set(repository, reading);
    const read = yield* readRepository(repository, watching).pipe(
      Effect.catch(({ reason }: { readonly reason: string }) =>
        Effect.as(
          failures === 0
            ? Effect.logWarning(`Automations can't follow ${repository}: ${reason}`)
            : Effect.void,
          undefined,
        ),
      ),
    );
    const done = yield* Clock.currentTimeMillis;
    const addedMeanwhile = readings.get(repository) !== reading;
    if (addedMeanwhile) return;
    readings.set(
      repository,
      read === undefined
        ? {
            dueAt: done + Math.min(EVERY_MS * 2 ** failures, MOST_BACKOFF_MS),
            failures: failures + 1,
          }
        : read
          ? { ...reading, failures: 0 }
          : { ...reading, dueAt: done + NO_READS_LEFT_MS },
    );
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.andThen(
        Effect.logWarning("Automations could not follow GitHub", cause),
        Effect.sleep(EVERY_MS),
      ),
    ),
  );

  /** What the trigger is kept as, once GitHub knows the repository and branch it names. */
  const check = ({ descriptor }: Kind) =>
    Effect.fnUntraced(function* (
      trigger: Trigger.Trigger,
    ): Effect.fn.Return<Trigger.Trigger, Trigger.Invalid> {
      const fields = descriptor.fields ?? [];
      const names = fields.map(({ name }) => name);
      const unknown = Object.keys(trigger).find(
        (field) => field !== "id" && field !== "kind" && !names.includes(field),
      );
      if (unknown !== undefined) {
        return yield* invalid(
          `Unknown ${descriptor.kind} trigger field ${unknown}. It takes ${names.join(" and ")}.`,
        );
      }
      let kept: Trigger.Trigger = { id: trigger.id, kind: trigger.kind };
      for (const { name, options: choices, defaultValue } of fields) {
        const value = textOf(trigger, name) || (defaultValue ?? "");
        if (value === "" || value.length > 200) {
          return yield* invalid(`A ${descriptor.kind} trigger names its ${name}.`);
        }
        if (choices !== undefined && !choices.some((choice) => choice.value === value)) {
          return yield* invalid(
            `${name} must be ${choices.map((choice) => choice.value).join(", ")}.`,
          );
        }
        kept = {
          ...kept,
          [name]: name === "branch" ? value.replace(/^refs\/heads\//, "") : value,
        };
      }
      const repository = String(kept.repository);
      if (!REPOSITORY.test(repository)) {
        return yield* invalid("repository must be owner/name, such as donnes/unblock.");
      }
      const account = yield* accountFor(repository).pipe(
        Effect.mapError(({ reason }) => new Trigger.Invalid({ message: reason })),
      );
      const { branch } = kept;
      const found = yield* Events.describe(
        account,
        yield* options.apiUrl,
        repository,
        typeof branch === "string"
          ? `ref(qualifiedName: ${JSON.stringify(`refs/heads/${branch}`)}) { name }`
          : "",
        CHECK_TIMEOUT_MS,
      ).pipe(
        Effect.catch((error) =>
          error.missing === true ? invalid(error.reason) : Effect.succeed(undefined),
        ),
      );
      if (found === undefined) return kept;
      if (branch !== undefined && found.ref === null) {
        return yield* invalid(`${found.nameWithOwner} has no branch ${String(branch)}.`);
      }
      return { ...kept, repository: found.nameWithOwner };
    });

  const choices: NonNullable<Trigger.Implementation["options"]> = ({ field, query, values }) =>
    Effect.gen(function* () {
      if (field === "repository") {
        const listed = yield* options.repositories(yield* accountFor(), query);
        return {
          options: listed.items.map(({ fullName, description, private: hidden }) => ({
            value: fullName,
            label: fullName,
            description: description ?? (hidden === true ? "Private" : "Public"),
          })),
          ...(listed.truncated
            ? { note: "Only the most recently updated repositories are shown." }
            : {}),
        };
      }
      if (field !== "label" && field !== "branch") return { options: [] };
      const repository = values?.repository;
      if (typeof repository !== "string" || !REPOSITORY.test(repository)) {
        return { options: [], note: "Choose a repository first." };
      }
      const found = yield* Events.describe(
        yield* accountFor(repository),
        yield* options.apiUrl,
        repository,
        field === "label"
          ? "labels(first: 100, orderBy: { field: NAME, direction: ASC }) { nodes { name description } }"
          : 'defaultBranchRef { name } refs(refPrefix: "refs/heads/", first: 100) { nodes { name } }',
      );
      const main = found.defaultBranchRef?.name;
      const named: ReadonlyArray<{ readonly name: string; readonly description?: string | null }> =
        field === "label"
          ? (Events.listed(found.labels) ?? [])
          : (Events.listed(found.refs) ?? []).toSorted(
              (a, b) => Number(b.name === main) - Number(a.name === main),
            );
      return {
        options: named.map(({ name, description }) => ({
          value: name,
          label: name,
          ...(description ? { description } : {}),
        })),
      };
    }).pipe(
      Effect.catch(({ reason }: { readonly reason: string }) =>
        Effect.succeed({ options: [], note: reason }),
      ),
    );

  for (const each of KINDS) {
    const { kind: id } = each.descriptor;
    yield* ExtensionPoint.contribute(Trigger.point, {
      descriptor: each.descriptor,
      implementation: {
        connected,
        check: check(each),
        options: choices,
        follow: (armed, fire) =>
          Effect.gen(function* () {
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                if (following.get(id) === fire) following.delete(id);
              }),
            );
            yield* armed.pipe(
              Stream.runForEach((list) =>
                arm(id, list).pipe(
                  Effect.andThen(
                    Effect.suspend(() => {
                      following.set(id, fire);
                      return nudge;
                    }),
                  ),
                  Effect.catch((error) =>
                    Effect.logWarning("Automations can't follow GitHub", error.message),
                  ),
                ),
              ),
              Effect.forkScoped,
            );
          }),
      },
    });
  }
  yield* Effect.forkScoped(Effect.forever(pollOnce));
  return { lend };
});
