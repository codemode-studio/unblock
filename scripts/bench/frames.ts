import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { parseArgs, promisify } from "node:util";

import * as S from "effect/Schema";

import { headlessDisplay, type InspectorCall, withApp } from "../../apps/app/inspector.mjs";
import { GIT_ENV, SCRATCH } from "../git-isolation.ts";
import {
  BUDGET_MS,
  compareFrameFiles,
  flattenMetrics,
  formatRunSummary,
  FRAME_SCENARIOS,
  type FrameBenchFile,
  type FrameBenchRun,
  type FrameScenarioName,
  parseFrameLog,
  type RawFrameRecord,
  type ScenarioSummary,
  type ScenarioWindow,
  summarizeScenario,
  TARGET_HZ,
} from "./frames-report.ts";
import { fillAutomations } from "./automations-fixture.ts";
import { fillInbox } from "./inbox-fixture.ts";
import { RUN_MARKER, watchMachine } from "./machine.ts";
import { loadWarnings, round } from "./report.ts";
import { indexes, inSequence } from "./scenarios.ts";
import { fillWorkflows } from "./workflows-fixture.ts";

const REPO = path.join(import.meta.dirname, "..", "..");
const RESULTS = path.join(SCRATCH, "bench");
const MODEL_SELECTION = { instanceId: "scripted", model: "scripted-model" };
const ACCESS_MODE = "auto-accept-edits";

const USAGE = `Usage: node scripts/bench/frames.ts <command>
  run [--runs N] [--only <scenario>]... [--profile perf] [--out <file>] [--keep-log]
                         measure sustained desktop frame times in a real window built with a Cargo profile
  compare <before.json> <after.json> [--threshold 10] [--floor 0.25]
                         compare two frame benchmark JSON files; exits 1 on regression
Scenarios: ${FRAME_SCENARIOS.join(", ")}. Target: ${TARGET_HZ} Hz (${round(BUDGET_MS, 2)} ms budget).`;

class FramesBenchError extends Error {}

const stamp = () =>
  new Date()
    .toISOString()
    .replaceAll(":", "-")
    .replace(/\.\d+Z$/, "Z");

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const git = (...args: string[]) => {
  try {
    return execFileSync("git", args, { cwd: REPO, encoding: "utf8" }).trim();
  } catch {
    return "";
  }
};

const readJson = <A>(file: string): A => {
  if (!fs.existsSync(file)) throw new FramesBenchError(`There is no file at ${file}.`);
  return JSON.parse(fs.readFileSync(file, "utf8")) as A;
};

const writeJson = (file: string, value: unknown) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
};

const positive = (value: string | undefined, name: string) => {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new FramesBenchError(`${name} takes a whole number above 0.`);
  }
  return parsed;
};

const scenariosOf = (only: ReadonlyArray<string>): ReadonlyArray<FrameScenarioName> => {
  if (only.length === 0) return FRAME_SCENARIOS;
  const unknown = only.filter((name) => !(FRAME_SCENARIOS as ReadonlyArray<string>).includes(name));
  if (unknown.length > 0) {
    throw new FramesBenchError(
      `Unknown scenario: ${unknown.join(", ")}. Scenarios: ${FRAME_SCENARIOS.join(", ")}.`,
    );
  }
  return only as ReadonlyArray<FrameScenarioName>;
};

const LaunchSchema = S.decodeUnknownSync(
  S.Struct({ socket: S.NonEmptyString, env: S.Record(S.String, S.String) }),
);

const ScriptedTurnSchema = S.decodeUnknownSync(
  S.Struct({
    turn: S.Number,
    threadId: S.String,
    runId: S.String,
    text: S.String,
    cwd: S.String,
    environment: S.Record(S.String, S.String),
  }),
);

interface TreeElement {
  readonly key?: string;
  readonly text?: string;
  readonly rect?: readonly [number, number, number, number];
  readonly opacity?: number;
}

/** Where the handle that resizes the right panel is. */
const panelHandle = async (call: InspectorCall) => {
  const { tree } = (await call("tree")) as { tree: { elements: ReadonlyArray<TreeElement> } };
  const rect = tree.elements.find((e) => e.key === "panel-resize")?.rect;
  assert.ok(rect, "Expected panel-resize handle rect");
  return { x: rect[0] + rect[2] / 2, y: rect[1] + rect[3] / 2 };
};

