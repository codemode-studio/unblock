import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as KernelClient from "@unblock/client";
import type { AccessLevel, Caller } from "@unblock/contracts/caller";
import type { ExtensionStatus } from "@unblock/contracts/extension";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import * as Identity from "../src/identity.ts";
import * as Remote from "../src/remote.ts";
import { connect } from "./http-mcp.ts";
import {
  invoke,
  invokeAs,
  repository,
  type ScriptedKernel,
  scripted,
  start,
  why,
} from "./scripted-kernel.ts";

const SLOW = { timeout: 120_000 };

let kernel: ScriptedKernel;
const repo = () => NodePath.join(kernel.home, "repos", "fsearch");

interface Group {
  readonly id: string;
  readonly name: string;
}
interface Row {
  readonly threadId: string;
  readonly section: string;
  readonly orderKey: string;
  readonly group: Group | null;
  readonly tags?: ReadonlyArray<string>;
}
interface Listed {
  readonly threads: ReadonlyArray<{
    readonly threadId: string;
    readonly group?: Group;
    readonly tags?: ReadonlyArray<string>;
  }>;
  readonly total: number;
}
interface Read {
  readonly thread: { readonly group?: Group; readonly tags?: ReadonlyArray<string> };
}

const plain = () => NodePath.join(kernel.home, "plain");
const create = (title: string, accessMode = "full-access", folder = repo(), groupId?: string) =>
  Effect.map(
    invoke<{ threadId: string }>("threads.create", {
      folder,
      modelSelection: scripted,
      accessMode,
      title,
      ...(groupId === undefined ? {} : { groupId }),
    }),
    ({ threadId }) => threadId,
  );
const group = (threadId: string, value: { id?: string; name?: string } | null) =>
  Effect.map(invoke<{ group: Group | null }>("threads.group", { threadId, group: value }), (got) =>
    got.group === null ? null : got.group,
  );
const tag = (threadId: string, value: string, tagged = true) =>
  invoke<{ tags: ReadonlyArray<string> }>("threads.tag", { threadId, tag: value, tagged });
const listed = (input: object) =>
  Effect.map(invoke<Listed>("threads.list", input), (got) => ({
    ids: got.threads.map((thread) => thread.threadId).toSorted(),
    total: got.total,
  }));
const person = (level: AccessLevel): Caller => ({ level, who: "person" });
const runTurn = (threadId: string) =>
  Effect.gen(function* () {
    yield* invoke("threads.send", { threadId, text: "Go on" });
    const next = yield* invoke<{ turn: number }>("scripted.next-turn", { threadId });
    yield* invoke("scripted.complete", { turn: next.turn });
    yield* invoke("threads.wait", { threadId, timeoutSeconds: 60 });
  });
const read = (threadId: string) => invoke<Read>("threads.read", { threadId, limit: 1 });
const labels = (thread: Read["thread"]) => ({ group: thread.group, tags: thread.tags });

/** The sidebar's rows as a client draws them: each section by orderKey, then threadId. */
const sidebar = Effect.gen(function* () {
  const client = yield* KernelClient.KernelClient;
  const first = yield* client["stream.subscribe"]({ id: "threads.sidebar", input: {} }).pipe(
    Stream.runHead,
  );
  // `threads.sidebar` declares this item's Schema; the first item is its snapshot.
  const rows = (first._tag === "Some" ? first.value.item : { rows: [] }) as {
    readonly rows: ReadonlyArray<Row>;
  };
  return rows.rows.toSorted(
    (left, right) =>
      left.section.localeCompare(right.section) ||
      (left.orderKey < right.orderKey ? -1 : left.orderKey > right.orderKey ? 1 : 0) ||
      (left.threadId < right.threadId ? -1 : 1),
  );
});

const waitForActive = (ids: ReadonlyArray<string>) =>
  Effect.gen(function* () {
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
      Stream.filter((all) => ids.every((id) => all.get(id)?.state === "active")),
      Stream.runHead,
    );
  });

