import type { KeyId, ShortCode } from "@unblock/contracts/machine";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";

/** The two ends of one TLS session, as TLS proved them, and that session's `CODE_LABEL` exporter. */
export interface Session {
  readonly client: KeyId;
  readonly server: KeyId;
  readonly exporter: Uint8Array;
}

/**
 * The library, loaded when a code is first proved: it is 435 KB of WebAssembly, and most kernels
 * never see a code.
 */
const opaque = Effect.promise(async () => {
  const library = await import("@serenity-kit/opaque");
  await library.ready;
  return library;
});

/**
 * Stretching slows down whoever steals a server's record. Here the record lives for one exchange
 * in the memory that also holds the code, so Argon2id runs at its least.
 */
const keyStretching = {
  "argon2id-custom": { iterations: 1, memory: 8, parallelism: 1 },
} as const;
const userIdentifier = "unblock-code-1";

/**
 * Naming both keys and the session as OPAQUE's identities is what stops someone in the middle: a
 * proof made for one TLS session fails in any other, even with the right code. TLS 1.3's exporter
 * alone leaves out the client's certificate.
 */
const identifiersOf = ({ client, server, exporter }: Session) => {
  const session = Base64Url.encode(exporter);
  return {
    client: `unblock-code-1 client ${client} ${session}`,
    server: `unblock-code-1 server ${server} ${session}`,
  };
};

/** What the library throws at a message it can't read, as a failed proof. */
const readable = <A>(step: () => A) =>
  Effect.try({ try: step, catch: () => "unreadable" as const });

/** The side that types the code starts: `start` tells nothing about the code. */
export const start = (code: ShortCode) =>
  Effect.map(opaque, ({ client }) => {
    const { clientLoginState, startLoginRequest } = client.startLogin({ password: code });
    return { state: clientLoginState, start: startLoginRequest };
  });

/**
 * The side that shows the code answers one `start`. The other end can check one guess with the
 * answer, so a try is spent by giving it, whatever comes back.
 */
export const challenge = (code: ShortCode, started: string, session: Session) =>
  Effect.flatMap(opaque, ({ client, server }) =>
    readable(() => {
      const identifiers = identifiersOf(session);
      const serverSetup = server.createSetup();
      const request = client.startRegistration({ password: code });
      const { registrationResponse } = server.createRegistrationResponse({
        serverSetup,
        userIdentifier,
        registrationRequest: request.registrationRequest,
      });
      const { registrationRecord } = client.finishRegistration({
        password: code,
        clientRegistrationState: request.clientRegistrationState,
        registrationResponse,
        identifiers,
        keyStretching,
      });
      const { serverLoginState, loginResponse } = server.startLogin({
        serverSetup,
        userIdentifier,
        registrationRecord,
        startLoginRequest: started,
        identifiers,
      });
      return { state: serverLoginState, response: loginResponse };
    }),
  );

/** The proof to send back, or undefined when the other end of `session` doesn't know the code. */
export const finish = (code: ShortCode, state: string, response: string, session: Session) =>
  Effect.flatMap(opaque, ({ client }) =>
    readable(
      () =>
        client.finishLogin({
          clientLoginState: state,
          loginResponse: response,
          password: code,
          identifiers: identifiersOf(session),
          keyStretching,
        })?.finishLoginRequest,
    ),
  ).pipe(Effect.orElseSucceed(() => undefined));

/** Whether `finished` proves that the other end of `session` knows the code. */
export const proves = (state: string, finished: string, session: Session) =>
  Effect.flatMap(opaque, ({ server }) =>
    readable(() => {
      server.finishLogin({
        serverLoginState: state,
        finishLoginRequest: finished,
        identifiers: identifiersOf(session),
      });
      return true;
    }),
  ).pipe(Effect.orElseSucceed(() => false));
