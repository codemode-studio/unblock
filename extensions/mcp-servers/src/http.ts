import * as McpClient from "effect/ai/McpClient";
import * as McpProtocol from "effect/ai/McpProtocol";
import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpClient, HttpClientError } from "effect/http";
import * as Tracer from "effect/Tracer";

import { Redirected, type Remote } from "./runtime.ts";

const notFollowing: RequestInit = { redirect: "manual" };

/**
 * The client an HTTP server is reached through: a redirect fails the request instead of being
 * followed, so a header's secret goes only to the URL a person named, and no trace header
 * leaves the machine.
 */
const client = Effect.map(HttpClient.HttpClient, (base) =>
  HttpClient.transform(base, (response, request) =>
    response.pipe(
      Effect.flatMap((answered) => {
        if (answered.status < 300 || answered.status >= 400) return Effect.succeed(answered);
        const location = answered.headers.location;
        const target = location === undefined ? null : URL.parse(location, request.url);
        return Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({
              request,
              description: "MCP server redirected",
              cause: new Redirected(target === null ? "an address it did not give" : target.origin),
            }),
          }),
        );
      }),
      Effect.provideService(FetchHttpClient.RequestInit, notFollowing),
      Effect.provideService(Tracer.DisablePropagation, true),
    ),
  ),
).pipe(Effect.provide(FetchHttpClient.layer));

export const transport = (remote: Remote, maxMessageBytes: number) =>
  Effect.flatMap(client, (http) =>
    McpClient.http({
      url: remote.url,
      headers: remote.headers,
      protocol: McpProtocol.v2025_06_18,
      maxMessageBytes,
    }).pipe(Effect.provideService(HttpClient.HttpClient, http)),
  );
