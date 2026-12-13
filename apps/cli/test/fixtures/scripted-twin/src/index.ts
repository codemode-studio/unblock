import * as Provider from "@unblock/extension-threads/provider";
import { CodexProviderCapabilitiesV2 } from "@unblock/orchestration/orchestration-v2/Adapters/CodexAdapterV2";
import * as ScriptedProvider from "@unblock/orchestration/host/testing/scripted-provider";
import { ProviderDriverKind, ProviderInstanceId } from "@unblock/orchestration-contracts";
import { Extension, ExtensionPoint } from "@unblock/sdk";
import * as Effect from "effect/Effect";

export default Extension.make({
  activate: Effect.gen(function* () {
    const id = ProviderInstanceId.make("scripted");
    const driver = ProviderDriverKind.make("scripted");
    const provider = yield* ScriptedProvider.make({
      instanceId: id,
      driver,
      capabilities: CodexProviderCapabilitiesV2,
    });
    yield* ExtensionPoint.contribute(Provider.point, {
      descriptor: {
        id,
        name: "Scripted agent's twin",
        driver,
        capabilities: CodexProviderCapabilitiesV2,
        available: true,
      },
      implementation: { adapter: provider.adapter },
    });
  }),
});
