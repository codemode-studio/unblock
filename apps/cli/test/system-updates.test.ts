import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as KernelClient from "@unblock/client";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { invoke, invokeAs, type ScriptedKernel, start, why } from "./scripted-kernel.ts";
import { installGrok } from "./standalone-grok.ts";
import { installOmarchy } from "./system-packages.ts";

interface AgentUpdate {
  readonly id: string;
  readonly version?: string;
  readonly latest?: string;
  readonly canUpdate: boolean;
  readonly command?: string;
  readonly message?: string;
  readonly system?: { readonly name: string; readonly canOpen: boolean };
}

let kernel: ScriptedKernel;
let grok: ReturnType<typeof installGrok>;
let omarchy: ReturnType<typeof installOmarchy>;

const set = (id: string, value: unknown) => invoke("settings.set", { id, value });

describe.runIf(process.platform === "linux")("an agent from the system's packages", () => {
  beforeAll(async () => {
    const root = NodeFS.mkdtempSync(
      NodePath.join(import.meta.dirname, "../../../.scratch/tmp/", "omarchy-"),
    );
    grok = installGrok(NodePath.join(root, "grok"), { newest: "1.0.107" });
    omarchy = installOmarchy(root, grok);
    kernel = await start("system-updates-", {
      PATH: [omarchy.bin, process.env.PATH].join(NodePath.delimiter),
      DISPLAY: ":unblock-test",
    });
    await kernel.run(
      Effect.gen(function* () {
        for (const agent of ["claude", "codex", "antigravity"]) {
          yield* set(`agent-${agent}.program`, NodePath.join(kernel.home, "missing"));
          yield* invoke(`agent-${agent}.refresh`, {});
        }
        yield* set("agent-grok.program", grok.program);
        yield* invoke("agent-grok.refresh", {});
        yield* set("threads.checkProviderUpdates", true);
      }),
    );
  }, 60_000);

  afterAll(async () => {
    await kernel.stop();
    NodeFS.rmSync(omarchy.root, { recursive: true, force: true });
  });

  it("offers the repository's version, and only a person here may open its terminal", async () => {
    const result = await kernel.run(
      Effect.gen(function* () {
        const list = yield* invoke<ReadonlyArray<AgentUpdate>>("threads.providerUpdates", {});
        const refused = yield* why(invoke("threads.updateProviders", { only: ["grok"] }));
        const automation = yield* why(
          invokeAs({ who: "automation", level: "full-access" }, "threads.openSystemUpdate", {}),
        );
        return { list, refused, automation };
      }),
    );

    expect(result.list).toEqual([
      {
        id: "grok",
        name: expect.any(String),
        version: grok.behind,
        latest: grok.newest,
        canUpdate: false,
        command: "omarchy update",
        message: `Run omarchy update in a terminal to get version ${grok.newest}.`,
        system: { name: "Omarchy", canOpen: true },
      },
    ]);
    expect(result.refused).toContain("omarchy update");
    expect(result.automation).toContain("Only a person at this machine");
    expect(omarchy.opened()).toBe("");
  });

  it("opens Omarchy's update, and notices when the packages changed", async () => {
    const after = await kernel.run(
      Effect.gen(function* () {
        const client = yield* KernelClient.KernelClient;
        let opened = false;
        return yield* client["stream.subscribe"]({
          id: "threads.providerUpdates",
          input: {},
        }).pipe(
          Stream.map(({ item }) =>
            (item as ReadonlyArray<AgentUpdate>).find(({ id }) => id === "grok"),
          ),
          Stream.tap((found) => {
            if (opened || !found?.latest) return Effect.void;
            opened = true;
            return invoke("threads.openSystemUpdate", {});
          }),
          Stream.filter((found) => found !== undefined && !found.latest),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
      }),
    );

    expect(omarchy.opened()).toBe("omarchy-update");
    expect(after).toMatchObject({ version: grok.newest, canUpdate: false });
  });
});
