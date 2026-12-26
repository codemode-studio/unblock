import * as NodeUrl from "node:url";

import type { Action, Snapshot } from "./host.ts";

/** What the tool does on the screen. Opening an app is ours: the tool closes the ones it opens. */
export type Reads = Exclude<Action, { readonly do: "open" | "back" | "home" }>;

export interface Request {
  readonly id: number;
  readonly serial: string;
  readonly do: Reads | { readonly do: "snapshot" } | { readonly do: "release" };
}

export interface Answer {
  readonly id: number;
  readonly result?: unknown;
  readonly error?: string;
}

/** The part of agent-device this uses. */
interface Library {
  readonly ensureDaemon: () => Promise<unknown>;
  readonly createAgentDeviceClient: (options: { readonly session: string }) => Client;
}
interface Client {
  readonly capture: {
    readonly snapshot: (options: object) => Promise<{
      readonly appName?: string;
      readonly nodes: ReadonlyArray<{
        readonly ref: string;
        readonly role?: string;
        readonly type?: string;
        readonly label?: string;
        readonly value?: string;
      }>;
    }>;
  };
  readonly interactions: Record<
    "press" | "fill" | "type" | "scroll",
    (options: object) => Promise<unknown>
  >;
  readonly sessions: { readonly close: () => Promise<unknown> };
}

const [entry = ""] = process.argv.slice(2);
const sessions = new Map<string, Client>();
let library: Promise<Library> | undefined;

const load = async () => {
  const loaded: Library = await import(NodeUrl.pathToFileURL(entry).href);
  await loaded.ensureDaemon();
  return loaded;
};

const sessionOn = async (serial: string) => {
  library ??= load();
  const { createAgentDeviceClient } = await library.catch((error: unknown) => {
    library = undefined;
    throw error;
  });
  const known = sessions.get(serial);
  if (known !== undefined) return known;
  const opened = createAgentDeviceClient({ session: `un-${serial}` });
  sessions.set(serial, opened);
  return opened;
};

const release = async (serial: string) => {
  const session = sessions.get(serial);
  sessions.delete(serial);
  await session?.sessions.close().catch(() => {});
};

const answer = async ({ serial, do: wanted }: Request): Promise<unknown> => {
  if (wanted.do === "release") return release(serial);
  const { capture, interactions } = await sessionOn(serial);
  const { press, fill, type, scroll } = interactions;
  const on = { platform: "android", serial };
  switch (wanted.do) {
    case "snapshot": {
      const seen = await capture.snapshot({ ...on, interactiveOnly: true });
      return {
        ...(seen.appName === undefined ? {} : { app: seen.appName }),
        elements: seen.nodes.map((node) => ({
          ref: node.ref,
          role: node.role ?? node.type ?? "element",
          ...(node.label ? { label: node.label } : {}),
          ...(node.value ? { value: node.value } : {}),
        })),
      } satisfies Snapshot;
    }
    case "tap":
      return press({ ...on, ref: `@${wanted.ref}` });
    case "fill":
      return fill({ ...on, ref: `@${wanted.ref}`, text: wanted.text });
    case "type":
      return type({ ...on, text: wanted.text });
    case "scroll":
      return scroll({ ...on, direction: wanted.direction });
  }
};

process.on("message", (request: Request) => {
  void answer(request).then(
    (result) => process.send?.({ id: request.id, result } satisfies Answer),
    (error: unknown) =>
      process.send?.({
        id: request.id,
        error: error instanceof Error ? error.message : String(error),
      } satisfies Answer),
  );
});
// Its daemon ends by itself a few seconds after its last session.
process.on("disconnect", () => {
  void Promise.all([...sessions.keys()].map(release)).finally(() => process.exit());
});
