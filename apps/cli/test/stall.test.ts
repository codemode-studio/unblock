import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import type { ExtensionStatus } from "@unblock/contracts/extension";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { socketPaths } from "../src/paths.ts";
import "./fake-claude.ts";
import "./fake-codex.ts";
import "./fake-tailscale.ts";
import { withShortFolder } from "./short-folder.ts";

const REPO = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));
const MAIN = NodePath.join(REPO, "apps/cli/src/main.ts");

interface ExitOutcome {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

const cleanEnv = (home: string, extra: Record<string, string | undefined> = {}) => ({
  ...process.env,
  UNBLOCK_HOME: home,
  UNBLOCK_SPACE: undefined,
  UNBLOCK_THREAD_CREDENTIAL: undefined,
  UNBLOCK_THREAD_SOCKET: undefined,
  UNBLOCK_THREAD_HOME: undefined,
  UNBLOCK_TEST_KERNEL: "1",
  UNBLOCK_MACHINE: "",
  UNBLOCK_LOG_LEVEL: "",
  ...extra,
});

const children: Array<{
  readonly child: NodeChildProcess.ChildProcess;
  readonly exited: Promise<ExitOutcome>;
}> = [];
const extraPids: Array<number> = [];

const cleanupChildren = async () => {
  for (const pid of extraPids.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  await Promise.all(
    children.splice(0).map(({ child, exited }) => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      return exited;
    }),
  );
};

const spawnKernel = async (home: string, stallLimitSeconds: string) => {
  const log = NodePath.join(home, "logs", "kernel.log");
  NodeFS.mkdirSync(NodePath.dirname(log), { recursive: true });
  const fd = NodeFS.openSync(log, "a", 0o600);
  const child = NodeChildProcess.spawn(process.execPath, [MAIN, "serve"], {
    env: cleanEnv(home, {
      UNBLOCK_LOG_FILE: log,
      UNBLOCK_STALL_LIMIT: stallLimitSeconds,
    }),
    stdio: ["ignore", fd, fd, "ipc"],
  });
  NodeFS.closeSync(fd);
  const exited = new Promise<ExitOutcome>((resolve) =>
    child.once("exit", (code, signal) => resolve({ code, signal })),
  );
  children.push({ child, exited });
  const ready = await Promise.race([
    new Promise<boolean>((resolve) => child.once("message", () => resolve(true))),
    exited.then(() => false),
  ]);
  if (!ready) {
    const tail = NodeFS.existsSync(log) ? NodeFS.readFileSync(log, "utf8").slice(-800) : "";
    throw new Error(`Kernel exited before becoming ready.\n${tail}`);
  }
  return { child, pid: child.pid ?? 0, exited, log };
};

const writeSpaceExtension = (home: string, id: string, version: string, source: string) => {
  const root = NodePath.join(home, "spaces", "default", "extensions", id);
  NodeFS.mkdirSync(NodePath.join(root, "src"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(root, "src", "index.ts"), source);
  NodeFS.writeFileSync(
    NodePath.join(root, "extension.json"),
    `${JSON.stringify({ name: id, version })}\n`,
  );
};

const runClient = <A, E>(
  home: string,
  effect: Effect.Effect<A, E, KernelClient.KernelClient | Scope.Scope>,
) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(
        KernelClient.layerLocalSocket.pipe(
          Layer.provide(NodeSocket.layerNet({ path: socketPaths(home).socket })),
        ),
      ),
      Effect.scoped,
    ),
  );

const waitExtension = (home: string, id: string, predicate: (status: ExtensionStatus) => boolean) =>
  runClient(
    home,
    Effect.gen(function* () {
      const client = yield* KernelClient.KernelClient;
      const found = yield* client["extension.watch"]().pipe(
        Stream.flatMap((event) =>
          Stream.fromIterable(
            event._tag === "Snapshot"
              ? event.extensions
              : event._tag === "Updated"
                ? [event.status]
                : [],
          ),
        ),
        Stream.filter((status) => status.id === id && predicate(status)),
        Stream.runHead,
      );
      if (found._tag === "None") throw new Error(`Stream ended before ${id} matched.`);
      return found.value;
    }),
  );

const invoke = (home: string, id: string, input: unknown = {}) =>
  runClient(
    home,
    Effect.flatMap(KernelClient.KernelClient, (client) => client["command.invoke"]({ id, input })),
  );

const stopKernel = async (home: string, exited: Promise<ExitOutcome>) => {
  await runClient(
    home,
    Effect.flatMap(KernelClient.KernelClient, (client) => client["kernel.stop"]({})).pipe(
      Effect.catchCause(() => Effect.void),
    ),
  );
  const outcome = await exited;
  expect(outcome.code).toBe(0);
};

