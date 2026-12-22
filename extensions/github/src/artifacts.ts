import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs/promises";
import * as NodePath from "node:path";

import * as Provider from "@unblock/extension-source-control/provider";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

const REQUEST_TIMEOUT_MS = 15_000;
const DOWNLOAD_TIMEOUT_MS = 60_000;
const MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024;
const RUNS_AT_ONCE = 5;
const KEPT_MS = 30 * 24 * 60 * 60 * 1_000;
const SAVED = /-\d+\.zip(\.[0-9a-f-]+\.tmp)?$/;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

const RawRun = Schema.Struct({
  id: Schema.Number,
  name: Schema.optional(Schema.NullOr(Schema.String)),
  html_url: Schema.optional(Schema.NullOr(Schema.String)),
});

const RawRunsResponse = Schema.Struct({
  workflow_runs: Schema.Array(RawRun),
});

const RawArtifact = Schema.Struct({
  id: Schema.Number,
  name: Schema.String,
  size_in_bytes: Schema.Number,
  expired: Schema.Boolean,
  created_at: Schema.optional(Schema.NullOr(Schema.String)),
  expires_at: Schema.optional(Schema.NullOr(Schema.String)),
});

const RawArtifactsResponse = Schema.Struct({
  artifacts: Schema.Array(RawArtifact),
});

const decodeRuns = Schema.decodeUnknownSync(RawRunsResponse);
const decodeArtifacts = Schema.decodeUnknownSync(RawArtifactsResponse);

const safeSegment = (value: string, fallback: string) => {
  const cleaned = value.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^[._]+|[._]+$/g, "");
  return (cleaned || fallback).slice(0, 80);
};

const safeRedirectUrl = (location: string, base: string): URL | null => {
  const parsed = URL.parse(location, base);
  if (parsed === null) return null;
  if (parsed.protocol === "https:") return parsed;
  if (parsed.protocol === "http:" && LOOPBACK.has(parsed.hostname)) return parsed;
  return null;
};

const authHeaders = (token: Redacted.Redacted<string>) => ({
  Accept: "application/vnd.github+json",
  Authorization: "Bearer " + Redacted.value(token),
  "User-Agent": "unblock",
  "X-GitHub-Api-Version": "2022-11-28",
});

const splitRepository = (repository: string) => {
  const parts = repository.split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  return {
    owner: encodeURIComponent(parts[0]),
    repo: encodeURIComponent(parts[1]),
  };
};

export const listArtifacts = (
  account: Provider.Account,
  apiUrl: string,
  repository: string,
  headSha: string,
): Effect.Effect<ReadonlyArray<Provider.WorkflowArtifact>, Provider.Unavailable> =>
  Effect.gen(function* () {
    const slug = splitRepository(repository);
    if (slug === null) {
      return yield* new Provider.Unavailable({
        reason: `Unrecognized GitHub repository "${repository}".`,
      });
    }
    const root = `${apiUrl.replace(/\/+$/, "")}/repos/${slug.owner}/${slug.repo}/actions/runs`;
    const token = yield* account.token;
    const read = <A>(url: string, decode: (body: unknown) => A) =>
      Effect.tryPromise({
        try: async (signal) => {
          const response = await fetch(url, {
            headers: authHeaders(token),
            signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
          });
          if (!response.ok) return { status: response.status };
          return { found: decode(await response.json()) };
        },
        catch: () =>
          new Provider.Unavailable({
            reason: "Could not read GitHub Actions artifacts. Check the connection and try again.",
          }),
      }).pipe(
        Effect.flatMap((answer) =>
          "found" in answer
            ? Effect.succeed(answer.found)
            : Effect.fail(
                new Provider.Unavailable({
                  reason:
                    answer.status === 401 || answer.status === 403
                      ? `GitHub refused ${account.login} reading Actions artifacts (HTTP ${answer.status}).`
                      : `GitHub returned HTTP ${answer.status} while listing Actions artifacts.`,
                }),
              ),
        ),
      );
    const { workflow_runs: runs } = yield* read(
      `${root}?head_sha=${encodeURIComponent(headSha)}&per_page=100`,
      decodeRuns,
    );
    const pages = yield* Effect.forEach(
      runs,
      (run) =>
        Effect.map(read(`${root}/${run.id}/artifacts?per_page=100`, decodeArtifacts), (page) =>
          page.artifacts.map((artifact): Provider.WorkflowArtifact => ({
            id: String(artifact.id),
            name: artifact.name,
            sizeBytes: Math.max(0, Math.trunc(artifact.size_in_bytes)),
            expired: artifact.expired,
            createdAt: artifact.created_at ?? null,
            expiresAt: artifact.expires_at ?? null,
            workflowName: run.name ?? null,
            runId: String(run.id),
            url: run.html_url ?? null,
          })),
        ),
      { concurrency: RUNS_AT_ONCE },
    );
    return pages.flat();
  });

