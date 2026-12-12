import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ServerConfig from "@unblock/orchestration/config";
import * as ProcessRunner from "@unblock/orchestration/processRunner";
import * as RepositoryIdentityResolver from "@unblock/orchestration/project/RepositoryIdentityResolver";
import * as ServerSettings from "@unblock/orchestration/serverSettings";
import * as GitVcsDriver from "@unblock/orchestration/vcs/GitVcsDriver";
import * as VcsDriverRegistry from "@unblock/orchestration/vcs/VcsDriverRegistry";
import * as VcsProcess from "@unblock/orchestration/vcs/VcsProcess";
import * as SourceControlHost from "@unblock/source-control-core/server/SourceControlHost";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

const NEVER_PROMPT = {
  GIT_TERMINAL_PROMPT: "0",
  GCM_INTERACTIVE: "never",
  SSH_ASKPASS_REQUIRE: "never",
};

const neverPrompting = Layer.effect(
  VcsProcess.VcsProcess,
  Effect.gen(function* () {
    const inner = yield* VcsProcess.VcsProcess;
    return VcsProcess.VcsProcess.of({
      run: (input) => inner.run({ ...input, env: { ...NEVER_PROMPT, ...input.env } }),
    });
  }),
).pipe(Layer.provide(VcsProcess.layer));

/** What every code host is given, as T3 Code's server gives its drivers: Git, processes and settings. */
const host = Layer.effect(
  SourceControlHost.SourceControlHost,
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const process = yield* VcsProcess.VcsProcess;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
    return SourceControlHost.SourceControlHost.of({
      settings: {
        get: settings.getSettings,
        getWithSecrets: () => settings.getSettings,
        update: () => settings.getSettings,
      },
      process: { run: process.run },
      git: {
        execute: git.execute,
        resolveCommit: git.resolveCommit,
        remotes: (cwd) =>
          registry.resolve({ cwd }).pipe(Effect.map((handle) => handle.driver.listRemotes(cwd))),
        readConfigValue: git.readConfigValue,
        resolvePrimaryRemoteName: git.resolvePrimaryRemoteName,
        ensureRemote: git.ensureRemote,
        listLocalBranchNames: git.listLocalBranchNames,
        fetchRemoteBranch: git.fetchRemoteBranch,
        fetchRemoteTrackingBranch: git.fetchRemoteTrackingBranch,
        setBranchUpstream: git.setBranchUpstream,
        createBranch: git.createBranch,
        writeConfigValue: git.writeConfigValue,
        switchRef: git.switchRef,
      },
    });
  }),
);

const layer = (folder: string) => {
  const vcs = Layer.mergeAll(GitVcsDriver.layer, VcsDriverRegistry.layer).pipe(
    Layer.provideMerge(neverPrompting),
    Layer.provide(ServerConfig.layer(folder, folder)),
  );
  return Layer.mergeAll(
    host.pipe(Layer.provide(ServerSettings.layer)),
    RepositoryIdentityResolver.layer.pipe(Layer.provide(ProcessRunner.layer)),
  ).pipe(
    Layer.provideMerge(vcs),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
};

/** Git and repository identities for code hosts, built on first use into the caller's scope. */
export const make = (folder: string) =>
  Effect.map(Layer.build(layer(folder)), (context) => ({
    host: Context.get(context, SourceControlHost.SourceControlHost),
    identity: Context.get(context, RepositoryIdentityResolver.RepositoryIdentityResolver).resolve,
  }));
