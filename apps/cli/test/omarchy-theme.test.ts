import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import * as KernelClient from "@unblock/client";
import type { ResolvedTheme } from "@unblock/contracts/theme";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { describe, expect, it, vi } from "vite-plus/test";

import { invoke, start } from "./scripted-kernel.ts";
import { withShortFolder } from "./short-folder.ts";
import { SYSTEM_SHELL } from "./system-shell.ts";

const palette = (mode: string, background: string, foreground: string) =>
  Object.entries({
    mode,
    background,
    dark_background: background,
    foreground,
    accent: "#3d7bff",
    blue: "#3d7bff",
    magenta: "#8f8fc4",
    green: "#8fa67a",
    yellow: "#ba9f80",
    red: "#d8414f",
  })
    .map((entry) => entry.join("\t"))
    .join("\n");

const program = (path: string, script: string) =>
  NodeFS.writeFileSync(path, `#!${SYSTEM_SHELL}\n${script}\n`, { mode: 0o755 });

describe("the theme Omarchy applied", () => {
  it(
    "reaches an open window and follows a switch of theme and of corners",
    { timeout: 60_000 },
    () =>
      withShortFolder(async (folder) => {
        const at = (...parts: ReadonlyArray<string>) => NodePath.join(folder, ...parts);
        const applied = at(".local/state/omarchy/current");
        const bin = at("bin");
        const hyprland = at("hypr", "session");
        for (const each of [NodePath.join(applied, "theme"), bin, hyprland]) {
          NodeFS.mkdirSync(each, { recursive: true });
        }
        program(NodePath.join(bin, "omarchy-theme-color"), 'cat "$2"');
        program(NodePath.join(bin, "hyprctl"), `cat "${at("corners.json")}"`);
        program(NodePath.join(bin, "fc-match"), 'printf "Test Mono,Test Mono NF"');
        NodeFS.writeFileSync(at("corners.json"), '{"int":0}');
        NodeFS.writeFileSync(
          NodePath.join(applied, "theme", "colors.toml"),
          palette("dark", "#0a0b0c", "#d6d4cd"),
        );
        let session: NodeNet.Socket | undefined;
        const compositor = NodeNet.createServer((socket) => {
          session = socket;
        });
        await new Promise<void>((resolve) =>
          compositor.listen(NodePath.join(hyprland, ".socket2.sock"), resolve),
        );
        vi.stubEnv("XDG_RUNTIME_DIR", folder);
        const kernel = await start("omarchy-", {
          HOME: folder,
          PATH: `${bin}:${process.env.PATH}`,
          XDG_RUNTIME_DIR: folder,
          HYPRLAND_INSTANCE_SIGNATURE: "session",
        });

        try {
          const seen = await kernel.run(
            Effect.gen(function* () {
              const client = yield* KernelClient.KernelClient;
              const looks = yield* Queue.unbounded<ResolvedTheme>();
              yield* client["stream.subscribe"]({
                id: "themes.resolved",
                input: { id: "themes.omarchy", appearance: "dark" },
              }).pipe(
                Stream.runForEach(({ item }) => Queue.offer(looks, item as ResolvedTheme)),
                Effect.forkScoped,
              );
              const first = yield* Queue.take(looks);

              NodeFS.mkdirSync(NodePath.join(applied, "next-theme"));
              NodeFS.writeFileSync(
                NodePath.join(applied, "next-theme", "colors.toml"),
                palette("light", "#eff1f5", "#22242f"),
              );
              NodeFS.rmSync(NodePath.join(applied, "theme"), { recursive: true });
              NodeFS.renameSync(
                NodePath.join(applied, "next-theme"),
                NodePath.join(applied, "theme"),
              );
              const switched = yield* Queue.take(looks);

              NodeFS.writeFileSync(at("corners.json"), '{"int":12}');
              session?.write("workspace>>2\nconfigreloaded>>\n");
              const rounded = yield* Queue.take(looks);
              const listed = yield* invoke<ReadonlyArray<{ id: string }>>("themes.list", {});
              return {
                looks: [first, switched, rounded].map(({ colors, fonts, radius }) => ({
                  background: colors["bg-base"],
                  fonts,
                  panel: radius.panel,
                })),
                listed: listed.filter(({ id }) => id === "themes.omarchy").length,
              };
            }),
          );

          const fonts = { sans: "Test Mono", mono: "Test Mono" };
          expect(seen).toEqual({
            looks: [
              { background: "#0a0b0c", fonts, panel: 0 },
              { background: "#eff1f5", fonts, panel: 0 },
              { background: "#eff1f5", fonts, panel: 12 },
            ],
            listed: 1,
          });
        } finally {
          await kernel.stop();
          session?.destroy();
          compositor.close();
          vi.unstubAllEnvs();
        }
      }),
  );
});
