// Stand-in for T3 Code's apps/server/src/device/DeviceService.ts at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Devices are not in this build, so a thread holds no device sessions to close.

import type { DeviceCloseInput, DeviceSession, ThreadId } from "@unblock/orchestration-contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export class DeviceService extends Context.Service<
  DeviceService,
  {
    readonly sessionsForThread: (threadId: ThreadId) => Effect.Effect<ReadonlyArray<DeviceSession>>;
    readonly close: (input: DeviceCloseInput) => Effect.Effect<void>;
  }
>()("un/device/DeviceService") {}

export const layer = Layer.succeed(DeviceService, {
  sessionsForThread: () => Effect.succeed([]),
  close: () => Effect.void,
});
