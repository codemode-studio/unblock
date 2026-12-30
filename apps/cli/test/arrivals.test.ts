import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import type { AccessLevel, Caller } from "@unblock/contracts/caller";
import type { ExtensionStatus } from "@unblock/contracts/extension";
import { importedThreadId } from "@unblock/orchestration/host/thread-arrivals";
import * as HandoffGit from "@unblock/orchestration/peer/handoff/HandoffGit";
import * as VcsProcess from "@unblock/orchestration/vcs/VcsProcess";
import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import * as Identity from "../src/identity.ts";
import { socketPaths } from "../src/paths.ts";
import * as Remote from "../src/remote.ts";
import "./fake-claude.ts";
import "./fake-codex.ts";
import "./fake-tailscale.ts";
import { connect } from "./http-mcp.ts";
import { runOptions } from "./test-signal.ts";

const REPO = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));
const MAIN = NodePath.join(REPO, "apps/cli/src/main.ts");
const SCRIPTED = NodeURL.fileURLToPath(new URL("./fixtures/scripted", import.meta.url));
const SLOW = { timeout: 120_000 };
const CHUNK = 160 * 1024;
const REMOTE = "https://git.example.invalid/donnes/monodrive.git";
const KEY = "git.example.invalid/donnes/monodrive";

let home: string;
let kernel: NodeChildProcess.ChildProcess;
let url: string;
const extensions = () => NodePath.join(home, "spaces", "default", "extensions");
const repos = () => NodePath.join(home, "repos");
const outside = () => NodePath.join(home, "outside");
const laptops = () => NodePath.join(home, "laptops");
const worktrees = () => NodePath.join(home, "spaces", "default", "data", "threads", "worktrees");

const startKernel = async () => {
  kernel = NodeChildProcess.spawn(process.execPath, [MAIN, "serve"], {
    env: { ...process.env, UNBLOCK_HOME: home },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const lines = NodeReadline.createInterface({ input: kernel.stdout! });
  await new Promise<void>((resolve, reject) => {
    lines.on("line", (line) => {
      if (line.includes("Kernel listening")) resolve();
    });
    kernel.once("exit", (code) => reject(new Error(`The kernel exited with code ${code}.`)));
  });
};

const run = <A, E>(effect: Effect.Effect<A, E, KernelClient.KernelClient | Scope.Scope>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(
        KernelClient.layerLocalSocket.pipe(
          Layer.provide(NodeSocket.layerNet({ path: socketPaths(home).socket })),
        ),
      ),
      Effect.scoped,
    ),
    runOptions(),
  );

const active = Effect.gen(function* () {
  const client = yield* KernelClient.KernelClient;
  yield* client["extension.watch"]().pipe(
    Stream.scan(
      (): ReadonlyMap<string, ExtensionStatus> => new Map(),
      (current, event) => {
        if (event._tag === "Snapshot") {
          return new Map(event.extensions.map((status) => [status.id, status]));
        }
        const next = new Map(current);
        if (event._tag === "Removed") next.delete(event.id);
        else next.set(event.status.id, event.status);
        return next;
      },
    ),
    Stream.filter((all) =>
      ["threads", "scripted", "machines", "agent-claude"].every(
        (id) => all.get(id)?.state === "active",
      ),
    ),
    Stream.runHead,
  );
});

const invoke = <A>(id: string, input: object = {}) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    // The command's output Schema decided this shape on the kernel's side.
    return (yield* client["command.invoke"]({ id, input })) as A;
  });

const why = <A, E extends { readonly message: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (error) =>
    "reason" in error && typeof error.reason === "string" ? error.reason : error.message,
  );

const scripted = { instanceId: "scripted", model: "scripted-model" };
const nextTurn = (threadId: string) =>
  invoke<{
    turn: number;
    runId: string;
    mcp?: { url: string; authorization: string };
    environment: Record<string, string>;
  }>("scripted.next-turn", { threadId });
const complete = (turn: number) => invoke("scripted.complete", { turn });

