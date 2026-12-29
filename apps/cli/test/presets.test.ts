import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as Effect from "effect/Effect";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { invoke, invokeAs, type ScriptedKernel, start, why } from "./scripted-kernel.ts";
import { overMcp } from "./stdio-mcp.ts";

const SLOW = { timeout: 60_000 };
const REPO = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));
const MAIN = NodePath.join(REPO, "apps/cli/src/main.ts");

interface Preset {
  readonly id: string;
  readonly name?: string;
  readonly instanceId: string;
  readonly model: string;
  readonly options?: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }>;
}

interface PresetsSnapshot {
  readonly presets: ReadonlyArray<Preset>;
  readonly modelOrder: Record<string, ReadonlyArray<string>>;
}

const un = (home: string, args: ReadonlyArray<string>) =>
  new Promise<{ readonly status: number | null; readonly stdout: string; readonly stderr: string }>(
    (resolve, reject) => {
      const child = NodeChildProcess.spawn(process.execPath, [MAIN, ...args], {
        env: { ...process.env, UNBLOCK_HOME: home, UNBLOCK_MACHINE: "" },
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 30_000,
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += String(chunk);
      });
      child.stderr.on("data", (chunk) => {
        stderr += String(chunk);
      });
      child.once("error", reject);
      child.once("close", (status) => resolve({ status, stdout, stderr }));
    },
  );

const unRun = (
  home: string,
  command: string,
  input: object = {},
  extra: ReadonlyArray<string> = [],
) => un(home, ["run", command, "--input", JSON.stringify(input), ...extra]);

const presetIds = (snapshot: { readonly presets: ReadonlyArray<Preset> }) =>
  snapshot.presets.map((preset) => preset.id);

let kernel: ScriptedKernel;

beforeAll(async () => {
  kernel = await start("presets-");
}, 60_000);

afterAll(async () => {
  await kernel.stop();
});

