import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  FIND_IN_TERMINAL,
  headlessDisplay,
  settledFrame,
  withApp,
} from "../apps/app/inspector.mjs";
import { publish } from "../apps/cli/test/fake-git-server.ts";
import { credentialHelper, privateGitServer } from "../apps/cli/test/private-git-server.ts";
import { SCRATCH, gitEnvWith } from "./git-isolation.ts";
import { verification } from "./verification.ts";
import { checkAgentUpdates } from "./verify-agent-updates.mjs";
import { checkAutomations, checkGitHubTriggers } from "./verify-automations.mjs";
import { checkBots } from "./verify-bots.mjs";
import { checkBrowser, forgetBrowsers, withFirefox } from "./verify-browser.mjs";
import { checkCitations } from "./verify-citations.mjs";
import { checkReferences } from "./verify-references.mjs";
import { checkPageComments } from "./verify-page-comments.mjs";
import { checkGallery } from "./verify-gallery.mjs";
import { checkMcpServers, withoutBrowser } from "./verify-mcp-servers.mjs";
import { checkMedia } from "./verify-media.mjs";
import { checkModels } from "./verify-models.mjs";
import { checkPages } from "./verify-pages.mjs";
import { checkPageSizes } from "./verify-page-sizes.mjs";
import { checkPairing } from "./verify-pairing.mjs";
import { checkSecrets } from "./verify-secrets.mjs";
import { checkSignIn } from "./verify-sign-in.mjs";
import { checkSideChats } from "./verify-side-chats.mjs";
import { checkSnooze } from "./verify-snooze.mjs";
import { checkSubagents } from "./verify-subagents.mjs";
import { checkTerminal, shellSays } from "./verify-terminal.mjs";
import { checkWorkflows } from "./verify-workflows.mjs";
import { addBots, addIcon } from "./verify-workspace.mjs";

const JOURNEYS = [
  "threads",
  "bots",
  "terminal",
  "browser",
  "page-comments",
  "page-sizes",
  "pages",
  "media",
  "models",
  "gallery",
  "extensions",
  "machines",
  "pairing",
  "citations",
  "references",
  "secrets",
  "mcp-servers",
  "agent-updates",
  "sign-in",
  "side-chats",
  "subagents",
  "automations",
  "github-triggers",
  "workflows",
];
const named = process.argv.slice(2);
if (named.some((journey) => !JOURNEYS.includes(journey))) {
  console.error(`Usage: vp run verify:desktop [journey...]\nJourneys: ${JOURNEYS.join(", ")}`);
  process.exit(64);
}
const chosen = JOURNEYS.filter((journey) => named.length === 0 || named.includes(journey));

const { verify, name, home, repo, env, status, run, un, nextTurn, steps, passed } =
  verification("desktop");
const out = join(SCRATCH, "proof", name);
const projectTitle = "Monodrive";
const threadTitle = "Review offline sync";
const modelSelection = { instanceId: "scripted", model: "scripted-model" };
const accessMode = "approval-required";

const handMadeExtension = `import { Command, Extension } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const Total = Command.make("cost-on-rows.total", {
  title: "Total cost",
  access: "read",
  expose: ["cli"],
  input: Schema.Struct({}),
  output: Schema.Number,
});

export default Extension.make({ activate: Command.handle(Total, () => Effect.succeed(0)) });
`;

const standupExtension = `import { Command, Extension, Stream } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as EffectStream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

const State = Schema.Struct({ notes: Schema.Array(Schema.String) });
const Notes = Stream.make("standup.notes", {
  title: "Standup notes",
  access: "read",
  input: Schema.Struct({}),
  item: State,
});
const Add = Command.make("standup.add", {
  title: "Add a note",
  access: "write",
  expose: ["cli"],
  input: Schema.Struct({ note: Schema.String }),
  output: Schema.Struct({}),
});

export default Extension.make({
  activate: Effect.gen(function* () {
    const state = yield* SubscriptionRef.make<typeof State.Type>({ notes: ["Ship the page"] });
    yield* Stream.handle(Notes, () =>
      SubscriptionRef.changes(state).pipe(
        EffectStream.zipWithIndex,
        EffectStream.map(([item, index]) => ({ sequence: index + 1, item })),
      ),
    );
    yield* Command.handle(Add, ({ note }) =>
      SubscriptionRef.update(state, ({ notes }) => ({ notes: [...notes, note] })).pipe(
        Effect.as({}),
      ),
    );
  }),
});
`;
const standupView = `const ui = require("@rune/ui");
const { run } = require("@unblock/extension");
const text = (value, color, size) => ui.text(value, { size: size || 14, lineHeight: size ? 16 : 18, color });
module.exports = {
  render(view, { item }) {
    const notes = item ? item.notes : [];
    return ui.col({ w: "full", gap: 12 }, [
      text(notes.length === 1 ? "1 note" : notes.length + " notes", "text-weak", 13),
      ...notes.map((note) =>
        ui.row({ w: "full", px: 14, py: 12, radius: 12, fill: "surface-1" }, [text(note, "text-strong")]),
      ),
      ui.row(
        {
          key: "standup-add",
          role: "button",
          label: "Add note",
          focusable: true,
          h: 32,
          px: 12,
          align: "center",
          radius: 8,
          fill: "surface-hover",
          onPress: () => run("standup.add", { note: "Record the demo" }),
        },
        [text("Add note", "text-strong", 13)],
      ),
    ]);
  },
};
`;

const waitForRun = async ({ threadId, runId }, expected) => {
  const result = await run("threads.wait", { threadId, runId, timeoutSeconds: 15 });
  assert.equal(result.timedOut, false);
  assert.deepEqual(result.resultRun, { runId, status: expected });
};

const finish = async (agent, itemId, text) => {
  await run("scripted.text", { turn: agent.turn, itemId, text, completed: true });
  await run("scripted.complete", { turn: agent.turn });
  await waitForRun(agent, "completed");
};

const fromCli = async (threadId, text, itemId, answer) => {
  const { runId } = await run("threads.send", { threadId, text });
  const agent = await nextTurn(threadId);
  assert.equal(agent.runId, runId);
  await finish(agent, itemId, answer);
  return runId;
};

const checkHistory = async (threadId, projectId, messages, runs, resolution) => {
  const { projection } = await run("threads.get", { threadId });
  assert.equal(projection.thread.projectId, projectId);
  assert.deepEqual(
    projection.messages.map(({ role, text }) => [role, text]),
    messages,
  );
  assert.deepEqual(
    projection.runs.map((runState) => runState.status),
    runs,
  );
  assert.deepEqual(
    projection.runtimeRequests.map(({ id, status: state, decision }) => ({ id, state, decision })),
    [resolution],
  );
  return projection.thread;
};

const movingContent = (e) =>
  e.moving &&
  (e.text ||
    e.key === "sidebar-clip" ||
    e.key?.startsWith("thread:") ||
    e.key?.startsWith("selection-"));

function duration(elements, runId) {
  const matches = elements.filter((e) => e.key === "worked-" + runId);
  assert.equal(matches.length, 1, "Expected one duration for " + runId);
  assert.match(matches[0].text, /^Worked for \d+/);
  return matches[0].text;
}