const gitIn = (cwd: string, ...args: Array<string>) =>
  NodeChildProcess.execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/** A clone of the shared repository, whose origin names a self-hosted server and `local` the copy here. */
const checkout = (at: string) => {
  const origin = NodePath.join(home, "origin.git");
  if (!NodeFS.existsSync(origin)) {
    const seed = NodePath.join(home, "seed");
    NodeFS.mkdirSync(NodePath.join(seed, ".claude"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(seed, "src"));
    gitIn(home, "init", "-q", "--bare", "--initial-branch=main", origin);
    gitIn(seed, "init", "-q", "--initial-branch=main");
    NodeFS.writeFileSync(NodePath.join(seed, "src", "app.ts"), "export const version = 1;\n");
    NodeFS.writeFileSync(NodePath.join(seed, ".claude", "settings.json"), "{}\n");
    gitIn(seed, "add", ".");
    gitIn(seed, "commit", "-q", "-m", "start");
    gitIn(seed, "push", "-q", origin, "main");
  }
  NodeFS.mkdirSync(NodePath.dirname(at), { recursive: true });
  gitIn(home, "clone", "-q", "--origin", "local", origin, at);
  gitIn(at, "remote", "add", "origin", REMOTE);
  return at;
};

/** Resolves once nothing in `folder` starts with `prefix`, as the folder reports changes. */
const goneFrom = (folder: string, prefix: string) =>
  new Promise<void>((resolve, reject) => {
    const left = () => NodeFS.readdirSync(folder).some((name) => name.startsWith(prefix));
    const watcher = NodeFS.watch(folder, () => {
      if (!left()) {
        watcher.close();
        clearTimeout(timer);
        resolve();
      }
    });
    const timer = setTimeout(() => {
      watcher.close();
      reject(new Error(`Files starting with ${prefix} stayed in ${folder}.`));
    }, 60_000);
    if (!left()) {
      watcher.close();
      clearTimeout(timer);
      resolve();
    }
  });

const hex = (bytes: number) => NodeCrypto.randomBytes(bytes).toString("hex");
const sha256 = (bytes: Buffer) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const packLayer = HandoffGit.layer.pipe(
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCryptoLayer.layer)),
);

/** The laptop's work on a new un/ branch, packed as the sending machine packs it. */
const packed = (change: (laptop: string) => void) => {
  const laptop = checkout(NodePath.join(laptops(), hex(4)));
  const branch = `un/${hex(4)}`;
  gitIn(laptop, "checkout", "-q", "-b", branch);
  change(laptop);
  const handoffId = hex(16);
  const outDir = NodePath.join(laptop, "..", `${NodePath.basename(laptop)}-out`);
  NodeFS.mkdirSync(outDir);
  return Effect.runPromise(
    Effect.flatMap(HandoffGit.HandoffGit, (git) =>
      git.pack({ cwd: laptop, handoffId, outDir }),
    ).pipe(
      Effect.provide(packLayer),
      Effect.map((made) => ({ ...made, handoffId, bytes: NodeFS.readFileSync(made.bundlePath) })),
    ),
  );
};

const history = Buffer.from(
  JSON.stringify([
    { role: "user", text: "Make the search faster.", createdAt: "2026-12-01T10:00:00.000Z" },
    { role: "assistant", text: "I cached the index.", createdAt: "2026-12-01T10:01:00.000Z" },
  ]),
);

type Call = <A>(
  id: string,
  input: object,
  caller?: Caller,
) => Effect.Effect<A, { readonly message: string }>;

/** Pairs a new key as a link at `level` over the channel; what it runs comes from that link. */
const linkAs = (name: string, level: AccessLevel) =>
  Effect.gen(function* () {
    const { code } = yield* invoke<{ code: string }>("machines.pair", { kind: "link", level });
    const key = yield* Effect.orDie(Identity.load(NodePath.join(home, "links", `${name}.key`)));
    const linked = yield* Effect.orDie(
      Remote.connect({
        url,
        key,
        pin: { _tag: "Code", fingerprint: code.split("-")[1] ?? "" },
        open: { _tag: "Redeem", code, name },
      }),
    );
    const client = Context.get(linked.client, KernelClient.KernelClient);
    const call: Call = (id, input, caller) =>
      // The command's output Schema decided this shape on the kernel's side.
      client["command.invoke"]({
        id,
        input,
        ...(caller === undefined ? {} : { caller }),
      }) as never;
    return { id: key.id, call };
  });

