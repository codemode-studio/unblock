// Stand-in for T3 Code's apps/server/src/telemetry/toolNames.ts at commit b8dbec2cb908aaee156880c5237606370132cce8.
// Usage analytics are not reported in this build, so no tool name is counted.

export const toolNameKey = (_toolName: string | null): string => "other";

export const countToolNames = (_keys: Iterable<string>): Readonly<Record<string, number>> => ({});
