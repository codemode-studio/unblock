import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";

import * as KernelClient from "@unblock/client";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll, expect, it } from "vite-plus/test";

import { invoke, invokeAs, repository, scripted, start, why } from "./scripted-kernel.ts";

const SLOW = { timeout: 120_000 };

let kernel: Awaited<ReturnType<typeof start>>;

beforeAll(async () => {
  kernel = await start("media-");
}, SLOW.timeout);

afterAll(async () => {
  await kernel?.stop();
});

interface Media {
  readonly media: ReadonlyArray<{
    readonly name: string;
    readonly kind: string;
    readonly path: string;
    readonly attachmentId?: string;
    readonly from: string;
    readonly itemId: string;
    readonly sizeBytes: number | null;
    readonly modifiedAt: number | null;
  }>;
  readonly hasMore: boolean;
  readonly nextCursor: string | null;
  readonly queued?: ReadonlyArray<object>;
}

const attach = (name: string, bytes: Buffer) =>
  Effect.gen(function* () {
    const { attachmentId } = yield* invoke<{ attachmentId: string }>("threads.attachmentBegin", {
      name,
      mimeType: "image/png",
      size: bytes.length,
      sha256: NodeCrypto.createHash("sha256").update(bytes).digest("hex"),
    });
    yield* invoke("threads.attachmentChunk", {
      attachmentId,
      index: 0,
      data: bytes.toString("base64"),
    });
    yield* invoke("threads.attachmentFinish", { attachmentId });
    return attachmentId;
  });

let items = 0;
const said = (text: string) => ({
  kind: "assistant",
  itemId: `said-${++items}`,
  text,
  completed: true,
});
const viewed = (path: string) => ({
  kind: "tool",
  itemId: `viewed-${++items}`,
  toolName: "Read",
  viewedImagePath: path,
  input: {},
  output: "",
});

/** One finished turn in which the agent shows `shown`, and the run it was. */
const turn = (
  threadId: string,
  shown: ReadonlyArray<object>,
  attachments: ReadonlyArray<string> = [],
) =>
  Effect.gen(function* () {
    const { sequence } = yield* invoke<{ sequence: number }>("threads.send", {
      threadId,
      text: "Go on",
      attachments,
    });
    const next = yield* invoke<{ turn: number; runId: string }>("scripted.next-turn", { threadId });
    yield* invoke("scripted.items", { turn: next.turn, items: shown });
    yield* invoke("scripted.complete", { turn: next.turn });
    yield* invoke("threads.wait", { threadId, afterSequence: sequence, timeoutSeconds: 60 });
    return next.runId;
  });

const create = (folder: string, workspace: "folder" | "worktree") =>
  invoke<{ threadId: string }>("threads.create", {
    folder,
    workspace: { type: workspace },
    modelSelection: scripted,
    accessMode: "full-access",
  });

const names = ({ media }: Media) => media.map(({ name }) => name);
const pathsOf = ({ media }: Media) => media.map(({ path }) => path);
const sizes = ({ media }: Media) =>
  Object.fromEntries(media.map(({ name, sizeBytes }) => [name, sizeBytes]));

it(
  "lists what was attached, linked, viewed or named, and leaves the project's own files and passing mentions of missing ones out",
  SLOW,
  async () => {
    const repo = repository(NodePath.join(kernel.home, "vorea"), {
      "icon.png": "icon",
      "banner.png": "banner",
      "README.md": "# repo\n",
      "main.ts": "export {};\n",
    });
    const elsewhere = NodePath.join(kernel.home, "shots");
    NodeFS.mkdirSync(elsewhere);
    const shot = NodePath.join(elsewhere, "shot.png");
    NodeFS.writeFileSync(shot, "first");
    NodeFS.writeFileSync(NodePath.join(elsewhere, "report.html"), "<p>Done</p>");
    NodeFS.writeFileSync(NodePath.join(repo, "sizes.csv"), "a,b\n");

    const { all, two, missing } = await kernel.run(
      Effect.gen(function* () {
        const { threadId } = yield* create(repo, "folder");
        const attachmentId = yield* attach("before.png", Buffer.from("png"));
        yield* turn(threadId, [viewed(shot), viewed("icon.png")], [attachmentId]);
        NodeFS.writeFileSync(shot, "second version");
        yield* turn(threadId, [
          said(
            `See [the shot](${shot}), [the clip](${elsewhere}/gone.mp4), ![banner](banner.png), [notes](README.md) and [main](main.ts:1).`,
          ),
          said(
            `Saved to ${elsewhere}/report.html with \`sizes.csv\`, not \`never.pdf\` or https://example.com/x.png.`,
          ),
        ]);
        return {
          all: yield* invoke<Media>("threads.media", { threadId }),
          two: yield* invoke<Media>("threads.media", { threadId, limit: 2 }),
          missing: yield* why(invoke("threads.media", { threadId: "thread:none" })),
        };
      }),
    );

    expect(names(all).toSorted()).toEqual([
      "banner.png",
      "before.png",
      "gone.mp4",
      "report.html",
      "shot.png",
      "sizes.csv",
    ]);
    const byName = new Map(all.media.map((entry) => [entry.name, entry]));
    expect(byName.get("shot.png")).toMatchObject({
      kind: "image",
      path: shot,
      from: "agent",
      sizeBytes: "second version".length,
    });
    expect(byName.get("gone.mp4")).toMatchObject({
      kind: "video",
      sizeBytes: null,
      modifiedAt: null,
    });
    expect(byName.get("sizes.csv")).toMatchObject({ kind: "file", from: "agent" });
    expect(byName.get("before.png")).toMatchObject({ from: "user", sizeBytes: 3 });
    expect(NodeFS.readFileSync(byName.get("before.png")!.path, "utf8")).toBe("png");
    expect(all.media.at(-1)?.name).toBe("before.png");
    expect(all.hasMore).toBe(false);
    expect(two).toMatchObject({ media: all.media.slice(0, 2), hasMore: true });
    expect(missing).toContain("There is no thread thread:none");
  },
);

