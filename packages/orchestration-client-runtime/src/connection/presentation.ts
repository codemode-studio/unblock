// Stand-in for T3 Code's packages/client-runtime/src/connection/presentation.ts at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Only the phase type; a kernel has no connection of its own to present.

export type EnvironmentConnectionPhase =
  | "available"
  | "offline"
  | "connecting"
  | "reconnecting"
  | "connected"
  | "error"
  | "unsupported";