export const downloadArtifact = (
  account: Provider.Account,
  apiUrl: string,
  repository: string,
  artifactId: string,
  name: string,
  destinationDir: string,
): Effect.Effect<Provider.DownloadedArtifact, Provider.Unavailable> =>
  Effect.gen(function* () {
    const slug = splitRepository(repository);
    if (slug === null) {
      return yield* new Provider.Unavailable({
        reason: `Unrecognized GitHub repository "${repository}".`,
      });
    }
    if (!/^\d+$/.test(artifactId)) {
      return yield* new Provider.Unavailable({ reason: "Invalid GitHub artifact id." });
    }
    const base = apiUrl.replace(/\/+$/, "");
    const token = yield* account.token;
    const downloadUrl = `${base}/repos/${slug.owner}/${slug.repo}/actions/artifacts/${artifactId}/zip`;

    const bytes = yield* Effect.tryPromise({
      try: async (signal) => {
        const timeout = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
        const combined = AbortSignal.any([signal, timeout]);
        const initial = await fetch(downloadUrl, {
          headers: authHeaders(token),
          redirect: "manual",
          signal: combined,
        });
        let finalResponse = initial;
        if (initial.status >= 300 && initial.status < 400) {
          const location = initial.headers.get("location");
          const target = location ? safeRedirectUrl(location, downloadUrl) : null;
          if (target === null) {
            throw new Error("GitHub redirected the artifact download to an unsupported address.");
          }
          const sameOrigin = target.origin === URL.parse(downloadUrl)?.origin;
          finalResponse = await fetch(target, {
            headers: sameOrigin ? authHeaders(token) : { "User-Agent": "unblock" },
            signal: combined,
          });
        }
        if (!finalResponse.ok) {
          throw new Error(
            finalResponse.status === 410
              ? "This artifact has expired and can no longer be downloaded."
              : `GitHub returned HTTP ${finalResponse.status} while downloading the artifact.`,
          );
        }
        const declaredLength = Number(finalResponse.headers.get("content-length") ?? "");
        if (Number.isFinite(declaredLength) && declaredLength > MAX_DOWNLOAD_BYTES) {
          throw new Error("This artifact exceeds the 200 MB download limit.");
        }
        const buffer = new Uint8Array(await finalResponse.arrayBuffer());
        if (buffer.byteLength > MAX_DOWNLOAD_BYTES) {
          throw new Error("This artifact exceeds the 200 MB download limit.");
        }
        return buffer;
      },
      catch: (error) =>
        new Provider.Unavailable({
          reason:
            error instanceof Error && error.message
              ? error.message
              : "Could not download the workflow artifact.",
        }),
    });

    const repoDir = NodePath.join(
      destinationDir,
      safeSegment(repository.replace("/", "__"), "repo"),
    );
    const fileName = `${safeSegment(name, "artifact")}-${artifactId}.zip`;
    const filePath = NodePath.join(repoDir, fileName);
    const tempPath = `${filePath}.${crypto.randomUUID()}.tmp`;
    yield* Effect.tryPromise({
      try: async () => {
        await NodeFS.mkdir(repoDir, { recursive: true });
        await NodeFS.writeFile(tempPath, bytes);
        await NodeFS.rename(tempPath, filePath);
      },
      catch: () =>
        new Provider.Unavailable({
          reason: "Could not save the downloaded artifact to disk.",
        }),
    });

    return {
      id: artifactId,
      name,
      path: filePath,
      sizeBytes: bytes.byteLength,
    };
  });

/** Which of `paths` a program has open, or all of them when that cannot be told. */
const openAmong = (paths: ReadonlyArray<string>) =>
  new Promise<ReadonlyArray<string>>((resolve) => {
    if (paths.length === 0) return resolve([]);
    NodeChildProcess.execFile(
      "lsof",
      ["-w", "-Fn", "--", ...paths],
      { timeout: 30_000 },
      (error, stdout) => {
        const told = error === null || error.code === 1;
        const open = new Set(stdout.split("\n").map((line) => NodePath.basename(line)));
        resolve(told ? paths.filter((path) => open.has(NodePath.basename(path))) : paths);
      },
    );
  });

/**
 * Deletes the archives under `folder` last downloaded or changed over thirty days ago, except
 * those a program has open.
 */
export const deleteOld = Effect.fnUntraced(function* (folder: string) {
  const before = (yield* Clock.currentTimeMillis) - KEPT_MS;
  const deleted = yield* Effect.tryPromise(async () => {
    const entries = await NodeFS.readdir(folder, { recursive: true, withFileTypes: true });
    const saved = entries
      .filter((entry) => entry.isFile() && SAVED.test(entry.name))
      .map((entry) => NodePath.join(entry.parentPath, entry.name));
    const times = await Promise.all(saved.map((path) => NodeFS.stat(path)));
    const old = saved.filter((_, index) => (times[index]?.mtimeMs ?? before) < before);
    const open = await openAmong(old);
    const unused = old.filter((path) => !open.includes(path));
    await Promise.all(unused.map((path) => NodeFS.rm(path, { force: true })));
    return unused.length;
  }).pipe(Effect.orElseSucceed(() => 0));
  if (deleted > 0) {
    yield* Effect.logDebug(`Deleted ${deleted} artifacts downloaded over thirty days ago`);
  }
});
