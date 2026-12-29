import { spawn } from "node:child_process";
import * as NodeNet from "node:net";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Ssh from "./ssh.ts";

interface Listening {
  readonly server: NodeNet.Server;
  readonly open: Set<{ readonly end: () => void }>;
}

export class ForwardFailed extends Schema.TaggedError<ForwardFailed>()("ForwardFailed", {
  port: Schema.Int,
  message: Schema.String,
}) {}

/** SSH could open no channel to the port there: the kernel isn't running. */
const CLOSED =
  /open failed|connect failed|Connection refused|forwarding request failed|Session open refused/;

/**
 * Listens on 127.0.0.1:`port` here until the scope closes and carries each
 * connection to 127.0.0.1:`remotePort` there through `ssh -W`. The link's own
 * pinned TLS runs inside. When nothing answers there, `wake` starts the kernel
 * and the connection is tried once more, before any byte has moved.
 */
export const serve = (options: {
  readonly host: Ssh.Target;
  readonly port: number;
  readonly remotePort: number;
  readonly wake: () => Promise<unknown>;
}) =>
  Effect.acquireRelease(
    Effect.callback<Listening, ForwardFailed>((resume) => {
      const open = new Set<{ readonly end: () => void }>();
      /** Carries one connection; what it sent before anything answered is sent again on a retry. */
      const accept = (socket: NodeNet.Socket) => {
        const early: Array<Buffer> = [];
        let answered = false;
        let child: ReturnType<typeof spawn> | undefined;
        const entry = {
          end: () => {
            child?.kill();
            socket.destroy();
          },
        };
        open.add(entry);
        socket.on("data", (chunk: Buffer) => {
          if (!answered) early.push(chunk);
          if (child?.stdin?.write(chunk) === false) socket.pause();
        });
        socket.on("error", () => entry.end());
        socket.on("close", () => {
          open.delete(entry);
          child?.kill();
        });
        const dial = (again: boolean) => {
          socket.resume();
          const current = spawn(
            "ssh",
            Ssh.args(options.host, ["-W", `127.0.0.1:${options.remotePort}`]),
            { stdio: ["pipe", "pipe", "pipe"] },
          );
          child = current;
          let said = "";
          current.stderr.on("data", (chunk: Buffer) => {
            said = (said + chunk.toString("utf8")).slice(-2048);
          });
          current.stdout.on("data", (chunk: Buffer) => {
            answered = true;
            early.length = 0;
            if (!socket.write(chunk)) current.stdout.pause();
          });
          socket.on("drain", () => current.stdout.resume());
          current.stdin.on("drain", () => socket.resume());
          current.stdin.on("error", () => {});
          for (const chunk of early) current.stdin.write(chunk);
          current.on("error", () => socket.destroy());
          current.on("close", (code) => {
            if (!answered && again && code !== 0 && CLOSED.test(said) && !socket.destroyed) {
              options.wake().then(
                () => (socket.destroyed ? undefined : dial(false)),
                () => socket.destroy(),
              );
              return;
            }
            socket.end();
          });
        };
        dial(true);
      };
      const server = NodeNet.createServer(accept);
      server.once("error", (error: NodeJS.ErrnoException) =>
        resume(
          Effect.fail(
            new ForwardFailed({
              port: options.port,
              message:
                error.code === "EADDRINUSE"
                  ? `Port ${options.port} here is taken, so ${Ssh.label(options.host)} can't be reached through it. Run ssh.provision for ${Ssh.label(options.host)} again to pick another.`
                  : `Couldn't listen on port ${options.port} for ${Ssh.label(options.host)}: ${error.message}`,
            }),
          ),
        ),
      );
      server.listen(options.port, "127.0.0.1", () => resume(Effect.succeed({ server, open })));
    }),
    ({ server, open }) =>
      Effect.promise(
        () =>
          new Promise<void>((done) => {
            for (const entry of open) entry.end();
            server.close(() => done());
          }),
      ),
  );

/** A port nothing listens on here right now. */
export const freePort = Effect.callback<number>((resume) => {
  const server = NodeNet.createServer();
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    server.close(() => resume(Effect.succeed(port)));
  });
});