it(
  "shows a fork the files of the runs it kept, and drops those of a run rolled back",
  SLOW,
  async () => {
    const folder = repository(NodePath.join(kernel.home, "monodrive"));
    const shot = (name: string) => {
      const path = NodePath.join(kernel.home, name);
      NodeFS.writeFileSync(path, name);
      return viewed(path);
    };
    const result = await kernel.run(
      Effect.gen(function* () {
        const { threadId } = yield* create(folder, "worktree");
        const first = yield* turn(threadId, [shot("first.png")]);
        yield* turn(threadId, [shot("second.png")]);
        const forked = yield* invoke<{ threadId: string }>("threads.fork", {
          threadId,
          runId: first,
        });
        yield* turn(forked.threadId, [shot("forked.png")]);
        const inFork = yield* invoke<Media>("threads.media", { threadId: forked.threadId });
        const { sequence } = yield* invoke<{ sequence: number }>("threads.rollback", {
          threadId,
          turn: 1,
        });
        const client = yield* KernelClient.KernelClient;
        yield* client["stream.subscribe"]({
          id: "threads.thread",
          input: { threadId },
          after: sequence,
        }).pipe(
          Stream.filter(({ item }) => {
            // `threads.thread` declares its items' Schemas.
            const { event } = item as { event?: { type: string; payload?: { status?: string } } };
            return event?.type === "run.updated" && event.payload?.status === "rolled_back";
          }),
          Stream.runHead,
        );
        return { inFork, rolledBack: yield* invoke<Media>("threads.media", { threadId }) };
      }),
    );
    expect(names(result.inFork)).toEqual(["forked.png", "first.png"]);
    expect(names(result.rolledBack)).toEqual(["first.png"]);
  },
);

it(
  "finds the files a fork's earlier messages named where the thread it came from worked, or in the fork once that folder is gone",
  SLOW,
  async () => {
    const project = repository(NodePath.join(kernel.home, "nitro"), { "README.md": "# nitro\n" });
    const { source, fork, listed, after } = await kernel.run(
      Effect.gen(function* () {
        const made = yield* invoke<{ threadId: string; agentFolder: string }>("threads.create", {
          folder: project,
          workspace: { type: "worktree" },
          modelSelection: scripted,
          accessMode: "full-access",
        });
        NodeFS.writeFileSync(NodePath.join(made.agentFolder, "chart.png"), "before");
        const runId = yield* turn(made.threadId, [
          said("See [chart](chart.png) and [notes](README.md)."),
        ]);
        const forked = yield* invoke<{ threadId: string; agentFolder: string }>("threads.fork", {
          threadId: made.threadId,
          runId,
        });
        NodeFS.writeFileSync(NodePath.join(forked.agentFolder, "chart.png"), "the fork's");
        const list = invoke<Media>("threads.media", { threadId: forked.threadId });
        const inherited = yield* list;
        yield* turn(forked.threadId, [said("Now [chart](chart.png).")]);
        const both = yield* list;
        NodeFS.rmSync(made.agentFolder, { recursive: true });
        return {
          source: made.agentFolder,
          fork: forked.agentFolder,
          listed: { inherited, both },
          after: yield* list,
        };
      }),
    );
    const [before, own] = [source, fork].map((folder) => NodePath.join(folder, "chart.png"));
    expect(pathsOf(listed.inherited)).toEqual([before]);
    expect(sizes(listed.inherited)).toEqual({ "chart.png": "before".length });
    expect(pathsOf(listed.both)).toEqual([own, before]);
    expect(pathsOf(after)).toEqual([own]);
  },
);

