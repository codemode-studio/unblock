import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { promisify } from "node:util";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderSessionId, ThreadId } from "@unblock/orchestration-contracts";
import { ProviderEventLoggers } from "@unblock/provider-core/server/ProviderEventLoggers";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";

import {
  ClaudeAgentSdkQueryRunner,
  makeLayerQueryRunner,
} from "../orchestration/Adapters/ClaudeAdapter.ts";
import * as PortScanner from "../preview/PortScanner.ts";

const SESSION = "11111111-1111-4111-8111-111111111111";
const WORKER = NodeURL.fileURLToPath(new URL("../claude-history-worker.ts", import.meta.url));

let config: string;
beforeEach(() => {
  config = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "un-claude-history-"));
});
afterEach(() => NodeFS.rmSync(config, { recursive: true, force: true }));

const entry = (uuid: string, parentUuid: string | null, message: object) =>
  JSON.stringify({
    type: parentUuid === null ? "user" : "assistant",
    uuid,
    parentUuid,
    sessionId: SESSION,
    cwd: "/repo",
    isSidechain: false,
    timestamp: "2026-10-01T00:00:00.000Z",
    message,
  });

it("forks a Claude session kept in an account's own folder", async () => {
  const sessions = NodePath.join(config, "projects", "-repo");
  NodeFS.mkdirSync(sessions, { recursive: true });
  const asked = "aaaaaaaa-0000-4000-8000-000000000001";
  NodeFS.writeFileSync(
    NodePath.join(sessions, `${SESSION}.jsonl`),
    [
      entry(asked, null, { role: "user", content: "hello" }),
      entry("aaaaaaaa-0000-4000-8000-000000000002", asked, {
        role: "assistant",
        content: [{ type: "text", text: "hi" }],
      }),
    ].join("\n"),
  );

  const forked = await Effect.runPromise(
    Effect.gen(function* () {
      const runner = yield* ClaudeAgentSdkQueryRunner;
      return yield* runner.forkSession({
        sessionId: SESSION,
        options: { dir: "/repo" },
        environment: {
          ...process.env,
          CLAUDE_CONFIG_DIR: config,
          UNBLOCK_CLAUDE_SDK: "file:///someone/elses.mjs",
        },
        threadId: ThreadId.make("thread-fork"),
        providerSessionId: ProviderSessionId.make("session-fork"),
      });
    }).pipe(
      Effect.provide(
        makeLayerQueryRunner().pipe(
          Layer.provide(PortScanner.layerTest),
          Layer.provide(
            Layer.succeed(ProviderEventLoggers, { native: undefined, canonical: undefined }),
          ),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
      Effect.scoped,
    ),
  );

  expect(forked.sessionId).not.toBe(SESSION);
  const copy = NodeFS.readFileSync(NodePath.join(sessions, `${forked.sessionId}.jsonl`), "utf8");
  expect(copy).toContain('"content":"hello"');
  expect(copy).toContain('"text":"hi"');
});

it("reads history with the SDK Unblock fetched, when it came without one", async () => {
  const sdk = NodePath.join(config, "sdk.mjs");
  NodeFS.writeFileSync(
    sdk,
    `export const forkSession = undefined, getSubagentMessages = undefined;
export const getSessionMessages = async (session) => [{ session, from: "the fetched one" }];`,
  );
  const { stdout } = await promisify(NodeChildProcess.execFile)(
    process.execPath,
    [WORKER, "getSessionMessages", SESSION, "{}"],
    { env: { ...process.env, UNBLOCK_CLAUDE_SDK: NodeURL.pathToFileURL(sdk).href } },
  );
  expect(JSON.parse(stdout)).toEqual([{ session: SESSION, from: "the fetched one" }]);
});