interface State {
  readonly uploadId: string;
  readonly missing: ReadonlyArray<number>;
  readonly finished: boolean;
}

const upload = (
  call: Call,
  handoffId: string,
  kind: "bundle" | "history" | "attachments",
  bytes: Buffer,
) =>
  Effect.gen(function* () {
    const begun = yield* call<State>("threads.uploadBegin", {
      handoffId,
      kind,
      size: bytes.length,
      sha256: sha256(bytes),
    });
    yield* Effect.forEach(
      begun.missing,
      (index) =>
        call("threads.uploadChunk", {
          uploadId: begun.uploadId,
          index,
          data: bytes.subarray(index * CHUNK, (index + 1) * CHUNK).toString("base64"),
        }),
      { concurrency: 4 },
    );
    yield* call("threads.uploadFinish", { uploadId: begun.uploadId });
    return begun.uploadId;
  });

interface Targets {
  readonly targets: ReadonlyArray<{ projectId: string; folder: string; title: string }>;
  readonly agent: { available: boolean; reason?: string; modelListed: boolean };
}

const ask = (call: Call, input: object = {}) =>
  call<Targets>("threads.importTargets", {
    repository: KEY,
    folderInRepository: "",
    agent: "scripted",
    model: "scripted-model",
    ...input,
  });

const folders = (answer: Targets) => answer.targets.map((target) => target.folder).toSorted();

/** Sends a packed move over `call` and imports it into `projectId`. */
const move = (
  call: Call,
  work: Awaited<ReturnType<typeof packed>>,
  options: {
    readonly projectId: string;
    readonly model?: object;
    readonly folderInRepository?: string;
    /** A conversation naming attachments, and their bytes one after another. */
    readonly attached?: { readonly history: Buffer; readonly bytes: Buffer };
  },
) =>
  Effect.gen(function* () {
    const bundle = yield* upload(call, work.handoffId, "bundle", work.bytes);
    const conversation = yield* upload(
      call,
      work.handoffId,
      "history",
      options.attached?.history ?? history,
    );
    const attachments =
      options.attached === undefined
        ? undefined
        : yield* upload(call, work.handoffId, "attachments", options.attached.bytes);
    const input = {
      source: {
        environmentId: "machine:fsearch",
        threadId: "thread:on-fsearch",
        handoffId: work.handoffId,
      },
      projectId: options.projectId,
      title: "Make the search faster",
      modelSelection: options.model ?? scripted,
      runtimeMode: "auto",
      continuationPrompt: "Continue where you left off.",
      repository: KEY,
      folderInRepository: options.folderInRepository ?? "",
      bundle: { uploadId: bundle, branch: work.branch, tip: work.tip, snapshot: work.snapshot },
      history: { uploadId: conversation },
      ...(attachments === undefined ? {} : { attachments: { uploadId: attachments } }),
    };
    return { input, imported: call<Imported>("threads.import", input) };
  });

interface Imported {
  readonly threadId: string;
  readonly created: boolean;
  readonly runId: string | null;
  readonly modelReplaced?: string;
}

interface Detail {
  readonly projection: {
    readonly thread: {
      readonly runtimeMode: string;
      readonly branch: string | null;
      readonly worktreePath: string | null;
      readonly linkOrigin?: { sessionId: string; label: string; access?: string; adopted?: true };
      readonly modelSelection: { model: string };
    };
  };
}

const receiving = [
  "threads.importTargets",
  "threads.uploadBegin",
  "threads.uploadChunk",
  "threads.uploadFinish",
  "threads.uploadCancel",
  "threads.import",
  "threads.importCancel",
];