it(
  "tells an agent held to its folder nothing of files outside it, by path or through a link",
  SLOW,
  async () => {
    const folder = repository(NodePath.join(kernel.home, "fsearch"));
    const secret = NodePath.join(kernel.home, "secret.pdf");
    NodeFS.writeFileSync(secret, "secret");
    NodeFS.symlinkSync(secret, NodePath.join(folder, "link.pdf"));
    NodeFS.writeFileSync(NodePath.join(folder, "own.pdf"), "own");
    const absent = NodePath.join(kernel.home, "absent.pdf");
    const { person, agent } = await kernel.run(
      Effect.gen(function* () {
        const { threadId } = yield* create(folder, "folder");
        const attachmentId = yield* attach("given.png", Buffer.from("png"));
        yield* turn(
          threadId,
          [said(`[a](${secret}) [b](${absent}) [c](link.pdf) [d](own.pdf)`), said(`\`${secret}\``)],
          [attachmentId],
        );
        return {
          person: yield* invoke<Media>("threads.media", { threadId }),
          agent: yield* invokeAs<Media>(
            { who: "agent", level: "approval-required", thread: threadId },
            "threads.media",
            {},
          ),
        };
      }),
    );
    expect(sizes(person)).toEqual({
      "secret.pdf": 6,
      "absent.pdf": null,
      "link.pdf": 6,
      "own.pdf": 3,
      "given.png": 3,
    });
    expect(sizes(agent)).toEqual({
      "secret.pdf": null,
      "absent.pdf": null,
      "link.pdf": null,
      "own.pdf": 3,
      "given.png": 3,
    });
  },
);

it(
  "reaches a document older than 500 pictures by its kind, its name, its attachment and page by page",
  SLOW,
  async () => {
    const folder = repository(NodePath.join(kernel.home, "gallery-pages"));
    const shots = NodePath.join(kernel.home, "many-shots");
    NodeFS.mkdirSync(shots);
    const picture = (name: string) => {
      NodeFS.writeFileSync(NodePath.join(shots, name), "png");
      return `![${name}](${shots}/${name})`;
    };
    const plan = NodePath.join(shots, "Launch Plan.pdf");
    NodeFS.writeFileSync(plan, "pdf");
    const read = await kernel.run(
      Effect.gen(function* () {
        const { threadId } = yield* create(folder, "folder");
        const attachmentId = yield* attach("oldest.png", Buffer.from("png"));
        yield* turn(threadId, [said(`See [the plan](<${plan}>).`)], [attachmentId]);
        yield* turn(threadId, [
          said(Array.from({ length: 501 }, (_, index) => picture(`${index}.png`)).join("\n")),
        ]);
        const media = (input: object) => invoke<Media>("threads.media", { threadId, ...input });
        const first = yield* media({ limit: 200 });
        yield* turn(threadId, [said(picture("newer.png"))]);
        const pages = [first];
        for (let cursor = first.nextCursor; cursor !== null; cursor = pages.at(-1)!.nextCursor) {
          pages.push(yield* media({ limit: 200, cursor }));
        }
        const oldest = pages.at(-1)!.media.find(({ name }) => name === "oldest.png");
        return {
          pages,
          files: yield* media({ only: "files" }),
          named: yield* media({ query: " launch PLAN" }),
          pictures: yield* media({ only: "media", query: "plan" }),
          attached: yield* media({ attachments: [oldest?.attachmentId] }),
          refused: yield* why(media({ cursor: "elsewhere" })),
        };
      }),
    );
    const paged = read.pages.flatMap(names);
    expect(read.pages.map(({ media }) => media.length)).toEqual([200, 200, 103]);
    expect(new Set(paged).size).toBe(503);
    expect(paged).not.toContain("newer.png");
    expect(paged.slice(-2).toSorted()).toEqual(["Launch Plan.pdf", "oldest.png"]);
    expect(names(read.files)).toEqual(["Launch Plan.pdf"]);
    expect(names(read.named)).toEqual(["Launch Plan.pdf"]);
    expect(names(read.pictures)).toEqual([]);
    expect(names(read.attached)).toEqual(["oldest.png"]);
    expect(read.refused).toContain("That cursor is not one threads.media gave");
  },
);

