// Stand-in for T3 Code's apps/server/src/device/DeviceService.ts at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// Devices are not in this build, so a thread holds no device sessions to close.

import type { DeviceCloseInput, DeviceSession, ThreadId } from "@ade/orchestration-contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export class DeviceService extends Context.Service<
  DeviceService,
  {
    readonly sessionsForThread: (threadId: ThreadId) => Effect.Effect<ReadonlyArray<DeviceSession>>;
    readonly close: (input: DeviceCloseInput) => Effect.Effect<void>;
  }
>()("ade/device/DeviceService") {}

export const layer = Layer.succeed(DeviceService, {
  sessionsForThread: () => Effect.succeed([]),
  close: () => Effect.void,
});
