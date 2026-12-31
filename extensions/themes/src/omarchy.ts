import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { Theme } from "@unblock/contracts/theme";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as Contrast from "./contrast.ts";
import { TINT, variant } from "./palettes.ts";

const Hex = Schema.String.check(Schema.isPattern(/^#[0-9a-fA-F]{6}$/));

export const Colors = Schema.Struct({
  mode: Schema.Literals(["light", "dark"]),
  background: Hex,
  dark_background: Hex,
  foreground: Hex,
  accent: Hex,
  blue: Hex,
  magenta: Hex,
  green: Hex,
  yellow: Hex,
  red: Hex,
});
export type Colors = typeof Colors.Type;

const decodeColors = Schema.decodeUnknownOption(Colors);

const parseColors = (table: string) =>
  decodeColors(Object.fromEntries(table.split("\n").map((line) => line.split("\t"))));

const Rounding = Schema.fromJsonString(Schema.Struct({ int: Schema.Natural }));
const decodeRounding = Schema.decodeUnknownOption(Rounding);

const PANEL = 12;
const ROUNDEST_PANEL = 16;

/** Unblock's radii in proportion to a window's corners, up to where a small tile turns into a circle. */
const radii = (corners: number) => {
  const panel = Math.min(corners, ROUNDEST_PANEL);
  const scaled = (radius: number) => Math.round((radius * panel) / PANEL);
  return {
    xs: scaled(2),
    sm: scaled(4),
    md: scaled(6),
    lg: scaled(8),
    xl: scaled(10),
    panel,
  };
};

const KNOB = "#FFFFFF";
/** Below this a white knob disappears into a pale accent. */
const KNOB_CONTRAST = 1.75;

const colorsOf = (colors: Colors) => {
  const { background, dark_background: sidebar, foreground } = colors;
  const raised = (amount: number) => Contrast.mix(background, foreground, amount);
  const card = raised(0.06);
  const tint = Number.parseInt(TINT, 16) / 255;
  const readable = (color: string) => Contrast.readable(color, () => [card, sidebar], foreground);
  const status = (color: string) =>
    Contrast.readable(color, (at) => [card, sidebar, Contrast.mix(card, at, tint)], foreground);
  const accent = readable(colors.accent);
  const link = Contrast.distinct(accent, foreground) ? accent : readable(colors.blue);
  const magenta = readable(colors.magenta);
  const machine = Contrast.distinct(magenta, link) ? magenta : readable(colors.yellow);
  const onAccent = Contrast.inkOn(colors.accent, [background, foreground]);
  const { colors: tokens } = variant(
    [background, sidebar, card, raised(0.1), raised(0.16)],
    [foreground, readable(raised(0.72)), readable(raised(0.55))],
    [colors.accent, link, magenta],
    [status(colors.green), status(colors.yellow), status(colors.red)],
    onAccent,
  );
  const knob = Contrast.ratio(KNOB, colors.accent) < KNOB_CONTRAST ? onAccent : KNOB;
  return { colors: { ...tokens, "switch-knob": knob, "text-machine": machine } };
};

export const themeOf = (desktop: {
  readonly colors: Colors;
  readonly corners: number | undefined;
  readonly font: string | undefined;
}) => {
  const colors = colorsOf(desktop.colors);
  return Schema.decodeUnknownSync(Theme)({
    id: "themes.omarchy",
    name: "Omarchy",
    light: colors,
    dark: colors,
    ...(desktop.font === undefined ? {} : { fonts: { sans: desktop.font, mono: desktop.font } }),
    ...(desktop.corners === undefined ? {} : { radius: radii(desktop.corners) }),
  });
};

const SOCKET = ".socket2.sock";

const hyprland = () => {
  const folder = NodePath.join(process.env.XDG_RUNTIME_DIR ?? "", "hypr");
  const running = (instance: string) => NodeFS.existsSync(NodePath.join(folder, instance, SOCKET));
  const own = process.env.HYPRLAND_INSTANCE_SIGNATURE;
  const instance =
    own !== undefined && running(own)
      ? own
      : NodeFS.existsSync(folder)
        ? NodeFS.readdirSync(folder).find(running)
        : undefined;
  return instance === undefined
    ? undefined
    : { instance, socket: NodePath.join(folder, instance, SOCKET) };
};

const reloadsOnce = Stream.callback<void>((queue) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const target = hyprland();
      if (target === undefined) {
        Queue.endUnsafe(queue);
        return undefined;
      }
      const socket = NodeNet.connect(target.socket);
      socket.setEncoding("utf8");
      let line = "";
      socket.on("data", (text: string) => {
        const lines = (line + text).split("\n");
        line = lines.pop() ?? "";
        if (lines.some((event) => event.startsWith("configreloaded>>"))) {
          Queue.offerUnsafe(queue, undefined);
        }
      });
      socket.on("error", () => {});
      socket.on("close", () => Queue.endUnsafe(queue));
      return socket;
    }),
    (socket) => Effect.sync(() => socket?.destroy()),
  ),
);

/** Each time Hyprland reloads its config, found again within 30 seconds of a new session. */
const reloads = Stream.repeat(reloadsOnce, Schedule.spaced("30 seconds"));

const output = Effect.fnUntraced(function* (
  program: string,
  args: ReadonlyArray<string>,
  env?: Record<string, string>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* spawner
    .string(ChildProcess.make(program, args, env === undefined ? {} : { env, extendEnv: true }))
    .pipe(
      Effect.timeout("5 seconds"),
      Effect.orElseSucceed(() => ""),
    );
});

const read = Effect.fnUntraced(function* (applied: string) {
  const session = hyprland();
  const [table, rounding, families] = yield* Effect.all(
    [
      output("omarchy-theme-color", [
        "--file",
        NodePath.join(applied, "theme", "colors.toml"),
        "--all",
      ]),
      session === undefined
        ? Effect.succeed("")
        : output("hyprctl", ["-j", "getoption", "decoration:rounding"], {
            HYPRLAND_INSTANCE_SIGNATURE: session.instance,
          }),
      output("fc-match", ["monospace", "-f", "%{family}"]),
    ],
    { concurrency: "unbounded" },
  );
  return Option.map(parseColors(table), (colors) =>
    themeOf({
      colors,
      corners: Option.getOrUndefined(decodeRounding(rounding))?.int,
      font: families.split(",")[0]?.trim() || undefined,
    }),
  );
});

/**
 * The look Omarchy applied to this desktop as a theme, and again after each switch of theme, corners
 * or font. Empty off Omarchy.
 */
export const themes = Stream.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = NodeOS.homedir();
    const applied = NodePath.join(home, ".local/state/omarchy/current");
    if (!(yield* Effect.orElseSucceed(fs.exists(applied), () => false))) return Stream.empty;
    const watch = (folder: string) =>
      fs.watch(folder).pipe(
        Stream.map(() => undefined),
        Stream.catch(() => Stream.empty),
      );
    return Stream.mergeAll(
      [
        Stream.make(undefined),
        watch(applied),
        watch(NodePath.join(home, ".config/fontconfig")),
        reloads,
      ],
      { concurrency: "unbounded" },
    ).pipe(
      Stream.debounce("50 millis"),
      Stream.mapEffect(() => read(applied)),
      Stream.filter(Option.isSome),
      Stream.map(({ value }) => value),
      Stream.changesWith(Schema.toEquivalence(Theme)),
    );
  }),
);
