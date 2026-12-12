import { DeviceId } from "@unblock/contracts/machine";
import {
  type EnvironmentId,
  type OrchestrationV2LinkOrigin,
  ThreadId,
} from "@unblock/orchestration-contracts";
import * as ThreadFolders from "@unblock/orchestration/host/threadFolders";
import * as ProjectionStore from "@unblock/orchestration/orchestration-v2/ProjectionStore";
import { ExtensionPoint } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as Workspaces from "./Workspaces.ts";

const decodeDevice = Schema.decodeUnknownEffect(DeviceId);
const decodeThreadId = Schema.decodeUnknownEffect(ThreadId);

const originOf = (linkOrigin: OrchestrationV2LinkOrigin | undefined) =>
  linkOrigin === undefined || linkOrigin.adopted === true
    ? Effect.succeed({})
    : Effect.map(decodeDevice(linkOrigin.sessionId), (link) => ({
        origin: { link, label: linkOrigin.label },
      }));

/** Who a thread's agent calls the kernel as: the thread's access mode now, and the link that started it. */
export const agentCaller =
  (projections: ProjectionStore.ProjectionStoreV2["Service"], machine: EnvironmentId) =>
  (threadId: ThreadId) =>
    Effect.flatMap(projections.getThread(threadId), (thread) =>
      Effect.map(originOf(thread.linkOrigin), (origin) => ({
        who: "agent" as const,
        thread: threadId,
        machine,
        level: thread.runtimeMode,
        ...origin,
      })),
    );

/** Offers every extension a thread's folder and its agent, such as the terminal to start a shell there. */
export const register = (machine: EnvironmentId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const callerOf = agentCaller(yield* ProjectionStore.ProjectionStoreV2, machine);
    const implementation: Workspaces.Implementation = {
      thread: (threadId) =>
        Effect.gen(function* () {
          const [folder] = yield* ThreadFolders.ofThread(threadId);
          if (folder === undefined) return undefined;
          const agent = yield* callerOf(yield* decodeThreadId(threadId));
          return { folder, agent };
        }).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.orElseSucceed(() => undefined),
        ),
    };
    yield* ExtensionPoint.offer(Workspaces.point, {
      descriptor: { title: "Threads" },
      implementation,
    });
  });
