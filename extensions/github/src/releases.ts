import * as Provider from "@unblock/extension-source-control/provider";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

const REQUEST_TIMEOUT_MS = 15_000;
const PAGE = 100;
const MOST_PAGES = 10;

const CheckRuns = Schema.Struct({
  total_count: Schema.Number,
  check_runs: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      status: Schema.String,
      conclusion: Schema.NullOr(Schema.String),
      html_url: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
});

const Statuses = Schema.Struct({
  statuses: Schema.Array(
    Schema.Struct({
      context: Schema.String,
      state: Schema.String,
      target_url: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
});

const Ref = Schema.Struct({ ref: Schema.String });
const Release = Schema.Struct({ html_url: Schema.String, tag_name: Schema.String });

const CONCLUSIONS: Record<string, Provider.CommitCheck["status"]> = {
  success: "success",
  neutral: "neutral",
  skipped: "skipped",
  cancelled: "cancelled",
  action_required: "action-required",
};
const STATES: Record<string, Provider.CommitCheck["status"]> = {
  success: "success",
  pending: "pending",
};

const reasonOf = (body: unknown) => {
  const { message, errors } = Object(body) as { message?: unknown; errors?: unknown };
  const details = Array.isArray(errors)
    ? errors.flatMap((each) => {
        const detail = typeof each === "string" ? each : Object(each).message;
        return typeof detail === "string" ? [detail] : [];
      })
    : [];
  return [...(typeof message === "string" ? [message] : []), ...details].join(": ");
};

/** One request to a repository as `account`; undefined when GitHub answers that it is not there. */
const request = <A>(
  account: Provider.Account,
  apiUrl: string,
  repository: string,
  path: string,
  answer: Schema.Codec<A, unknown>,
  what: string,
  body?: object,
) =>
  Effect.gen(function* () {
    const token = yield* account.token;
    const [owner = "", name = ""] = repository.split("/").map(encodeURIComponent);
    const reply = yield* Effect.tryPromise({
      try: async (signal) => {
        const response = await fetch(
          `${apiUrl.replace(/\/+$/, "")}/repos/${owner}/${name}/${path}`,
          {
            method: body === undefined ? "GET" : "POST",
            headers: {
              Accept: "application/vnd.github+json",
              Authorization: "Bearer " + Redacted.value(token),
              "User-Agent": "unblock",
              "X-GitHub-Api-Version": "2022-11-28",
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
          },
        );
        const json: unknown = await response.json().catch(() => undefined);
        return { status: response.status, ok: response.ok, json };
      },
      catch: () =>
        new Provider.Unavailable({
          reason: `GitHub didn’t answer while ${what}. Check the connection and try again.`,
        }),
    });
    if (reply.status === 404) return undefined;
    if (!reply.ok) {
      return yield* new Provider.Unavailable({
        reason:
          `GitHub refused ${account.login} while ${what} (HTTP ${reply.status}). ${reasonOf(reply.json)}`.trim(),
      });
    }
    return yield* Schema.decodeUnknownEffect(answer)(reply.json).pipe(
      Effect.mapError(
        () =>
          new Provider.Unavailable({
            reason: `GitHub’s answer while ${what} was not understood.`,
          }),
      ),
    );
  });

const cannotSee = (account: Provider.Account, repository: string) =>
  new Provider.Unavailable({
    reason: `${account.login} can’t see ${repository} on GitHub, or what was asked of it isn’t there.`,
  });

/** The check runs and commit statuses of one commit, the latest of each name. */
export const commitChecks = (
  account: Provider.Account,
  apiUrl: string,
  repository: string,
  sha: string,
): Effect.Effect<ReadonlyArray<Provider.CommitCheck>, Provider.Unavailable> =>
  Effect.gen(function* () {
    const commit = `commits/${encodeURIComponent(sha)}`;
    const runs: Array<Provider.CommitCheck> = [];
    for (let page = 1; page <= MOST_PAGES; page++) {
      const found = yield* request(
        account,
        apiUrl,
        repository,
        `${commit}/check-runs?per_page=${PAGE}&page=${page}`,
        CheckRuns,
        "reading a commit’s checks",
      );
      if (found === undefined) return yield* cannotSee(account, repository);
      for (const { name, status, conclusion, html_url: url } of found.check_runs) {
        runs.push({
          name,
          status: status === "completed" ? (CONCLUSIONS[conclusion ?? ""] ?? "failure") : "pending",
          url: url ?? null,
        });
      }
      if (page * PAGE >= found.total_count) break;
    }
    const reported = yield* request(
      account,
      apiUrl,
      repository,
      `${commit}/status?per_page=${PAGE}`,
      Statuses,
      "reading a commit’s checks",
    );
    return [
      ...runs,
      ...(reported?.statuses ?? []).map(({ context, state, target_url: url }) => ({
        name: context,
        status: STATES[state] ?? ("failure" as const),
        url: url ?? null,
      })),
    ];
  });

/** Publishes the release of a tag that is already pushed, or gives the one it has. */
export const publishRelease = (
  account: Provider.Account,
  apiUrl: string,
  repository: string,
  release: Provider.NewRelease,
): Effect.Effect<Provider.PublishedRelease, Provider.Unavailable> =>
  Effect.gen(function* () {
    const { tag, title, notes, prerelease } = release;
    const existing = request(
      account,
      apiUrl,
      repository,
      `releases/tags/${encodeURIComponent(tag)}`,
      Release,
      `looking for the release of ${tag}`,
    );
    const before = yield* existing;
    if (before !== undefined) return { created: false, url: before.html_url };
    const pushed = yield* request(
      account,
      apiUrl,
      repository,
      `git/ref/tags/${encodeURIComponent(tag)}`,
      Ref,
      `looking for the tag ${tag}`,
    );
    if (pushed?.ref !== `refs/tags/${tag}`) {
      return yield* new Provider.Unavailable({
        reason: `${repository} has no tag ${tag} that ${account.login} can see. Push the tag first.`,
      });
    }
    const made = yield* request(
      account,
      apiUrl,
      repository,
      "releases",
      Release,
      `publishing ${tag}`,
      { tag_name: tag, name: title, body: notes, draft: false, prerelease },
    ).pipe(
      Effect.map((sent) => sent && { created: true, url: sent.html_url }),
      Effect.catch((error) =>
        Effect.flatMap(existing, (other) =>
          other === undefined
            ? Effect.fail(error)
            : Effect.succeed({ created: false, url: other.html_url }),
        ),
      ),
    );
    if (made === undefined) {
      return yield* new Provider.Unavailable({
        reason: `${account.login} may not publish releases in ${repository}.`,
      });
    }
    return made;
  });
