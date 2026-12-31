export interface Found {
  /** Stays the same across restarts: a virtual device's name or id, or a phone's serial. */
  readonly id: string;
  readonly name: string;
  readonly platform: "android" | "ios";
  readonly kind: "emulator" | "simulator" | "phone";
  /** What its own tools call it while it runs. An emulator may get another's old one. */
  readonly serial: string | undefined;
  readonly state: "off" | "starting" | "on";
}

export interface Size {
  readonly width: number;
  readonly height: number;
}

export type Input =
  | {
      readonly type: "touch";
      readonly phase: "down" | "move" | "up";
      readonly x: number;
      readonly y: number;
    }
  | {
      readonly type: "scroll";
      readonly x: number;
      readonly y: number;
      readonly dx: number;
      readonly dy: number;
    }
  | { readonly type: "key"; readonly key: Key }
  | { readonly type: "text"; readonly text: string };

export type Key =
  | "enter"
  | "backspace"
  | "delete"
  | "tab"
  | "escape"
  | "left"
  | "right"
  | "up"
  | "down"
  | "home"
  | "back"
  | "recents";

/** Where a screen's pictures come from. */
export interface Pictures {
  /** Settles when they end, and rejects with why when they shouldn't have. */
  readonly run: (
    signal: AbortSignal,
    picture: (key: boolean, bytes: Buffer) => void,
  ) => Promise<void>;
  /** Asks for a whole picture. */
  readonly refresh: () => void;
}

/** A device's screen while someone watches it: its pictures out, their input in. */
export interface Session {
  /** Settles when the pictures end, and rejects with why when they shouldn't have. */
  readonly run: (on: {
    readonly size: (size: Size) => void;
    /** One picture's H.264 units. A `key` one needs none before it. */
    readonly picture: (key: boolean, bytes: Buffer) => void;
  }) => Promise<void>;
  readonly input: (event: Input, size: Size) => void;
  /** Asks for a whole picture. */
  readonly refresh: () => void;
}

export interface Snapshot {
  readonly app?: string;
  readonly elements: ReadonlyArray<{
    readonly ref: string;
    readonly role: string;
    readonly label?: string;
    readonly value?: string;
  }>;
}

export type Action =
  | { readonly do: "open"; readonly app: string }
  | { readonly do: "tap"; readonly ref: string }
  | { readonly do: "fill"; readonly ref: string; readonly text: string }
  | { readonly do: "type"; readonly text: string }
  | { readonly do: "scroll"; readonly direction: "up" | "down" }
  | { readonly do: "back" | "home" };

/** Where some of the devices come from: this machine's own tools, or a pool elsewhere. */
export interface Host {
  /** What to install here before it has any devices, or undefined once it is there. */
  readonly needs?: () => string | undefined;
  readonly list: () => Promise<ReadonlyArray<Found>>;
  /** Starts a device, or waits with whoever already is. `thread` is where it was asked for. */
  readonly start: (id: string, thread?: string) => Promise<void>;
  /** Turns a virtual device off. */
  readonly stop: (id: string, serial: string) => Promise<void>;
  readonly screen: (serial: string, signal: AbortSignal) => Promise<Session>;
  readonly snapshot: (serial: string) => Promise<Snapshot>;
  readonly act: (serial: string, action: Action) => Promise<void>;
  readonly screenshot: (serial: string) => Promise<Buffer>;
  /** Forgets what agents did with a device that stopped or was given up. */
  readonly release: (serial: string) => Promise<void>;
  /** Calls `changed` whenever a device comes, goes or changes state, until `signal`. */
  readonly follow: (changed: () => void, signal: AbortSignal) => Promise<void>;
  readonly close: () => Promise<void>;
}
