import * as KernelClient from "@unblock/client";
import type { Caller } from "@unblock/contracts/caller";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { afterEach, expect } from "vite-plus/test";

import type { Status } from "../../../extensions/sync/src/model.ts";
import { invoke, type ScriptedKernel, start } from "./scripted-kernel.ts";
import { steadyPort } from "./steady-port.ts";

export const SLOW = { timeout: 120_000 };

const starting: Array<Promise<ScriptedKernel>> = [];
/** Also closes a kernel that was still starting when its test failed, and one that won't stop. */
afterEach(async () => {
  await Promise.allSettled(
    starting.splice(0).map(async (kernel) => {
      const { stop, kill } = await kernel;
      const late = setTimeout(kill, 5_000);
      await stop();
      clearTimeout(late);
    }),
  );
}, 60_000);

export const set = (kernel: ScriptedKernel, id: string, value: unknown) =>
  kernel.run(invoke("settings.set", { id, value }));

/** A kernel on a home of its own, listening on this computer only. */
export const computer = async (name: string, env: Record<string, string> = {}) => {
  const kernel = await starting[starting.push(start(`sync-${name}-`, env)) - 1]!;
  await set(kernel, "machines.name", name);
  // Another kernel can take the port between finding it free and listening on it.
  for (;;) {
    const port = await steadyPort(19_000);
    await set(kernel, "machines.listen", { enabled: true, host: "127.0.0.1", port });
    const { listen } = await kernel.run(
      invoke<{ listen: { _tag: string; reason?: string } }>("machines.status", {}),
    );
    if (listen._tag === "Listening") return kernel;
    if (listen.reason !== "in-use") throw new Error(`Not listening: ${JSON.stringify(listen)}`);
  }
};

export const link = async (
  from: ScriptedKernel,
  to: ScriptedKernel,
  name: string,
  level: string,
) => {
  const pairing = await to.run(invoke<{ link: string }>("machines.pair", { kind: "link", level }));
  await from.run(invoke("machines.link", { link: pairing.link, name }));
};

export const status = (kernel: ScriptedKernel) => kernel.run(invoke<Status>("sync.status", {}));

export const follow = (caller?: Caller) =>
  Effect.flatMap(KernelClient.KernelClient, (client) =>
    Stream.runHead(
      client["stream.subscribe"]({ id: "sync.changes", input: {}, ...(caller && { caller }) }),
    ),
  );

/** The first status of `kernel`, now or later, that `holds` accepts. */
export const until = (kernel: ScriptedKernel, holds: (status: Status) => boolean) =>
  kernel.run(
    Effect.gen(function* () {
      const client = yield* KernelClient.KernelClient;
      const found = yield* client["stream.subscribe"]({ id: "sync.changes", input: {} }).pipe(
        Stream.map(({ item }) => item as Status),
        Stream.filter(holds),
        Stream.runHead,
      );
      return Option.getOrThrow(found);
    }),
  );

export const arrived = (id: string, value: unknown) => (now: Status) =>
  now.changes.some(
    (change) =>
      change.key === id &&
      change.undoable &&
      JSON.stringify(change.after) === JSON.stringify(value),
  );
export const applied = async (
  kernel: ScriptedKernel,
  key: string,
  fields: Record<string, unknown> = {},
) => {
  const expected = expect.objectContaining(fields);
  const now = await until(
    kernel,
    ({ held, changes }) =>
      held.some((item) => item.key === key && item.approval) ||
      changes.some(
        (item) =>
          item.key === key &&
          item.undoable &&
          item.after !== undefined &&
          expected.asymmetricMatch(item.after),
      ),
  );
  expect(now.held.find((item) => item.key === key)?.approval).toBeUndefined();
};

export const isOn = (now: Status) => now.machines[0]?.state === "on";

/** A PC that holds a full-access link to a Mac, with sync on. */
export const synced = async (env: Record<string, string> = {}) => {
  const [pc, mac] = await Promise.all([computer("pc", env), computer("mac", env)]);
  await link(pc, mac, "mac", "full-access");
  await pc.run(invoke("sync.enable", { machine: "mac" }));
  await Promise.all([until(pc, isOn), until(mac, isOn)]);
  return { pc, mac };
};