const turnMarkdown = (index: number) =>
  [
    `## Analysis step ${index}: sync queue and frame budget`,
    "",
    `Reviewed \`packages/orchestration/src/host/assistant-text-hub.ts\` and \`apps/app/src/view.rs\` for turn **${index}**. When streaming deltas arrive, the desktop must avoid rebuilding untouched rows or re-shaping unchanged markdown blocks.`,
    "",
    `- Checked **virtual list** overscan bounds for batch \`#${index}\``,
    `- Verified *retained region* invalidation stays local to active rows`,
    `- Confirmed inline code \`FrameStage::Layout\` stays within 6.06 ms`,
    "",
    "```typescript",
    `export function applyBatch${index}(entries: ReadonlyArray<string>, limit: number): string[] {`,
    `  const out: string[] = [];`,
    `  for (const entry of entries) {`,
    `    if (out.length >= limit) break;`,
    `    out.push(entry.trim());`,
    `  }`,
    `  return out;`,
    "}",
    "```",
    "",
    `> [!NOTE]`,
    `> Turn ${index} summary: keep layout, text shaping, and paint passes bounded while scrolling or streaming.`,
  ].join("\n");

const longReply = () =>
  Array.from(
    { length: 140 },
    (_, i) =>
      `Long reply paragraph ${i + 1}. ` +
      "The window lays out and shapes only what the reader can see, with `inline code`, **strong** and *emphasis* in every paragraph. " +
      `Closing ${i + 1}.`,
  ).join("\n\n");

const htmlPage = (at: number) =>
  `<h3>Machine ${at}</h3><div style="display:flex;align-items:flex-end;gap:8px;height:180px">${Array.from(
    { length: 24 },
    (_, bar) =>
      `<div style="flex:1;height:${20 + ((bar * at * 37) % 150)}px;background:var(--chart-1, teal)"></div>`,
  ).join("")}</div>`;

const sampleSource = (version: number) =>
  Array.from(
    { length: 48 },
    (_, i) =>
      `export const step${i + 1} = (input: number) => input * ${version} + ${i + 1}; // line ${i + 1}`,
  ).join("\n") + "\n";

