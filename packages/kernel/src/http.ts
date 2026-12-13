import type { Caller } from "@unblock/contracts/caller";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as McpServer from "effect/ai/McpServer";

import { Commands } from "./commands.ts";
import { Credentials } from "./credentials.ts";
import { ExtensionHost } from "./extension-host.ts";
import * as McpTools from "./mcp-tools.ts";
import { Start } from "./start.ts";

/** Who sent the request, as its bearer token says. It is the ceiling for everything the request runs. */
export class RequestCaller extends Context.Service<RequestCaller, Caller>()(
  "unblock/kernel/Http/RequestCaller",
) {}

/** Whether the request asked for the short tool list, by `McpTools.EXPOSURE_HEADER`. */
class ShortToolList extends Context.Service<ShortToolList, boolean>()(
  "unblock/kernel/Http/ShortToolList",
) {}

/** The tools the request named, by `McpTools.NAMED_TOOLS_HEADER`, to be listed only those. */
class NamedTools extends Context.Service<NamedTools, ReadonlySet<string> | undefined>()(
  "unblock/kernel/Http/NamedTools",
) {}

const forbidden = (message: string) => HttpServerResponse.text(message, { status: 403 });

const unauthorized = HttpServerResponse.text(
  "This needs a bearer token the kernel issued, in the Authorization header.",
  { status: 401, headers: { "www-authenticate": "Bearer" } },
);

/**
 * Refuses a request that did not name this server as its host or came from a
 * web page, then one without a live bearer token, before MCP reads it.
 */
const Guard = HttpRouter.middleware<{ provides: RequestCaller | ShortToolList | NamedTools }>()(
  Effect.gen(function* () {
    const credentials = yield* Credentials;
    const { address } = yield* HttpServer.HttpServer;
    const port = address._tag === "UnixPathAddress" ? undefined : address.port;
    const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
    return (httpEffect) =>
      Effect.gen(function* () {
        const { headers } = yield* HttpServerRequest.HttpServerRequest;
        if (!hosts.includes(headers.host ?? "")) {
          return forbidden(`The Host header must be one of ${hosts.join(", ")}.`);
        }
        if (headers.origin !== undefined) {
          return forbidden("Web pages may not call the kernel.");
        }
        const token = /^Bearer (\S+)$/i.exec(headers.authorization ?? "")?.[1];
        const caller = token === undefined ? undefined : yield* credentials.resolve(token);
        if (caller === undefined) return unauthorized;
        return yield* httpEffect.pipe(
          Effect.provideService(RequestCaller, caller),
          Effect.provideService(
            ShortToolList,
            McpTools.asksShortList(headers[McpTools.EXPOSURE_HEADER]),
          ),
          Effect.provideService(
            NamedTools,
            McpTools.namedTools(headers[McpTools.NAMED_TOOLS_HEADER]),
          ),
        );
      });
  }),
);

const tools = Layer.unwrap(
  Effect.gen(function* () {
    const commands = yield* Commands;
    const start = yield* Start;
    const afterStart = <A, E>(self: (caller: Caller) => Effect.Effect<A, E>) =>
      Effect.flatMap(RequestCaller, (caller) => start.gate(caller.thread ?? "mcp", self(caller)));
    return McpTools.tools<RequestCaller | ShortToolList | NamedTools>({
      list: afterStart(() => commands.list),
      listed: afterStart(commands.listFor),
      level: Effect.map(RequestCaller, (caller) => caller.level),
      short: Effect.service(ShortToolList),
      named: Effect.service(NamedTools),
      invoke: (id, input) => afterStart((caller) => commands.invoke(id, input, caller)),
    });
  }),
);

const toolChanges = Layer.effectDiscard(
  Effect.gen(function* () {
    const host = yield* ExtensionHost;
    yield* Effect.forkScoped(McpTools.notifyChanges(host.watch));
  }),
);

/**
 * The kernel's HTTP server, on whatever `HttpServer` the caller provides: the
 * commands exposed to agents as MCP tools at `/mcp`, each call made as the
 * request's bearer.
 */
export const layer = HttpRouter.serve(
  toolChanges.pipe(
    Layer.provideMerge(
      McpServer.layerHttp({ ...McpTools.server, path: "/mcp", registrations: tools }),
    ),
    Layer.provide(Guard.layer),
  ),
  { disableLogger: true, disableListenLog: true },
);