/** A link at `level` redeemed over the channel; what it runs comes from that link, as `name`. */
const linkAs = (url: string, name: string, level: AccessLevel) =>
  Effect.gen(function* () {
    const { code } = yield* invoke<{ code: string }>("machines.pair", { kind: "link", level });
    const key = yield* Effect.orDie(
      Identity.load(NodePath.join(kernel.home, "links", `${name}.key`)),
    );
    const linked = yield* Effect.orDie(
      Remote.connect({
        url,
        key,
        pin: { _tag: "Code", fingerprint: code.split("-")[1] ?? "" },
        open: { _tag: "Redeem", code, name },
      }),
    );
    const client = Context.get(linked.client, KernelClient.KernelClient);
    return <A>(id: string, input: object) =>
      // The command's output Schema decided this shape on the kernel's side.
      client["command.invoke"]({ id, input }) as Effect.Effect<
        A,
        Effect.Error<ReturnType<(typeof client)["command.invoke"]>>
      >;
  });

beforeAll(async () => {
  kernel = await start("groups-");
  repository(repo());
  NodeFS.mkdirSync(plain());
}, SLOW.timeout);

afterAll(async () => {
  await kernel?.stop();
});

describe("thread groups and tags", () => {
  it(
    "lists a group's threads together at the top of Active, filters by group and tag, shows both on a thread, and keeps them and their order keys across a restart after its first thread ran again",
    SLOW,
    async () => {
      const made = await kernel.run(
        Effect.gen(function* () {
          const ids: Record<string, string> = {};
          for (const title of ["monodrive sync", "vorea docs"]) ids[title] = yield* create(title);
          yield* runTurn(ids["vorea docs"]!);
          for (const title of ["fsearch index", "configs"]) ids[title] = yield* create(title);
          const started = yield* group(ids["vorea docs"]!, { name: "Search work" });
          const joined = yield* group(ids["configs"]!, { id: started!.id });
          yield* sidebar;
          yield* runTurn(ids["vorea docs"]!);
          yield* tag(ids["fsearch index"]!, "nightly");
          yield* tag(ids["vorea docs"]!, "nightly");
          yield* tag(ids["vorea docs"]!, "review");
          return { ids, started: started!, joined };
        }),
      );
      const { ids, started } = made;
      const expected = async () =>
        kernel.run(
          Effect.gen(function* () {
            const rows = (yield* sidebar).filter((row) => row.section === "active");
            return {
              order: rows.map((row) => row.threadId),
              keys: rows.map((row) => row.orderKey),
              groups: rows.map((row) => row.group?.name ?? null),
              tags: rows.map((row) => row.tags ?? null),
              byGroup: yield* listed({ group: started.id }),
              byTag: yield* listed({ tag: "nightly" }),
              read: labels((yield* read(ids["vorea docs"]!)).thread),
              plain: (yield* read(ids["monodrive sync"]!)).thread,
            };
          }),
        );
      const before = await expected();
      kernel = await kernel.restart();
      const after = await expected();

      expect(made.joined).toEqual(started);
      expect(started.name).toBe("Search work");
      const grouped = [ids["vorea docs"]!, ids["configs"]!];
      expect(before.order.slice(0, 2).toSorted()).toEqual(grouped.toSorted());
      expect(before.order.slice(2).toSorted()).toEqual(
        [ids["monodrive sync"]!, ids["fsearch index"]!].toSorted(),
      );
      expect(before.groups).toEqual(["Search work", "Search work", null, null]);
      expect(before.tags.filter((tags) => tags !== null).toSorted()).toEqual([
        ["nightly"],
        ["nightly", "review"],
      ]);
      expect(before.byGroup).toEqual({ ids: grouped.toSorted(), total: 2 });
      expect(before.byTag).toEqual({
        ids: [ids["vorea docs"]!, ids["fsearch index"]!].toSorted(),
        total: 2,
      });
      expect(before.read).toMatchObject({ group: started, tags: ["nightly", "review"] });
      expect(before.plain).not.toHaveProperty("group");
      expect(before.plain).not.toHaveProperty("tags");
      expect(after).toEqual(before);
    },
  );

  it(
    "starts a thread in its pinned group and refuses a stale draft after the group dissolves",
    SLOW,
    async () => {
      const result = await kernel.run(
        Effect.gen(function* () {
          const first = yield* create("bot-box relay");
          const made = (yield* group(first, { name: "Relay" }))!;
          yield* invoke("threads.pin", { threadId: first });
          const second = yield* create("bot-box docs", "full-access", repo(), made.id);
          expect((yield* read(second)).thread.group).toEqual(made);
          const pinned = (yield* sidebar)
            .filter((row) => row.group?.id === made.id)
            .map((row) => row.section);
          yield* invoke("threads.editGroup", { groupId: made.id, name: "Relay work" });
          const renamed = (yield* read(second)).thread.group;
          yield* group(first, null);
          yield* group(second, null);
          const emptied = yield* listed({ group: made.id });
          const rejoin = yield* why(group(first, { id: made.id }));
          const gone = yield* why(invoke("threads.editGroup", { groupId: made.id, name: null }));
          const again = (yield* group(first, { name: "Docs" }))!;
          yield* group(second, { id: again.id });
          yield* invoke("threads.editGroup", { groupId: again.id, name: null });
          const dissolved = yield* listed({ group: again.id });
          const before = (yield* sidebar).map((row) => row.threadId);
          const stale = yield* why(create("bot-box stale", "full-access", repo(), again.id));
          expect((yield* sidebar).map((row) => row.threadId)).toEqual(before);
          const rows = (yield* sidebar).filter(
            (row) => row.threadId === first || row.threadId === second,
          );
          return {
            pinned,
            renamed,
            emptied,
            rejoin,
            gone,
            dissolved,
            stale,
            rows: rows.map((r) => r.group),
          };
        }),
      );
      expect(result).toEqual({
        pinned: ["pinned", "pinned"],
        renamed: expect.objectContaining({ name: "Relay work" }),
        emptied: { ids: [], total: 0 },
        rejoin: expect.stringContaining("Give a name to start it"),
        gone: expect.stringContaining("no longer exists"),
        dissolved: { ids: [], total: 0 },
        stale: expect.stringContaining("no longer exists"),
        rows: [null, null],
      });
    },
  );

  it(
    "lets a thread's agent group only its own thread and never move it to another group, never tag, a person only at the thread's level, and a link only its own threads",
    SLOW,
    async () => {
      const result = await kernel.run(
        Effect.gen(function* () {
          const own = yield* create("fsearch agent");
          const other = yield* create("monodrive other");
          const elsewhere = (yield* group(other, { name: "Elsewhere" }))!;
          const sleeper = yield* create("vorea sleeper");
          const sleeping = (yield* group(sleeper, { name: "Sleeping" }))!;
          yield* invoke("threads.snooze", {
            threadId: sleeper,
            until: new Date(Date.now() + 86_400_000).toISOString(),
          });
          yield* invoke("threads.send", { threadId: own, text: "Group yourself" });
          const turn = yield* invoke<{
            turn: number;
            mcp?: { url: string; authorization: string };
          }>("scripted.next-turn", { threadId: own });
          const session = yield* Effect.promise(() =>
            connect(turn.mcp?.url ?? "", turn.mcp?.authorization ?? ""),
          );
          const call = (name: string, input: object) =>
            Effect.promise(() => session.call(name, input));
          const tools = yield* Effect.promise(() => session.tools());
          const grouped = yield* call("threads_group", { group: { name: "Agent work" } });
          const moved = yield* call("threads_group", { group: { id: elsewhere.id } });
          const onOther = yield* call("threads_group", { threadId: other, group: null });
          const ungrouped = yield* call("threads_group", { group: null });
          const intoSnoozed = yield* call("threads_group", { group: { id: sleeping.id } });
          yield* invoke("scripted.complete", { turn: turn.turn });
          yield* invoke("threads.wait", { threadId: own, timeoutSeconds: 60 });

          const readOnly = yield* why(
            invokeAs(person("read-only"), "threads.tag", { threadId: own, tag: "x", tagged: true }),
          );
          const below = yield* why(
            invokeAs(person("auto-accept-edits"), "threads.group", {
              threadId: own,
              group: { name: "Below" },
            }),
          );
          const edits = yield* create("vorea edits", "auto-accept-edits");
          const atLevel = yield* invokeAs<{ tags: ReadonlyArray<string> }>(
            person("auto-accept-edits"),
            "threads.tag",
            { threadId: edits, tag: "x", tagged: true },
          );
          const mixed = (yield* group(edits, { name: "Mixed" }))!;
          const full = yield* create("vorea full");
          yield* group(full, { id: mixed.id });
          const renameBelow = yield* why(
            invokeAs(person("auto-accept-edits"), "threads.editGroup", {
              groupId: mixed.id,
              name: "Renamed",
            }),
          );
          const mixedNames = [
            (yield* read(edits)).thread.group?.name,
            (yield* read(full)).thread.group?.name,
          ];

          yield* waitForActive(["machines"]);
          yield* invoke("settings.set", {
            id: "machines.listen",
            value: { enabled: true, host: "127.0.0.1", port: 0 },
          });
          yield* invoke("settings.set", {
            id: "threads.linkFolders",
            value: [NodePath.dirname(repo())],
          });
          const { listen } = yield* invoke<{ listen: { url?: string } }>("machines.status", {});
          const link = yield* linkAs(listen.url ?? "", "bot-box", "auto-accept-edits");
          const linked = yield* link<{ threadId: string }>("threads.create", {
            folder: repo(),
            modelSelection: scripted,
            accessMode: "auto-accept-edits",
          });
          const linkOwn = yield* link<{ group: Group | null }>("threads.group", {
            threadId: linked.threadId,
            group: { name: "Linked" },
          });
          const linkOther = yield* why(link("threads.group", { threadId: other, group: null }));
          const linkEdit = yield* why(
            link("threads.editGroup", { groupId: elsewhere.id, name: "Taken" }),
          );
          const ownGroup = (yield* read(own)).thread.group ?? null;
          const personJoins = (yield* group(own, { id: sleeping.id }))?.id === sleeping.id;
          return {
            listsGroup: tools.includes("threads_group"),
            listsTag: tools.includes("threads_tag") || tools.includes("threads_editGroup"),
            grouped: grouped.isError ?? false,
            moved: moved.text,
            onOther: onOther.text,
            ungrouped: ungrouped.isError ?? false,
            intoSnoozed: intoSnoozed.text,
            ownGroup,
            personJoins,
            readOnly,
            below,
            atLevel: atLevel.tags,
            renameBelow,
            mixedNames,
            linkOwn: linkOwn.group?.name,
            linkOther,
            linkEdit,
            otherGroup: (yield* read(other)).thread.group?.name,
          };
        }),
      );
      expect(result).toEqual({
        listsGroup: true,
        listsTag: false,
        grouped: false,
        moved: expect.stringContaining("Moving it to another group is the person's call"),
        onOther: expect.stringContaining("can act only on its own thread"),
        ungrouped: false,
        intoSnoozed: expect.stringContaining("A person can put this thread there"),
        ownGroup: null,
        personJoins: true,
        readOnly: "threads.tag needs the auto-accept-edits level; this caller has read-only.",
        below: expect.stringContaining("runs at full-access"),
        atLevel: ["x"],
        renameBelow: expect.stringContaining("runs at full-access"),
        mixedNames: ["Mixed", "Mixed"],
        linkOwn: "Linked",
        linkOther: expect.stringContaining("wasn't started through bot-box's link"),
        linkEdit: expect.stringContaining("wasn't started through bot-box's link"),
        otherGroup: "Elsewhere",
      });
    },
  );
  it(
    "gives a delegated task and a run's step no group, puts a fork in its source's group, and makes one for both when the source has none",
    SLOW,
    async () => {
      const result = await kernel.run(
        Effect.gen(function* () {
          const parent = yield* create("bot-box parent");
          yield* invoke("threads.send", { threadId: parent, text: "Delegate the docs" });
          const turn = yield* invoke<{
            turn: number;
            mcp?: { url: string; authorization: string };
          }>("scripted.next-turn", { threadId: parent });
          const session = yield* Effect.promise(() =>
            connect(turn.mcp?.url ?? "", turn.mcp?.authorization ?? ""),
          );
          const delegated = yield* Effect.promise(() =>
            session.call("threads_delegate", { task: "Write the docs", title: "Docs" }),
          );
          const { childThreadId } = JSON.parse(delegated.text) as { childThreadId: string };
          const task = yield* why(group(childThreadId, { name: "Tasks" }));
          const child = yield* invoke<{ turn: number }>("scripted.next-turn", {
            threadId: childThreadId,
          });
          yield* invoke("scripted.complete", { turn: child.turn });
          yield* invoke("scripted.complete", { turn: turn.turn });
          yield* invoke("threads.wait", { threadId: parent, timeoutSeconds: 60 });

          const { threadId: step } = yield* invoke<{ threadId: string }>("scripted.call", {
            command: "threads.create",
            input: {
              folder: repo(),
              modelSelection: scripted,
              accessMode: "auto-accept-edits",
              workspace: { type: "folder" },
              owner: { extension: "scripted", reference: "run-1/review" },
            },
            who: "bot",
            level: "auto-accept-edits",
          });
          const ofStep = yield* why(group(step, { name: "Steps" }));

          const grouped = yield* create("fsearch grouped source");
          const joined = (yield* group(grouped, { name: "Forks" }))!;
          yield* runTurn(grouped);
          const forkOfGrouped = yield* invoke<{ threadId: string }>("threads.fork", {
            threadId: grouped,
          });
          const alone = yield* create("fsearch lone source");
          yield* runTurn(alone);
          const forkOfAlone = yield* invoke<{ threadId: string }>("threads.fork", {
            threadId: alone,
          });
          return {
            task,
            ofStep,
            joined: (yield* read(forkOfGrouped.threadId)).thread.group,
            source: (yield* read(grouped)).thread.group,
            alone: (yield* read(alone)).thread.group,
            aloneFork: (yield* read(forkOfAlone.threadId)).thread.group,
            joinedId: joined.id,
          };
        }),
      );
      expect(result).toMatchObject({
        task: expect.stringContaining("is a task or a step of a run"),
        ofStep: expect.stringContaining("is a task or a step of a run"),
        joined: { id: result.joinedId, name: "Forks" },
        source: { id: result.joinedId, name: "Forks" },
        alone: { name: expect.any(String) },
      });
      expect(result.aloneFork).toEqual(result.alone);
    },
  );

  it("refuses past the caps before storing anything", SLOW, async () => {
    const result = await kernel.run(
      Effect.gen(function* () {
        const threadId = yield* create("configs tags");
        for (let n = 1; n <= 8; n++) yield* tag(threadId, `tag-${n}`);
        const ninth = yield* why(tag(threadId, "tag-9"));
        const longTag = yield* why(tag(threadId, "t".repeat(65)));
        const longName = yield* why(group(threadId, { name: "n".repeat(81) }));
        const bidiName = yield* why(group(threadId, { name: "Search \u202Eevil" }));
        const blankName = yield* why(group(threadId, { name: "\u200B \u200B" }));
        const bidiTag = yield* why(tag(threadId, "\u2066x"));
        const spacedPin = yield* why(invoke("threads.pin", { threadId, orderKey: "m n" }));
        const lowReorder = yield* why(
          invoke("threads.reorder", { threadId, section: "active", orderKey: "!" }),
        );
        const tags = (yield* read(threadId)).thread.tags;
        const existing = (yield* invoke<Listed>("threads.list", { limit: 100 })).threads.flatMap(
          (thread) => (thread.group === undefined ? [] : [thread.group.id]),
        );
        let groups = new Set(existing).size;
        while (groups < 100) {
          yield* group(yield* create(`unblock ${groups}`, "full-access", plain()), {
            name: `Group ${groups}`,
          });
          groups += 1;
        }
        const extra = yield* create("unblock extra", "full-access", plain());
        const past = yield* why(group(extra, { name: "One too many" }));
        const crowd = (yield* invoke<Listed>("threads.list", { limit: 100 })).threads.find(
          (thread) => thread.group?.name === "Group 99",
        )!.group!;
        for (let n = 1; n < 50; n++) {
          yield* group(yield* create(`configs ${n}`, "full-access", plain()), { id: crowd.id });
        }
        const fiftyFirst = yield* why(group(extra, { id: crowd.id }));
        const full = yield* why(create("configs extra", "full-access", plain(), crowd.id));
        const crowdSize = (yield* listed({ group: crowd.id })).total;
        return {
          ninth,
          longTag,
          longName,
          bidiName,
          blankName,
          bidiTag,
          spacedPin,
          lowReorder,
          tags,
          past,
          fiftyFirst,
          full,
          crowdSize,
        };
      }),
    );
    expect(result).toEqual({
      ninth: expect.stringContaining("has 8 tags, the most"),
      longTag: expect.stringContaining("at most 64"),
      longName: expect.stringContaining("at most 80"),
      bidiName: expect.stringContaining("cannot hold bidirectional control characters"),
      blankName: expect.stringContaining("needs a visible character"),
      bidiTag: expect.stringContaining("cannot hold bidirectional control characters"),
      spacedPin: expect.stringContaining("letters and digits"),
      lowReorder: expect.stringContaining("letters and digits"),
      tags: Array.from({ length: 8 }, (_, n) => `tag-${n + 1}`),
      past: expect.stringContaining("There are 100 groups"),
      fiftyFirst: expect.stringContaining("holds 50 threads"),
      full: expect.stringContaining("holds 50 threads"),
      crowdSize: 50,
    });
  });
});
