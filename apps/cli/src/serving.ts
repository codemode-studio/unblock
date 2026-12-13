import * as NodeNet from "node:net";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class KernelAlreadyRunning extends Schema.TaggedError<KernelAlreadyRunning>()(
  "KernelAlreadyRunning",
  { socket: Schema.String },
) {
  override get message() {
    return `A kernel is already running on ${this.socket}.`;
  }
}

export const isListening = (socket: string) =>
  Effect.promise(
    () =>
      new Promise<boolean>((resolve) => {
        const connection = NodeNet.connect(socket);
        connection.once("connect", () => {
          connection.destroy();
          resolve(true);
        });
        connection.once("error", () => resolve(false));
      }),
  );

/** What `serve --detach` hears from the kernel it started once that kernel answers on its socket. */
export const READY = "unblock-kernel-ready";

/** The file a detached kernel logs to; `serve --detach` sets it for the kernel it starts. */
export const LOG_FILE_ENV = "UNBLOCK_LOG_FILE";

/** How long a stop may run before the kernel gives up on it and exits with code 1. */
export const STOP_LIMIT_MS = 60_000;

/** How the line a kernel logs as it gives up on a stop begins. */
export const GAVE_UP = "Gave up stopping";

/** The line a kernel logs as it gives up on a stop `elapsedMs` in, naming what was still unloading. */
export const gaveUp = (elapsedMs: number, unloading: ReadonlyArray<string>) =>
  `${GAVE_UP} after ${Math.round(elapsedMs / 1000)} seconds, with ${
    unloading.length === 0 ? "no extension" : unloading.join(", ")
  } still unloading.`;
