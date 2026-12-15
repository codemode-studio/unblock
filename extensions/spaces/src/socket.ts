import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";

import { DEFAULT_SPACE } from "./model.ts";

const SOCKET_PATH_MOST = process.platform === "darwin" ? 103 : 107;
const fits = (socket: string) => Buffer.byteLength(socket) <= SOCKET_PATH_MOST;

/** Computes the kernel socket path for `space` under `home`, matching `apps/cli/src/paths.ts`. */
export const socketForSpace = (home: string, space: string): string => {
  let realHome = NodePath.resolve(home);
  try {
    realHome = NodeFS.realpathSync(home);
  } catch {}
  const key = space === DEFAULT_SPACE ? realHome : `${realHome}\0${space}`;
  const hash = NodeCrypto.createHash("sha256").update(key).digest("hex").slice(0, 16);
  const under = (base: string) =>
    NodePath.join(base, `un-${NodeOS.userInfo().uid}`, `${hash}.sock`);
  const runtime = process.env.XDG_RUNTIME_DIR;
  if (runtime !== undefined && runtime !== "") return under(runtime);
  const temporary = under(NodeOS.tmpdir());
  return fits(temporary) ? temporary : under("/tmp");
};

export type SocketState = "listening" | "stopped" | "unknown";

/**
 * Probes whether a kernel accepts connections on `socket`, returning `"unknown"`
 * on ambiguous errors or timeouts so callers fail closed before destructive actions.
 */
export const probeSocket = (socket: string): Effect.Effect<SocketState> =>
  Effect.suspend(() => {
    try {
      if (!NodeFS.lstatSync(socket).isSocket()) return Effect.succeed("unknown" as const);
    } catch (error) {
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      return Effect.succeed(code === "ENOENT" ? ("stopped" as const) : ("unknown" as const));
    }
    return Effect.callback<SocketState>((resume) => {
      const connection = NodeNet.connect(socket);
      let settled = false;
      const done = (state: SocketState) => {
        if (settled) return;
        settled = true;
        connection.destroy();
        resume(Effect.succeed(state));
      };
      connection.once("connect", () => done("listening"));
      connection.once("error", (error: NodeJS.ErrnoException) =>
        done(error.code === "ECONNREFUSED" || error.code === "ENOENT" ? "stopped" : "unknown"),
      );
      connection.setTimeout(500, () => done("unknown"));
      return Effect.sync(() => {
        if (!settled) connection.destroy();
      });
    });
  });

export const isSocketListening = (socket: string): Effect.Effect<boolean> =>
  Effect.map(probeSocket(socket), (state) => state === "listening");