function inspector(call) {
  const wait = (params) => call("wait", { timeout: 10, ...params });
  const input = (...events) => call("input", { events });
  const until = async (settled, problem, deadline = Date.now() + 10_000) => {
    const { frame } = await wait({ frame: 1 });
    const { tree } = await call("tree");
    if (settled(tree.elements.filter((e) => !e.exiting))) return;
    assert.ok(Date.now() < deadline, problem + " after 10 seconds");
    await wait({ frame: frame + 1 });
    await until(settled, problem, deadline);
  };
  const gone = (key) =>
    until((shown) => !shown.some((e) => e.key === key), key + " is still in the window");
  const tap = async (key, text) => {
    await wait({ key, text });
    await until(
      (shown) => !shown.some((e) => e.key === key && e.disabled),
      key + " is still disabled",
    );
    await input({ type: "tap", key });
    steps.push({ action: "Tap", result: key });
  };
  // An empty thread's composer moves to the middle once the thread is there, from under a click.
  const focus = async (key, deadline = Date.now() + 10_000) => {
    await tap(key);
    const { tree } = await call("tree");
    if (tree.elements.some((e) => e.key === key && e.focused)) return;
    assert.ok(Date.now() < deadline, key + " never took focus in 10 seconds");
    await focus(key, deadline);
  };
  const type = async (id, text) => {
    await focus("composer-" + id);
    await input({ type: "type", text, every: 0 });
  };
  const send = async (
    id,
    text,
    folder,
    { model = modelSelection, access = accessMode, worktree = false } = {},
  ) => {
    await type(id, text);
    await tap("send");
    const agent = await nextTurn();
    if (id !== "new") assert.equal(agent.threadId, id);
    assert.equal(agent.text, text);
    if (worktree) {
      const { projection } = await run("threads.get", { threadId: agent.threadId });
      assert.notEqual(agent.cwd, realpathSync(folder));
      assert.equal(agent.cwd, realpathSync(projection.thread.worktreePath));
    } else {
      assert.equal(agent.cwd, realpathSync(folder));
    }
    assert.equal(agent.instanceId, model.instanceId);
    assert.equal(agent.model, model.model);
    assert.equal(agent.accessMode, access);
    return agent;
  };
  const capture = async (label) => {
    const tree = await settledFrame(call, movingContent);
    const file = join(out, label);
    writeFileSync(file + ".json", JSON.stringify(tree));
    const image = await call("snap", { path: file + ".png" });
    await call("clock", { mode: "wall" });
    assert.ok(image.bytes > 0);
    steps.push({
      action: "Capture " + label,
      result: { tree: file + ".json", image: file + ".png" },
    });
    const visible = tree.elements.filter((e) => !e.exiting);
    const error = visible.find((e) => e.role === "alert");
    if (error) {
      const detail = visible.find((e) => e.text && e.path.startsWith(error.path + "/"));
      assert.fail(label + " showed " + error.key + ": " + (detail?.text ?? error.label));
    }
    return visible;
  };
  const decide = async (agent, nativeId, command, decision) => {
    const { requestId } = await run("scripted.approval", {
      turn: agent.turn,
      nativeId,
      prompt: "Run `" + command + "`?",
    });
    await wait({ key: "request-card-" + requestId, text: command });
    once(await capture(decision === "accept" ? "approval" : "decline"), command);
    await tap("decide-" + decision);
    assert.deepEqual(await run("scripted.next-response"), { requestId, decision });
    return { id: requestId, state: "resolved", decision };
  };
  return { wait, until, gone, tap, type, input, send, capture, decide };
}

function draftRows(elements) {
  return elements.filter((e) => e.role === "button" && e.key?.startsWith("draft:"));
}

function primary(elements, label) {
  const actions = elements.filter((e) => e.key === "send" || e.key === "interrupt");
  assert.deepEqual(
    actions.map((e) => e.label),
    [label],
  );
  const [{ rect, radius }] = actions;
  return { rect, radius };
}

function once(elements, text) {
  const matches = elements.filter((e) => e.text === text);
  assert.equal(matches.length, 1, "Expected one visible copy of " + JSON.stringify(text));
}

