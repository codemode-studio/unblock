import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ServerConfig from "@unblock/orchestration/config";
import * as BackgroundPolicy from "@unblock/orchestration/background/BackgroundPolicy";
import * as GitManager from "@unblock/orchestration/git/GitManager";
import * as GitWorkflowService from "@unblock/orchestration/git/GitWorkflowService";
import * as ServerSettings from "@unblock/orchestration/serverSettings";
import * as GitVcsDriver from "@unblock/orchestration/vcs/GitVcsDriver";
import { VcsAutomaticFetchInterval } from "@unblock/orchestration/vcs/VcsAutomaticFetchInterval";
import * as VcsDriverRegistry from "@unblock/orchestration/vcs/VcsDriverRegistry";
import * as VcsProcess from "@unblock/orchestration/vcs/VcsProcess";
import * as VcsProvisioningService from "@unblock/orchestration/vcs/VcsProvisioningService";
import * as VcsStatusBroadcaster from "@unblock/orchestration/vcs/VcsStatusBroadcaster";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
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

/**
 * Git's own instances of the ported VCS services, sharing nothing with
 * `threads` but the per-checkout lease that orders branch changes.
 */
export const layer = (options: {
  readonly folder: string;
  readonly fetchInterval: Effect.Effect<Duration.Duration>;
}) => {
  const vcs = Layer.mergeAll(GitVcsDriver.layer, VcsDriverRegistry.layer).pipe(
    Layer.provideMerge(neverPrompting),
    Layer.provide(ServerConfig.layer(options.folder, options.folder)),
  );
  const workflow = GitWorkflowService.layer.pipe(
    Layer.provide(GitManager.layer.pipe(Layer.provide(ServerSettings.layer))),
    Layer.provideMerge(vcs),
  );
  const broadcaster = VcsStatusBroadcaster.layer.pipe(
    Layer.provide(BackgroundPolicy.layer),
    Layer.provide(Layer.succeed(VcsAutomaticFetchInterval, options.fetchInterval)),
  );
  return Layer.mergeAll(broadcaster, VcsProvisioningService.layer).pipe(
    Layer.provideMerge(workflow),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
};

/** Builds the services in the current scope, for the git extension to load on first use. */
export const make = (options: Parameters<typeof layer>[0]) =>
  Effect.map(Layer.build(layer(options)), (services) => ({
    broadcaster: Context.get(services, VcsStatusBroadcaster.VcsStatusBroadcaster),
    workflow: Context.get(services, GitWorkflowService.GitWorkflowService),
    driver: Context.get(services, GitVcsDriver.GitVcsDriver),
    provisioning: Context.get(services, VcsProvisioningService.VcsProvisioningService),
  }));
