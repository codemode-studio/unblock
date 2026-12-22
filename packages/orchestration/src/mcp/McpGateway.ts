// Stand-in for T3 Code's apps/server/src/mcp/McpGateway.ts at commit 2623dbd0db00159e7a35cfc05083456140dd3a5b.
// Only the command servers Claude's own config names are proxied, so they start on first use. HTTP servers
// keep the address and sign-in they were given, and the mcp-servers extension runs Unblock's own. Routes
// are answered on a loopback listener of the gateway's own, which opens with the first of them.

import * as NodeHttp from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import type { ProviderInstanceId, ThreadId } from "@unblock/orchestration-contracts";
import type { McpProviderSessionTools } from "@unblock/provider-core/server/mcpSession";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { StdioRoutes } from "./StdioMcp.ts";

/** JSON-RPC requests are small; a body past this is not one an MCP client sends. */
const MAX_REQUEST_BYTES = 8 * 1024 * 1024;
const ROUTE_PREFIX = "/up/";

export interface McpGatewayRouteInput {
  readonly enabled: boolean;
  readonly providerInstanceId: ProviderInstanceId;
  readonly threadId: ThreadId;
  readonly credentialId: string;
  readonly endpoint: string;
  readonly authorizationHeader: string;
  readonly tools: McpProviderSessionTools;
}

export class McpGateway extends Context.Service<
  McpGateway,
  {
    /** Records the session a thread's routes belong to; its tools come back unchanged. */
    readonly route: (input: McpGatewayRouteInput) => Effect.Effect<McpProviderSessionTools>;
    readonly stdio: (
      threadId: ThreadId,
      credentialId: string,
    ) => Effect.Effect<StdioRoutes | undefined>;
    /** Where the routes answer, each under `/up/<id>`; undefined when the listener could not open. */
    readonly endpoint: Effect.Effect<string | undefined>;
    readonly signInRequired: (threadId: ThreadId, name: string) => Effect.Effect<boolean>;
    readonly forgetThread: (threadId: ThreadId) => Effect.Effect<void>;
    readonly revokeCredential: (credentialId: string) => Effect.Effect<void>;
  }
>()("un/mcp/McpGateway") {}

interface Binding {
  readonly credentialId: string;
  readonly authorizationHeader: string;
  readonly stdio: StdioRoutes;
}

const empty = (status: number) => HttpServerResponse.empty({ status });

/** Reads at most `MAX_REQUEST_BYTES`, whatever Content-Length claims; undefined for a longer body. */
const readBounded = (request: HttpServerRequest.HttpServerRequest) =>
  Effect.suspend(() => {
    const chunks: Array<Uint8Array> = [];
    let size = 0;
    return request.stream.pipe(
      Stream.takeWhile((chunk) => (size += chunk.byteLength) <= MAX_REQUEST_BYTES),
      Stream.runForEach((chunk) => Effect.sync(() => chunks.push(chunk))),
      Effect.map(() =>
        size > MAX_REQUEST_BYTES ? undefined : new Uint8Array(Buffer.concat(chunks)),
      ),
    );
  });

const make = Effect.gen(function* () {
  const scope = yield* Effect.scope;
  const bindings = new Map<ThreadId, Binding>();

  const removeWhere = (drop: (threadId: ThreadId, binding: Binding) => boolean) =>
    Effect.sync(() => {
      for (const [threadId, binding] of bindings) {
        if (!drop(threadId, binding)) continue;
        bindings.delete(threadId);
        binding.stdio.closeWhere(() => true);
      }
    });

  /** The route a request may reach: one of the session whose bearer it carries. */
  const find = (id: string, authorization: string | undefined) => {
    for (const { authorizationHeader, stdio } of bindings.values()) {
      if (authorizationHeader === authorization) return stdio.get(id);
    }
    return undefined;
  };

  const handle = (host: string) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const { headers, method, url } = request;
      if (headers.host !== host || headers.origin !== undefined) return empty(403);
      if (method !== "POST" && method !== "GET" && method !== "DELETE") return empty(405);
      const id = url.startsWith(ROUTE_PREFIX) ? url.slice(ROUTE_PREFIX.length) : "";
      if (find(id, headers.authorization) === undefined) return empty(404);
      const body = method === "POST" ? yield* readBounded(request) : undefined;
      if (method === "POST" && body === undefined) return empty(413);
      const route = find(id, headers.authorization);
      return route === undefined
        ? empty(404)
        : yield* route.handle(method, headers["mcp-session-id"], body);
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not answer an MCP server's client", cause).pipe(
          Effect.as(empty(502)),
        ),
      ),
    );

  const endpoint = yield* Effect.cached(
    Effect.gen(function* () {
      const node = NodeHttp.createServer();
      const server = yield* NodeHttpServer.make(() => node, {
        host: "127.0.0.1",
        port: 0,
        disablePreemptiveShutdown: true,
      });
      const { address } = server;
      if (address._tag === "UnixPathAddress") return undefined;
      const host = `127.0.0.1:${address.port}`;
      yield* server.serve(handle(host));
      yield* Effect.addFinalizer(() => Effect.sync(() => node.closeAllConnections()));
      return `http://${host}`;
    }).pipe(
      Scope.provide(scope),
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not listen for Claude's MCP servers", cause).pipe(
          Effect.as(undefined),
        ),
      ),
    ),
  );
  yield* Effect.addFinalizer(() => removeWhere(() => true));

  return McpGateway.of({
    route: ({ threadId, credentialId, authorizationHeader, tools }) =>
      Effect.gen(function* () {
        if (bindings.get(threadId)?.credentialId !== credentialId) {
          yield* removeWhere((bound) => bound === threadId);
          bindings.set(threadId, { credentialId, authorizationHeader, stdio: new StdioRoutes() });
        }
        return tools;
      }),
    stdio: (threadId, credentialId) =>
      Effect.sync(() => {
        const binding = bindings.get(threadId);
        return binding?.credentialId === credentialId ? binding.stdio : undefined;
      }),
    endpoint,
    signInRequired: () => Effect.succeed(false),
    forgetThread: (threadId) => removeWhere((bound) => bound === threadId),
    revokeCredential: (credentialId) =>
      removeWhere((_, binding) => binding.credentialId === credentialId),
  });
});

export const layer = Layer.effect(McpGateway, make);