const runSingle = async (
  selected: ReadonlyArray<FrameScenarioName>,
  keepLog: boolean,
  profile: string,
): Promise<{
  readonly run: FrameBenchRun;
  readonly refreshHz: number | null;
  readonly logPath: string | null;
}> => {
  const id = crypto.randomBytes(4).toString("hex");
  const name = `frames-${id}`;
  const folder = path.join(SCRATCH, "tmp", name);
  const home = path.join(folder, "home");
  const repo = path.join(folder, "repo");
  const frameLogPath = path.join(folder, "frames.jsonl");

  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(UNBLOCK_|GIT_|GH_|GITHUB_)/.test(key)) delete env[key];
  }
  Object.assign(env, GIT_ENV, {
    GIT_ALLOW_PROTOCOL: "file",
    HOME: folder,
    XDG_CONFIG_HOME: path.join(folder, ".config"),
    UNBLOCK_HOME: home,
    [RUN_MARKER]: id,
  });

  const execFileAsync = promisify(execFile);
  const execute = async (file: string, args: string[], over: Record<string, string> = {}) => {
    const { stdout } = await execFileAsync(process.execPath, [file, ...args], {
      cwd: REPO,
      env: { ...env, ...over },
      timeout: 120_000,
    });
    return stdout.trim();
  };
  const scratch = (...args: string[]) => execute("scripts/scratch.ts", args);
  const un = async (...args: string[]) => {
    const output = await execute("apps/cli/src/main.ts", args);
    return output.startsWith("{") ? (JSON.parse(output) as Record<string, unknown>) : output;
  };
  const invoke = (cmd: string, input: object = {}) =>
    un("run", cmd, "--input", JSON.stringify(input));
  const nextTurn = async (threadId?: string) =>
    ScriptedTurnSchema(
      JSON.parse(
        await execute("apps/cli/src/main.ts", [
          "run",
          "scripted.next-turn",
          "--input",
          JSON.stringify({ threadId }),
        ]),
      ),
    );
  const waitForRun = async (threadId: string, runId: string) => {
    const res = (await invoke("threads.wait", {
      threadId,
      runId,
      timeoutSeconds: 30,
    })) as { timedOut: boolean };
    assert.equal(res.timedOut, false, "scripted run timed out");
  };

  let savedLogPath: string | null = null;
  let inbox: Awaited<ReturnType<typeof fillInbox>> | undefined;
  const githubRequests: Record<string, number> = {};
  const watcher = watchMachine(id);

  try {
    const launched = LaunchSchema(
      JSON.parse(await scratch("up", name, "--scripted", "--fake-agents", "--repo")),
    );
    Object.assign(env, launched.env);

    const { project } = (await invoke("projects.add", { folder: repo, title: "Monodrive" })) as {
      project: { id: string };
    };
    await invoke("projects.writeFile", {
      cwd: repo,
      relativePath: "src/sync-engine.ts",
      contents: sampleSource(1),
    });
    await invoke("projects.writeFile", {
      cwd: repo,
      relativePath: "src/conflict-resolver.ts",
      contents: sampleSource(2),
    });

    const created = (await invoke("threads.create", {
      folder: repo,
      title: "Sustained frame benchmark",
      modelSelection: MODEL_SELECTION,
      accessMode: ACCESS_MODE,
    })) as { threadId: string };
    const { threadId } = created;

    const historyTurns = 18;
    await inSequence(indexes(historyTurns), async (i) => {
      const n = i + 1;
      const sent = (await invoke("threads.send", {
        threadId,
        text: `Turn ${n}: inspect frame timing and markdown layout for batch ${n}.`,
      })) as { runId: string };
      const turn = await nextTurn(threadId);
      await invoke("scripted.items", {
        turn: turn.turn,
        items: [
          {
            kind: "reasoning",
            itemId: `reason-${n}`,
            text: `Checking layout cache and text shaping metrics for batch ${n}.`,
            completed: true,
          },
          {
            kind: "command",
            itemId: `cmd-${n}`,
            title: "Run check",
            command: `git diff --stat -- src/sync-engine.ts`,
            output: ` src/sync-engine.ts | ${10 + n} +++++-----\n 1 file changed`,
          },
          {
            kind: "assistant",
            itemId: `ans-${n}`,
            text: turnMarkdown(n),
            completed: true,
          },
        ],
      });
      await invoke("scripted.complete", { turn: turn.turn });
      await waitForRun(threadId, sent.runId);
    });

    const windows: ScenarioWindow[] = [];
    const want = new Set(selected);
    if (selected.some((scenario) => scenario.startsWith("inbox-"))) {
      inbox = await fillInbox(folder, home, env, invoke);
      console.error(`  the inbox holds ${inbox.items} items`);
    }
    const busyAutomation = selected.some((scenario) => scenario.startsWith("automations-"))
      ? await fillAutomations(home, project.id, MODEL_SELECTION, invoke)
      : undefined;
    const longRun = selected.some((scenario) => scenario.startsWith("workflows-"))
      ? await fillWorkflows(home, project.id, invoke)
      : undefined;

    const appEnv: NodeJS.ProcessEnv = {
      ...process.env,
      UNBLOCK_FRAME_LOG: frameLogPath,
      [RUN_MARKER]: id,
    };

    const drive = async (call: InspectorCall) => {
      const wait = (params: Record<string, unknown>) => call("wait", { timeout: 20, ...params });
      const input = (events: ReadonlyArray<Record<string, unknown>>, awaitFrame = true) =>
        call("input", { events, awaitFrame, timeout: 15 });
      const tap = async (key: string) => {
        await wait({ key, idle: true });
        await input([{ type: "tap", key }]);
      };
      const settle = async () => {
        await wait({ idle: true });
        await sleep(180);
      };
      const measure = async (scenario: FrameScenarioName, action: () => Promise<void>) => {
        if (!want.has(scenario)) return;
        console.error(`  ${scenario}`);
        await settle();
        const requested = inbox?.github.requests.length ?? 0;
        const startEpochMs = Date.now();
        await action();
        const endEpochMs = Date.now();
        if (inbox && scenario.startsWith("inbox-")) {
          githubRequests[scenario] = inbox.github.requests.length - requested;
        }
        windows.push({ name: scenario, startEpochMs, endEpochMs });
        await sleep(120);
      };

      await wait({ key: threadId });
      await tap(threadId);
      await wait({ text: `Turn ${historyTurns} summary:` });
      await settle();

      const viewportKey = `transcript-${threadId}-viewport`;

      await measure("idle", async () => {
        await sleep(2_000);
      });

      if (want.has("waiting")) {
        await invoke("threads.send", { threadId, text: "Run the checks." });
        const turn = await nextTurn(threadId);
        const suite = { taskId: "suite", kind: "command", description: "Run the full check" };
        await invoke("scripted.background", { turn: turn.turn, tasks: [suite] });
        const awaited = JSON.stringify({ taskIds: [suite.taskId] });
        await execute(
          "apps/cli/src/main.ts",
          ["run", "threads.awaitBackground", "--input", awaited],
          turn.environment,
        );
        await invoke("scripted.complete", { turn: turn.turn });
        await wait({ key: "background-work", text: suite.description });
        await measure("waiting", async () => {
          await sleep(2_000);
        });
        await invoke("threads.interrupt", { threadId });
      }

      await measure("stream-burst", async () => {
        const sent = (await invoke("threads.send", {
          threadId,
          text: "Stream a burst response.",
        })) as { runId: string };
        const turn = await nextTurn(threadId);
        await invoke("scripted.text-deltas", {
          turn: turn.turn,
          itemId: `burst-${turn.turn}`,
          count: 140,
          paragraphChars: 140,
        });
        await invoke("scripted.complete", { turn: turn.turn });
        await waitForRun(threadId, sent.runId);
        await wait({ text: "Paragraph 140." });
        await sleep(120);
      });

      await measure("stream-paced", async () => {
        const sent = (await invoke("threads.send", {
          threadId,
          text: "Stream a paced response.",
        })) as { runId: string };
        const turn = await nextTurn(threadId);
        await invoke("scripted.text-deltas", {
          turn: turn.turn,
          itemId: `paced-${turn.turn}`,
          count: 60,
          intervalMs: 25,
          paragraphChars: 140,
        });
        await invoke("scripted.complete", { turn: turn.turn });
        await waitForRun(threadId, sent.runId);
        await wait({ text: "Paragraph 60." });
        await sleep(120);
      });

      await measure("work-rows", async () => {
        const sent = (await invoke("threads.send", {
          threadId,
          text: "Run a batch of checks.",
        })) as { runId: string };
        const turn = await nextTurn(threadId);
        await inSequence(indexes(30), async (i) => {
          await invoke("scripted.items", {
            turn: turn.turn,
            items: [
              {
                kind: "command",
                itemId: `work-${turn.turn}-${i}`,
                title: "Run check",
                command: `vp test run packages/kernel/test/case-${i}.test.ts`,
                output: ` Test Files  1 passed (1)\n      Tests  ${i + 3} passed (${i + 3})`,
              },
            ],
          });
        });
        await invoke("scripted.complete", { turn: turn.turn });
        await waitForRun(threadId, sent.runId);
        await sleep(120);
      });

      if (want.has("long-reply")) {
        const shown = (await call("tree")) as { tree: { elements: ReadonlyArray<TreeElement> } };
        if (shown.tree.elements.some((e) => e.key === "scroll-to-end")) {
          await tap("scroll-to-end");
        }
      }
      await measure("long-reply", async () => {
        const sent = (await invoke("threads.send", {
          threadId,
          text: "Answer at length in one piece.",
        })) as { runId: string };
        const turn = await nextTurn(threadId);
        await invoke("scripted.items", {
          turn: turn.turn,
          items: [
            { kind: "assistant", itemId: `long-${turn.turn}`, text: longReply(), completed: true },
          ],
        });
        await invoke("scripted.complete", { turn: turn.turn });
        await waitForRun(threadId, sent.runId);
        await wait({ text: "Closing 140." });
        await sleep(120);
      });

      await measure("scroll", async () => {
        await input([{ type: "move", key: viewportKey }]);
        await inSequence(indexes(40), async () => {
          await input([{ type: "wheel", key: viewportKey, dy: 160, precise: true }]);
        });
        await input([{ type: "fling", key: viewportKey, v: 3200 }]);
        await sleep(350);
        await inSequence(indexes(40), async () => {
          await input([{ type: "wheel", key: viewportKey, dy: -160, precise: true }]);
        });
        await input([{ type: "fling", key: viewportKey, v: -3200 }]);
        await sleep(350);
      });

      await measure("panels", async () => {
        await tap("right-panel");
        await tap("surface-diff");
        await wait({ key: "panel-resize", idle: true });

        const { x: startX, y: startY } = await panelHandle(call);

        await input([{ type: "down", x: startX, y: startY }]);
        const steps = 28;
        await inSequence(indexes(steps), async (i) => {
          const x = startX - ((i + 1) / steps) * 180;
          await input([{ type: "move", x, y: startY }]);
        });
        assert.ok(
          startX - (await panelHandle(call)).x > 90,
          "Dragging its handle did not resize the panel",
        );
        await inSequence(indexes(steps), async (i) => {
          const x = startX - 180 + ((i + 1) / steps) * 180;
          await input([{ type: "move", x, y: startY }]);
        });
        await input([{ type: "up", x: startX, y: startY }]);
        await sleep(150);

        await tap("toggle");
        await tap("toggle");
        await tap("right-panel");
        await sleep(150);
      });

      if (want.has("terminal")) {
        const toggle = () =>
          input([
            { type: "key", name: "j", cmd: true },
            { type: "key-up", name: "j", cmd: true },
          ]);
        await toggle();
        await wait({ key: "terminal-grid" });
        await sleep(400);
        const run = (command: string) =>
          call("input", {
            events: [
              { type: "type", text: command, every: 0 },
              { type: "key", name: "Enter" },
              { type: "key-up", name: "Enter" },
            ],
          });
        const screen = "terminal-body";
        await measure("terminal", async () => {
          await run("seq 1 300000");
          await sleep(900);
          await run("for i in $(seq 200); do echo line $i of a slow build; sleep 0.01; done");
          await sleep(1_200);
          await inSequence(indexes(40), async (i) => {
            await input([{ type: "wheel", key: screen, dy: i < 20 ? 160 : -160, precise: true }]);
          });
          await sleep(200);
        });
        await toggle();
        await sleep(300);
      }

      if (want.has("browser")) {
        const cards = Array.from(
          { length: 600 },
          (_, at) =>
            `<article><h2>Order ${at}</h2><p>${"A line of the order. ".repeat(12)}</p></article>`,
        );
        const page = `<!doctype html><title>Orders</title><style>
          article { margin: 12px; padding: 12px; border-radius: 12px; box-shadow: 0 2px 12px #0003 }
          i { display: block; width: 40px; height: 40px; background: teal; animation: spin 1s linear infinite }
          @keyframes spin { to { transform: rotate(1turn) } }
          </style><i></i>${cards.join("")}`;
        const site = createServer((_, response) => {
          response.setHeader("content-type", "text/html; charset=utf-8");
          response.end(page);
        });
        await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
        const { port } = site.address() as AddressInfo;
        const url = `http://127.0.0.1:${port}/`;
        await invoke("browser.open", { threadId, url, reveal: true });
        await invoke("browser.snapshot", { threadId });
        await wait({ key: "browser-body" });
        await sleep(400);
        await measure("browser", async () => {
          await sleep(600);
          await inSequence(indexes(60), async (i) => {
            await input([
              { type: "wheel", key: "browser-body", dy: i < 40 ? -160 : 160, precise: true },
            ]);
          });
          await sleep(300);
        });
        site.closeAllConnections();
        site.close();
        await tap("right-panel");
        await sleep(300);
      }

      if (want.has("side-chat")) {
        await call("input", {
          events: [
            { type: "tap", key: `composer-${threadId}` },
            { type: "type", text: "/side What is it writing?", every: 0 },
            { type: "key", name: "Enter" },
            { type: "key-up", name: "Enter" },
          ],
        });
        const aside = await nextTurn();
        const sent = (await invoke("threads.send", {
          threadId,
          text: "Stream beside a side chat.",
        })) as { runId: string };
        const turn = await nextTurn(threadId);
        const streamed = (each: { turn: number }, item: string) =>
          invoke("scripted.text-deltas", {
            turn: each.turn,
            itemId: `${item}-${each.turn}`,
            count: 60,
            intervalMs: 25,
            paragraphChars: 140,
          });
        await measure("side-chat", async () => {
          await Promise.all([streamed(aside, "aside"), streamed(turn, "beside")]);
          await sleep(120);
        });
        await invoke("scripted.complete", { turn: aside.turn });
        await invoke("scripted.complete", { turn: turn.turn });
        await waitForRun(threadId, sent.runId);
        await call("input", { events: [{ type: "tap", key: "right-panel" }] });
        await sleep(400);
      }

      await measure("typing", async () => {
        const composerKey = `composer-${threadId}`;
        await tap(composerKey);
        const prompt =
          "# Frame check\nInspect **layout**, *text shaping*, and `apps/app/src/view.rs` across 165 Hz frames while typing a realistic multi-line prompt.";
        await inSequence(indexes(prompt.length), async (i) => {
          const ch = prompt[i] ?? "";
          if (ch === "\n") {
            await input([
              { type: "key", name: "Enter", shift: true },
              { type: "key-up", name: "Enter", shift: true },
            ]);
          } else {
            await input([{ type: "type", text: ch, every: 0 }]);
          }
        });
        await sleep(120);
      });

      if (want.has("pages")) {
        const { threadId: paged } = (await invoke("threads.create", {
          folder: repo,
          title: "Pages in a thread",
          modelSelection: MODEL_SELECTION,
          accessMode: ACCESS_MODE,
        })) as { threadId: string };
        const sent = (await invoke("threads.send", {
          threadId: paged,
          text: "Show every machine.",
        })) as { runId: string };
        const { turn, environment } = await nextTurn(paged);
        await inSequence(indexes(24), async (at) => {
          const page = { title: `Machine ${at + 1}`, html: htmlPage(at + 1), height: 260 };
          const args = ["run", "threads.renderHtml", "--input", JSON.stringify(page)];
          const output = JSON.parse(await execute("apps/cli/src/main.ts", args, environment));
          const item = {
            kind: "tool",
            itemId: `page-${at}`,
            toolName: "mcp__un__threads_renderHtml",
          };
          await invoke("scripted.items", { turn, items: [{ ...item, input: page, output }] });
        });
        await invoke("scripted.complete", { turn });
        await waitForRun(paged, sent.runId);
        await tap(paged);
        const viewport = `transcript-${paged}-viewport`;
        await wait({ key: viewport });
        await sleep(2_500);
        const { tree } = (await call("tree")) as { tree: { elements: ReadonlyArray<TreeElement> } };
        assert.ok(
          tree.elements.some((e) => e.key?.startsWith("html-page-tool") && e.opacity !== 0),
          "No page drew itself",
        );
        await measure("pages", async () => {
          await inSequence(indexes(120), async (i) => {
            await input([{ type: "wheel", key: viewport, dy: i < 60 ? 100 : -100, precise: true }]);
          });
          await sleep(300);
        });
      }

      if (inbox) {
        const wheel = (dy: number) =>
          inSequence(indexes(40), async () => {
            await input([{ type: "wheel", x: 500, y: 600, dy, precise: true }]);
          });
        const openInbox = async () => {
          await tap("Inbox");
          await wait({ key: "inbox-item-0", idle: true });
          await wait({ text: "Description" });
        };
        await measure("inbox-open", async () => {
          await openInbox();
          await sleep(300);
        });
        if (!want.has("inbox-open")) await openInbox();

        await measure("inbox-scroll", async () => {
          await input([{ type: "move", key: "inbox-item-3" }]);
          await wheel(-120);
          await wheel(120);
          await sleep(200);
        });

        await measure("inbox-select", async () => {
          await inSequence(indexes(6), async (n) => {
            await tap(`inbox-item-${n}`);
            await sleep(250);
          });
        });

        await measure("inbox-search", async () => {
          await tap("inbox-search");
          await inSequence([..."batch vorea"], async (text) => {
            await input([{ type: "type", text, every: 0 }]);
          });
          await sleep(300);
          await tap("inbox-search-clear");
          await sleep(300);
        });

        await measure("inbox-filter", async () => {
          await tap("inbox-filters");
          await tap("inbox-filter-kind");
          await tap("inbox-filter-kind-pull_request");
          await sleep(300);
        });

        await measure("inbox-sort", async () => {
          await tap("inbox-sort");
          await tap("inbox-sort-readiness");
          await sleep(300);
        });

        await measure("inbox-diff", async () => {
          await tap("inbox-item-1");
          await tap("pr-tab-code");
          await wait({ key: "pr-line-0-5" });
          await input([{ type: "move", key: "pr-file-toggle-0" }]);
          await inSequence(indexes(40), async () => {
            await input([{ type: "wheel", x: 1100, y: 700, dy: -160, precise: true }]);
          });
          await sleep(200);
        });
      }

      const wheel = (x: number, dy: number) =>
        inSequence(indexes(40), async () => {
          await input([{ type: "wheel", x, y: 500, dy, precise: true }]);
        });

      if (busyAutomation !== undefined) {
        await measure("automations-open", async () => {
          await tap("Automations");
          await wait({ key: "automation-title", idle: true });
          await sleep(300);
        });
        if (!want.has("automations-open")) await tap("Automations");
        await wait({ key: "automation-title", idle: true });

        await measure("automations-scroll", async () => {
          await input([{ type: "move", x: 500, y: 500 }]);
          await wheel(500, -120);
          await wheel(500, 120);
          await sleep(200);
        });

        await wheel(500, -120);
        await measure("automations-select", async () => {
          const shown = (await call("tree")) as {
            tree: { elements: ReadonlyArray<TreeElement> };
          };
          const rows = shown.tree.elements.filter(
            ({ key, rect }) =>
              /^automation-[0-9a-f-]{36}$/.test(key ?? "") &&
              rect !== undefined &&
              rect[1] > 60 &&
              rect[1] < 700,
          );
          await inSequence(rows.slice(-6), async ({ key }) => {
            await tap(key ?? "");
            await sleep(250);
          });
        });

        await tap(busyAutomation);
        await tap("automation-tab-runs");
        await wait({ text: "Show 25 more", idle: true });
        await input([{ type: "move", x: 1100, y: 500 }]);
        await wheel(1100, -120);
        await tap("automation-runs-more");
        await measure("automations-runs", async () => {
          await wheel(1100, -120);
          await wheel(1100, 120);
          await sleep(200);
        });

        await measure("automations-new", async () => {
          await tap("automation-new");
          await wait({ key: "automation-template-nightly-e2e", idle: true });
          await sleep(300);
        });
        if (want.has("automations-new")) await tap("automations-parent");
      }

      if (longRun !== undefined) {
        if (busyAutomation === undefined) await tap("Automations");
        await wait({ key: "automations-area-workflows", idle: true });
        await measure("workflows-open", async () => {
          await tap("automations-area-workflows");
          await wait({ key: "workflow-choice-0", idle: true });
          await sleep(300);
        });
        if (!want.has("workflows-open")) await tap("automations-area-workflows");
        await wait({ key: "workflow-choice-0", idle: true });

        await measure("workflows-run", async () => {
          await input([{ type: "move", x: 1100, y: 500 }]);
          await tap("workflow-steps-earlier");
          await wheel(1100, -120);
          await wheel(1100, 120);
          await sleep(200);
        });

        await measure("workflows-select", async () => {
          await inSequence(indexes(6), async (n) => {
            await tap(`workflow-short-${n}`);
            await sleep(250);
          });
          await tap("workflow-long");
          await sleep(250);
        });

        if (want.has("workflows-setup")) {
          await tap("workflow-new");
          await measure("workflows-setup", async () => {
            await inSequence(["ship-release", "land-stack"], async (template) => {
              await tap(`workflow-template-${template}`);
              await wait({ key: "workflow-setup-then", idle: true });
              await sleep(300);
              await tap("workflow-setup-cancel");
              await sleep(300);
            });
          });
        }
      }

      await sleep(150);
    };

    await using display = await headlessDisplay(appEnv);
    await withApp(["--kernel-socket", launched.socket], folder, drive, display.env, profile);

    const machine = watcher.stop();
    const rawContent = fs.existsSync(frameLogPath) ? fs.readFileSync(frameLogPath, "utf8") : "";
    if (keepLog && rawContent.length > 0) {
      savedLogPath = path.join(RESULTS, `frames-raw-${id}.jsonl`);
      fs.mkdirSync(path.dirname(savedLogPath), { recursive: true });
      fs.writeFileSync(savedLogPath, rawContent);
    }

    const records = parseFrameLog(rawContent);
    const hzRecord = records.find(
      (r): r is RawFrameRecord => r.type === "frame" && typeof r.refreshHz === "number",
    );
    const refreshHz = hzRecord?.refreshHz ?? null;

    const scenarios: Record<string, ScenarioSummary> = {};
    for (const window of windows) {
      scenarios[window.name] = summarizeScenario(window, records, BUDGET_MS);
    }

    return {
      run: {
        machine,
        scenarios,
        githubRequests,
        metrics: flattenMetrics(scenarios),
      },
      refreshHz,
      logPath: savedLogPath,
    };
  } finally {
    watcher.stop();
    await inbox?.github.close();
    if (fs.existsSync(path.join(folder, "scratch.json"))) {
      await scratch("down", name);
    } else if (fs.existsSync(folder)) {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  }
};

