import * as NodeHttp from "node:http";

import { ProviderInstanceId, ThreadId } from "@unblock/orchestration-contracts";
import { EMPTY_MCP_PROVIDER_SESSION_TOOLS } from "@unblock/provider-core/server/mcpSession";
import * as Effect from "effect/Effect";
import { expect, it } from "vite-plus/test";

import * as McpGateway from "./McpGateway.ts";
import { makeStdioRoute } from "./StdioMcp.ts";

const session = (name: string) => ({
  enabled: false,
  providerInstanceId: ProviderInstanceId.make("claudeAgent"),
  threadId: ThreadId.make(`thread:${name}`),
  credentialId: `credential:${name}`,
  endpoint: "http://127.0.0.1:1/mcp",
  authorizationHeader: `Bearer ${name}`,
  tools: EMPTY_MCP_PROVIDER_SESSION_TOOLS,
});

const status = (url: string, headers: NodeHttp.OutgoingHttpHeaders, body?: string) =>
  Effect.promise(
    () =>
      new Promise<number | undefined>((resolve, reject) => {
        const request = NodeHttp.request(url, { method: "POST", headers }, (response) => {
          response.resume();
          resolve(response.statusCode);
        });
        request.on("error", reject);
        request.end(
          body ?? JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
        );
      }),
  );

it("answers a server's route only to the session it was made for, and to nobody once that session is revoked", async () => {
  const seen = await Effect.gen(function* () {
    const gateway = yield* McpGateway.McpGateway;
    const [mine, other] = [session("mine"), session("other")];
    yield* gateway.route(mine);
    yield* gateway.route(other);
    const routes = yield* gateway.stdio(mine.threadId, mine.credentialId);
    const route = yield* makeStdioRoute(
      {
        name: "notes",
        transport: { type: "stdio", command: "none", args: [], env: [] },
        fromClaude: true,
      },
      () => {
        throw new Error("Nothing here calls a tool.");
      },
      { handshake: { capabilities: { tools: {} } }, stateless: false, pages: {} },
      () => "session",
      Effect.void,
    );
    routes?.set("~notes", route);
    const url = `${yield* gateway.endpoint}/up/~notes`;
    const authorization = mine.authorizationHeader;
    const before = {
      mine: yield* status(url, { authorization }),
      other: yield* status(url, { authorization: other.authorizationHeader }),
      nobody: yield* status(url, {}),
      page: yield* status(url, { authorization, origin: "https://example.com" }),
      rebound: yield* status(url, { authorization, host: "example.com" }),
      tooLong: yield* status(url, { authorization }, " ".repeat(8 * 1024 * 1024 + 1)),
    };
    yield* gateway.revokeCredential(mine.credentialId);
    return { ...before, revoked: yield* status(url, { authorization }) };
  }).pipe(Effect.provide(McpGateway.layer), Effect.scoped, Effect.runPromise);

  expect(seen).toEqual({
    mine: 200,
    other: 404,
    nobody: 404,
    page: 403,
    rebound: 403,
    tooLong: 413,
    revoked: 404,
  });
});
