import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as KernelClient from "@unblock/client";
import type { SettingsEvent, SettingState } from "@unblock/contracts/setting";
import type { Stream as SdkStream } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";

import { invoke, type ScriptedKernel, start } from "./scripted-kernel.ts";

const SLOW = { timeout: 90_000 };
const MODEL = "threads.defaultModel";
const PRESETS = "threads.modelPresets";
const ACCOUNTS = "source-control.accounts";
const TOKEN = "source-control.token";

const shared = { instanceId: "codex", model: "shared" };
const own = { instanceId: "codex", model: "own" };

let kernel: ScriptedKernel;
beforeEach(async () => {
  kernel = await start("only-space-");
}, 60_000);
afterEach(() => kernel.stop(), 30_000);

const saved = (...folder: ReadonlyArray<string>) =>
  JSON.parse(
    NodeFS.readFileSync(NodePath.join(kernel.home, ...folder, "settings.json"), "utf8"),
  ) as Record<string, unknown>;
const secret = (...folder: ReadonlyArray<string>) =>
  NodePath.join(kernel.home, ...folder, "secrets", `${TOKEN}.token`);

const set = (layer: "user" | "space", id: string, value: unknown) =>
  invoke("settings.set", { id, value, layer });
const listed = (input: { readonly layer?: "user" }) =>
  Effect.map(
    invoke<ReadonlyArray<SettingState>>("settings.list", input),
    (all) => new Map(all.map(({ id, value }) => [String(id), value])),
  );

/** Leaves the default space with values of its own beside the shared ones. */
const fork = Effect.gen(function* () {
  yield* invoke("spaces.create", { id: "work" });
  yield* set("user", MODEL, shared);
  yield* set("space", MODEL, own);
  yield* set("user", ACCOUNTS, { "github.com": "donnes", "gitlab.com": "donnes" });
  yield* set("space", ACCOUNTS, { "github.com": "donnes-personal" });
  yield* set("space", TOKEN, { host: "github.com", login: "donnes-personal", token: "fake-token" });
  expect((yield* listed({})).get(MODEL)).toEqual(own);
  expect((yield* listed({ layer: "user" })).get(MODEL)).toEqual(shared);
});

const expectOneSet = Effect.gen(function* () {
  const inForce = yield* listed({});
  expect(yield* listed({ layer: "user" })).toEqual(inForce);
  expect(inForce.get(MODEL)).toEqual(own);
  expect(inForce.get(ACCOUNTS)).toEqual({
    "github.com": "donnes-personal",
    "gitlab.com": "donnes",
  });
  expect(saved("spaces", "default")).toEqual({});
  expect(NodeFS.existsSync(secret("spaces", "default"))).toBe(false);
  expect(NodeFS.readFileSync(secret(), "utf8")).toContain("fake-token");
});

it("keeps what is saved for the only space with the shared values", SLOW, () =>
  kernel.run(
    Effect.gen(function* () {
      const { presets } = yield* invoke<{ presets: ReadonlyArray<unknown> }>(
        "threads.savePreset",
        shared,
      );
      yield* set("space", MODEL, own);
      yield* invoke("threads.resetPresets", {});

      const all = yield* listed({ layer: "user" });
      expect(all.get(PRESETS)).toEqual(presets);
      expect(all.get(MODEL)).toEqual(own);

      yield* fork;
      expect((yield* listed({ layer: "user" })).get(PRESETS)).toEqual(presets);
    }),
  ),
);

it("joins the two sets once the last other space is removed", SLOW, () =>
  kernel.run(
    Effect.gen(function* () {
      yield* fork;
      const client = yield* KernelClient.KernelClient;
      const joined = client["stream.subscribe"]({ id: "settings.changes", input: {} }).pipe(
        Stream.map((event) => (event as SdkStream.Sequenced<SettingsEvent>).item),
        Stream.filter(
          (item) =>
            item._tag === "Changed" && item.setting.id === MODEL && item.setting.layer === "user",
        ),
        Stream.runHead,
      );
      yield* Effect.all([joined, invoke("spaces.remove", { id: "work" })], {
        concurrency: "unbounded",
      });
      yield* expectOneSet;
    }),
  ),
);

it("joins the two sets of a home that had one space before", SLOW, async () => {
  await kernel.run(fork);
  kernel.kill();
  NodeFS.rmSync(NodePath.join(kernel.home, "spaces", "work"), { recursive: true });
  NodeFS.rmSync(NodePath.join(kernel.home, "spaces.json"));
  await kernel.restart();
  await kernel.run(expectOneSet);
});