const runCommand = async (args: string[]) => {
  const { values } = parseArgs({
    args,
    options: {
      runs: { type: "string" },
      only: { type: "string", multiple: true, default: [] },
      out: { type: "string" },
      "keep-log": { type: "boolean", default: false },
      profile: { type: "string", default: "perf" },
    },
  });
  const runs = positive(values.runs, "--runs") ?? 1;
  const scenarios = scenariosOf(values.only);
  const out = path.resolve(values.out ?? path.join(RESULTS, `frames-${stamp()}.json`));
  const keepLog = values["keep-log"];

  const started = performance.now();
  const measured: FrameBenchRun[] = [];
  let displayRefreshHz: number | null = null;
  const rawLogs: string[] = [];

  await inSequence(indexes(runs), async (index) => {
    console.error(`frames run ${index + 1}/${runs} (${scenarios.join(", ")})`);
    const result = await runSingle(scenarios, keepLog, values.profile);
    measured.push(result.run);
    if (result.refreshHz !== null) displayRefreshHz = result.refreshHz;
    if (result.logPath) rawLogs.push(result.logPath);
  });

  const file: FrameBenchFile = {
    meta: {
      targetHz: TARGET_HZ,
      budgetMs: round(BUDGET_MS, 4),
      displayRefreshHz,
      profile: values.profile,
      scenarios,
      commit: git("rev-parse", "HEAD") || null,
      dirty: git("status", "--porcelain") !== "",
      platform: `${process.platform}-${process.arch}`,
      cpus: os.availableParallelism(),
      node: process.version,
      startedAt: new Date().toISOString(),
    },
    runs: measured,
  };
  writeJson(out, file);
  console.log(formatRunSummary(file));
  for (const warning of loadWarnings("this run", file)) {
    console.error(`warning: ${warning}`);
  }
  const latestMachine = measured.at(-1)?.machine;
  if (latestMachine) {
    console.log(
      `\nMachine: load1=${latestMachine.load1 ?? "n/a"}, otherCpuCores=${latestMachine.otherCpuCores ?? "n/a"} on ${file.meta.cpus} CPUs`,
    );
  }
  for (const logPath of rawLogs) {
    console.log(`Raw log: ${logPath}`);
  }
  console.log(`${out} (${Math.round((performance.now() - started) / 1_000)} s)`);
};

