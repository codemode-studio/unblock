import * as NodeFS from "node:fs/promises";
import * as NodePath from "node:path";

import * as Provider from "@unblock/extension-source-control/provider";
import { DataDirectory, Extension, ExtensionPoint, Setting } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import * as Artifacts from "./artifacts.ts";
import * as Avatars from "./avatars.ts";
import * as Created from "./created.ts";
import * as Gh from "./gh.ts";
import * as Releases from "./releases.ts";
import * as Repositories from "./repositories.ts";
import * as Triggers from "./triggers.ts";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

const ApiUrl = Setting.make("github.apiUrl", {
  title: "GitHub API address",
  description:
    "Where Unblock sends GitHub's API requests for github.com: https, or http only on this machine.",
  schema: Schema.String.check(
    Schema.makeFilter(
      (value) => {
        const url = URL.parse(value);
        return (
          url !== null &&
          url.username === "" &&
          url.password === "" &&
          (url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname)))
        );
      },
      { expected: "an https:// address, or http:// on 127.0.0.1, localhost or [::1]" },
    ),
  ),
  default: "https://api.github.com",
  ui: {
    page: "source-control",
    sectionKey: "section.github",
    sectionOrder: 40,
    order: 10,
    scopes: ["user", "machine"],
    labelKey: "setting.apiUrl.label",
    hintKey: "setting.apiUrl.hint",
    placeholderKey: "setting.apiUrl.placeholder",
    mono: true,
  },
});

export default Extension.make({
  activate: Effect.gen(function* () {
    yield* Setting.declare(ApiUrl);
    yield* Setting.declareSection({
      id: "github.accounts",
      page: "source-control",
      titleKey: "section.accounts",
      sectionOrder: 30,
      order: 10,
      scopes: ["user", "space", "machine"],
      view: "github.settings.accounts",
      searchTerms: [
        {
          titleKey: "section.accounts.searchTitle",
          keywords: ["github", "account", "gh", "login", "cli", "auth"],
        },
      ],
      props: { host: "github.com" },
    });
    const settings = yield* Setting.Settings;
    const listRepositories = Repositories.makeRepositoryList();
    const apiUrl = Setting.get(ApiUrl).pipe(
      Effect.orElseSucceed(() => ApiUrl.default),
      Effect.provideService(Setting.Settings, settings),
    );
    const { lend } = yield* Triggers.make({
      apiUrl,
      repositories: (account, query) =>
        Effect.flatMap(apiUrl, (url) => listRepositories(account, url, query)),
    });
    const { path: dataFolder } = yield* DataDirectory;
    const platform = yield* Effect.context<
      ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
    >();
    const artifacts = NodePath.join(dataFolder, "artifacts");
    yield* Effect.forkScoped(
      Effect.repeat(Artifacts.deleteOld(artifacts), Schedule.spaced("1 day")),
    );
    const signedOut = NodePath.join(dataFolder, "signed-out");
    const emptyConfig = yield* Effect.cached(
      Effect.promise(async () => {
        await NodeFS.chmod(signedOut, 0o700).catch(() => undefined);
        await NodeFS.rm(signedOut, { recursive: true, force: true });
        await NodeFS.mkdir(signedOut, { recursive: true });
        await NodeFS.chmod(signedOut, 0o500);
      }),
    );
    yield* ExtensionPoint.contribute(Provider.point, {
      descriptor: {
        kind: "github",
        title: "GitHub",
        hosts: ["github.com"],
        command: "gh",
        agentVariables: [
          { name: "GH_TOKEN", secret: true },
          { name: "GITHUB_TOKEN", secret: true },
          { name: "GH_CONFIG_DIR" },
        ],
      },
      implementation: {
        lend,
        signedIn: Gh.signedIn,
        active: Gh.active,
        token: Gh.token,
        agentVariables: (_host, token) =>
          token === null
            ? emptyConfig.pipe(
                Effect.as({ GH_TOKEN: "", GITHUB_TOKEN: "", GH_CONFIG_DIR: signedOut }),
              )
            : Effect.sync(() => {
                const value = Redacted.value(token);
                return { GH_TOKEN: value, GITHUB_TOKEN: value };
              }),
        issueUrl: (url) =>
          Effect.promise(() => import("@unblock/source-control-github/shared/definition")).pipe(
            Effect.map(({ definition }) => {
              const parsed = URL.parse(url);
              return parsed === null ? null : (definition.parseIssueUrl?.(parsed, false) ?? null);
            }),
          ),
        changeRequestUrl: (url) =>
          Effect.promise(() => import("@unblock/source-control-github/shared/definition")).pipe(
            Effect.map(({ definition }) => {
              const parsed = URL.parse(url);
              const found = parsed === null ? null : definition.parseChangeRequestUrl(parsed);
              return found === null
                ? null
                : { host: found.host, repository: found.repository, number: found.number };
            }),
          ),
        created: Created.created,
        isIssueKey: (key) => /^[1-9]\d*$/.test(key) && Number(key) <= 2_147_483_647,
        connect: (account) =>
          Effect.gen(function* () {
            const { connect } = yield* Effect.promise(() => import("./connection.ts"));
            return yield* connect(account, yield* apiUrl);
          }).pipe(Effect.provide(platform)),
        repositories: (account, query) =>
          Effect.flatMap(apiUrl, (url) => listRepositories(account, url, query)),
        currentNames: (account, repositories) =>
          Effect.flatMap(apiUrl, (url) => Repositories.currentNames(account, url, repositories)),
        avatar: (url) => Effect.map(apiUrl, (api) => Avatars.addressOf(api, url)),
        artifacts: (account, repository, headSha) =>
          Effect.flatMap(apiUrl, (url) =>
            Artifacts.listArtifacts(account, url, repository, headSha),
          ),
        commitChecks: (account, repository, sha) =>
          Effect.flatMap(apiUrl, (url) => Releases.commitChecks(account, url, repository, sha)),
        publishRelease: (account, repository, release) =>
          Effect.flatMap(apiUrl, (url) =>
            Releases.publishRelease(account, url, repository, release),
          ),
        downloadArtifact: (account, repository, artifactId, name) =>
          Effect.flatMap(apiUrl, (url) =>
            Artifacts.downloadArtifact(account, url, repository, artifactId, name, artifacts),
          ),
      },
    });
  }),
});
