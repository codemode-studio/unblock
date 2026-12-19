declare module "*inspector.mjs" {
  export type InspectorCall = (
    method: string,
    params?: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;

  export function headlessDisplay(
    env?: NodeJS.ProcessEnv,
  ): Promise<{ readonly env: NodeJS.ProcessEnv } & AsyncDisposable>;

  export function withApp(
    args: ReadonlyArray<string>,
    out: string,
    drive: (call: InspectorCall) => Promise<void>,
    env?: NodeJS.ProcessEnv,
    profile?: string,
  ): Promise<void>;
}