it("lists what a queued message carries apart, until it runs", SLOW, async () => {
  const folder = repository(NodePath.join(kernel.home, "queued"));
  const listed = await kernel.run(
    Effect.gen(function* () {
      const { threadId } = yield* create(folder, "folder");
      yield* invoke("threads.send", { threadId, text: "Start" });
      const first = yield* invoke<{ turn: number }>("scripted.next-turn", { threadId });
      const attachmentId = yield* attach("screen.png", Buffer.from("png"));
      yield* invoke("threads.send", {
        threadId,
        text: "Match this",
        mode: "queue",
        attachments: [attachmentId],
      });
      const before = yield* invoke<Media>("threads.media", { threadId });
      yield* invoke("scripted.complete", { turn: first.turn });
      const next = yield* invoke<{ turn: number }>("scripted.next-turn", { threadId });
      const after = yield* invoke<Media>("threads.media", { threadId });
      yield* invoke("scripted.complete", { turn: next.turn });
      return { before, after };
    }),
  );
  expect(listed.before.media).toEqual([]);
  expect(listed.before.queued).toMatchObject([{ name: "screen.png", kind: "image", sizeBytes: 3 }]);
  expect(names(listed.after)).toEqual(["screen.png"]);
  expect(listed.after.queued).toBeUndefined();
});

interface Place {
  readonly path: string;
  readonly sizeBytes: number;
}

it(
  "finds a file a thread shows wherever it is for the person, only in the folders work happens in below full access, and no file it can't show",
  SLOW,
  async () => {
    const folder = repository(NodePath.join(kernel.home, "shown"));
    const outside = NodePath.join(kernel.home, "scratchpad", "shot 1.png");
    NodeFS.mkdirSync(NodePath.dirname(outside));
    NodeFS.writeFileSync(outside, "outside");
    NodeFS.writeFileSync(NodePath.join(folder, "own@2x.png"), "own");
    NodeFS.writeFileSync(NodePath.join(folder, "clip.mp4"), "clip");
    NodeFS.writeFileSync(NodePath.join(kernel.home, "scratchpad", ".env"), "secret");
    NodeFS.symlinkSync(
      NodePath.join(kernel.home, "scratchpad", ".env"),
      NodePath.join(folder, "keys.png"),
    );
    const seen = await kernel.run(
      Effect.gen(function* () {
        const { threadId } = yield* create(folder, "folder");
        const limited = { who: "person", level: "read-only" } as const;
        const file = (path: string) => invoke<Place>("threads.file", { threadId, path });
        const late = NodePath.join(folder, "late.png");
        const missing = yield* why(file(late));
        NodeFS.writeFileSync(late, "late");
        return {
          outside: yield* file(outside.replace(" ", "%20")),
          own: yield* file("own@2x.png"),
          clip: yield* file("clip.mp4"),
          missing,
          late: yield* file(late),
          secret: yield* why(file("keys.png")),
          held: yield* why(invokeAs<Place>(limited, "threads.file", { threadId, path: outside })),
          heldOwn: yield* invokeAs<Place>(limited, "threads.file", {
            threadId,
            path: "own@2x.png",
          }),
        };
      }),
    );
    expect(seen.outside).toMatchObject({ path: outside, sizeBytes: "outside".length });
    expect(seen.own.path).toBe(NodePath.join(folder, "own@2x.png"));
    expect(seen.clip.sizeBytes).toBe("clip".length);
    expect(seen.missing).toContain("There is no file to show at");
    expect(seen.late.sizeBytes).toBe("late".length);
    expect(seen.secret).toContain("There is no file to show at");
    expect(seen.held).toContain("There is no file to show at");
    expect(seen.heldOwn.path).toBe(seen.own.path);
  },
);

it(
  "loads an image from the web for a person here, and neither for an agent nor when it is something else",
  SLOW,
  async () => {
    const asked: Array<string> = [];
    const server = NodeHttp.createServer((request, response) => {
      asked.push(request.url ?? "");
      response.setHeader("content-type", request.url === "/badge" ? "image/svg+xml" : "text/html");
      response.end("<svg/>");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("No port");
    const at = `http://127.0.0.1:${address.port}`;
    try {
      const seen = await kernel.run(
        Effect.gen(function* () {
          const agent = { who: "agent", level: "full-access" } as const;
          const limited = { who: "person", level: "read-only" } as const;
          return {
            limited: yield* why(
              invokeAs<Place>(limited, "threads.webImage", { url: `${at}/held` }),
            ),
            agent: yield* why(invokeAs<Place>(agent, "threads.webImage", { url: `${at}/agent` })),
            file: yield* why(invoke<Place>("threads.webImage", { url: "file:///etc/hosts.png" })),
            page: yield* why(invoke<Place>("threads.webImage", { url: `${at}/page` })),
            badge: yield* invoke<Place>("threads.webImage", { url: `${at}/badge` }),
          };
        }),
      );
      expect(seen.agent).toContain("not available to agents");
      expect(seen.limited).toContain("Only a person at this machine");
      expect(seen.file).toContain("needs an http or https address");
      expect(seen.page).toContain("didn't send an image");
      expect(NodePath.extname(seen.badge.path)).toBe(".svg");
      expect(NodeFS.readFileSync(seen.badge.path, "utf8")).toBe("<svg/>");
      expect(asked).toEqual(["/page", "/badge"]);
    } finally {
      server.close();
    }
  },
);
