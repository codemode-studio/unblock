/** A tool call an agent finished, the same for every provider: a shell command, or another tool. */
export type ToolCall = {
  readonly startedAt: number;
  readonly output: unknown;
} & (
  | { readonly type: "shell"; readonly command: string }
  | { readonly type: "tool"; readonly name: string; readonly input: unknown }
);
