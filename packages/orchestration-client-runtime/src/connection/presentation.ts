// Stand-in for T3 Code's packages/client-runtime/src/connection/presentation.ts at commit 2623dbd0db00159e7a35cfc05083456140dd3a5b.
// Only the phase type; a kernel has no connection of its own to present.

export type EnvironmentConnectionPhase =
  | "available"
  | "offline"
  | "connecting"
  | "reconnecting"
  | "connected"
  | "error"
  | "unsupported";
