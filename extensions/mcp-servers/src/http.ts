import type { Command } from "@unblock/sdk";
import * as McpClient from "effect/ai/McpClient";
import * as McpProtocol from "effect/ai/McpProtocol";
import * as Effect from "effect/Effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  type HttpClientResponse,
} from "effect/http";
import * as Tracer from "effect/Tracer";

import { Halted, type Remote } from "./runtime.ts";

const notFollowing: RequestInit = { redirect: "manual" };

const halted = (request: HttpClientRequest.HttpClientRequest, reason: string) =>
  new HttpClientError.HttpClientError({
    reason: new HttpClientError.TransportError({
      request,
      description: "MCP request halted",
      cause: new Halted(reason),
    }),
  });

const isRefusal = ({ status }: HttpClientResponse.HttpClientResponse) =>
  status === 401 || status === 403;

/** Sends each request once, signed in if a person did, and never where a redirect points. */
const clientFor = (server: string, { authorization }: Remote) =>
  Effect.map(HttpClient.HttpClient, (base) =>
    HttpClient.transform(base, (_, request) => {
      const send = (token: string | undefined) =>
        base.execute(token === undefined ? request : HttpClientRequest.bearerToken(request, token));
      const heard = <A>(effect: Effect.Effect<A, Command.Failure>) =>
        Effect.mapError(effect, ({ reason }) => halted(request, reason));
      const signed =
        authorization === undefined
          ? send(undefined)
          : Effect.gen(function* () {
              const token = yield* heard(authorization.token);
              const first = yield* send(token);
              if (!isRefusal(first)) return first;
              const again = yield* heard(
                authorization.refused({
                  status: first.status,
                  challenge: first.headers["www-authenticate"],
                  sent: token,
                  isRetry: false,
                }),
              );
              if (again === undefined) return first;
              const second = yield* send(again);
              if (isRefusal(second)) {
                yield* heard(
                  authorization.refused({
                    status: second.status,
                    challenge: second.headers["www-authenticate"],
                    sent: again,
                    isRetry: true,
                  }),
                );
              }
              return second;
            });
      return signed.pipe(
        Effect.flatMap((answered) => {
          if (answered.status < 300 || answered.status >= 400) return Effect.succeed(answered);
          const location = answered.headers.location;
          const target = location === undefined ? null : URL.parse(location, request.url);
          const elsewhere = target === null ? "an address it did not give" : target.origin;
          return Effect.fail(
            halted(
              request,
              `${server} redirected its request to ${elsewhere}, which is not followed, so its headers go only where a person named. A person can set its url to where it answers with mcp-servers.set.`,
            ),
          );
        }),
        Effect.provideService(FetchHttpClient.RequestInit, notFollowing),
        Effect.provideService(Tracer.DisablePropagation, true),
      );
    }),
  ).pipe(Effect.provide(FetchHttpClient.layer));

export const transport = (server: string, remote: Remote, maxMessageBytes: number) =>
  Effect.flatMap(clientFor(server, remote), (http) =>
    McpClient.http({
      url: remote.url,
      headers: remote.headers,
      protocol: McpProtocol.v2025_06_18,
      maxMessageBytes,
    }).pipe(Effect.provideService(HttpClient.HttpClient, http)),
  );