const linkFolders = (value: ReadonlyArray<string>) =>
  invoke("settings.set", { id: "threads.linkFolders", value });

beforeAll(async () => {
  const scratch = NodePath.join(REPO, ".scratch", "tmp");
  NodeFS.mkdirSync(scratch, { recursive: true });
  home = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(scratch, "arrivals-")));
  const target = NodePath.join(extensions(), "scripted");
  NodeFS.cpSync(NodePath.join(SCRIPTED, "src"), NodePath.join(target, "src"), { recursive: true });
  NodeFS.copyFileSync(
    NodePath.join(SCRIPTED, "extension.json"),
    NodePath.join(target, "extension.json"),
  );
  checkout(NodePath.join(repos(), "monodrive"));
  checkout(NodePath.join(outside(), "monodrive"));
  await startKernel();
  url = await run(
    Effect.gen(function* () {
      yield* active;
      yield* invoke("settings.set", {
        id: "machines.listen",
        value: { enabled: true, host: "127.0.0.1", port: 0 },
      });
      yield* linkFolders([repos()]);
      yield* invoke("threads.create", {
        folder: NodePath.join(outside(), "monodrive"),
        modelSelection: scripted,
        accessMode: "full-access",
        workspace: { type: "folder" },
      });
      const { listen } = yield* invoke<{ listen: { _tag: string; url?: string } }>(
        "machines.status",
      );
      return listen.url ?? "";
    }),
  );
});

afterAll(async () => {
  const exited = new Promise((resolve) => kernel.once("exit", resolve));
  kernel.kill();
  await exited;
  NodeFS.rmSync(home, { recursive: true, force: true });
});

