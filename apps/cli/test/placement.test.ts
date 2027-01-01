import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vite-plus/test";

import { invoke, newHome, startKernel, un } from "./machines-kernel.ts";
import { pairPhone } from "./paired-phone.ts";

const SCRIPTED = NodeURL.fileURLToPath(new URL("./fixtures/scripted", import.meta.url));
const SLOW = { timeout: 180_000 };
const scripted = { instanceId: "scripted", model: "scripted-model" };

const why = <A, E extends { readonly message: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (error) => error.message);

/** A kernel with the scripted agent, listening on loopback, and a checkout of one shared repository. */
const machine = async (name: string) => {
  const home = newHome(`place-${name}`);
  NodeFS.cpSync(SCRIPTED, NodePath.join(home, "spaces", "default", "extensions", "scripted"), {
    recursive: true,
  });
  const kernel = await startKernel(name, home);
  const repo = NodePath.join(home, "repos", "demo");
  NodeFS.mkdirSync(repo, { recursive: true });
  const git = (...args: Array<string>) =>
    NodeChildProcess.execFileSync("git", args, { cwd: repo, encoding: "utf8" });
  git("init", "-q");
  git("remote", "add", "origin", "https://github.com/example/demo.git");
  NodeFS.writeFileSync(NodePath.join(repo, "README.md"), "# demo\n");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "first");
  await kernel.run(
    invoke("settings.set", { id: "threads.linkFolders", value: [NodePath.join(home, "repos")] }),
  );
  await kernel.run(
    invoke("settings.set", {
      id: "machines.listen",
      value: { enabled: true, host: "127.0.0.1", port: 0 },
    }),
  );
  return { ...kernel, name, repo };
};

type Machine = Awaited<ReturnType<typeof machine>>;

/** Links `from` to `to` at `level`, as a person at `from` would. */
const link = async (from: Machine, to: Machine, level = "full-access", name = to.name) => {
  const { link: invitation } = (await to.run(invoke("machines.pair", { level, kind: "link" }))) as {
    link: string;
  };
  await from.run(invoke("machines.link", { link: invitation, name }));
};

const threadsOn = async (on: Machine) =>
  ((await on.run(invoke("threads.list"))) as { threads: ReadonlyArray<unknown> }).threads;

const call = (name: string, command: string, input: object) =>
  Effect.map(
    invoke("machines.call", { machine: name, command, input }),
    (answer) => (answer as { output: unknown }).output,
  );

/** A thread with a run in progress, so the machine counts as one run busier. */
const busy = (folder: string) =>
  Effect.gen(function* () {
    const { threadId } = (yield* invoke("threads.create", {
      folder,
      modelSelection: scripted,
      accessMode: "full-access",
    })) as { threadId: string };
    yield* invoke("threads.send", { threadId, text: "Keep going" });
  });

interface Ran {
  readonly id: string;
  readonly lastRun: { readonly status: string } | null;
}

/** Runs an automation by hand and gives how that run ended. */
const ranBy = (automationId: string) =>
  Effect.gen(function* () {
    yield* invoke("automations.run", { automationId });
    const client = yield* KernelClient.KernelClient;
    return yield* client["stream.subscribe"]({ id: "automations.all", input: {} }).pipe(
      Stream.map(({ item }) => {
        // `automations.all` declares this item's Schema.
        const change = item as { documents?: ReadonlyArray<Ran>; document?: Ran };
        return (change.documents ?? [change.document]).find((each) => each?.id === automationId)
          ?.lastRun?.status;
      }),
      Stream.filter((ended) => ended === "succeeded" || ended === "failed"),
      Stream.runHead,
      Effect.map(Option.getOrUndefined),
    );
  });

const answer = (of: { threadId?: string } = {}) =>
  Effect.gen(function* () {
    const { turn, threadId } = (yield* invoke("scripted.next-turn", of)) as {
      turn: number;
      threadId: string;
    };
    yield* invoke("scripted.complete", { turn });
    return threadId;
  });