const compareCommand = (args: string[]) => {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      threshold: { type: "string", default: "10" },
      floor: { type: "string", default: "0.25" },
    },
  });
  const [beforePath, afterPath] = positionals;
  if (!beforePath || !afterPath) {
    throw new FramesBenchError("compare takes <before.json> <after.json>.");
  }
  const threshold = Number(values.threshold);
  const floorMs = Number(values.floor);
  const before = readJson<FrameBenchFile>(beforePath);
  const after = readJson<FrameBenchFile>(afterPath);
  for (const warning of [...loadWarnings("before", before), ...loadWarnings("after", after)]) {
    console.error(`warning: ${warning}`);
  }
  const result = compareFrameFiles(before, after, { threshold, floorMs });
  console.log(result.table);
  if (result.improved.length > 0) {
    console.log(`\nimproved (${result.improved.length}): ${result.improved.join(", ")}`);
  }
  if (result.regressed.length > 0) {
    console.log(`\nregressed (${result.regressed.length}): ${result.regressed.join(", ")}`);
    process.exitCode = 1;
  }
};

export const runFramesCli = async (args: string[]) => {
  const [command, ...rest] = args;
  switch (command) {
    case "run":
      return runCommand(rest);
    case "compare":
      return compareCommand(rest);
    default:
      throw new FramesBenchError(USAGE);
  }
};

if (import.meta.main) {
  try {
    await runFramesCli(process.argv.slice(2));
  } catch (error) {
    if (!(error instanceof FramesBenchError)) throw error;
    console.error(error.message);
    process.exitCode = 2;
  }
}