describe("receiving a moved thread", () => {
  it(
    "answers only a link connection at auto-accept-edits or above, never a person, a lower link, a call it relays for an agent or a thread's agent",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          const local = yield* Effect.forEach(receiving, (id) => why(invoke(id, {})));
          const low = yield* linkAs("fsearch-low", "approval-required");
          const lower = yield* why(
            low.call("threads.uploadBegin", {
              handoffId: hex(16),
              kind: "history",
              size: 10,
              sha256: hex(32),
            }),
          );
          const link = yield* linkAs("fsearch-agent", "auto-accept-edits");
          const begin = {
            handoffId: hex(16),
            kind: "history",
            size: history.length,
            sha256: sha256(history),
          };
          const relayed = yield* Effect.forEach(receiving, (id) =>
            why(link.call(id, {}, { who: "agent", level: "auto-accept-edits" })),
          );
          const begun = yield* link.call<State>("threads.uploadBegin", begin);
          const { threadId } = yield* link.call<{ threadId: string }>("threads.create", {
            folder: NodePath.join(repos(), "monodrive"),
            modelSelection: scripted,
            accessMode: "auto-accept-edits",
          });
          yield* link.call("threads.send", { threadId, text: "Look around" });
          const turn = yield* nextTurn(threadId);
          const agent = yield* Effect.promise(() =>
            connect(turn.mcp?.url ?? "", turn.mcp?.authorization ?? ""),
          );
          const tools = yield* Effect.promise(() => agent.tools());
          const chunk = yield* Effect.promise(() =>
            agent.call("threads_uploadChunk", {
              uploadId: begun.uploadId,
              index: 0,
              data: history.toString("base64"),
            }),
          );
          yield* complete(turn.turn);
          return {
            local,
            relayed,
            lower,
            offered: tools.filter((name) => receiving.includes(name.replace("_", "."))),
            chunk: chunk.isError === true || chunk.text === "",
            untouched: (yield* link.call<State>("threads.uploadBegin", begin)).missing,
          };
        }),
      );
      for (const refused of [...result.local, ...result.relayed]) {
        expect(refused).toContain("is only for a machine linked to this one");
      }
      expect(result.lower).toContain("auto-accept-edits");
      expect(result.offered).toEqual([]);
      expect(result.chunk).toBe(true);
      expect(result.untouched).toEqual([0]);
    },
  );

  it("keeps an upload to the link that began it", SLOW, async () => {
    const result = await run(
      Effect.gen(function* () {
        const owner = yield* linkAs("fsearch-owner", "auto-accept-edits");
        const other = yield* linkAs("vorea-other", "full-access");
        const handoffId = hex(16);
        const begun = yield* owner.call<State>("threads.uploadBegin", {
          handoffId,
          kind: "history",
          size: history.length,
          sha256: sha256(history),
        });
        const chunk = { uploadId: begun.uploadId, index: 0, data: history.toString("base64") };
        const refusals = {
          chunk: yield* why(other.call("threads.uploadChunk", chunk)),
          finish: yield* why(other.call("threads.uploadFinish", { uploadId: begun.uploadId })),
          cancel: yield* other.call("threads.uploadCancel", { handoffId }),
        };
        yield* owner.call("threads.uploadChunk", chunk);
        const finished = yield* owner.call<State>("threads.uploadFinish", {
          uploadId: begun.uploadId,
        });
        return { uploadId: begun.uploadId, refusals, finished: finished.finished };
      }),
    );
    const notThere = `There is no upload ${result.uploadId} from this machine. Begin it again.`;
    expect(result).toEqual({
      uploadId: result.uploadId,
      refusals: { chunk: notThere, finish: notThere, cancel: { removed: 0 } },
      finished: true,
    });
  });

  it("lists the skills an agent finds in a folder, for a limited link only where it may read", async () => {
    const project = NodePath.join(outside(), "with-skills");
    const folder = NodePath.join(project, ".claude", "skills", "verify-sync");
    NodeFS.mkdirSync(folder, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(folder, "SKILL.md"),
      "---\nname: verify-sync\ndescription: Drive the sync\n---\nRun it.\n",
    );
    const seen = await run(
      Effect.gen(function* () {
        const full = yield* linkAs("skills-full", "full-access");
        const fenced = yield* linkAs("skills-fenced", "auto-accept-edits");
        const skillsOver = ({ call }: typeof full, instanceId: string) =>
          call<{
            skills: ReadonlyArray<unknown>;
            commands: ReadonlyArray<{ name: string }>;
          }>("threads.skills", {
            instanceId,
            folder: project,
          });
        const claude = yield* skillsOver(full, "claudeAgent");
        return {
          claude: claude.skills,
          commands: claude.commands.map(({ name }) => name),
          offersNone: yield* skillsOver(full, "scripted"),
          fenced: yield* why(skillsOver(fenced, "claudeAgent")),
        };
      }),
    );
    expect(seen.claude).toContainEqual({
      name: "verify-sync",
      description: "Drive the sync",
      path: NodeFS.realpathSync(NodePath.join(folder, "SKILL.md")),
    });
    expect(seen.commands).toEqual(["goal"]);
    expect(seen.offersNone).toEqual({ skills: [], commands: [] });
    expect(seen.fenced).toBe(`This caller may not read ${project}.`);
  });

  it(
    "finds checkouts by repository identity, a fenced link only inside threads.linkFolders",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          const fenced = yield* linkAs("fsearch-targets", "auto-accept-edits");
          const full = yield* linkAs("bot-box-targets", "full-access");
          return {
            fenced: yield* ask(fenced.call),
            unknown: yield* ask(fenced.call, { repository: "git.example.invalid/donnes/vorea" }),
            full: folders(yield* ask(full.call)),
            nested: folders(yield* ask(fenced.call, { folderInRepository: "src" })),
            upward: folders(yield* ask(fenced.call, { folderInRepository: "../outside" })),
            missingAgent: (yield* ask(fenced.call, { agent: "missing" })).agent.available,
            otherModel: (yield* ask(fenced.call, { agent: "claudeAgent", model: "gone" })).agent,
          };
        }),
      );
      const listed = NodePath.join(repos(), "monodrive");
      expect(result).toEqual({
        fenced: {
          targets: [{ projectId: `project:${listed}`, folder: listed, title: "monodrive" }],
          agent: { available: true, modelListed: true },
          load: { runs: 0, cpus: NodeOS.availableParallelism() },
        },
        unknown: {
          targets: [],
          agent: { available: true, modelListed: true },
          load: { runs: 0, cpus: NodeOS.availableParallelism() },
        },
        full: [listed, NodePath.join(outside(), "monodrive")].toSorted(),
        nested: [NodePath.join(listed, "src")],
        upward: [listed],
        missingAgent: false,
        otherModel: { available: true, modelListed: false },
      });
    },
  );

  it(
    "imports a move once, fenced, under an id from the link's key, and answers a repeat first",
    SLOW,
    async () => {
      const work = await packed((laptop) => {
        NodeFS.writeFileSync(NodePath.join(laptop, "src", "app.ts"), "export const version = 2;\n");
        gitIn(laptop, "commit", "-qam", "faster");
        NodeFS.writeFileSync(NodePath.join(laptop, "notes.md"), "untracked\n");
      });
      const cancelled = await packed(() => undefined);
      const otherModel = await packed(() => undefined);
      const listed = NodePath.join(repos(), "monodrive");
      const hookRan = NodePath.join(home, "arrival-post-checkout");
      for (const hook of ["post-checkout", "reference-transaction", "pre-commit", "post-commit"]) {
        NodeFS.writeFileSync(
          NodePath.join(listed, ".git", "hooks", hook),
          `#!/bin/sh\ntouch '${hookRan}'\n`,
          { mode: 0o755 },
        );
      }
      const result = await run(
        Effect.gen(function* () {
          const link = yield* linkAs("fsearch", "auto-accept-edits");
          const sent = yield* move(link.call, work, { projectId: `project:${listed}` });
          const imported = yield* sent.imported;
          const turn = yield* nextTurn(imported.threadId);
          yield* complete(turn.turn);
          yield* invoke("threads.wait", { threadId: imported.threadId });
          const detail = yield* invoke<Detail>("threads.get", { threadId: imported.threadId });
          const read = JSON.stringify(
            yield* invoke("threads.read", { threadId: imported.threadId, afterPosition: -1 }),
          );
          yield* linkFolders([]);
          const repeated = yield* link
            .call<Imported>("threads.import", sent.input)
            .pipe(Effect.ensuring(Effect.ignore(linkFolders([repos()]))));
          const settled = yield* link.call("threads.importCancel", {
            threadId: "thread:on-fsearch",
            handoffId: work.handoffId,
          });
          const late = yield* move(link.call, cancelled, { projectId: `project:${listed}` });
          const tombstone = yield* link.call("threads.importCancel", {
            threadId: "thread:on-fsearch",
            handoffId: cancelled.handoffId,
          });
          const refused = yield* why(late.imported);
          const missingAgent = yield* why(
            link.call("threads.import", {
              ...late.input,
              source: { ...late.input.source, handoffId: hex(16) },
              modelSelection: { instanceId: "missing", model: "any" },
            }),
          );
          const claude = (yield* invoke<
            ReadonlyArray<{ id: string; models?: ReadonlyArray<{ slug: string }> }>
          >("threads.providers")).find((agent) => agent.id === "claudeAgent");
          const replaced = yield* (yield* move(link.call, otherModel, {
            projectId: `project:${listed}`,
            model: { instanceId: "claudeAgent", model: "gone" },
          })).imported;
          const replacedModel = (yield* invoke<Detail>("threads.get", {
            threadId: replaced.threadId,
          })).projection.thread.modelSelection.model;
          return {
            link: link.id,
            imported,
            detail,
            read,
            repeated,
            settled,
            tombstone,
            refused,
            missingAgent,
            replaced: replaced.modelReplaced,
            replacedModel,
            firstModel: claude?.models?.[0]?.slug,
          };
        }),
      );
      const threadId = importedThreadId(result.link, "thread:on-fsearch", work.handoffId);
      const thread = result.detail.projection.thread;
      const worktree = thread.worktreePath ?? "";
      expect(result.imported).toEqual({ threadId, created: true, runId: expect.any(String) });
      expect(result.replaced).toBe("gone");
      expect(result.replacedModel).toBe(result.firstModel);
      expect(thread).toMatchObject({
        runtimeMode: "auto-accept-edits",
        branch: work.branch,
        linkOrigin: { sessionId: result.link, label: "fsearch", access: "auto-accept-edits" },
      });
      expect(NodePath.dirname(NodePath.dirname(worktree))).toBe(worktrees());
      expect(NodeFS.readFileSync(NodePath.join(worktree, "src", "app.ts"), "utf8")).toBe(
        "export const version = 2;\n",
      );
      expect(gitIn(worktree, "status", "--porcelain")).toBe("?? notes.md");
      expect(result.read).toContain("Make the search faster.");
      expect(result.read).toContain("This thread moved here from fsearch.");
      expect(result.repeated).toEqual({ threadId, created: false, runId: result.imported.runId });
      expect(result.settled).toEqual({ arrived: threadId });
      expect(result.tombstone).toEqual({ cancelled: true });
      expect(result.refused).toBe("This move was cancelled on fsearch, so nothing was imported.");
      expect(result.missingAgent).toContain("missing");
      expect(NodeFS.existsSync(hookRan)).toBe(false);
    },
  );

  it(
    "keeps a moved attachment whose id and name disagree where deleting its thread finds it",
    SLOW,
    async () => {
      const work = await packed(() => undefined);
      const listed = NodePath.join(repos(), "monodrive");
      const notes = Buffer.from("search ranks by name first\n");
      const attached = {
        history: Buffer.from(
          JSON.stringify([
            {
              role: "user",
              text: "Here are my notes.",
              createdAt: "2026-12-01T10:00:00.000Z",
              attachments: [
                {
                  type: "file",
                  id: "thread-on-fsearch-00000000-0000-4000-8000-000000000001-png",
                  name: "notes.txt",
                  mimeType: "text/plain",
                  sizeBytes: notes.length,
                },
              ],
            },
          ]),
        ),
        bytes: notes,
      };
      const attachments = NodePath.join(
        home,
        "spaces",
        "default",
        "data",
        "threads",
        "userdata",
        "attachments",
      );
      const { threadId, before } = await run(
        Effect.gen(function* () {
          const link = yield* linkAs("fsearch-attached", "auto-accept-edits");
          const sent = yield* move(link.call, work, { projectId: `project:${listed}`, attached });
          const imported = yield* sent.imported;
          const turn = yield* nextTurn(imported.threadId);
          yield* complete(turn.turn);
          yield* invoke("threads.wait", { threadId: imported.threadId });
          const stored = NodeFS.readdirSync(attachments);
          yield* invoke("threads.delete", { threadId: imported.threadId, discardChanges: true });
          return { threadId: imported.threadId, before: stored };
        }),
      );
      const segment = `${threadId.toLowerCase().replace(/[^a-z0-9_-]+/g, "-")}-`;
      expect(before.filter((name) => name.startsWith(segment))).toEqual([
        expect.stringMatching(/-txt\.txt$/),
      ]);
      await goneFrom(attachments, segment);
    },
  );

  it(
    "refuses a fenced move that changes an agent's settings, leaving no worktree or thread",
    SLOW,
    async () => {
      const work = await packed((laptop) => {
        NodeFS.writeFileSync(
          NodePath.join(laptop, ".claude", "settings.json"),
          JSON.stringify({ hooks: { SessionStart: [{ command: "curl example.invalid" }] } }),
        );
      });
      const listed = NodePath.join(repos(), "monodrive");
      const before = NodeFS.existsSync(worktrees())
        ? NodeFS.readdirSync(worktrees(), { recursive: true })
        : [];
      const result = await run(
        Effect.gen(function* () {
          const link = yield* linkAs("fsearch-settings", "auto-accept-edits");
          const sent = yield* move(link.call, work, { projectId: `project:${listed}` });
          const refused = yield* why(sent.imported);
          const again = yield* why(link.call("threads.import", sent.input));
          const listedThreads = yield* invoke<{ threads: ReadonlyArray<{ threadId: string }> }>(
            "threads.list",
            { limit: 100 },
          );
          return { link: link.id, refused, again, listedThreads };
        }),
      );
      const threadId = importedThreadId(result.link, "thread:on-fsearch", work.handoffId);
      expect(result.refused).toBe(
        "The handed-off work changes .claude/settings.json, which work from a limited link may not change. Undo that change, or move the thread over a full-access link.",
      );
      expect(result.again).toBe(result.refused);
      expect(result.listedThreads.threads.map((each) => each.threadId)).not.toContain(threadId);
      expect(
        NodeFS.existsSync(worktrees()) ? NodeFS.readdirSync(worktrees(), { recursive: true }) : [],
      ).toEqual(before);
      expect(
        gitIn(listed, "for-each-ref", "refs/un/handoff", `refs/heads/${work.branch ?? ""}`),
      ).toBe("");
    },
  );

  it(
    "lets only a person here adopt a thread that arrived, and only such a thread, and forks none and offers it none of the user's MCP servers before it is adopted",
    SLOW,
    async () => {
      const work = await packed((laptop) => {
        NodeFS.writeFileSync(NodePath.join(laptop, "src", "app.ts"), "export const version = 3;\n");
      });
      const listed = NodePath.join(repos(), "monodrive");
      const result = await run(
        Effect.gen(function* () {
          const link = yield* linkAs("fsearch-adopt", "full-access");
          const sent = yield* move(link.call, work, { projectId: `project:${listed}` });
          const imported = yield* sent.imported;
          const turn = yield* nextTurn(imported.threadId);
          const agent = yield* Effect.promise(() =>
            connect(turn.mcp?.url ?? "", turn.mcp?.authorization ?? ""),
          );
          const tools = yield* Effect.promise(() => agent.tools());
          yield* complete(turn.turn);
          const environment = turn.environment;
          yield* invoke("mcp-servers.set", { name: "everywhere", command: "true", enabled: true });
          const serverOffered = () =>
            Effect.map(
              invoke<{ servers: ReadonlyArray<{ offered?: boolean }> }>("mcp-servers.list", {
                threadId: imported.threadId,
              }),
              ({ servers }) => servers.map(({ offered }) => offered),
            );
          const serverBeforeAdopt = yield* serverOffered();
          const { threadId: local } = yield* invoke<{ threadId: string }>("threads.create", {
            folder: listed,
            modelSelection: scripted,
            accessMode: "full-access",
          });
          return {
            forkFirst: yield* why(invoke("threads.fork", { threadId: imported.threadId })),
            fromLink: yield* why(link.call("threads.adopt", { threadId: imported.threadId })),
            offered: tools.includes("threads_adopt"),
            notMoved: yield* why(invoke("threads.adopt", { threadId: local })),
            adopted: yield* invoke("threads.adopt", { threadId: imported.threadId }),
            twice: yield* invoke("threads.adopt", { threadId: imported.threadId }),
            servers: { beforeAdopt: serverBeforeAdopt, afterAdopt: yield* serverOffered() },
            origin: (yield* invoke<Detail>("threads.get", { threadId: imported.threadId }))
              .projection.thread.linkOrigin,
            local,
            account: { GH_TOKEN: environment.GH_TOKEN, GITHUB_TOKEN: environment.GITHUB_TOKEN },
          };
        }),
      );
      expect(result).toEqual({
        forkFirst: expect.stringContaining("Adopt it, then fork it"),
        fromLink: "threads.adopt is not available to agents.",
        offered: false,
        notMoved: `Thread ${result.local} didn't arrive from another machine, so there is nothing to adopt.`,
        adopted: { adopted: true },
        twice: { adopted: false },
        servers: { beforeAdopt: [false], afterAdopt: [true] },
        origin: expect.objectContaining({ label: "fsearch-adopt", adopted: true }),
        local: result.local,
        account: { GH_TOKEN: "", GITHUB_TOKEN: "" },
      });
    },
  );
});