const CHUNK_BYTES = 160 * 1024;
const sha256 = (bytes: Buffer) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");
const beginning = (name: string, bytes: Buffer) => ({
  name,
  mimeType: "text/plain",
  size: bytes.length,
  sha256: sha256(bytes),
});

/** Attaches `bytes` on the machine it runs on, as the composer does, and gives the upload's id. */
const attach = (name: string, bytes: Buffer) =>
  Effect.gen(function* () {
    const { attachmentId, missing } = (yield* invoke(
      "threads.attachmentBegin",
      beginning(name, bytes),
    )) as { attachmentId: string; missing: ReadonlyArray<number> };
    for (const index of missing) {
      const data = bytes.subarray(index * CHUNK_BYTES, (index + 1) * CHUNK_BYTES);
      yield* invoke("threads.attachmentChunk", {
        attachmentId,
        index,
        data: data.toString("base64"),
      });
    }
    yield* invoke("threads.attachmentFinish", { attachmentId });
    return attachmentId;
  });

/** Leaves `count` more uploads waiting on `b`, where one sender may have 100. */
const waitingOnB = (count: number) =>
  Effect.forEach(
    Array.from({ length: count }, (_, index) => `waiting-${index}.txt`),
    (name) => call("b", "threads.attachmentBegin", beginning(name, Buffer.from("waiting"))),
    { concurrency: 8, discard: true },
  );

interface Options {
  readonly auto: string | null;
  readonly candidates: ReadonlyArray<{
    machine: string;
    eligible: boolean;
    reason: string;
    folder?: string;
  }>;
}

