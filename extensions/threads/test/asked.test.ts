import type { Caller } from "@unblock/contracts/caller";
import { DeviceId } from "@unblock/contracts/machine";
import { CommandId, ThreadId } from "@unblock/orchestration-contracts";
import { derive } from "@unblock/provider-core/server/IdAllocator";
import { Store } from "@unblock/sdk";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";

import * as Asked from "../src/asked.ts";

it("sends nothing it couldn't note, and answers unknown when it can't read who asked", async () => {
  const broken = Effect.fail(new Store.StoreError({ reason: "The disk is full." }));
  const storage = { declare: () => Effect.void, query: () => broken };
  const phone = Schema.decodeSync(DeviceId)(`ed25519:${"B".repeat(43)}`);
  const caller: Caller = { level: "auto-accept-edits", device: phone, askedFrom: phone };
  const threadId = ThreadId.make("thread:1");
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const asked = yield* Asked.make;
      const unread = Effect.die("read past the failure");
      return {
        noted: yield* Effect.flip(asked.note(threadId, "message:1", caller)),
        from: yield* asked.of(
          { getMessagesById: () => unread, getThreadRecords: () => unread },
          threadId,
        ),
      };
    }).pipe(Effect.provideService(Store.Storage, storage as unknown as Store.Storage["Service"])),
  );
  expect(result.noted.reason).toContain("so nothing was sent. Try again. The disk is full.");
  expect(result.from).toBe("unknown");
});

const run = (ordinal: number, startedAt: number | null, status = "completed") => ({
  id: `run:${ordinal}`,
  ordinal,
  status,
  startedAt: startedAt === null ? null : DateTime.makeUnsafe(startedAt),
});

it("goes by the run that started last, and hands a run nobody asked for on from the one before", async () => {
  const kept = new Map<string, unknown>();
  const storage = {
    declare: () => Effect.void,
    query: () => Effect.succeed([...kept.values()]),
    put: (_: string, key: string, __: number, document: unknown) =>
      Effect.sync(() => void kept.set(key, document)),
    delete: (_: string, key: string) => Effect.sync(() => void kept.delete(key)),
  };
  const phone = Schema.decodeSync(DeviceId)(`ed25519:${"B".repeat(43)}`);
  const desk: Caller = { level: "full-access" };
  const limited: Caller = { level: "auto-accept-edits", askedFrom: phone };
  const threadId = ThreadId.make("thread:1");
  const from = await Effect.runPromise(
    Effect.gen(function* () {
      const asked = yield* Asked.make;
      const at = (...runs: ReadonlyArray<ReturnType<typeof run>>) =>
        asked.of(
          {
            getMessagesById: () =>
              Effect.succeed(
                new Map([
                  ["message:1", { runId: "run:1" }],
                  ["message:2", { runId: "run:2" }],
                ]),
              ),
            getThreadRecords: () => Effect.succeed({ runs }),
          } as unknown as Parameters<typeof asked.of>[0],
          threadId,
        );
      yield* asked.note(threadId, "message:0", desk);
      const unmarked = kept.size;
      yield* asked.note(threadId, "message:1", limited);
      yield* asked.note(threadId, "message:2", desk);
      const first = run(1, 10);
      const heard = {
        unmarked,
        first: yield* at(first),
        queued: yield* at(first, run(2, null, "queued")),
        second: yield* at(first, run(2, 20)),
        woken: yield* at(first, run(3, 30)),
        startedLater: yield* at(run(1, 40, "running"), run(2, 20)),
      };
      yield* asked.note(threadId, "run:2", limited);
      const answered = yield* at(first, run(2, 20, "running"));
      for (let more = 0; more < 250; more++) yield* asked.note(threadId, `more:${more}`, desk);
      const most = kept.size;
      const [noted = ""] = kept.keys();
      yield* asked.note(threadId, noted, limited);
      const command = { commandId: CommandId.make("command:a b/c:1") };
      const task = Asked.taskOf(derive.delegatedTaskThread(command));
      return {
        most,
        again: kept.get(noted),
        task: task === derive.delegatedTaskNode(command),
        ...heard,
        answered,
      };
    }).pipe(Effect.provideService(Store.Storage, storage as unknown as Store.Storage["Service"])),
  );
  expect(from).toEqual({
    unmarked: 0,
    first: phone,
    queued: phone,
    second: undefined,
    woken: phone,
    startedLater: phone,
    answered: phone,
    most: 200,
    again: expect.objectContaining({ from: phone }),
    task: true,
  });
});