describe("model presets and ordering", () => {
  it(
    "saves, updates, lists, reorders, removes and resets presets and survives restart",
    SLOW,
    async () => {
      try {
        const initial = await kernel.run(invoke<PresetsSnapshot>("threads.listPresets", {}));
        expect(initial).toEqual({ presets: [], modelOrder: {} });

        const first = await kernel.run(
          invoke<{ readonly preset: Preset; readonly presets: ReadonlyArray<Preset> }>(
            "threads.savePreset",
            {
              name: "Deep Opus",
              instanceId: "claudeAgent",
              model: "claude-opus-5-5",
              options: [
                { id: "effort", value: "high" },
                { id: "fastMode", value: true },
              ],
            },
          ),
        );
        expect(first.preset.id).toMatch(/^preset-/);
        expect(first.preset.name).toBe("Deep Opus");
        expect(first.presets).toEqual([first.preset]);

        const second = await kernel.run(
          invoke<{ readonly preset: Preset; readonly presets: ReadonlyArray<Preset> }>(
            "threads.savePreset",
            {
              id: "fast-codex",
              instanceId: "codex",
              model: "gpt-6.3-astra",
              options: [
                { id: "effort", value: "medium" },
                { id: "serviceTier", value: "priority" },
              ],
            },
          ),
        );
        expect(second.preset.id).toBe("fast-codex");
        expect(second.presets.map((preset) => preset.id)).toEqual([first.preset.id, "fast-codex"]);

        const updated = await kernel.run(
          invoke<{ readonly preset: Preset; readonly presets: ReadonlyArray<Preset> }>(
            "threads.savePreset",
            {
              id: first.preset.id,
              instanceId: "claudeAgent",
              model: "claude-opus-5-5",
              options: [{ id: "effort", value: "max" }],
            },
          ),
        );
        expect(updated.preset).toEqual({
          id: first.preset.id,
          name: "Deep Opus",
          instanceId: "claudeAgent",
          model: "claude-opus-5-5",
          options: [{ id: "effort", value: "max" }],
        });
        expect(updated.presets.map((preset) => preset.id)).toEqual([first.preset.id, "fast-codex"]);

        const reordered = await kernel.run(
          invoke<{ readonly presets: ReadonlyArray<Preset> }>("threads.reorderPresets", {
            ids: ["fast-codex", first.preset.id],
          }),
        );
        expect(reordered.presets.map((preset) => preset.id)).toEqual([
          "fast-codex",
          first.preset.id,
        ]);

        const orderedModels = await kernel.run(
          invoke<{ readonly instanceId: string; readonly modelOrder: ReadonlyArray<string> }>(
            "threads.reorderModels",
            {
              instanceId: "codex",
              modelOrder: ["large", "mini", "large"],
            },
          ),
        );
        expect(orderedModels).toEqual({ instanceId: "codex", modelOrder: ["large", "mini"] });

        kernel = await kernel.restart();

        const afterRestart = await kernel.run(invoke<PresetsSnapshot>("threads.listPresets", {}));
        expect(afterRestart.presets.map((preset) => preset.id)).toEqual([
          "fast-codex",
          first.preset.id,
        ]);
        expect(afterRestart.presets[1]?.options).toEqual([{ id: "effort", value: "max" }]);
        expect(afterRestart.modelOrder).toEqual({ codex: ["large", "mini"] });

        const removed = await kernel.run(
          invoke<{ readonly removed: boolean; readonly presets: ReadonlyArray<Preset> }>(
            "threads.removePreset",
            { id: "fast-codex" },
          ),
        );
        expect(removed.removed).toBe(true);
        expect(removed.presets.map((preset) => preset.id)).toEqual([first.preset.id]);

        const reset = await kernel.run(
          invoke<{ readonly presets: ReadonlyArray<Preset> }>("threads.resetPresets", {
            layer: "user",
          }),
        );
        expect(reset.presets).toEqual([]);
      } finally {
        await kernel.run(Effect.ignore(invoke("threads.resetPresets", { layer: "user" })));
      }
    },
  );

  it(
    "works through `un run` CLI and MCP, and refuses thread agents and read-only callers",
    SLOW,
    async () => {
      try {
        const cliSave = await unRun(kernel.home, "threads.savePreset", {
          id: "cli-preset",
          name: "CLI Preset",
          instanceId: "scripted",
          model: "scripted-model",
          options: [{ id: "effort", value: "high" }],
        });
        expect(cliSave.status, cliSave.stderr).toBe(0);
        expect(JSON.parse(cliSave.stdout).preset.id).toBe("cli-preset");

        const cliList = await unRun(kernel.home, "threads.listPresets");
        expect(cliList.status, cliList.stderr).toBe(0);
        expect(JSON.parse(cliList.stdout).presets.map((preset: Preset) => preset.id)).toEqual([
          "cli-preset",
        ]);

        const mcpResult = await overMcp(kernel.home, async (request) => {
          const saved = (await request("tools/call", {
            name: "threads_savePreset",
            arguments: {
              id: "mcp-preset",
              instanceId: "scripted",
              model: "scripted-model",
            },
          })) as { content: ReadonlyArray<{ text: string }>; isError?: boolean };
          const reordered = (await request("tools/call", {
            name: "threads_reorderPresets",
            arguments: { ids: ["mcp-preset", "cli-preset"] },
          })) as { content: ReadonlyArray<{ text: string }>; isError?: boolean };
          const listed = (await request("tools/call", {
            name: "threads_listPresets",
            arguments: {},
          })) as { content: ReadonlyArray<{ text: string }>; isError?: boolean };
          return { saved, reordered, listed };
        });

        expect(mcpResult.saved.isError).not.toBe(true);
        expect(mcpResult.reordered.isError).not.toBe(true);
        expect(mcpResult.listed.isError).not.toBe(true);
        expect(
          JSON.parse(mcpResult.listed.content[0]!.text).presets.map((preset: Preset) => preset.id),
        ).toEqual(["mcp-preset", "cli-preset"]);

        const refused = await kernel.run(
          Effect.gen(function* () {
            const threadAgent = { who: "agent", thread: "thread-1", level: "full-access" } as const;
            const readOnlyPerson = { who: "person", level: "read-only" } as const;
            return {
              agentList: yield* invokeAs<PresetsSnapshot>(threadAgent, "threads.listPresets", {}),
              agentSave: yield* why(
                invokeAs(threadAgent, "threads.savePreset", {
                  id: "bad",
                  instanceId: "scripted",
                  model: "scripted-model",
                }),
              ),
              agentReorder: yield* why(
                invokeAs(threadAgent, "threads.reorderPresets", {
                  ids: ["cli-preset", "mcp-preset"],
                }),
              ),
              agentRemove: yield* why(
                invokeAs(threadAgent, "threads.removePreset", { id: "cli-preset" }),
              ),
              agentModelOrder: yield* why(
                invokeAs(threadAgent, "threads.reorderModels", {
                  instanceId: "scripted",
                  modelOrder: ["scripted-model"],
                }),
              ),
              readOnlySave: yield* why(
                invokeAs(readOnlyPerson, "threads.savePreset", {
                  id: "bad",
                  instanceId: "scripted",
                  model: "scripted-model",
                }),
              ),
              unknownReorder: yield* why(
                invoke("threads.reorderPresets", { ids: ["mcp-preset", "nope"] }),
              ),
              partialReorder: yield* why(invoke("threads.reorderPresets", { ids: ["mcp-preset"] })),
              duplicateReorder: yield* why(
                invoke("threads.reorderPresets", { ids: ["mcp-preset", "mcp-preset"] }),
              ),
              missingRemove: yield* why(invoke("threads.removePreset", { id: "nope" })),
            };
          }),
        );

        expect(refused.agentList.presets.map((preset) => preset.id)).toEqual([
          "mcp-preset",
          "cli-preset",
        ]);
        expect(refused.agentSave).toContain("A thread's agent can read model presets");
        expect(refused.agentReorder).toContain("A thread's agent can read model presets");
        expect(refused.agentRemove).toContain("A thread's agent can read model presets");
        expect(refused.agentModelOrder).toContain("A thread's agent can read model presets");
        expect(refused.readOnlySave).toBe(
          "threads.savePreset needs the auto-accept-edits level; this caller has read-only.",
        );
        expect(refused.unknownReorder).toContain('No model preset with id "nope"');
        expect(refused.partialReorder).toContain("Missing: cli-preset");
        expect(refused.duplicateReorder).toContain('Duplicate preset id "mcp-preset"');
        expect(refused.missingRemove).toContain('No model preset with id "nope"');

        const cliRemove = await unRun(kernel.home, "threads.removePreset", { id: "mcp-preset" });
        expect(cliRemove.status, cliRemove.stderr).toBe(0);
        expect(JSON.parse(cliRemove.stdout).presets.map((preset: Preset) => preset.id)).toEqual([
          "cli-preset",
        ]);
      } finally {
        await kernel.run(Effect.ignore(invoke("threads.resetPresets", { layer: "user" })));
      }
    },
  );

  it(
    "edits the current space on top of the shared presets and model order, leaving other spaces alone",
    SLOW,
    async () => {
      const home = kernel.home;
      const sibling = async () => {
        const listed = await unRun(home, "threads.listPresets", {}, ["--space", "work"]);
        expect(listed.status, listed.stderr).toBe(0);
        return JSON.parse(listed.stdout) as PresetsSnapshot;
      };
      const current = () => kernel.run(invoke<PresetsSnapshot>("threads.listPresets", {}));

      await kernel.run(
        Effect.gen(function* () {
          for (const layer of ["user", "space"]) {
            yield* invoke("settings.reset", { id: "threads.modelPresets", layer });
            yield* invoke("settings.reset", { id: "threads.modelOrder", layer });
          }
          for (const id of ["shared-a", "shared-b"]) {
            yield* invoke("threads.savePreset", {
              id,
              instanceId: "codex",
              model: "gpt-6.3-astra",
              layer: "user",
            });
          }
          yield* invoke("threads.reorderModels", {
            instanceId: "codex",
            modelOrder: ["large", "mini"],
            layer: "user",
          });
          yield* invoke("threads.reorderModels", {
            instanceId: "claudeAgent",
            modelOrder: ["opus", "sonnet"],
            layer: "user",
          });
        }),
      );
      const created = await un(home, ["space", "create", "work"]);
      expect(created.status, created.stderr).toBe(0);
      const served = await un(home, ["serve", "--detach", "--space", "work"]);
      expect(served.status, served.stderr).toBe(0);
      try {
        const shared = {
          presets: ["shared-a", "shared-b"],
          modelOrder: { codex: ["large", "mini"], claudeAgent: ["opus", "sonnet"] },
        };

        await kernel.run(
          Effect.gen(function* () {
            yield* invoke("threads.savePreset", {
              id: "space-c",
              instanceId: "claudeAgent",
              model: "claude-opus-5-5",
            });
            yield* invoke("threads.reorderPresets", { ids: ["space-c", "shared-b", "shared-a"] });
            yield* invoke("threads.removePreset", { id: "shared-a" });
            yield* invoke("threads.reorderModels", {
              instanceId: "codex",
              modelOrder: ["mini", "large"],
            });
          }),
        );
        const edited = await current();
        expect(presetIds(edited)).toEqual(["space-c", "shared-b"]);
        expect(edited.modelOrder).toEqual({
          codex: ["mini", "large"],
          claudeAgent: ["opus", "sonnet"],
        });
        const untouched = await sibling();
        expect(presetIds(untouched)).toEqual(shared.presets);
        expect(untouched.modelOrder).toEqual(shared.modelOrder);

        const saved = await kernel.run(
          invoke<{ readonly presets: ReadonlyArray<Preset> }>("threads.savePreset", {
            id: "shared-d",
            instanceId: "codex",
            model: "gpt-6.3-astra",
            layer: "user",
          }),
        );
        expect(presetIds(saved)).toEqual([...shared.presets, "shared-d"]);
        expect(presetIds(await current())).toEqual(["space-c", "shared-b"]);
        expect(presetIds(await sibling())).toEqual([...shared.presets, "shared-d"]);

        const reset = await kernel.run(
          invoke<{ readonly presets: ReadonlyArray<Preset> }>("threads.resetPresets", {}),
        );
        expect(presetIds(reset)).toEqual([...shared.presets, "shared-d"]);
        expect(presetIds(await sibling())).toEqual([...shared.presets, "shared-d"]);
      } finally {
        await un(home, ["stop", "--space", "work"]);
      }
    },
  );
});