const GOOD_EXTENSION = `import { Command, Extension } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const Ping = Command.make("good.ping", {
  title: "Ping",
  input: Schema.Struct({}),
  output: Schema.String,
  access: "read",
  expose: ["cli"],
});

export default Extension.make({
  activate: Command.handle(Ping, () => Effect.succeed("ok")),
});
`;

const badOkExtension = (reply: string) => `import { Command, Extension } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const Ping = Command.make("bad.ping", {
  title: "Ping",
  input: Schema.Struct({}),
  output: Schema.String,
  access: "read",
  expose: ["cli"],
});

export default Extension.make({
  activate: Command.handle(Ping, () => Effect.succeed(${JSON.stringify(reply)})),
});
`;

describe("stall watchdog", () => {
  afterEach(cleanupChildren);

  it("kills a kernel spinning in activate on hot reload, disables the blamed space extension on next start, and clears the reason on re-enable", async () => {
    await withShortFolder(async (home) => {
      writeSpaceExtension(home, "good", "0.1.0", GOOD_EXTENSION);
      writeSpaceExtension(home, "bad", "0.1.0", badOkExtension("v1"));

      const first = await spawnKernel(home, "2.4");
      expect(await invoke(home, "bad.ping")).toBe("v1");

      writeSpaceExtension(
        home,
        "bad",
        "0.1.1",
        `import { Extension } from "@unblock/sdk";
import * as Effect from "effect/Effect";

export default Extension.make({
  activate: Effect.sync(() => {
    while (true) {}
  }),
});
`,
      );

      const killed = await first.exited;
      expect(killed.signal).toBe("SIGKILL");

      const second = await spawnKernel(home, "2.4");
      const badDisabled = await waitExtension(home, "bad", (s) => s.state === "disabled");
      expect(badDisabled.enabled).toBe(false);
      expect(badDisabled.error).toMatch(
        /^Turned off because it blocked the kernel for 2\.4 seconds while activating\. Fix it, then turn it on again\.$/,
      );
      expect(await invoke(home, "good.ping")).toBe("ok");

      writeSpaceExtension(home, "bad", "0.1.2", badOkExtension("v2"));
      await invoke(home, "extensions.setEnabled", { id: "bad", enabled: true });
      const badActive = await waitExtension(
        home,
        "bad",
        (s) => s.state === "active" && s.version === "0.1.2",
      );
      expect(badActive.enabled).toBe(true);
      expect(badActive.error).toBeUndefined();
      expect(await invoke(home, "bad.ping")).toBe("v2");

      await stopKernel(home, second.exited);

      const third = await spawnKernel(home, "2.4");
      const badAfterRestart = await waitExtension(home, "bad", (s) => s.state === "active");
      expect(badAfterRestart.enabled).toBe(true);
      expect(badAfterRestart.error).toBeUndefined();
      expect(await invoke(home, "bad.ping")).toBe("v2");
      await stopKernel(home, third.exited);
    });
  }, 30_000);

  it("attributes a spin inside a command handler via the inspector and disables the extension on next start", async () => {
    await withShortFolder(async (home) => {
      writeSpaceExtension(home, "good", "0.1.0", GOOD_EXTENSION);
      writeSpaceExtension(
        home,
        "bad",
        "0.1.0",
        `import { Command, Extension } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const Hang = Command.make("bad.hang", {
  title: "Hang",
  input: Schema.Struct({}),
  output: Schema.String,
  access: "read",
  expose: ["cli"],
});

export default Extension.make({
  activate: Command.handle(Hang, () =>
    Effect.sync(() => {
      while (true) {}
    }),
  ),
});
`,
      );

      const first = await spawnKernel(home, "2.4");
      const hanging = invoke(home, "bad.hang").catch(() => "lost");
      const killed = await first.exited;
      expect(killed.signal).toBe("SIGKILL");
      expect(await hanging).toBe("lost");

      const second = await spawnKernel(home, "2.4");
      const badDisabled = await waitExtension(home, "bad", (s) => s.state === "disabled");
      expect(badDisabled.enabled).toBe(false);
      expect(badDisabled.error).toBe(
        "Turned off because it blocked the kernel for 2.4 seconds. Fix it, then turn it on again.",
      );
      expect(await invoke(home, "good.ping")).toBe("ok");

      writeSpaceExtension(home, "bad", "0.1.1", badOkExtension("fixed"));
      await invoke(home, "extensions.setEnabled", { id: "bad", enabled: true });
      const badActive = await waitExtension(home, "bad", (s) => s.state === "active");
      expect(badActive.error).toBeUndefined();
      expect(await invoke(home, "bad.ping")).toBe("fixed");
      await stopKernel(home, second.exited);
    });
  }, 30_000);

  it("blames the extension on the blocked stack, not one whose activation is still pending", async () => {
    await withShortFolder(async (home) => {
      writeSpaceExtension(
        home,
        "bad",
        "0.1.0",
        `import { Command, Extension } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const Hang = Command.make("bad.hang", {
  title: "Hang",
  input: Schema.Struct({}),
  output: Schema.String,
  access: "read",
  expose: ["cli"],
});

const slowActivating = Promise.withResolvers();
Reflect.set(globalThis, "slowActivating", slowActivating.resolve);

export default Extension.make({
  activate: Command.handle(Hang, () =>
    Effect.promise(() => slowActivating.promise).pipe(
      Effect.andThen(
        Effect.sync(() => {
          while (true) {}
        }),
      ),
    ),
  ),
});
`,
      );

      const first = await spawnKernel(home, "2.4");
      const hanging = invoke(home, "bad.hang").catch(() => "lost");
      writeSpaceExtension(
        home,
        "slow",
        "0.1.0",
        `import { Extension } from "@unblock/sdk";
import * as Effect from "effect/Effect";

export default Extension.make({
  activate: Effect.suspend(() => {
    const activating = Reflect.get(globalThis, "slowActivating");
    if (activating === undefined) return Effect.void;
    activating();
    return Effect.never;
  }),
});
`,
      );
      expect((await first.exited).signal).toBe("SIGKILL");
      expect(await hanging).toBe("lost");

      const second = await spawnKernel(home, "2.4");
      const bad = await waitExtension(home, "bad", (s) => s.state !== "failed");
      const slow = await waitExtension(home, "slow", (s) => s.state !== "failed");
      expect({ bad: bad.error, slow: slow.state }).toEqual({
        bad: "Turned off because it blocked the kernel for 2.4 seconds. Fix it, then turn it on again.",
        slow: "active",
      });
      await stopKernel(home, second.exited);
    });
  }, 30_000);

  it("does not kill a kernel when a command blocks well under the stall limit", async () => {
    await withShortFolder(async (home) => {
      writeSpaceExtension(
        home,
        "brief",
        "0.1.0",
        `import { Command, Extension } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const Work = Command.make("brief.work", {
  title: "Brief sync work",
  input: Schema.Struct({}),
  output: Schema.String,
  access: "read",
  expose: ["cli"],
});

export default Extension.make({
  activate: Command.handle(Work, () =>
    Effect.sync(() => {
      const wait = new Int32Array(new SharedArrayBuffer(4));
      Atomics.wait(wait, 0, 0, 150);
      return "done";
    }),
  ),
});
`,
      );

      const kernel = await spawnKernel(home, "4");
      const before = await runClient(
        home,
        Effect.flatMap(KernelClient.KernelClient, (client) => client["kernel.status"]()),
      );
      expect(before.pid).toBe(kernel.pid);

      expect(await invoke(home, "brief.work")).toBe("done");

      const after = await runClient(
        home,
        Effect.flatMap(KernelClient.KernelClient, (client) => client["kernel.status"]()),
      );
      expect(after.pid).toBe(kernel.pid);
      await stopKernel(home, kernel.exited);
    });
  }, 30_000);

  it("restarts without disabling any extension when nobody can be blamed", async () => {
    await withShortFolder(async (home) => {
      const pidFile = NodePath.join(home, "sleep.pid");
      writeSpaceExtension(home, "good", "0.1.0", GOOD_EXTENSION);
      writeSpaceExtension(
        home,
        "mystery",
        "0.1.0",
        `import { execSync } from "node:child_process";
import { Command, Extension } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const Trigger = Command.make("mystery.trigger", {
  title: "Trigger",
  input: Schema.Struct({}),
  output: Schema.String,
  access: "read",
  expose: ["cli"],
});

export default Extension.make({
  activate: Command.handle(Trigger, () =>
    Effect.sync(() => {
      setTimeout(() => {
        execSync("echo $$ > " + ${JSON.stringify(pidFile)} + "; exec sleep 60", {
          stdio: "ignore",
        });
      }, 0);
      return "scheduled";
    }),
  ),
});
`,
      );

      const first = await spawnKernel(home, "1.8");
      expect(await invoke(home, "mystery.trigger")).toBe("scheduled");

      const killed = await first.exited;
      expect(killed.signal).toBe("SIGKILL");
      if (NodeFS.existsSync(pidFile)) {
        const childPid = Number(NodeFS.readFileSync(pidFile, "utf8").trim());
        if (childPid > 0) extraPids.push(childPid);
      }

      const second = await spawnKernel(home, "1.8");
      const mysteryStatus = await waitExtension(home, "mystery", (s) => s.state === "active");
      expect(mysteryStatus.enabled).toBe(true);
      expect(mysteryStatus.error).toBeUndefined();
      expect(await invoke(home, "good.ping")).toBe("ok");
      const logText = NodeFS.readFileSync(second.log, "utf8");
      expect(logText).toContain("stopped after blocking for 1.8 seconds (an unknown source)");
      await stopKernel(home, second.exited);
    });
  }, 30_000);
});
