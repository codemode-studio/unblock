import * as Provider from "@unblock/extension-source-control/provider";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as Events from "./events.ts";

const CACHE_TTL_MS = 30_000;
const NAMES_PER_REQUEST = 100;
const REQUEST_TIMEOUT_MS = 10_000;

const RawRepository = Schema.Struct({
  full_name: Schema.String,
  description: Schema.optional(Schema.NullOr(Schema.String)),
  private: Schema.optional(Schema.Boolean),
});
const RawRepositories = Schema.Array(RawRepository);
const decodeRepositories = Schema.decodeUnknownSync(RawRepositories);

interface CacheEntry {
  readonly expiresAt: number;
  readonly truncated: boolean;
  readonly items: ReadonlyArray<Provider.RepositorySummary>;
}

const filterRepositories = (
  items: ReadonlyArray<Provider.RepositorySummary>,
  query: string | undefined,
) => {
  const needle = query?.trim().toLowerCase() ?? "";
  if (needle === "") return items;
  return items.filter(
    (repo) =>
      repo.fullName.toLowerCase().includes(needle) ||
      (repo.description?.toLowerCase().includes(needle) ?? false),
  );
};

export const makeRepositoryList = () => {
  const cache = new Map<string, CacheEntry>();
  return (
    account: Provider.Account,
    apiUrl: string,
    query?: string,
  ): Effect.Effect<Provider.RepositoryList, Provider.Unavailable> =>
    Effect.gen(function* () {
      const base = apiUrl.replace(/\/+$/, "");
      const key = `${base}\0${account.host}\0${account.source}\0${account.login}`;
      const now = Date.now();
      const cached = cache.get(key);
      if (cached !== undefined && cached.expiresAt > now) {
        return { items: filterRepositories(cached.items, query), truncated: cached.truncated };
      }

      const token = yield* account.token;
      const url = `${base}/user/repos?sort=pushed&per_page=100&affiliation=owner,collaborator,organization_member`;
      const items: Provider.RepositorySummary[] = [];
      let truncated = false;
      const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
      for (let page = 1; page <= 10; page++) {
        const response = yield* Effect.tryPromise({
          try: async (signal) => {
            const result = await fetch(url + "&page=" + page, {
              headers: {
                Accept: "application/vnd.github+json",
                Authorization: "Bearer " + Redacted.value(token),
                "User-Agent": "unblock",
                "X-GitHub-Api-Version": "2022-11-28",
              },
              signal: AbortSignal.any([signal, timeout]),
            });
            return {
              ok: result.ok,
              status: result.status,
              more: result.headers.get("link")?.includes('rel="next"'),
              body: result.ok ? await result.json() : null,
            };
          },
          catch: () =>
            new Provider.Unavailable({
              reason: "Could not list GitHub repositories. Check the connection and try again.",
            }),
        });
        if (!response.ok) {
          return yield* new Provider.Unavailable({
            reason:
              response.status === 401 || response.status === 403
                ? `GitHub rejected the token for ${account.login} (HTTP ${response.status}). Re-authenticate with \`gh auth login\` or update your token in Settings → Accounts.`
                : `GitHub returned HTTP ${response.status} while listing repositories.`,
          });
        }

        let decoded: ReadonlyArray<typeof RawRepository.Type>;
        try {
          decoded = decodeRepositories(response.body);
        } catch {
          return yield* new Provider.Unavailable({
            reason: "GitHub returned an unexpected repository list format.",
          });
        }

        for (const repo of decoded)
          items.push({
            fullName: repo.full_name,
            description: repo.description?.trim() || undefined,
            private: repo.private,
          });
        truncated = !!response.more && decoded.length > 0;
        if (!truncated) break;
      }
      cache.set(key, { expiresAt: now + CACHE_TTL_MS, items, truncated });
      return { items: filterRepositories(items, query), truncated };
    });
};

const Named = Schema.Record(
  Schema.String,
  Schema.NullOr(Schema.Struct({ nameWithOwner: Schema.String })),
);

/** What GitHub calls each of `repositories` now: it follows a renamed or moved one's old name. */
export const currentNames = Effect.fnUntraced(
  function* (account: Provider.Account, apiUrl: string, repositories: ReadonlyArray<string>) {
    const names = new Map<string, string>();
    for (let from = 0; from < repositories.length; from += NAMES_PER_REQUEST) {
      const asked = repositories.slice(from, from + NAMES_PER_REQUEST);
      const variables: Record<string, string> = {};
      for (const [index, repository] of asked.entries()) {
        const [owner = "", name = ""] = repository.split("/");
        variables[`owner${index}`] = owner;
        variables[`name${index}`] = name;
      }
      const declared = Object.keys(variables).map((variable) => `$${variable}: String!`);
      const fields = asked.map(
        (_, index) =>
          `r${index}: repository(owner: $owner${index}, name: $name${index}) { nameWithOwner }`,
      );
      const found = yield* Events.ask(
        account,
        apiUrl,
        `query CurrentRepositoryNames(${declared.join(", ")}) { ${fields.join(" ")} }`,
        variables,
      ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Named)));
      for (const [index, repository] of asked.entries()) {
        const name = found[`r${index}`]?.nameWithOwner;
        if (name !== undefined) names.set(repository, name);
      }
    }
    return names;
  },
  Effect.mapError((error) => new Provider.Unavailable({ reason: error.message })),
);
