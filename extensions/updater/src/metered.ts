import { execFile } from "node:child_process";

import * as Effect from "effect/Effect";

const NETWORK_MANAGER = [
  "get-property",
  "org.freedesktop.NetworkManager",
  "/org/freedesktop/NetworkManager",
  "org.freedesktop.NetworkManager",
  "Metered",
];

/** Whether NetworkManager says, or guesses, that this connection is paid for by the byte. */
export const metered = Effect.callback<boolean>((resume) => {
  if (process.platform !== "linux") return resume(Effect.succeed(false));
  execFile("busctl", NETWORK_MANAGER, { timeout: 5_000 }, (error, out) =>
    resume(Effect.succeed(error === null && /^u [13]$/.test(out.trim()))),
  );
});