const check = async (socket) => {
  const firstPid = await status();
  await run("settings.set", { id: "machines.name", value: "Studio" });
  await run("settings.set", {
    id: "machines.listen",
    value: { enabled: true, host: "127.0.0.1", port: 0 },
  });
  const { project } = await run("projects.add", { folder: repo, title: projectTitle });
  await addIcon(run, env, project, repo, "monodrive");
  await addBots(run, modelSelection);
  const { threadId, agentFolder } = await run("threads.create", {
    folder: repo,
    title: threadTitle,
    modelSelection,
    accessMode,
  });
  const question = "Where do offline edits go?";
  const history = "Edits stay in the local queue.";
  const initialRun = await fromCli(threadId, question, "initial", history);
  mkdirSync(out, { mode: 0o700 });
  console.log("Desktop evidence", out);

  const served = join(SCRATCH, "tmp", name, "served");
  const greeting = join(served, "greeting.git");
  const release = (version, capabilities) =>
    publish(greeting, {
      "src/index.ts": handMadeExtension.replaceAll("cost-on-rows", "greeting"),
      "extension.json": JSON.stringify({
        name: "Greeting",
        version,
        description: "Says hello to each thread",
        capabilities,
      }),
    });
  release("0.1.0", []);
  await using server = await privateGitServer(served, { ana: "scratch-token" });
  const gitUser = credentialHelper(join(SCRATCH, "tmp", name, "user"), server.host);

  await using display = await headlessDisplay();
  const drive = async (call) => {
    const { wait, until, gone, tap, type, input, send, capture, decide } = inspector(call);
    const escape = () => input({ type: "key", name: "Escape" }, { type: "key-up", name: "Escape" });
    const inspectConnection = async () => {
      await tap("developer");
      await wait({ key: "kernel-status", text: "Connected" });
    };
    const threadOption = async (action) => {
      await tap("thread-options", "Thread options");
      await tap("options-" + action);
    };
    const scrollToAdded = async () => {
      await input({ type: "move", key: "page-extensions" });
      await input({ type: "wheel", key: "page-extensions", dy: -4000, precise: true });
    };
    const threads = async () => {
      await wait({ key: threadId, text: projectTitle });
      await tap(threadId);
      await wait({ text: history });
      const opened = await capture("history");
      assert.ok(opened.some((e) => e.text === threadTitle));
      assert.equal(
        opened.find((e) => e.key === "developer")?.label,
        "Developer tools · Test kernel",
      );
      assert.ok(!opened.some((e) => e.text === "Test kernel"));
      once(opened, question);
      once(opened, history);
      const firstDuration = duration(opened, initialRun);
      passed("Opened the saved project and read the CLI conversation in the desktop");

      await input({ hold: "cmd" });
      await wait({ key: "thread-shortcut-" + threadId });
      await capture("held-shortcuts");
      await input({ hold: "" });
      await gone("thread-shortcut-" + threadId);
      passed("Holding Ctrl or ⌘ shows the sidebar's shortcuts until it is released");

      await tap("spaces");
      await tap("open-settings");
      await tap("settings-nav-projects");
      await tap("project-settings-0");
      await wait({ key: "project-model", text: "Providers default" });
      const inherited = {
        instanceId: "codex",
        model: "gpt-6-luna",
        options: [{ id: "reasoningEffort", value: "low" }],
      };
      await run("settings.set", { id: "threads.defaultModel", value: inherited });
      await wait({ key: "project-model-effort", text: "Low" });
      const overview = await capture("project-overview");
      assert.ok(!overview.some((e) => e.key === "project-model-reset"));
      await tap("project-model");
      await tap("model-gpt-6-luna");
      await wait({ key: "project-model-reset" });
      await input({ type: "key", name: "Escape" }, { type: "key-up", name: "Escape" });
      await run("settings.reset", { id: "threads.defaultModel" });
      const pinned = await run("projects.get", { projectId: project.id });
      assert.deepEqual(pinned.project.defaultModelSelection, inherited);
      await capture("project-pinned");
      await tap("project-model-reset");
      await wait({ key: "project-model", text: "Providers default" });
      await tap("project-settings-tabs-scripts");
      await tap("project-script-add");
      await tap("project-script-name");
      await input({ type: "type", text: "Check changes", every: 0 });
      await tap("project-script-command");
      await input({ type: "type", text: "vp check", every: 0 });
      await tap("project-script-save");
      await wait({ key: "project-script-edit-0" });
      const projectDetails = await run("projects.get", { projectId: project.id });
      assert.ok(!projectDetails.project.defaultModelSelection);
      assert.equal(projectDetails.project.scripts[0].command, "vp check");
      await tap("workspace-page-close");
      await wait({ key: "composer-" + threadId, text: history });
      passed(
        "Project settings inherited, pinned and reset a model, saved a script and returned to the thread",
      );

      const message = "Check the queue for conflicts.";
      const agent = await send(threadId, message, agentFolder);
      const item = { turn: agent.turn, itemId: "check" };
      const partial = "I found";
      const continued = partial + " two local edits";
      const answer = continued + " and no conflicts.";
      await run("scripted.text", { ...item, text: partial, completed: false });
      await wait({ text: partial });
      await run("scripted.text", { ...item, text: continued, completed: false });
      await wait({ text: continued });
      const live = await capture("streaming");
      const slot = primary(opened, "Send");
      assert.deepEqual([...slot.rect.slice(2), slot.radius], [28, 28, 8]);
      assert.deepEqual(primary(live, "Stop"), slot);
      assert.ok(live.some((e) => e.key === "working-pill"));
      assert.match(live.find((e) => e.key === "working-elapsed")?.text, /^\d+s$/);
      assert.equal(duration(live, initialRun), firstDuration);
      once(live, message);
      once(live, continued);
      assert.ok(!live.some((e) => e.text === partial));
      passed("The provider received the desktop message and the window merged a live text update");

      const skills = join(home, "skills/verify");
      const skill = join(skills, "SKILL.md");
      mkdirSync(skills, { recursive: true });
      writeFileSync(skill, "Drive the real window.");
      await run("scripted.context", {
        parts: [
          { id: "tool:Bash", group: "tools", name: "Bash", tokens: 24_000 },
          {
            id: "skills",
            group: "setup",
            name: "Skills",
            tokens: 9_000,
            items: [{ name: "verify", tokens: 9_000, path: skill }],
          },
          { id: "replies", group: "conversation", name: "Replies", tokens: 7_000 },
        ],
      });
      await run("scripted.tokens", {
        turn: agent.turn,
        tokenUsage: { usedTokens: 40_000, maxTokens: 200_000, updatedAt: new Date().toISOString() },
        turnTokenUsage: {
          usageScope: "main_agent",
          usageStatus: "complete",
          hasSubagents: false,
          inputTokens: 100_000,
          outputTokens: 1_000,
          cachedInputTokens: 93_000,
        },
      });

      const approved = await decide(agent, "inspect-edits", "git diff --check", "accept");
      await finish(agent, item.itemId, answer);
      await wait({ text: answer, key: "worked-" + agent.runId });
      const done = await capture("completed");
      assert.deepEqual(primary(done, "Send"), slot);
      assert.ok(!done.some((e) => e.key === "working-pill"));
      duration(done, agent.runId);
      once(done, message);
      once(done, answer);
      once(done, "Ran");
      once(done, "git diff --check");
      assert.ok(
        !done.some(
          (e) => [partial, continued].includes(e.text) || e.key === "request-card-" + approved.id,
        ),
      );
      const messages = [
        ["user", question],
        ["assistant", history],
        ["user", message],
        ["assistant", answer],
      ];
      await checkHistory(threadId, project.id, messages, ["completed", "completed"], approved);
      passed(
        "The approval reached the provider and the kernel and desktop each kept one final reply",
      );

      await tap("context");
      await wait({ key: "context-tile-tool:Bash" });
      const filled = await capture("context");
      for (const text of ["20%", "93%", "24K", "Replies"])
        assert.ok(filled.some((e) => e.text === text));
      await tap("context-part-skills-0");
      await wait({ text: "Drive the real window." });
      await capture("context-skill");
      await input({ type: "key", name: "Escape" }, { type: "key-up", name: "Escape" });
      await tap("panel-close-context");
      await gone("context-view");
      passed("The context meter opened what fills the context, and a skill there opened its file");

      const followUp = "Start a full comparison.";
      const interrupted = await send(threadId, followUp, agentFolder);
      await wait({ key: "interrupt" });
      const steer = "Skip generated files.";
      await type(threadId, steer);
      await wait({ key: "send" });
      assert.deepEqual(primary(await capture("steer"), "Steer"), slot);
      await tap("send");
      assert.deepEqual(await run("scripted.next-steer"), {
        runId: interrupted.runId,
        text: steer,
      });
      await wait({ key: "interrupt" });
      const queued = "List the changed folders.";
      await type(threadId, queued);
      await wait({ key: "send" });
      await input({ type: "key", name: "Enter", cmd: true }, { type: "key-up", name: "Enter" });
      const queue = await run("threads.queue", { threadId });
      assert.deepEqual(
        queue.messages.map((m) => m.text),
        [queued],
      );
      await wait({ key: "island-toggle", text: "1 queued" });
      await tap("island-toggle");
      await wait({ key: "queue-cancel-" + queue.messages[0].runId, text: queued });
      once(await capture("queued"), queued);
      await tap("interrupt");
      await waitForRun(interrupted, "interrupted");
      const next = await nextTurn(threadId);
      assert.equal(next.runId, queue.messages[0].runId);
      assert.equal(next.text, queued);
      const folders = "Only the sync folder changed.";
      await finish(next, "folders", folders);
      await wait({ text: folders, key: "worked-" + next.runId });
      await wait({ key: "send", text: "Run interrupted" });
      const stopped = await capture("interrupted");
      once(stopped, followUp);
      once(stopped, "Run interrupted");
      once(stopped, steer);
      once(stopped, queued);
      const queuedDuration = duration(stopped, next.runId);
      messages.push(["user", followUp], ["user", steer], ["user", queued], ["assistant", folders]);
      const runs = ["completed", "completed", "interrupted", "completed"];
      await checkHistory(threadId, project.id, messages, runs, approved);
      passed("Steer reached the active run and the queued message started only after Stop");

      const renamed = "Offline sync decisions";
      await threadOption("rename");
      await wait({ key: "rename-" + threadId });
      await input(
        { type: "type", text: renamed, every: 0 },
        { type: "key", name: "Enter" },
        { type: "key-up", name: "Enter" },
      );
      await wait({ key: threadId, text: renamed });
      await threadOption("auto-settle");
      await tap("auto-settle-never");
      await checkSnooze({ run, passed, wait, gone, tap, input, capture, threadId });
      await threadOption("snooze");
      await tap("snooze-1h");
      await wait({ key: "snoozed" });
      const snoozed = await capture("snoozed");
      assert.ok(snoozed.some((e) => e.key === "selection-" + threadId));
      once(snoozed, folders);

      assert.ok(
        !snoozed.some((e) =>
          ["sidebar-controls", "by-project", "kernel-status", "developer-menu"].includes(e.key),
        ),
      );
      await inspectConnection();
      await un("stop");
      await wait({ key: "kernel-status", text: "Reconnecting" });
      await input({ type: "key", name: "Escape" }, { type: "key-up", name: "Escape" });
      const offline = await capture("offline");
      once(offline, folders);
      assert.ok(offline.some((e) => e.key === "composer-" + threadId));
      await un("serve", "--detach");
      assert.notEqual(await status(), firstPid);
      const afterRestart = await checkHistory(threadId, project.id, messages, runs, approved);
      await inspectConnection();
      await input({ type: "key", name: "Escape" }, { type: "key-up", name: "Escape" });
      await wait({ key: "snoozed", text: renamed });
      assert.equal(afterRestart.title, renamed);
      assert.ok(afterRestart.autoSettleDisabledAt);
      assert.ok(afterRestart.snoozedUntil);
      await threadOption("wake");
      await wait({ key: "active", text: renamed });
      assert.equal((await run("threads.get", { threadId })).projection.thread.snoozedUntil, null);
      passed(
        "The thread kept its title, auto-settle choice and snooze across restart and woke in place",
      );
      const resume = "Can I keep working offline?";
      const resumed = "Yes, your local edits are safe.";
      await fromCli(threadId, resume, "resumed", resumed);
      await wait({ text: resumed, key: "composer-" + threadId });
      const reconnected = await capture("reconnected");
      once(reconnected, answer);
      once(reconnected, steer);
      once(reconnected, queued);
      once(reconnected, resumed);
      assert.equal(duration(reconnected, next.runId), queuedDuration);
      once(reconnected, "Ran");
      once(reconnected, "Run interrupted");
      assert.ok(!reconnected.some((e) => e.key === "kernel-status"));
      messages.push(["user", resume], ["assistant", resumed]);
      runs.push("completed");
      await checkHistory(threadId, project.id, messages, runs, approved);
      passed(
        "The same window reconnected to a new kernel and showed a new CLI reply without duplicating history",
      );

      await threadOption("find");
      await wait({ key: "thread-find-bar" });
      await input({ type: "type", text: "offline", every: 0 });
      const { totalMatches } = await run("threads.find", { threadId, query: "offline" });
      assert.equal(totalMatches, 2);
      const checkMatch = async (number, text) => {
        await wait({ key: "thread-match", text: `${number} / ${totalMatches}` });
        const rows = await capture("thread-find-" + number);
        const match = rows.find((e) => e.key === "thread-match");
        const viewport = rows.find((e) => e.key === `transcript-${threadId}-viewport`);
        const hit = rows.find((e) => e.text === text);
        assert.ok(hit && match && viewport);
        const [, top, , height] = hit.rect;
        assert.ok(top >= viewport.rect[1] && top + height <= viewport.rect[1] + viewport.rect[3]);
        assert.ok(top < match.rect[1] + match.rect[3] && top + height > match.rect[1]);
      };
      await checkMatch(1, question);
      await tap("thread-find-next");
      await checkMatch(2, resume);
      await tap("thread-find-dismiss");
      passed("Find scrolled to the first matching message and advanced to the latest one");

      await tap("composer-" + threadId);
      const arrow = (key) => input({ type: "key", name: key }, { type: "key-up", name: key });
      const composed = (text) =>
        until(
          (shown) => (shown.find((e) => e.key === "composer-" + threadId)?.text ?? "") === text,
          `The composer does not hold “${text}”`,
        );
      const [latest, earlier] = messages
        .filter(([role]) => role === "user")
        .map(([, text]) => text)
        .toReversed();
      await arrow("ArrowUp");
      await composed(latest);
      await arrow("ArrowUp");
      await composed(earlier);
      await capture("recalled");
      await arrow("ArrowDown");
      await composed(latest);
      await arrow("ArrowDown");
      await composed("");
      passed("The arrows brought back what was sent and returned to the empty composer");

      const other = join(repo, "..", "unblock");
      const { project: empty } = await run("projects.create", {
        folder: other,
        title: "Unblock",
      });
      await addIcon(run, env, empty, other, "unblock");
      const defaultModelSelection = { instanceId: "scripted", model: "sync-model" };
      await run("projects.update", { projectId: empty.id, defaultModelSelection });
      await tap("new-thread");
      await tap("draft-project");
      await tap("draft-project-" + empty.id);
      await wait({ key: "details-branch" });
      const draftControls = await capture("draft");
      const breadcrumb = draftControls.find((e) => e.key === "header-project");
      assert.equal(breadcrumb?.text, empty.title);
      assert.ok(!draftControls.some((e) => e.key === "thread-options"));
      const from = draftControls.find((e) => e.key === "details-branch")?.label;
      assert.match(from, /^From \S/);
      assert.equal(
        draftControls.find((e) => e.key === "draft-workspace")?.label,
        "New worktree " + from.replace("From", "from"),
      );
      await tap("draft-workspace");
      await tap("draft-worktree");
      await capture("draft-checkout");
      await input({ type: "key", name: "Escape" }, { type: "key-up", name: "Escape" });
      await gone("draft-workspace-menu");
      await tap("access");
      await tap("access-auto-accept-edits");
      const fresh = "Check the sync settings.";
      const created = await send("new", fresh, other, {
        model: defaultModelSelection,
        access: "auto-accept-edits",
        worktree: true,
      });
      assert.notEqual(created.threadId, threadId);
      passed(
        "The agent received the selected access level and ran in the new project's own worktree",
      );
      const declined = await decide(created, "read-config", "git config --local --list", "decline");
      const reply = "I left the local settings unread.";
      await finish(created, "new-thread", reply);
      await wait({ text: reply, key: created.threadId });
      const draft = await capture("created");
      assert.deepEqual(draft.find((e) => e.key === "header-project")?.rect, breadcrumb.rect);
      assert.ok(draft.some((e) => e.key === "thread-options"));
      once(draft, reply);
      once(draft, "git config --local --list");
      once(draft, "Declined");
      assert.ok(!draft.some((e) => e.text === resumed));
      await checkHistory(
        created.threadId,
        empty.id,
        [
          ["user", fresh],
          ["assistant", reply],
        ],
        ["completed"],
        declined,
      );
      assert.equal((await run("threads.list")).total, 2);
      await tap(threadId);
      await wait({ text: resumed });
      const restored = await capture("restored");
      once(restored, resumed);
      assert.ok(!restored.some((e) => e.text === reply || e.text === "Declined"));
      passed(
        "A project with no threads used its configured model and switching back restored the original history",
      );
      await tap(created.threadId);
      await wait({ key: "composer-" + created.threadId, text: reply });
      const reopened = await capture("reopened");
      once(reopened, reply);
      once(reopened, "Declined");
      passed(
        "Decline reached the provider and stayed visible only on the new thread after reopening it",
      );
      await tap("access");
      await tap("access-approval-required");
      await wait({ key: "send", text: "Access: Ask for approval" });
      await tap("model");
      await tap("rail-codex");
      await tap("model-gpt-6-luna");
      await wait({ key: "send", text: "Model: GPT-6 Luna" });
      await tap("model");
      await wait({ key: "effort" });
      const options = await capture("model-options");
      assert.equal(options.find((e) => e.key === "effort")?.role, "button");
      assert.ok(!options.some((e) => e.key === "speed"), "This model only offers effort");
      await tap("effort");
      await wait({ key: "effort-menu" });
      const choices = await capture("effort-menu");
      assert.ok(choices.find((e) => e.key === "effort-medium")?.focused);
      await tap("effort-low");
      await wait({ key: "send", text: "Model: GPT-6 Luna, Low" });
      await input({ type: "key", name: "Escape" }, { type: "key-up", name: "Escape" });
      const changed = await capture("changed-model");
      assert.ok(changed.find((e) => e.key === "composer-" + created.threadId)?.focused);
      const { projection } = await run("threads.get", { threadId: created.threadId });
      assert.equal(projection.thread.runtimeMode, "approval-required");
      assert.equal(projection.thread.modelSelection.instanceId, "codex");
      assert.equal(projection.thread.modelSelection.model, "gpt-6-luna");
      assert.deepEqual(projection.thread.modelSelection.options, [
        { id: "reasoningEffort", value: "low" },
      ]);
      passed(
        "The desktop offered only supported controls and the kernel saved model, effort and access",
      );

      const openDiff = async (label) => {
        await tap("right-panel");
        await wait({ key: "surface-diff" });
        await capture(label);
        await tap("surface-diff");
      };
      const folder = projection.thread.worktreePath;
      const relativePath = "sync.ts";
      const before = "export const offline = false;";
      const after = "export const offline = true;";
      await run("projects.writeFile", { cwd: folder, relativePath, contents: before + "\n" });
      await openDiff("worktree-panel");
      await wait({ key: "diff-line-0-new-1", text: before });
      const patch = await capture("diff");
      once(patch, relativePath);
      once(patch, before);
      await run("projects.writeFile", { cwd: folder, relativePath, contents: after + "\n" });
      await wait({ key: "diff-line-0-new-1", text: after });
      const followed = await capture("diff-followed");
      once(followed, after);
      assert.ok(!followed.some((e) => e.text === before || e.key === "diff-refresh"));
      passed("An edit on disk showed in the open Review panel by itself");

      const { refName, branchChanges } = await run("git.refresh", { folder, omitFiles: true });
      assert.ok(branchChanges.baseRef);
      const scope = "Changes vs " + branchChanges.baseRef;
      await tap("thread-details");
      await wait({ key: "details-branch", text: "Studio" });
      const details = await capture("thread-details");
      assert.equal(details.find((e) => e.key === "details-branch")?.label, refName);
      assert.ok(!details.find((e) => e.key === "details-folder")?.focusable);
      await escape();
      await gone("thread-details-menu");
      await tap("diff-scope");
      await tap("scope-branch-range");
      await wait({ key: "diff-line-0-new-1", text: scope });
      const comparison = await capture("branch-diff");
      assert.equal(comparison.find((e) => e.key === "diff-scope")?.label, scope);
      once(comparison, after);
      await tap("open-line-0-new-1");
      const firstLine = { key: "code-view", text: after };
      await wait(firstLine);
      const source = await capture("source");
      once(source, after);
      await tap("code-reveal");
      await wait({ key: "entry-" + relativePath });
      await tap("entry-" + relativePath);
      await wait(firstLine);
      passed("The changed line and the file browser both opened the edited worktree file");
      passed(
        "Thread details showed the real machine and branch, and Review compared the branch with its base",
      );

      const branchMenu = async () => {
        await tap("thread-details");
        await tap("details-branch");
        await wait({ key: "branch-" + refName });
      };
      await branchMenu();
      await capture("branch-menu");
      await input({ type: "type", text: "offline-notes", every: 0 });
      await wait({ key: "branch-create" });
      await capture("branch-create");
      await tap("branch-create");
      await gone("thread-details-menu");
      await branchMenu();
      await wait({ key: "branch-offline-notes" });
      const onNew = await capture("branch-created");
      assert.equal(onNew.find((e) => e.key === "details-branch")?.label, "offline-notes");
      await tap("branch-" + refName);
      await gone("thread-details-menu");
      await branchMenu();
      const back = await capture("branch-switched-back");
      assert.equal(back.find((e) => e.key === "details-branch")?.label, refName);
      await escape();
      await escape();
      await gone("thread-details-menu");
      passed("Thread details created a branch and switched the checkout back");

      await tap("thread-options");
      await tap("options-group");
      await wait({ key: "group-new" });
      await capture("group-menu");
      await tap("group-new");
      await wait({ key: "group-editor" });
      await input(
        { type: "type", text: "Offline", every: 0 },
        { type: "key", name: "Enter" },
        { type: "key-up", name: "Enter" },
      );
      await wait({ text: "Offline" });
      const { thread: grouped } = (await run("threads.get", { threadId: created.threadId }))
        .projection;
      assert.equal(grouped.group?.name, "Offline");
      await capture("group-named");
      await tap("thread-options");
      await tap("options-group");
      await wait({ key: "group-none" });
      await capture("group-chosen");
      await tap("group-none");
      await gone("thread-options-menu");
      passed("A thread went into a new group named in the sidebar and out of it again");

      await run("settings.set", { id: "terminal.shell", value: "/bin/sh" });
      const target = { threadId: created.threadId };
      await tap("panel-new");
      await tap("surface-terminal");
      await wait({ key: "terminal-view" });
      const enter = (text) =>
        input(
          { type: "type", text, every: 0 },
          { type: "key", name: "Enter" },
          { type: "key-up", name: "Enter" },
        );
      const showsOnce = async (text) => {
        await input(...FIND_IN_TERMINAL);
        await input({ type: "type", text, every: 0 });
        await wait({ key: "terminal-find-bar", text: "1 / 1" });
        await escape();
        await gone("terminal-find-bar");
      };
      await enter("cat " + relativePath);
      await shellSays(run, target, new RegExp("^" + after + "$", "m"));
      await showsOnce(after);
      await capture("terminal");
      const { terminal } = await run("terminal.read", target);
      assert.equal(terminal.cwd, folder);
      await tap("right-panel");
      await gone("terminal-view");
      await tap("right-panel");
      await wait({ key: "terminal-view" });
      const shell = await capture("terminal-reopened");
      assert.ok(shell.some((e) => e.focused && e.key?.startsWith("terminal-screen-")));
      assert.ok(!shell.some((e) => e.key === "terminal-control"));
      await enter("printf '%s-%s\\n' resumed shell");
      await shellSays(run, target, /^resumed-shell$/m);
      await showsOnce(after);
      const { terminals } = await run("terminal.list", target);
      assert.deepEqual(
        terminals.map((session) => session.terminalId),
        [terminal.terminalId],
      );
      await tap("panel-new");
      await wait({ key: "surface-menu" });
      await capture("new-tab-menu");
      await tap("surface-terminal");
      await wait({ key: "panel-tab-terminal-2" });
      await wait({ key: "terminal-view" });
      const shells = (await run("terminal.list", target)).terminals;
      assert.equal(shells.length, 2);
      const { terminalId } = shells.find((each) => each.terminalId !== terminal.terminalId);
      await enter("echo busy-$((20 + 3)); sleep 60");
      await shellSays(run, { ...target, terminalId }, /^busy-23$/m);
      await capture("terminal-tabs");
      await tap("panel-close-terminal-2");
      await wait({ key: "terminal-end-dialog" });
      await capture("terminal-confirm");
      await tap("terminal-end-confirm");
      await gone("panel-tab-terminal-2");
      await showsOnce("resumed-shell");
      await tap("panel-close-terminal-1");
      await wait({ key: "entry-" + relativePath });
      assert.deepEqual((await run("terminal.list", target)).terminals, []);
      passed(
        "Reopening the same worktree shell restored history and keyboard input without a click",
      );

      await tap(threadId);
      await wait({ key: "composer-" + threadId, text: resumed });
      await openDiff("project-panel");
      await wait({ key: "diff-empty" });
      const clean = await capture("diff-empty");
      assert.ok(!clean.some((e) => e.text === after || e.key === "diff-file-0"));
      passed("Diff refreshed the isolated worktree and showed no patch in the clean checkout");

      await input({ type: "move", key: created.threadId });
      await wait({ key: "preview-" + created.threadId, text: projection.thread.branch });
      const preview = await capture("worktree-preview");
      assert.ok(preview.some((e) => e.key === "composer-" + threadId));
      assert.ok(preview.some((e) => e.key === "diff-empty"));
      await tap("toggle");
      const hidden = await capture("sidebar-hidden");
      assert.ok(
        !hidden.some((e) => e.key === "sidebar" || e.key === "preview-" + created.threadId),
      );
      await tap("toggle");
      await wait({ key: created.threadId, text: resumed });
      const withSidebar = await capture("sidebar-restored");
      assert.ok(withSidebar.some((e) => e.key === "selection-" + threadId));
      assert.ok(withSidebar.some((e) => e.key === "diff-empty"));
      passed("Previewed another worktree and toggled the sidebar without leaving the clean diff");

      const chord = (letter) =>
        input(
          { type: "key", name: letter, cmd: true },
          { type: "key-up", name: letter, cmd: true },
        );
      const waitForSidebar = async () => {
        await wait({ key: created.threadId, text: resumed });
        await settledFrame(call, movingContent);
        await call("clock", { mode: "wall" });
      };
      await chord("k");
      await wait({ key: "page-palette" });
      await input({ type: "type", text: "mark all inbox", every: 0 });
      await wait({ key: "palette-inbox.markAllSeen" });
      await capture("command-palette-kernel");
      await chord("k");
      await gone("page-palette");
      await chord("k");
      await wait({ key: "page-palette" });
      await input({ type: "type", text: "sidebar", every: 0 });
      await wait({ key: "palette-sidebar.toggle" });
      const palette = await capture("command-palette");
      assert.ok(!palette.some((e) => e.key === "palette-chat.new"));
      await input({ type: "key", name: "Enter" }, { type: "key-up", name: "Enter" });
      const ranFromPalette = await capture("command-palette-ran");
      assert.ok(!ranFromPalette.some((e) => e.key === "sidebar" || e.key === "page-palette"));
      await chord("b");
      await waitForSidebar();

      await tap("spaces");
      await tap("open-settings");
      await tap("settings-nav-shortcuts");
      const keys = "shortcut-sidebar.toggle-keys";
      await wait({ key: keys });
      const defaults = await capture("settings-shortcuts");
      assert.ok(!defaults.some((e) => e.key === "shortcut-sidebar.toggle-reset"));
      await tap(keys);
      await wait({ key: "shortcut-sidebar.toggle-recorder" });
      await capture("settings-shortcuts-recording");
      await chord("e");
      await wait({ key: "shortcut-sidebar.toggle-reset" });
      await capture("settings-shortcuts-custom");
      const toggles = (await run("shortcuts.list")).bindings.filter(
        (binding) => binding.command === "sidebar.toggle",
      );
      assert.deepEqual(
        toggles.map((binding) => [binding.key, binding.source]),
        [["mod+e", "custom"]],
      );
      await tap("workspace-page-close");
      await chord("b");
      assert.ok((await capture("old-shortcut")).some((e) => e.key === "sidebar"));
      await chord("e");
      assert.ok(!(await capture("new-shortcut")).some((e) => e.key === "sidebar"));
      await chord("e");
      await waitForSidebar();
      await tap("spaces");
      await tap("open-settings");
      await tap("settings-nav-shortcuts");
      await tap("shortcut-sidebar.toggle-reset");
      await wait({ key: keys, text: "B" });
      await tap("workspace-page-close");
      await chord("b");
      assert.ok(!(await capture("reset-shortcut")).some((e) => e.key === "sidebar"));
      await chord("b");
      await waitForSidebar();
      passed(
        "The palette ran a filtered action, and a key recorded in Settings replaced the default until it was reset",
      );

      await tap(created.threadId);
      await wait({ key: "composer-" + created.threadId, text: reply });
      await threadOption("delete");
      await wait({ key: "delete-warning", text: "uncommitted changes" });
      const blocked = await capture("delete-blocked");
      const dialog = blocked.find((e) => e.key === "delete-confirm");
      const warning = blocked.find((e) => e.key === "delete-warning");
      assert.ok(dialog && warning?.path.startsWith(dialog.path + "/"));
      assert.ok(
        warning.text.includes("permanently") && warning.text.includes(projection.thread.branch),
      );
      assert.ok(blocked.find((e) => e.key === "delete-cancel")?.focused);
      assert.ok(blocked.find((e) => e.key === "delete-anyway")?.focusable);
      assert.ok(
        !blocked.some(
          (e) =>
            ["delete-description", "delete-confirmed"].includes(e.key) ||
            e.key?.startsWith("delete-error-"),
        ),
      );
      await tap("delete-cancel");
      assert.equal((await run("threads.get", target)).projection.thread.worktreePath, folder);
      assert.equal(readFileSync(join(folder, relativePath), "utf8"), after + "\n");
      passed("Delete showed the local changes warning inside the dialog and kept the worktree");

      await tap(threadId);
      await wait({ key: "composer-" + threadId, text: resumed });
      const projects = await run("projects.list");
      await tap("new-thread");
      await wait({ key: "palette-new-thread-" + empty.id });
      await capture("new-thread-projects");
      await tap("palette-new-thread-" + empty.id);
      const prompt = "How many labels fit on three sheets of eight?";
      await type("new", prompt);
      await tap("draft-project");
      await tap("draft-project-none");
      const looseDraft = await capture("no-project-draft");
      assert.ok(looseDraft.some((e) => e.key === "header-project" && e.text === "No project"));
      assert.ok(!looseDraft.some((e) => e.key === "draft-workspace"));
      await wait({ key: "send", text: "Model: scripted-model" });
      await tap("send");
      const loose = await nextTurn();
      assert.equal(loose.text, prompt);
      const detail = await run("threads.get", { threadId: loose.threadId });
      assert.equal(loose.cwd, realpathSync(detail.agentFolder));
      assert.ok(
        ![repo, other, folder, agentFolder].some((path) => realpathSync(path) === loose.cwd),
      );
      await finish(loose, "labels", "24 labels.");
      await wait({ key: "composer-" + loose.threadId, text: "24 labels." });
      await capture("no-project-answer");
      assert.deepEqual(await run("projects.list"), projects);
      passed("No project kept the draft and ran outside the checkouts without adding a project");

      await tap(threadId);
      await wait({ key: "composer-" + threadId, text: resumed });
      const unsent = "Keep this note about the upload retries.";
      await type(threadId, unsent);
      await run("threads.delete", { threadId });
      await wait({ key: "composer-new", text: unsent });
      const recoveredDraft = await capture("deleted-while-typing");
      assert.ok(
        recoveredDraft.some((e) => e.key === "composer-new" && e.focused && e.text === unsent),
      );
      assert.ok(recoveredDraft.some((e) => e.key === "header-project" && e.text === "No project"));
      assert.ok(
        !recoveredDraft.some((e) => e.key === "thread-options" || e.key === "draft-workspace"),
      );
      passed("Deleting the selected thread from the CLI preserved the unsent draft in No project");

      const lengthy =
        "Rework the upload queue so a dropped connection resumes from the last finished part\nand keeps the order people picked.";
      await tap("new-thread");
      await tap("palette-new-thread-" + empty.id);
      await wait({ key: "composer-new" });
      await type("new", lengthy);
      await tap(loose.threadId);
      await wait({ key: "composer-" + loose.threadId, text: "24 labels." });
      const drafted = draftRows(await capture("drafts"));
      assert.deepEqual(
        drafted.map((e) => e.label),
        [lengthy.replace("\n", " "), unsent],
      );
      const [newest, older] = drafted.map((e) => e.key);
      await input({ type: "move", key: newest });
      await wait({ key: "discard-" + newest, text: "Discard draft" });
      await capture("drafts-hover");
      await tap("discard-" + newest);
      await wait({ key: "undo-" + newest.slice("draft:".length) });
      assert.deepEqual(
        draftRows(await capture("draft-discarded")).map((e) => e.key),
        [older],
      );
      await tap("undo-" + newest.slice("draft:".length));
      await wait({ key: newest });
      await run("settings.set", { id: "threads.sidebarGrouping", value: "by-project" });
      await wait({ key: "add-project" });
      assert.equal(draftRows(await capture("drafts-by-project")).length, 2);
      await run("settings.reset", { id: "threads.sidebarGrouping" });
      await tap(newest);
      await wait({ key: "composer-new", text: lengthy });
      await capture("draft-opened");
      await tap(older);
      await wait({ key: "composer-new", text: unsent });
      passed("Unsent drafts stayed in the sidebar, opened again and came back after Discard draft");
    };

    const extensions = async () => {
      await un("stop");
      Object.assign(env, gitEnvWith(gitUser.settings));
      await un("serve", "--detach");
      await status();
      const own = await run("threads.create", {
        folder: repo,
        title: "Try extensions",
        modelSelection,
        accessMode: "full-access",
      });
      const added = join(home, "spaces", "default", "extensions", "cost-on-rows");
      mkdirSync(join(added, "src"), { recursive: true });
      writeFileSync(join(added, "src", "index.ts"), handMadeExtension);
      writeFileSync(
        join(added, "extension.json"),
        JSON.stringify({
          name: "Cost on rows",
          version: "0.1.0",
          description: "What each thread has spent",
        }),
      );
      await tap("spaces");
      await tap("open-extensions");
      await wait({ key: "page-extensions", text: "Always on" });
      once(await capture("extensions"), "Needed by GitHub");
      await tap("extension-github-toggle");
      await gone("extension-source-control-needed");
      await capture("extensions-github-off");
      await tap("extension-github-toggle");
      await wait({ key: "extension-source-control-needed", text: "Needed by GitHub" });
      passed("Extensions named what holds Source control on, and let go while GitHub was off");
      await tap("extension-machines-details");
      await wait({ key: "extension-details-path" });
      const builtin = await capture("extensions-builtin-details");
      const panel = builtin.find((e) => e.key === "extension-details").rect;
      const title = builtin.find((e) => e.key === "extension-details-name").rect;
      const path = builtin.find((e) => e.key === "extension-details-path").rect;
      const above = title[1] - panel[1];
      const below = panel[1] + panel[3] - path[1] - path[3];
      assert(Math.abs(above - below) <= 1, `Details padding: ${above} above, ${below} below`);
      await escape();
      await gone("extension-details");
      await tap("extensions-add");
      await wait({ key: "extensions-add-menu", text: "Clone GitHub owner/repo" });
      const sources = await capture("extensions-add-menu");
      assert.ok(!sources.some((e) => e.text === "New project"));
      await tap("extensions-add-github");
      await wait({ key: "extension-source-dialog", text: "GitHub repository" });
      await capture("extensions-add-github");
      await escape();
      await wait({ idle: true });
      passed(
        "Add extension listed each source and opened GitHub repository over the Extensions page",
      );
      await scrollToAdded();
      await wait({ text: "Cost on rows" });
      const installed = await capture("extensions-added");
      once(installed, "What each thread has spent");
      const card = installed.find((e) => e.text === "Cost on rows").key.replace(/-name$/, "");
      assert.match(card, /^extension-local-\d+$/);
      await tap(card + "-options");
      await wait({ key: "extension-remove" });
      await capture("extensions-menu");
      await tap("extension-check");
      await wait({ key: "extension-details", text: "Passed" });
      await capture("extensions-details");
      await escape();
      await tap(card + "-options");
      await tap("extension-remove");
      await wait({ key: "extension-removal", text: "Remove Cost on rows?" });
      await capture("extensions-remove");
      assert.ok(existsSync(added));
      await tap("extension-removal-confirm");
      await wait({ text: "Changes, 1" });
      await gone("extension-removal");
      await tap("extensions-changes");
      await wait({ text: "Remove cost-on-rows" });
      assert.ok(!existsSync(added));
      await tap("extension-change-1-reveal");
      await wait({ key: "extension-undo" });
      await capture("extensions-changes");
      await tap("extension-undo");
      await wait({ key: "extension-undo-dialog" });
      await capture("extension-undo-confirmation");
      await tap("extension-undo-confirm");
      await gone("extension-undo-dialog");
      await tap("extensions-installed");
      await scrollToAdded();
      await wait({ key: card + "-name", text: "Cost on rows" });
      assert.ok(existsSync(join(added, "extension.json")));
      assert.equal(await run("cost-on-rows.total"), "0");
      passed("Removed an extension added by hand from its menu and brought it back from Changes");

      const addGreeting = async () => {
        await tap("extensions-add");
        await tap("extensions-add-git");
        await wait({ key: "extension-source" });
        await input({ type: "type", text: server.url("greeting.git"), every: 0 });
        await tap("extension-source-submit");
      };
      await addGreeting();
      await wait({ key: "extension-source-error", text: "no saved sign-in" });
      await escape();
      gitUser.signInAs("ana", "scratch-token");
      await addGreeting();
      await wait({ text: "Greeting" });
      await gone("extension-source-dialog");
      await wait({ idle: true });
      await scrollToAdded();
      const greetingCard = (await capture("extensions-private"))
        .find((e) => e.text === "Greeting")
        .key.replace(/-name$/, "");
      await tap(greetingCard + "-toggle");
      await wait({ key: greetingCard + "-toggle", text: "Disable Greeting" });
      release("0.2.0", ["secrets"]);
      await tap(greetingCard + "-options");
      await tap("extension-update");
      await wait({ key: "extension-details-approve" });
      await capture("extensions-update-approval");
      const greetingVersion = () =>
        JSON.parse(readFileSync(join(home, "spaces/default/extensions/greeting/extension.json")))
          .version;
      assert.equal(greetingVersion(), "0.1.0");
      await tap("extension-details-approve");
      await wait({ key: "extension-details-update", text: "Up to date" });
      await capture("extensions-updated");
      assert.equal(greetingVersion(), "0.2.0");
      assert.equal(await run("greeting.total"), "0");
      await escape();
      passed("Added a private HTTPS extension and updated it after approving a new capability");

      await tap(own.threadId);
      await wait({ key: "composer-" + own.threadId });
      await run("threads.send", {
        threadId: own.threadId,
        text: "Show what a thread cost on its row.",
      });
      const builder = await nextTurn(own.threadId);
      const costs = { id: "thread-costs", name: "Thread costs" };
      const { path: costsFolder } = await builder.run("extensions.create", costs);
      const change = await builder.run("extensions.commit", {
        id: costs.id,
        title: "Show costs on thread rows",
      });
      await assert.rejects(
        builder.run("extensions.keep", { change: change.id }),
        /Ask the person to review it/,
      );
      await finish(builder, "costs", "Each row now shows its cost.");
      const changeKey = "change-" + change.id;
      await wait({ key: changeKey, text: "Live" });
      await capture("extension-change");
      await tap(changeKey + "-code");
      await wait({ key: "extension-undo" });
      const code = await capture("extension-change-code");
      once(code, "Show costs on thread rows");
      await tap(own.threadId);
      await tap(changeKey + "-undo");
      await wait({ key: "extension-undo-dialog" });
      assert.ok(existsSync(costsFolder));
      await tap("extension-undo-confirm");
      await gone(changeKey);
      assert.ok(!existsSync(costsFolder));
      await capture("extension-change-undone");
      passed("An agent's change to Unblock showed in its thread, opened its code and was undone");

      const board = join(home, "spaces", "default", "extensions", "standup");
      mkdirSync(join(board, "src"), { recursive: true });
      mkdirSync(join(board, "views"));
      writeFileSync(join(board, "src", "index.ts"), standupExtension);
      writeFileSync(join(board, "views", "board.js"), standupView);
      const declareBoard = (version) =>
        writeFileSync(
          join(board, "extension.json"),
          JSON.stringify({
            name: "Standup",
            version,
            icon: "calendar-down",
            views: [
              {
                id: "standup.page",
                entry: "views/board.js",
                slot: "page",
                stream: "standup.notes",
              },
              {
                id: "standup.panel",
                entry: "views/board.js",
                slot: "panel",
                title: "Notes",
                stream: "standup.notes",
              },
            ],
          }),
        );
      declareBoard("0.1.0");
      await tap("view:standup.page");
      await wait({ key: "page-extension-view", text: "1 note" });
      await tap("standup-add");
      await wait({ text: "2 notes" });
      await capture("extension-page");
      await tap(own.threadId);
      await tap("right-panel");
      await wait({ key: "panel-tabs" });
      await tap("surface-view:standup.panel");
      await wait({ key: "panel-tab-view:standup.panel" });
      await wait({ text: "2 notes" });
      await capture("extension-panel");
      writeFileSync(join(board, "views", "board.js"), "module.exports = { render: () => nope() };");
      declareBoard("0.1.1");
      await wait({ key: "extension-view-failed" });
      assert.ok(
        (await call("tree")).tree.elements.some((e) => e.key === "composer-" + own.threadId),
      );
      const broken = await run("extensions.check", { id: "standup" });
      assert.ok(
        broken.problems.some(
          (problem) =>
            problem.file.endsWith("views/board.js") &&
            problem.line === 1 &&
            problem.message.includes("nope"),
        ),
        JSON.stringify(broken),
      );
      writeFileSync(join(board, "views", "board.js"), standupView);
      declareBoard("0.1.2");
      await gone("extension-view-failed");
      assert.deepEqual((await run("extensions.check", { id: "standup" })).problems, []);
      await run("extensions.setEnabled", { id: "standup", enabled: false });
      await gone("panel-tab-view:standup.panel");
      await gone("view:standup.page");
      await capture("extension-view-gone");
      passed(
        "An extension's page and panel drew its stream, told a broken view to extensions.check and left with it",
      );
    };

    const machines = async () => {
      await tap("spaces");
      await tap("open-machines");
      await wait({ key: "machine-local-name", text: "Studio" });
      await capture("machines");
      await tap("machine-local-options");
      await wait({ key: "machine-menu-network" });
      await capture("machines-menu");
      await escape();
      await tap("machines-map");
      await wait({ key: "machine-local-node" });
      const graphWidth = async (shot) =>
        (await capture(shot)).find((element) => element.key === "machines-graph").rect[2];
      const fitted = await graphWidth("machines-map");
      await tap("machines-zoom-in");
      assert.ok((await graphWidth("machines-zoomed")) > fitted);
      await tap("machines-zoom-fit");
      assert.equal(await graphWidth("machines-fitted"), fitted);
      await tap("machines-list");
      passed("Zoomed the machine map and fitted it back to the window");
      await tap("machines-add");
      await tap("machines-method-link");
      await wait({ key: "machine-invite" });
      await capture("machines-setup-link");
      await tap("machines-setup-back");
      await tap("machines-method-ssh");
      await wait({ key: "machines-ssh-host" });
      await wait({ key: "machines-ssh-user" });
      await wait({ key: "machines-ssh-port" });
      await capture("machines-setup-ssh");
      await tap("machines-setup-back");
      await tap("machines-method-provider-boat");
      await wait({ key: "machines-cloud-sign-in" });
      await capture("machines-setup-boat");
      await tap("machine-close");
      passed("Switched between a pairing link, SSH and Boat in Set up machine");
      await tap("machines-pair");
      await tap("machines-share-access");
      await wait({ key: "machines-level-full-access" });
      await capture("machines-pair-access");
      await tap("machines-level-auto-accept-edits");
      await tap("machines-share-apply");
      await wait({ key: "machines-copy-link" });
      await wait({ text: "Accept edits" });
      await capture("machines-pair-edits");
      passed("Chose Accept edits in the sharing controls");
      await tap("machine-close");
    };

    const pairing = async () => {
      await tap("spaces");
      await tap("open-machines");
      await checkPairing({ call, run, passed, wait, gone, tap, input, capture, out });
    };

    const openAutomations = async () => {
      const { tree } = await call("tree");
      if (tree.elements.some((e) => e.key === "automations-area-workflows")) return;
      await tap("Automations");
    };

    const page = { run, nextTurn, finish, passed, modelSelection, wait, tap, input, capture };
    const journeys = {
      threads,
      bots: () => checkBots({ ...page, home, gone, display: display.env }),
      terminal: () => checkTerminal({ ...page, repo, gone }),
      browser: () => checkBrowser({ ...page, un, home, repo, socket, gone, display: display.env }),
      "page-comments": () => checkPageComments({ ...page, repo, gone, type }),
      "page-sizes": () => checkPageSizes({ ...page, repo, gone }),
      pages: () => checkPages({ ...page, call, repo, gone, type }),
      media: () => checkMedia({ ...page, call, repo, gone, type }),
      models: () => checkModels({ ...page, call, repo, gone, type }),
      gallery: () => checkGallery({ ...page, call, repo, out, gone, type }),
      extensions,
      machines,
      pairing,
      citations: () => checkCitations({ ...page, repo, gone, type }),
      references: () => checkReferences({ ...page, repo, env, gone, until }),
      secrets: () => checkSecrets({ ...page, repo, gone, type }),
      "mcp-servers": () => checkMcpServers({ ...page, home, gone }),
      "agent-updates": () => checkAgentUpdates({ ...page, call, home, gone, until }),
      "sign-in": () => checkSignIn({ ...page, home, gone }),
      "side-chats": () => checkSideChats({ ...page, repo, gone, type }),
      subagents: () => checkSubagents({ ...page, repo, gone }),
      automations: () => checkAutomations({ ...page, repo, project }),
      "github-triggers": async () => {
        await openAutomations();
        await checkGitHubTriggers({ ...page, home, env, repo });
      },
      workflows: async () => {
        await openAutomations();
        await checkWorkflows({ ...page, home, repo, project });
      },
    };
    try {
      await wait({ key: "composer-" + threadId, text: history });
      for (const journey of chosen) await journeys[journey]();
    } catch (error) {
      await capture("failure").catch(() => {});
      throw error;
    }
  };
  const surroundings = chosen.some((journey) =>
    ["browser", "page-comments", "page-sizes"].includes(journey),
  )
    ? withFirefox(display.env, join(home, "../person"))
    : display.env;
  try {
    await withApp(["--kernel-socket", socket], out, drive, {
      ...(chosen.includes("mcp-servers") ? withoutBrowser(surroundings, home) : surroundings),
      UNBLOCK_HOME: home,
    });
  } finally {
    forgetBrowsers(home, socket);
  }
};

await verify(check, () => ({ journeys: chosen }));