describe("placing a new thread", () => {
  it(
    "starts it where there is most room among the machines Auto may use, where it's named when it is, on the same machine again for the same request, and never on one that doesn't answer",
    SLOW,
    async () => {
      const [here, b, c] = await Promise.all([machine("here"), machine("b"), machine("c")]);
      await link(here, b);
      await link(here, c);
      const options = () =>
        here.run(
          invoke("threads.placeOptions", { folder: here.repo, modelSelection: scripted }),
        ) as Promise<Options>;

      const untouched = await options();
      expect(untouched.candidates.map(({ reason }) => reason).join(" | ")).not.toContain(
        "checkout",
      );
      expect(untouched.auto).toBe("here");
      expect(untouched.candidates.map(({ machine: name, eligible }) => [name, eligible])).toEqual([
        ["here", true],
        ["b", true],
        ["c", true],
      ]);
      expect(untouched.candidates.map(({ folder }) => folder)).toEqual([undefined, b.repo, c.repo]);

      await here.run(
        invoke("settings.set", { id: "threads.placement", value: { b: "normal", c: "normal" } }),
      );
      await here.run(busy(here.repo));
      await b.run(busy(b.repo));
      const place = (requestId: string, chosen?: string) =>
        here.run(
          invoke("threads.place", {
            folder: here.repo,
            modelSelection: scripted,
            accessMode: "auto-accept-edits",
            requestId,
            ...(chosen === undefined ? {} : { machine: chosen }),
          }),
        ) as Promise<{ threadId: string; machine: string; reason: string }>;

      const auto = await place("first");
      expect(auto.machine).toBe("c");
      expect(auto.reason).toMatch(/^chosen by Auto: 0 of \d+ busy$/);
      const onC = (await c.run(invoke("threads.list"))) as {
        threads: ReadonlyArray<{ threadId: string }>;
      };
      expect(onC.threads.map((thread) => thread.threadId)).toContain(auto.threadId);

      const named = await place("second", "b");
      expect(named).toMatchObject({ machine: "b", reason: "chosen by name" });

      await here.run(invoke("settings.set", { id: "threads.placement", value: { c: "chosen" } }));
      const again = await place("first");
      expect(again).toMatchObject({ machine: "c", threadId: auto.threadId });
      const onCAgain = (await c.run(invoke("threads.list"))) as { threads: ReadonlyArray<unknown> };
      expect(onCAgain.threads).toHaveLength(onC.threads.length);

      await here.run(
        invoke("settings.set", { id: "threads.placement", value: { b: "normal", c: "normal" } }),
      );
      expect((await un(c.home, "stop")).code).toBe(0);
      const withoutC = await options();
      expect(withoutC.candidates.find((each) => each.machine === "c")).toMatchObject({
        eligible: false,
        reason: "not answering",
      });
      expect(withoutC.auto).not.toBe("c");

      await link(b, here);
      const fromLink = await b.run(
        why(
          call("here", "threads.place", {
            folder: here.repo,
            modelSelection: scripted,
            accessMode: "auto-accept-edits",
            requestId: "through-a-link",
          }),
        ),
      );
      expect(fromLink).toContain("placement doesn't send it on to a third machine");
    },
  );

  it(
    "leaves to Auto only machines that can take the thread: not one linked below the access asked for, nor another for a group only this machine has",
    SLOW,
    async () => {
      const [here, b] = await Promise.all([machine("here"), machine("b")]);
      await link(here, b, "auto-accept-edits");
      await here.run(invoke("settings.set", { id: "threads.placement", value: { b: "prefer" } }));
      await here.run(busy(here.repo));
      const place = (input: object) =>
        here.run(
          invoke("threads.place", {
            folder: here.repo,
            modelSelection: scripted,
            ...input,
          }),
        ) as Promise<{
          threadId: string;
          machine: string;
          attachments?: ReadonlyArray<{ id: string }>;
        }>;

      expect((await place({ accessMode: "auto-accept-edits", requestId: "edits" })).machine).toBe(
        "b",
      );
      expect((await place({ accessMode: "full-access", requestId: "full" })).machine).toBe("here");

      const note = Buffer.from("from here");
      const attachments = [await here.run(attach("note.txt", note))];
      const withFile = await place({
        accessMode: "auto-accept-edits",
        requestId: "with-a-file",
        attachments,
      });
      expect(withFile).toMatchObject({ machine: "b", attachments: [{ name: "note.txt" }] });
      await here.run(
        call("b", "threads.send", {
          threadId: withFile.threadId,
          text: "Read this",
          attachments: withFile.attachments?.map(({ id }) => id),
        }),
      );
      const theirs = await b.run(attach("theirs.txt", note));
      expect(
        await here.run(why(call("b", "threads.attachmentFinish", { attachmentId: theirs }))),
      ).toContain("There is no upload");

      const { threadId } = (await here.run(
        invoke("threads.create", {
          folder: here.repo,
          modelSelection: scripted,
          accessMode: "auto-accept-edits",
        }),
      )) as { threadId: string };
      const { group } = (await here.run(
        invoke("threads.group", { threadId, group: { name: "Release" } }),
      )) as { group: { id: string } };
      expect(
        (
          await place({
            accessMode: "auto-accept-edits",
            requestId: "grouped",
            groupId: group.id,
          })
        ).machine,
      ).toBe("here");
    },
  );

  it(
    "sends a retried request only to the machine it went to, not to another linked since under its name",
    SLOW,
    async () => {
      const [here, b, other] = await Promise.all([machine("here"), machine("b"), machine("other")]);
      await link(here, b);
      const request = {
        folder: here.repo,
        modelSelection: scripted,
        accessMode: "auto-accept-edits",
        requestId: "renamed",
        machine: "b",
      };
      const first = (await here.run(invoke("threads.place", request))) as { machine: string };
      expect(first.machine).toBe("b");
      await here.run(invoke("machines.unlink", { name: "b" }));
      await link(here, other, "full-access", "b");
      const again = await here.run(why(invoke("threads.place", request)));
      expect(again).toContain("This request went to b, which is no longer linked here");
      const onOther = (await other.run(invoke("threads.list"))) as {
        threads: ReadonlyArray<unknown>;
      };
      expect(onOther.threads).toHaveLength(0);
    },
  );

  it(
    "takes attached files along to the machine it starts on, once for a retried request, and starts nothing where they can't go",
    SLOW,
    async () => {
      const [here, b] = await Promise.all([machine("here"), machine("b")]);
      await link(here, b);
      await here.run(invoke("settings.set", { id: "threads.placement", value: { b: "prefer" } }));
      const request = (requestId: string, attachments: ReadonlyArray<string>, more: object = {}) =>
        invoke("threads.place", {
          folder: here.repo,
          modelSelection: scripted,
          accessMode: "full-access",
          requestId,
          attachments,
          ...more,
        });
      const place = (requestId: string, attachments: ReadonlyArray<string>) =>
        here.run(request(requestId, attachments)) as Promise<{
          threadId: string;
          machine: string;
          attachments: ReadonlyArray<{ id: string; name: string }>;
        }>;

      const log = NodeCrypto.randomBytes(CHUNK_BYTES * 5 + 7);
      const note = Buffer.from("from here");
      const ids = await here.run(Effect.all([attach("build.log", log), attach("note.txt", note)]));
      const placed = await place("with-files", ids);
      expect(placed.machine).toBe("b");
      expect(placed.attachments.map(({ name }) => name)).toEqual(["build.log", "note.txt"]);
      expect(await place("with-files", ids)).toEqual(placed);
      expect(await threadsOn(b)).toHaveLength(1);
      expect(
        await here.run(why(invoke("threads.attachmentFinish", { attachmentId: ids[0] }))),
      ).toContain("There is no upload");

      const { threadId } = placed;
      await here.run(
        call("b", "threads.send", {
          threadId,
          text: "Read these",
          attachments: placed.attachments.map(({ id }) => id),
        }),
      );
      const turn = (await b.run(invoke("scripted.next-turn", { threadId }))) as {
        attachments: ReadonlyArray<{ name: string; sha256: string }>;
      };
      expect(turn.attachments.map((file) => [file.name, file.sha256])).toEqual([
        ["build.log", sha256(log)],
        ["note.txt", sha256(note)],
      ]);

      const kept = await here.run(attach("note.txt", note));
      expect(await here.run(why(request("with-files", [kept])))).toContain(
        "already started a thread from different input",
      );

      await here.run(waitingOnB(99));
      const pair = [kept, await here.run(attach("build.log", log))];
      const stayed = await place("no-room", pair);
      expect(stayed).toMatchObject({ machine: "here", attachments: pair.map((id) => ({ id })) });
      const nowhere = { workspace: { type: "worktree", baseBranch: "nowhere" }, machine: "b" };
      expect(await here.run(why(request("refused", [kept], nowhere)))).toContain(
        "There is no branch named nowhere",
      );
      expect(await threadsOn(b)).toHaveLength(1);
      await here.run(waitingOnB(1));
    },
  );

  it(
    "starts a bot's threads on another machine only for a bot on Auto at full access, once for a repeated request, and never for work a paired device set up",
    SLOW,
    async () => {
      const [here, b] = await Promise.all([machine("here"), machine("b")]);
      await link(here, b);
      await here.run(invoke("settings.set", { id: "threads.placement", value: { b: "prefer" } }));
      const { project } = (await here.run(invoke("projects.add", { folder: here.repo }))) as {
        project: { id: string };
      };
      const bot = async (name: string, more: object = {}) =>
        (
          (await here.run(
            invoke("bots.create", {
              name,
              modelSelection: scripted,
              accessMode: "full-access",
              ...more,
            }),
          )) as { bot: { id: string; threadsOn: string } }
        ).bot;
      const auto = await bot("Auto");
      const home = await bot("Home", { threadsOn: "home" });
      const limited = await bot("Limited", { accessMode: "auto-accept-edits" });
      expect([auto.threadsOn, home.threadsOn]).toEqual(["auto", "home"]);

      const work = (of: { id: string }, more: object = {}) => ({
        bot: of.id,
        projectId: project.id,
        workspace: "folder",
        ...more,
      });
      const started = async (of: { id: string }, more: object = {}) =>
        (await here.run(invoke("bots.startThread", work(of, more)))) as {
          threadId: string;
          machine?: string;
        };
      const request = { requestId: "tidy", text: "Tidy the README." };
      const away = await started(auto, request);
      expect(away.machine).toBe("b");
      expect(await started(auto, request)).toEqual(away);
      expect(await b.run(invoke("scripted.next-turn", { threadId: away.threadId }))).toMatchObject({
        text: expect.stringContaining("Tidy the README."),
      });
      const { items } = (await b.run(invoke("threads.read", { threadId: away.threadId }))) as {
        items: ReadonlyArray<{ text: string | null }>;
      };
      expect(items.filter(({ text }) => text === request.text)).toHaveLength(1);
      expect(await started(home)).not.toHaveProperty("machine");
      expect(await started(limited)).not.toHaveProperty("machine");
      expect(await threadsOn(b)).toHaveLength(1);

      const automation = {
        name: "Tidy",
        triggers: [{ kind: "manual" }],
        projectId: project.id,
        accessMode: "full-access",
        action: { kind: "command", command: "bots.startThread", input: work(auto) },
      };
      const [fromPhone, fromPerson] = await here.run(
        Effect.gen(function* () {
          const phone = yield* pairPhone(here.home);
          expect(yield* phone("bots.startThread", work(auto))).not.toHaveProperty("machine");
          const created = [
            yield* phone("automations.create", automation),
            yield* invoke("automations.create", automation),
          ] as ReadonlyArray<{ automation: { id: string } }>;
          return created.map((each) => each.automation.id);
        }),
      );
      expect(await here.run(ranBy(fromPhone ?? ""))).toBe("succeeded");
      expect(await threadsOn(b)).toHaveLength(1);
      expect(await here.run(ranBy(fromPerson ?? ""))).toBe("succeeded");
      expect(await threadsOn(b)).toHaveLength(2);
    },
  );

  it(
    "holds the threads an automation or a bot has on another machine to what their agent's terms allow there",
    SLOW,
    async () => {
      const [here, b] = await Promise.all([machine("here"), machine("b")]);
      await link(here, b);
      await here.run(invoke("settings.set", { id: "threads.placement", value: { b: "prefer" } }));
      const startsFrom = (thread: string) =>
        why(
          invoke(
            "threads.create",
            { folder: b.repo, modelSelection: scripted, accessMode: "full-access" },
            { who: "agent", thread, level: "full-access" },
          ),
        );
      const { project } = (await here.run(invoke("projects.add", { folder: here.repo }))) as {
        project: { id: string };
      };
      const { automation } = (await here.run(
        invoke("automations.create", {
          name: "Sweep",
          triggers: [{ kind: "manual" }],
          prompt: "Sweep the floor.",
          modelSelection: scripted,
          accessMode: "full-access",
          projectId: project.id,
          threadMode: "continue",
        }),
      )) as { automation: { id: string } };
      const first = here.run(ranBy(automation.id));
      const threadId = await b.run(answer());
      expect(await first).toBe("succeeded");

      const { bot } = (await here.run(
        invoke("bots.create", {
          name: "Auto",
          modelSelection: scripted,
          accessMode: "full-access",
        }),
      )) as { bot: { id: string } };
      const ofBot = (await here.run(
        invoke("bots.startThread", {
          bot: bot.id,
          projectId: project.id,
          workspace: "folder",
          requestId: "tidy",
          text: "Tidy the README.",
        }),
      )) as { threadId: string; machine?: string };
      expect(ofBot.machine).toBe("b");
      await b.run(answer({ threadId: ofBot.threadId }));

      const notice = "Interactive use only.";
      await b.run(invoke("scripted.offer-again", { unattended: { allowed: false, notice } }));
      expect(await b.run(startsFrom(threadId))).toContain(notice);
      expect(await b.run(startsFrom(ofBot.threadId))).toContain(notice);
      const ran = b.run(Effect.as(answer({ threadId }), "ran")).catch(() => "never ran");
      expect(await Promise.race([ran, here.run(ranBy(automation.id))])).toBe("failed");
    },
  );
});
