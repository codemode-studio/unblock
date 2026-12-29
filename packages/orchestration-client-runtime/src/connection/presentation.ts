// Stand-in for T3 Code's packages/client-runtime/src/connection/presentation.ts at commit b8dbec2cb908aaee156880c5237606370132cce8.
// Only the phase type; a kernel has no connection of its own to present.

export type EnvironmentConnectionPhase =
  | "available"
  | "offline"
  | "connecting"
  | "reconnecting"
  | "connected"
  | "error"
  | "unsupported";
