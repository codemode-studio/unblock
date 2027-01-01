import * as NodeUrl from "node:url";

import type { Action, Snapshot } from "./host.ts";

/** Where the tool reaches a device that isn't on this machine. */
export interface Remote {
  readonly url: string;
  readonly token: string;
  /** What the tool sends with each request to say which device it means. */
  readonly target: Readonly<Record<string, string>>;
}

export interface Request {
  readonly id: number;
  readonly serial: string;
  readonly remote?: Remote | undefined;
  readonly do:
    | Action
    | { readonly do: "snapshot" }
    /** Where the elements are. Agents keep the refs of their last snapshot. */
    | { readonly do: "observe" }
    | { readonly do: "release" }
    | { readonly do: "screenshot"; readonly path: string };
}

export interface Answer {
  readonly id: number;
  readonly result?: unknown;
  readonly error?: string;
}

/** A part of the screen, in the device's own pixels. */
export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** The part of agent-device this uses. */
interface Library {
  readonly ensureDaemon: () => Promise<unknown>;
  readonly createAgentDeviceClient: (options: {
    readonly session: string;
    readonly daemonBaseUrl?: string;
    readonly daemonAuthToken?: string;
  }) => Client;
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
        readonly rect?: Rect;
        readonly visibleToUser?: boolean;
      }>;
    }>;
    readonly screenshot: (options: object) => Promise<unknown>;
  };
  readonly apps: { readonly open: (options: object) => Promise<unknown> };
  readonly command: Record<"back" | "home", (options: object) => Promise<unknown>>;
  readonly interactions: Record<
    "press" | "fill" | "type" | "scroll",
    (options: object) => Promise<unknown>
  >;
  readonly sessions: { readonly close: () => Promise<unknown> };
}

const [entry = ""] = process.argv.slice(2);
const sessions = new Map<string, { readonly client: Client; readonly isHere: boolean }>();
let library: Promise<Library> | undefined;
let daemon: Promise<unknown> | undefined;

const clientOn = async (serial: string, remote: Remote | undefined) => {
  library ??= import(NodeUrl.pathToFileURL(entry).href) as Promise<Library>;
  const { createAgentDeviceClient, ensureDaemon } = await library;
  if (remote === undefined) {
    daemon ??= ensureDaemon().finally(() => (daemon = undefined));
    await daemon;
  }
  const known = sessions.get(serial);
  if (known !== undefined) return known.client;
  const client = createAgentDeviceClient({
    session: `un-${serial}`,
    ...(remote === undefined ? {} : { daemonBaseUrl: remote.url, daemonAuthToken: remote.token }),
  });
  sessions.set(serial, { client, isHere: remote === undefined });
  return client;
};

/** Closing a session elsewhere would end the device with it, which is for whoever holds it. */
const release = async (serial: string) => {
  const session = sessions.get(serial);
  sessions.delete(serial);
  if (session?.isHere === true) await session.client.sessions.close().catch(() => {});
};

const LINK = /^[a-z][a-z0-9+.-]*:\S+$/i;

const answer = async ({ serial, remote, do: wanted }: Request): Promise<unknown> => {
  if (wanted.do === "release") return release(serial);
  const { apps, capture, command, interactions } = await clientOn(serial, remote);
  const { press, fill, type, scroll } = interactions;
  const on = remote?.target ?? { platform: "android", serial };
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
    case "observe": {
      const seen = await capture.snapshot({ ...on, interactiveOnly: true, observeOnly: true });
      return seen.nodes.flatMap(({ rect, visibleToUser }) =>
        rect === undefined || visibleToUser === false ? [] : [rect],
      );
    }
    case "tap":
      return press({ ...on, ref: `@${wanted.ref}` });
    case "fill":
      return fill({ ...on, ref: `@${wanted.ref}`, text: wanted.text });
    case "type":
      return type({ ...on, text: wanted.text });
    case "scroll":
      return scroll({ ...on, direction: wanted.direction });
    case "open":
      return apps.open({
        ...on,
        ...(LINK.test(wanted.app) ? { url: wanted.app } : { app: wanted.app }),
        snapshot: false,
      });
    case "back":
    case "home":
      return command[wanted.do](on);
    case "screenshot":
      return capture.screenshot({ ...on, path: wanted.path });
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
