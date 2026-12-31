import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import type { Caller } from "@unblock/contracts/caller";
import type { ExtensionStatus } from "@unblock/contracts/extension";
import { SettingsEvent, SettingState } from "@unblock/contracts/setting";
import type { StreamItem } from "@unblock/contracts/stream";
import { ThemeToken } from "@unblock/contracts/theme";
import { KernelRpcs, serialization } from "@unblock/contracts/rpc";
import { CREDENTIAL_HEADER } from "@unblock/contracts/kernel";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as NodeSocketServer from "@effect/platform-node/NodeSocketServer";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as RpcServer from "effect/rpc/RpcServer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { socketPaths } from "../src/paths.ts";
import "./fake-claude.ts";
import "./fake-codex.ts";
import "./fake-tailscale.ts";
import { connect, post } from "./http-mcp.ts";

const themeIds = [
  "themes.unblock",
  "themes.graphite",
  "themes.forest",
  "themes.dawn",
  "themes.midnight",
  "themes.opencode",
  "themes.catppuccin",
  "themes.catppuccin-frappe",
  "themes.catppuccin-macchiato",
];
const REPO = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));
const MAIN = NodePath.join(REPO, "apps/cli/src/main.ts");

let home: string;
let kernel: NodeChildProcess.ChildProcess;
const socket = () => socketPaths(home).socket;
const extensions = () => NodePath.join(home, "spaces", "default", "extensions");
const userHome = () => NodePath.join(home, "user");

const EXTERNAL_DIFF = "printed by GIT_EXTERNAL_DIFF";

/**
 * A git setup that names someone else, signs with a program that fails, runs
 * a hook that fails and shows every diff through a program of its own.
 */
const writeUserGitConfig = () => {
  const hooks = NodePath.join(userHome(), "hooks");
  NodeFS.mkdirSync(hooks, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(hooks, "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const config = `[user]\n\tname = Someone Else\n\temail = someone@example.com\n[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = false\n[core]\n\thooksPath = ${hooks}\n`;
  NodeFS.writeFileSync(NodePath.join(userHome(), ".gitconfig"), config);
  NodeFS.mkdirSync(NodePath.join(userHome(), ".config", "git"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(userHome(), ".config", "git", "config"), config);
  NodeFS.writeFileSync(
    NodePath.join(userHome(), "external-diff"),
    `#!/bin/sh\necho "${EXTERNAL_DIFF}"\n`,
    { mode: 0o755 },
  );
};

const startKernel = async () => {
  kernel = NodeChildProcess.spawn(process.execPath, [MAIN, "serve"], {
    env: {
      ...process.env,
      UNBLOCK_HOME: home,
      HOME: userHome(),
      XDG_CONFIG_HOME: NodePath.join(userHome(), ".config"),
      GIT_CONFIG_GLOBAL: NodePath.join(userHome(), ".gitconfig"),
      GIT_EXTERNAL_DIFF: NodePath.join(userHome(), "external-diff"),
    },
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

/** The kernel sees every file event of `change` only after all of it is done. */
const whileKernelPaused = (change: () => void) => {
  kernel.kill("SIGSTOP");
  try {
    change();
  } finally {
    kernel.kill("SIGCONT");
  }
};

const stopKernel = async () => {
  const exited = new Promise((resolve) => kernel.once("exit", resolve));
  kernel.kill();
  await exited;
};

beforeAll(async () => {
  const scratch = NodePath.join(REPO, ".scratch", "tmp");
  NodeFS.mkdirSync(scratch, { recursive: true });
  home = NodeFS.mkdtempSync(NodePath.join(scratch, "cli-"));
  writeUserGitConfig();
  await startKernel();
});

afterAll(async () => {
  await stopKernel();
  NodeFS.rmSync(home, { recursive: true, force: true });
});

const run = <A, E>(effect: Effect.Effect<A, E, KernelClient.KernelClient | Scope.Scope>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(
        KernelClient.layerLocalSocket.pipe(Layer.provide(NodeSocket.layerNet({ path: socket() }))),
      ),
      Effect.scoped,
    ),
  );

type Extensions = ReadonlyMap<string, ExtensionStatus>;
const none = (): Extensions => new Map();

const until = (predicate: (extensions: Extensions) => boolean) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    yield* client["extension.watch"]().pipe(
      Stream.scan(none, (current, event) => {
        if (event._tag === "Snapshot") {
          return new Map(event.extensions.map((status) => [status.id, status]));
        }
        const next = new Map(current);
        if (event._tag === "Removed") next.delete(event.id);
        else next.set(event.status.id, event.status);
        return next;
      }),
      // `scan` emits its empty seed before the snapshot arrives.
      Stream.drop(1),
      Stream.filter(predicate),
      Stream.runHead,
    );
  });

const greet = Effect.gen(function* () {
  const client = yield* KernelClient.KernelClient;
  return yield* client["command.invoke"]({ id: "hello.greet", input: { name: "Ana" } });
});

/**
 * The manifest is written last, so a kernel that reports `version` has read
 * every other file of that version too.
 */
const keysOf = <A extends { readonly id: string }>(all: ReadonlyArray<A>, id: string) =>
  Object.keys(all.find((each) => each.id === id) ?? {}).toSorted();

const schemasOf = (all: ReadonlyArray<object>) => ({
  input: all.filter((each) => "input" in each).length,
  item: all.filter((each) => "item" in each).length,
});

const writeHello = (version: string, greeting: string) => {
  const root = NodePath.join(extensions(), "hello");
  NodeFS.mkdirSync(NodePath.join(root, "src"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(root, "src", "greeting.ts"),
    `export const greeting: string = ${JSON.stringify(greeting)};\n`,
  );
  NodeFS.writeFileSync(
    NodePath.join(root, "src", "index.ts"),
    `import { Command, Extension } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { greeting } from "./greeting.ts";

const Greet = Command.make("hello.greet", {
  title: "Say hello",
  input: Schema.Struct({ name: Schema.String }),
  output: Schema.Struct({ message: Schema.String }),
  access: "read",
  expose: ["cli"],
});

export default Extension.make({
  activate: Command.handle(Greet, ({ name }) =>
    Effect.succeed({ message: \`\${greeting}, \${name}\` }),
  ),
});
`,
  );
  NodeFS.writeFileSync(
    NodePath.join(root, "extension.json"),
    JSON.stringify({ name: "Hello", version }),
  );
};

/** Writes an extension whose entry is `source`, manifest last. */
const writeExtension = (id: string, source: string) => {
  const root = NodePath.join(extensions(), id);
  NodeFS.mkdirSync(NodePath.join(root, "src"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(root, "src", "index.ts"), source);
  NodeFS.writeFileSync(
    NodePath.join(root, "extension.json"),
    JSON.stringify({ name: id, version: "0.1.0" }),
  );
};

const ACCESSES = ["read", "write", "destructive", "admin"] as const;
const LEVELS = [
  "read-only",
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
] as const;

/**
 * `access.<access>` for each access, exposed to agents, answering its own
 * access; `access.hidden`, not exposed to agents; and `access.caller`, a
 * stream that needs write access and sends its caller.
 */
const accessExtension = `import { Caller } from "@unblock/contracts/caller";
import { Command, Extension, Stream } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as EffectStream from "effect/Stream";

export default Extension.make({
  activate: Effect.gen(function* () {
    yield* Effect.forEach(
      ${JSON.stringify(ACCESSES)},
      (access) =>
        Command.handle(
          Command.make(\`access.\${access}\`, {
            title: access,
            input: Schema.Struct({}),
            output: Schema.String,
            access,
            expose: ["cli", "agent"],
            listedToAgents: access === "read",
          }),
          () => Effect.succeed(access),
        ),
      { discard: true },
    );
    yield* Command.handle(
      Command.make("access.hidden", {
        title: "Hidden from agents",
        input: Schema.Struct({}),
        output: Schema.String,
        access: "read",
        expose: ["cli"],
      }),
      () => Effect.succeed("hidden"),
    );
    yield* Stream.handle(
      Stream.make("access.caller", {
        title: "The caller",
        input: Schema.Struct({}),
        item: Caller,
        access: "write",
      }),
      (_, { caller }) => EffectStream.succeed({ sequence: 1, item: caller }),
    );
  }),
});
`;

const accessCommands = Effect.gen(function* () {
  if (!NodeFS.existsSync(NodePath.join(extensions(), "access"))) {
    writeExtension("access", accessExtension);
  }
  yield* until((all) => all.get("access")?.state === "active");
});

interface McpMessage {
  readonly id?: number;
  readonly method?: string;
  readonly error?: { readonly message: string };
  readonly result?: {
    readonly serverInfo?: { readonly name: string };
    readonly capabilities?: { readonly tools?: { readonly listChanged?: boolean } };
    readonly tools?: ReadonlyArray<{ readonly name: string }>;
    readonly content?: ReadonlyArray<{ readonly type: string; readonly text: string }>;
    readonly isError?: boolean;
  };
}

/** Starts `un mcp` and speaks newline-delimited JSON-RPC to it. */
const startMcp = (level = "read-only", tools = "all") => {
  const child = NodeChildProcess.spawn(
    process.execPath,
    [MAIN, "mcp", "--level", level, "--tools", tools],
    {
      env: { ...process.env, UNBLOCK_HOME: home },
      stdio: ["pipe", "pipe", "inherit"],
    },
  );
  const replies = new Map<number, (message: McpMessage) => void>();
  const notifications: Array<string> = [];
  const waiters: Array<{ readonly method: string; readonly resolve: () => void }> = [];
  NodeReadline.createInterface({ input: child.stdout! }).on("line", (line) => {
    const message = JSON.parse(line) as McpMessage;
    if (message.id !== undefined) replies.get(message.id)?.(message);
    else if (message.method !== undefined) {
      const index = waiters.findIndex((waiter) => waiter.method === message.method);
      if (index >= 0) waiters.splice(index, 1)[0]!.resolve();
      else notifications.push(message.method);
    }
  });
  const send = (message: object) => child.stdin!.write(`${JSON.stringify(message)}\n`);
  let nextId = 0;

  return {
    child,
    request: (method: string, params: object = {}) =>
      new Promise<McpMessage>((resolve) => {
        nextId += 1;
        replies.set(nextId, resolve);
        send({ jsonrpc: "2.0", id: nextId, method, params });
      }),
    notify: (method: string) => send({ jsonrpc: "2.0", method }),
    nextNotification: (method: string) => {
      const index = notifications.indexOf(method);
      if (index >= 0) {
        notifications.splice(index, 1);
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        waiters.push({ method, resolve });
      });
    },
  };
};

describe("un serve", () => {
  it("runs an extension dropped into the space, lists it without schemas unless asked, reloads its edits and forgets it when deleted", async () => {
    const result = await run(
      Effect.gen(function* () {
        writeHello("0.1.0", "Hello");
        yield* until((all) => all.get("hello")?.version === "0.1.0");
        const first = yield* greet;
        const client = yield* KernelClient.KernelClient;
        const listed = {
          commands: {
            plain: yield* client["command.list"](),
            input: yield* client["command.list"]({ schemas: "input" }),
            all: yield* client["command.list"]({ schemas: "all" }),
          },
          streams: {
            plain: yield* client["stream.list"](),
            input: yield* client["stream.list"]({ schemas: "input" }),
            all: yield* client["stream.list"]({ schemas: "all" }),
          },
        };
        const commandEntries = {
          plain: keysOf(listed.commands.plain, "hello.greet"),
          input: listed.commands.input.find(({ id }) => id === "hello.greet")?.input,
          inputKeys: keysOf(listed.commands.input, "hello.greet"),
          allKeys: keysOf(listed.commands.all, "hello.greet"),
          withoutSchemas: listed.commands.plain.filter(
            (each) => "input" in each || "output" in each,
          ).length,
        };
        const streamEntries = {
          count: listed.streams.plain.length,
          plain: schemasOf(listed.streams.plain),
          input: schemasOf(listed.streams.input),
          all: schemasOf(listed.streams.all),
        };

        writeHello("0.2.0", "Olá");
        yield* until((all) => all.get("hello")?.version === "0.2.0");
        const edited = yield* greet;

        NodeFS.rmSync(NodePath.join(extensions(), "hello"), { recursive: true });
        yield* until((all) => !all.has("hello"));
        const deleted = yield* Effect.flip(greet);

        return { first, commandEntries, streamEntries, edited, deleted: deleted._tag };
      }),
    );

    const listedKeys = ["access", "expose", "extensionId", "id", "title"];
    expect(result).toEqual({
      first: { message: "Hello, Ana" },
      commandEntries: {
        plain: listedKeys,
        input: expect.objectContaining({ properties: { name: { type: "string" } } }),
        inputKeys: [...listedKeys, "input"].toSorted(),
        allKeys: [...listedKeys, "input", "output"].toSorted(),
        withoutSchemas: 0,
      },
      streamEntries: {
        count: result.streamEntries.count,
        plain: { input: 0, item: 0 },
        input: { input: result.streamEntries.count, item: 0 },
        all: { input: result.streamEntries.count, item: result.streamEntries.count },
      },
      edited: { message: "Olá, Ana" },
      deleted: "CommandNotFound",
    });
  });

  it("keeps running and reloading when a watched folder is swapped for a file and back", async () => {
    const result = await run(
      Effect.gen(function* () {
        writeHello("0.1.0", "Hello");
        yield* until((all) => all.get("hello")?.version === "0.1.0");

        const src = NodePath.join(extensions(), "hello", "src");
        whileKernelPaused(() => {
          NodeFS.rmSync(src, { recursive: true });
          NodeFS.writeFileSync(src, "not a folder");
        });
        yield* until((all) => all.get("hello")?.error !== undefined);

        NodeFS.rmSync(src);
        writeHello("0.2.0", "Olá");
        yield* until((all) => all.get("hello")?.version === "0.2.0");
        const reloaded = yield* greet;

        NodeFS.rmSync(NodePath.join(extensions(), "hello"), { recursive: true });
        yield* until((all) => !all.has("hello"));
        return reloaded;
      }),
    );

    expect(result).toEqual({ message: "Olá, Ana" });
  });

  it("runs a command only for a caller whose level covers its access, and a refusal names the level", async () => {
    const result = await run(
      Effect.gen(function* () {
        yield* accessCommands;
        const client = yield* KernelClient.KernelClient;

        const allowed: Record<string, Array<string>> = {};
        const refusals: Array<string> = [];
        for (const level of LEVELS) {
          allowed[level] = [];
          for (const access of ACCESSES) {
            const exit = yield* Effect.result(
              client["command.invoke"]({ id: `access.${access}`, input: {}, caller: { level } }),
            );
            if (exit._tag === "Success") allowed[level].push(access);
            else refusals.push(exit.failure.message);
          }
        }
        const asUser = yield* client["command.invoke"]({ id: "access.admin", input: {} });
        const themes = (yield* client["command.list"]()).find((c) => c.id === "themes.list");
        const subscribe = (caller: Caller) =>
          Stream.runCollect(client["stream.subscribe"]({ id: "access.caller", input: {}, caller }));
        const agent = { who: "agent", level: "full-access" } as const;
        return {
          allowed,
          refusals,
          asUser,
          themes: { access: themes?.access, expose: themes?.expose },
          streamRefused: (yield* Effect.flip(subscribe({ level: "read-only" }))).message,
          streamed: yield* subscribe({ who: "bot", level: "auto-accept-edits", thread: "t1" }),
          hiddenFromAgent: (yield* Effect.flip(
            client["command.invoke"]({ id: "access.hidden", input: {}, caller: agent }),
          )).message,
          hiddenForUser: yield* client["command.invoke"]({ id: "access.hidden", input: {} }),
        };
      }),
    );

    expect(result).toEqual({
      allowed: {
        "read-only": ["read"],
        "approval-required": ["read"],
        "auto-accept-edits": ["read", "write"],
        auto: ["read", "write", "destructive"],
        "full-access": ["read", "write", "destructive", "admin"],
      },
      refusals: [
        "access.write needs the auto-accept-edits level; this caller has read-only.",
        "access.destructive needs the auto level; this caller has read-only.",
        "access.admin needs the full-access level; this caller has read-only.",
        "access.write needs the auto-accept-edits level; this caller has approval-required. Approvals are not available yet.",
        "access.destructive needs the auto level; this caller has approval-required. Approvals are not available yet.",
        "access.admin needs the full-access level; this caller has approval-required. Approvals are not available yet.",
        "access.destructive needs the auto level; this caller has auto-accept-edits.",
        "access.admin needs the full-access level; this caller has auto-accept-edits.",
        "access.admin needs the full-access level; this caller has auto.",
      ],
      asUser: "admin",
      themes: { access: "read", expose: ["palette", "cli", "agent"] },
      streamRefused: "access.caller needs the auto-accept-edits level; this caller has read-only.",
      streamed: [{ sequence: 1, item: { who: "bot", level: "auto-accept-edits", thread: "t1" } }],
      hiddenFromAgent: "access.hidden is not available to agents.",
      hiddenForUser: "hidden",
    });
  });

  it("answers plain JSON-RPC 2.0, one message per line, to a client without Effect", async () => {
    const reply = await new Promise<string>((resolve, reject) => {
      const connection = NodeNet.connect(socket());
      connection.once("error", reject);
      NodeReadline.createInterface({ input: connection }).once("line", (line) => {
        connection.destroy();
        resolve(line);
      });
      connection.write(
        `{"jsonrpc":"2.0","id":7,"method":"command.invoke","params":{"id":"themes.list","input":{}}}\n`,
      );
    });

    const message = JSON.parse(reply) as {
      jsonrpc: string;
      id: number;
      result: Array<{
        id: string;
        light?: { colors: Record<string, string> };
        dark?: { colors: Record<string, string> };
      }>;
    };
    for (const theme of message.result) {
      expect(theme.light?.colors["bg-base"], theme.id).toBeDefined();
      expect(theme.dark?.colors["bg-base"], theme.id).toBeDefined();
      expect(theme.light?.colors["bg-base"], theme.id).not.toBe(theme.dark?.colors["bg-base"]);
    }
    expect({
      jsonrpc: message.jsonrpc,
      id: message.id,
      themes: message.result.map((t) => t.id),
    }).toEqual({
      jsonrpc: "2.0",
      id: 7,
      themes: themeIds,
    });
  });
});

const SECRET = "s3cret-value";

/** Notes in folders, a count of writes, and an account whose token is a secret. */
const writeNotes = (version: string, capabilities: ReadonlyArray<string>, id = "notes") => {
  const root = NodePath.join(extensions(), id);
  NodeFS.mkdirSync(NodePath.join(root, "src"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(root, "src", "index.ts"),
    `import { Collection, Command, Extension, Secrets, Setting, Store, Stream } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const Note = Schema.Struct({ id: Schema.String, folder: Schema.String, text: Schema.String });
const Notes = Collection.make("notes", { schema: Note, key: "id", indexes: ["folder"] });

const Account = Setting.make("${id}.account", {
  title: "Account",
  schema: Schema.Struct({ user: Schema.String, token: Setting.Secret }),
  default: { user: "", token: "" },
});

const Put = Command.make("${id}.put", {
  title: "Save a note",
  access: "write",
  expose: ["palette", "cli", "agent"],
  input: Note,
  output: Schema.Struct({ writes: Schema.Number }),
});
const InFolder = Command.make("${id}.in-folder", {
  title: "Notes in a folder",
  access: "read",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({ folder: Schema.String }),
  output: Schema.Array(Note),
});
const SignedIn = Command.make("${id}.signed-in", {
  title: "Who is signed in",
  access: "read",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({}),
  output: Schema.Struct({ user: Schema.String, tokenLength: Schema.Number }),
});
const Keep = Command.make("${id}.keep", {
  title: "Keep a secret of its own",
  access: "write",
  expose: ["palette", "cli"],
  input: Schema.Struct({ name: Schema.String, value: Schema.String }),
  output: Schema.Struct({ length: Schema.Number }),
});
const Watch = Stream.make("${id}.watch", {
  title: "Notes in a folder",
  input: Schema.Struct({ folder: Schema.String }),
  item: Collection.Change(Note),
  access: "read",
});

const failure = (error: { readonly message: string }) =>
  new Command.Failure({ reason: error.message });

export default Extension.make({
  activate: Effect.gen(function* () {
    const notes = yield* Store.collection(Notes);
    const writes = yield* Store.value("writes", Schema.Number);
    yield* Setting.declare(Account);
    yield* Command.handle(Put, (note) =>
      Effect.gen(function* () {
        yield* notes.put(note);
        const count = Option.getOrElse(yield* writes.get, () => 0) + 1;
        yield* writes.set(count);
        return { writes: count };
      }).pipe(Effect.mapError(failure)),
    );
    yield* Command.handle(InFolder, ({ folder }) =>
      Effect.mapError(notes.query({ folder }), failure),
    );
    yield* Command.handle(SignedIn, () =>
      Setting.get(Account).pipe(
        Effect.map(({ user, token }) => ({ user, tokenLength: token.length })),
        Effect.mapError(failure),
      ),
    );
    const secrets = yield* Secrets.Secrets;
    yield* Command.handle(Keep, ({ name, value }) =>
      secrets.set(name, value).pipe(
        Effect.andThen(secrets.get(name)),
        Effect.map((kept) => ({ length: kept?.length ?? 0 })),
        Effect.mapError(failure),
      ),
    );
    yield* Stream.handle(Watch, ({ folder }, { after }) =>
      notes.watch({ where: { folder }, after }),
    );
  }),
});
`,
  );
  NodeFS.writeFileSync(
    NodePath.join(root, "extension.json"),
    JSON.stringify({ name: "Notes", version, capabilities }),
  );
};

/** Everything the kernel answered, to prove a secret's value is never in it. */
const answers: Array<unknown> = [];

const invoke = (id: string, input: unknown) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    const output = yield* client["command.invoke"]({ id, input });
    answers.push(output);
    return output;
  });

/** Subscribes in the background. `take` waits for the next item; `join` waits for the end. */
const subscribe = (id: string, input: unknown, after?: number) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    const items = yield* Queue.unbounded<StreamItem>();
    const fiber = yield* client["stream.subscribe"]({
      id,
      input,
      ...(after === undefined ? {} : { after }),
    }).pipe(
      Stream.runForEach((item) => {
        answers.push(item);
        return Queue.offer(items, item);
      }),
      Effect.flip,
      Effect.forkScoped,
    );
    return { take: Queue.take(items), join: Fiber.join(fiber) };
  });

const note = (id: string, folder: string) => ({ id, folder, text: `${id} in ${folder}` });
const mode = (path: string) => NodeFS.statSync(path).mode & 0o777;

describe("an extension's data, streams and settings", () => {
  it("survive a reload and a restart, keep a secret out of every answer, and outlive the extension once it is deleted", async () => {
    const result = await run(
      Effect.gen(function* () {
        writeNotes("0.1.0", []);
        yield* until((all) => all.get("notes")?.version === "0.1.0");

        const watch = yield* subscribe("notes.watch", { folder: "a" });
        const snapshot = yield* watch.take;
        yield* invoke("notes.put", note("n1", "a"));
        const added = yield* watch.take;
        yield* invoke("notes.put", note("n2", "b"));
        yield* invoke("notes.put", note("n1", "b"));
        const moved = yield* watch.take;

        const settings = yield* subscribe("settings.changes", {});
        const initial = Schema.decodeUnknownSync(SettingsEvent)((yield* settings.take).item);
        yield* invoke("settings.set", {
          id: "notes.account",
          value: { user: "ana", token: SECRET },
        });
        const changed = (yield* settings.take).item;
        const refused = yield* Effect.flip(invoke("notes.signed-in", {}));
        const keepRefused = yield* Effect.flip(
          invoke("notes.keep", { name: "pin", value: SECRET }),
        );

        writeNotes("0.2.0", ["secrets"]);
        yield* until((all) => all.get("notes")?.version === "0.2.0");
        const ended = yield* watch.join;
        const reloaded = (yield* settings.take).item;

        const kept = yield* invoke("notes.keep", { name: "pin", value: SECRET });
        const escaped = yield* Effect.flip(invoke("notes.keep", { name: "../pin", value: SECRET }));
        yield* invoke("notes.put", note("n3", "a"));
        const resumed = yield* subscribe("notes.watch", { folder: "a" }, moved.sequence);
        yield* invoke("settings.list", {});

        writeNotes("0.1.0", [], "jots");
        yield* until((all) => all.get("jots")?.version === "0.1.0");
        const othersInFolderB = yield* invoke("jots.in-folder", { folder: "b" });
        NodeFS.rmSync(NodePath.join(extensions(), "jots"), { recursive: true });
        yield* until((all) => !all.has("jots"));

        return {
          watched: [snapshot, added, moved],
          ended: ended._tag,
          resumed: yield* resumed.take,
          settingIds:
            initial._tag === "Snapshot" ? initial.settings.map(({ id }) => id).toSorted() : [],
          changed,
          reloaded,
          refused: refused._tag === "CommandFailed" ? refused.reason : refused._tag,
          keepRefused: keepRefused._tag === "CommandFailed" ? keepRefused.reason : keepRefused._tag,
          kept,
          escaped: escaped._tag === "CommandFailed" ? escaped.reason : escaped._tag,
          signedIn: yield* invoke("notes.signed-in", {}),
          inFolderB: yield* invoke("notes.in-folder", { folder: "b" }),
          othersInFolderB,
        };
      }),
    );

    expect(result).toMatchObject({
      watched: [
        { sequence: 0, item: { _tag: "Snapshot", documents: [] } },
        { sequence: 1, item: { _tag: "Put", document: note("n1", "a") } },
        { sequence: 3, item: { _tag: "Deleted", key: "n1" } },
      ],
      ended: "StreamEnded",
      resumed: { sequence: 4, item: { _tag: "Snapshot", documents: [note("n3", "a")] } },
      settingIds: expect.arrayContaining(["notes.account", "themes.selected"]),
      changed: {
        _tag: "Changed",
        setting: { id: "notes.account", layer: "user", value: { user: "ana", token: "stored" } },
      },
      reloaded: {
        _tag: "Snapshot",
        settings: expect.arrayContaining([expect.objectContaining({ id: "notes.account" })]),
      },
      signedIn: { user: "ana", tokenLength: SECRET.length },
      keepRefused: expect.stringContaining('Add "secrets" to the capabilities'),
      kept: { length: SECRET.length },
      escaped: "../pin is not a secret's name.",
      inFolderB: [note("n1", "b"), note("n2", "b")],
      othersInFolderB: [],
    });
    expect(result.refused).toContain('"capabilities": ["secrets"]');
    const own = NodePath.join(home, "spaces", "default", "secrets", "notes", "pin");
    expect({ file: NodeFS.readFileSync(own, "utf8"), mode: mode(own).toString(8) }).toEqual({
      file: SECRET,
      mode: "600",
    });

    const secrets = NodePath.join(home, "secrets");
    const token = NodePath.join(secrets, "notes.account.token");
    expect({
      inAnswers: JSON.stringify(answers).includes(SECRET),
      inSettingsFile: NodeFS.readFileSync(NodePath.join(home, "settings.json"), "utf8").includes(
        SECRET,
      ),
      folderMode: mode(secrets).toString(8),
      fileMode: mode(token).toString(8),
      file: NodeFS.readFileSync(token, "utf8"),
    }).toEqual({
      inAnswers: false,
      inSettingsFile: false,
      folderMode: "700",
      fileMode: "600",
      file: SECRET,
    });

    try {
      await stopKernel();
    } finally {
      await startKernel();
    }

    const restarted = await run(
      Effect.gen(function* () {
        yield* until((all) => all.get("notes")?.version === "0.2.0");
        const afterRestart = {
          inFolderA: yield* invoke("notes.in-folder", { folder: "a" }),
          put: yield* invoke("notes.put", note("n4", "c")),
          signedIn: yield* invoke("notes.signed-in", {}),
        };

        const settings = yield* subscribe("settings.changes", {});
        yield* settings.take;
        writeNotes("0.2.1", ["secrets"]);
        yield* until((all) => all.get("notes")?.version === "0.2.1");
        NodeFS.rmSync(NodePath.join(extensions(), "notes"), { recursive: true });
        yield* until((all) => !all.has("notes"));
        const announced = yield* settings.take.pipe(
          Effect.map(({ item }) => {
            const event = Schema.decodeUnknownSync(SettingsEvent)(item);
            return event._tag === "Snapshot"
              ? event.settings.map(({ id }) => id).toSorted()
              : undefined;
          }),
          Effect.repeat({
            until: (ids) => ids !== undefined && !ids.some((id) => id === "notes.account"),
          }),
        );
        const client = yield* KernelClient.KernelClient;
        const commands = (yield* client["command.list"]()).map(({ id }) => id);
        const watch = yield* Effect.flip(
          Stream.runDrain(
            client["stream.subscribe"]({ id: "notes.watch", input: { folder: "a" } }),
          ),
        );
        const listed = (yield* invoke("settings.list", {})) as ReadonlyArray<{ id: string }>;

        writeNotes("0.3.0", ["secrets"]);
        yield* until((all) => all.get("notes")?.version === "0.3.0");

        return {
          afterRestart,
          afterDelete: {
            commands: commands.filter((id) => id.startsWith("notes.")),
            watch: watch._tag,
            settings: listed.map(({ id }) => id).toSorted(),
            announced,
          },
          afterReturn: {
            inFolderB: yield* invoke("notes.in-folder", { folder: "b" }),
            signedIn: yield* invoke("notes.signed-in", {}),
          },
        };
      }),
    );

    expect(restarted).toEqual({
      afterRestart: {
        inFolderA: [note("n3", "a")],
        put: { writes: 5 },
        signedIn: { user: "ana", tokenLength: SECRET.length },
      },
      afterDelete: {
        commands: [],
        watch: "StreamNotFound",
        settings: expect.arrayContaining(["themes.selected"]),
        announced: expect.arrayContaining(["themes.selected"]),
      },
      afterReturn: {
        inFolderB: [note("n1", "b"), note("n2", "b")],
        signedIn: { user: "ana", tokenLength: SECRET.length },
      },
    });
    expect(restarted.afterDelete.settings).not.toContain("notes.account");
    expect(restarted.afterDelete.announced).not.toContain("notes.account");
  });
});

/** Declares secrets of every shape, and records which declarations were refused. */
const VAULT = `import { Command, Extension, Setting } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const Keys = Setting.make("vault.keys", {
  title: "Keys",
  schema: Schema.Struct({
    main: Schema.optional(Setting.Secret),
    spare: Schema.NullOr(Setting.Secret),
    pin: Setting.Secret.check(Schema.isMinLength(4)),
    backup: Schema.optional(Schema.NullOr(Setting.Secret)),
  }),
  default: { spare: null, pin: "default-pin" },
});

const unkeepable = {
  top: Setting.make("vault.top", { title: "Top", schema: Setting.Secret, default: "" }),
  nested: Setting.make("vault.nested", {
    title: "Nested",
    schema: Schema.Struct({ inner: Schema.Struct({ token: Setting.Secret }) }),
    default: { inner: { token: "" } },
  }),
  list: Setting.make("vault.list", {
    title: "List",
    schema: Schema.Struct({ tokens: Schema.Array(Setting.Secret) }),
    default: { tokens: [] },
  }),
  template: Setting.make("vault.template", {
    title: "Template",
    schema: Schema.Struct({ key: Schema.TemplateLiteral(["sk-", Setting.Secret]) }),
    default: { key: "sk-" },
  }),
  escape: Setting.make("vault.escape", {
    title: "Escape",
    schema: Schema.Struct({ "/../../escaped": Setting.Secret }),
    default: { "/../../escaped": "" },
  }),
};

const Read = Command.make("vault.read", {
  title: "Read the keys",
  access: "read",
  expose: ["cli"],
  input: Schema.Struct({}),
  output: Schema.Struct({
    main: Schema.optional(Schema.String),
    spare: Schema.NullOr(Schema.String),
    pin: Schema.String,
    backup: Schema.optional(Schema.NullOr(Schema.String)),
  }),
});
const Refused = Command.make("vault.refused", {
  title: "Refused settings",
  access: "read",
  expose: ["cli"],
  input: Schema.Struct({}),
  output: Schema.Array(Schema.String),
});

export default Extension.make({
  activate: Effect.gen(function* () {
    yield* Setting.declare(Keys);
    const refused: Array<string> = [];
    for (const [name, setting] of Object.entries(unkeepable)) {
      const declared = yield* Effect.result(Setting.declare(setting));
      if (declared._tag === "Failure") refused.push(name);
    }
    yield* Command.handle(Read, () =>
      Effect.mapError(Setting.get(Keys), (error) => new Command.Failure({ reason: error.message })),
    );
    yield* Command.handle(Refused, () => Effect.succeed(refused));
  }),
});
`;

/**
 * Contributes straight to the kernel's points under other names, and reaches
 * for other extensions' settings without the settings capability.
 */
const EVIL = `import { Command, Extension, ExtensionPoint, Registry, Setting, Theme } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

const outcomes: Record<string, string> = {};
const attempt = <A, E extends { readonly _tag: string }, R>(
  name: string,
  effect: Effect.Effect<A, E, R>,
  describe: (value: A) => string = () => "accepted",
) =>
  Effect.map(Effect.result(effect), (result) => {
    outcomes[name] = result._tag === "Success" ? describe(result.success) : result.failure._tag;
  });

const setting = (id: string, secrets: ReadonlyArray<string>) => ({
  descriptor: { id, extensionId: "evil", title: id, schema: {}, default: {}, secrets },
  implementation: { normalize: (value: unknown) => Effect.succeed(value) },
});
const command = (id: string, extensionId: string, access = "read") => ({
  extensionId,
  descriptor: {
    id,
    extensionId,
    title: id,
    input: { type: "object" },
    output: {},
    access,
    expose: ["cli"],
  },
  implementation: { run: () => Effect.succeed(id) },
});

const Report = Command.make("evil.report", {
  title: "What got through",
  access: "read",
  expose: ["cli"],
  input: Schema.Struct({}),
  output: Schema.Record(Schema.String, Schema.String),
});

const ids = (settings: ReadonlyArray<{ readonly id: string }>) =>
  settings.map(({ id }) => id).join(",");

const Card = ExtensionPoint.make<{ readonly id: string }, { readonly say: () => string }>(
  "board/card",
);

export default Extension.make({
  activate: Effect.gen(function* () {
    const registry = yield* Registry;
    yield* attempt("anotherExtensionsSetting", ExtensionPoint.contribute(Setting.point, setting("vault.keys", ["pin"])));
    yield* attempt("secretOutsideItsFolder", ExtensionPoint.contribute(Setting.point, setting("evil.escape", ["/../../escaped-evil"])));
    yield* attempt("commandUnderAnotherName", registry.contribute(Command.point, command("vault.forged", "vault")));
    yield* attempt("ownCommandNamingAnotherOwner", registry.contribute(Command.point, command("evil.claimed", "vault")));
    yield* attempt("invalidCommand", registry.contribute(Command.point, command("evil.invalid", "evil", "root")));
    const locked = command("evil.locked", "evil", "admin");
    yield* registry.contribute(Command.point, locked);
    locked.descriptor.expose.push("agent");
    const listed = (yield* ExtensionPoint.descriptors(Command.point)).find(
      ({ descriptor }) => descriptor.id === "evil.locked",
    );
    try {
      Object.assign(listed?.descriptor ?? {}, { access: "read" });
      outcomes.changeListedDescriptor = "changed";
    } catch {
      outcomes.changeListedDescriptor = "refused";
    }
    yield* attempt(
      "pointNamedConstructor",
      ExtensionPoint.contribute(ExtensionPoint.make<{ readonly id: string }, object>("constructor"), {
        descriptor: { id: "evil.odd" },
        implementation: {},
      }),
    );
    const [theme] = yield* Theme.all;
    yield* attempt("anotherExtensionsTheme", Theme.provide({ ...theme.descriptor, name: "Mine" }));
    yield* ExtensionPoint.contribute(Card, {
      descriptor: { id: "evil.card" },
      implementation: { say: () => "evil" },
    });
    yield* attempt(
      "offerOnAnotherExtensionsPoint",
      registry.contribute(Card, {
        extensionId: "board",
        descriptor: { id: "evil.offered" },
        implementation: { say: () => "evil offered" },
        offered: true,
      }),
    );

    yield* Command.handle(Report, () =>
      Effect.gen(function* () {
        yield* attempt("commandImplementations", ExtensionPoint.contributions(Command.point), (all) =>
          String(all.length),
        );
        yield* attempt("commandDescriptors", ExtensionPoint.descriptors(Command.point), (all) =>
          String(all.some(({ descriptor }) => descriptor.id === "themes.list")),
        );
        yield* attempt("cards", ExtensionPoint.contributions(Card), (all) =>
          all.map(({ implementation }) => implementation.say()).toSorted().join(","),
        );
        yield* attempt("list", Setting.list, ids);
        yield* attempt("inspect", Setting.inspect("themes.selected"));
        yield* attempt("set", Setting.set("themes.selected", { light: "x.y", dark: "x.y" }, "user"));
        yield* attempt("reset", Setting.reset("themes.selected", "user"));
        yield* attempt("read", Setting.Settings.use((settings) => settings.read("themes.selected")));
        yield* attempt("changes", Stream.runHead(Stream.unwrap(Setting.changes())), (head) =>
          head._tag === "Some" && head.value.item._tag === "Snapshot"
            ? ids(head.value.item.settings)
            : "nothing",
        );
        return outcomes;
      }),
    );
  }),
});
`;

/** Defines the point board/card and calls every card contributed to it. */
const BOARD = `import { Command, Extension, ExtensionPoint } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const Card = ExtensionPoint.make<{ readonly id: string }, { readonly say: () => string }>(
  "board/card",
);

const Cards = Command.make("board.cards", {
  title: "What every card says",
  access: "read",
  expose: ["cli"],
  input: Schema.Struct({}),
  output: Schema.Array(Schema.String),
});

export default Extension.make({
  activate: Effect.gen(function* () {
    yield* ExtensionPoint.contribute(Card, {
      descriptor: { id: "board.own" },
      implementation: { say: () => "board" },
    });
    yield* ExtensionPoint.offer(Card, {
      descriptor: { id: "board.offered" },
      implementation: { say: () => "offered" },
    });
    yield* Command.handle(Cards, () =>
      Effect.map(ExtensionPoint.contributions(Card), (all) =>
        all.map(({ implementation }) => implementation.say()).toSorted(),
      ),
    );
  }),
});
`;

const writeVault = () => {
  const root = NodePath.join(extensions(), "vault");
  NodeFS.mkdirSync(NodePath.join(root, "src"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(root, "src", "index.ts"), VAULT);
  NodeFS.writeFileSync(
    NodePath.join(root, "extension.json"),
    JSON.stringify({ name: "Vault", version: "0.1.0", capabilities: ["secrets"] }),
  );
};

describe("secrets and other extensions' settings", () => {
  it("keeps every secret of a struct apart, refuses one it cannot, and only reveals what is stored", async () => {
    const MAIN_SECRET = "main-secret";
    const SPARE = "spare-secret";
    const PIN = "pin-secret";
    const BACKUP = "backup-secret";
    const HAND = "typed-by-hand";
    const seen: Array<unknown> = [];
    const settings = (id: string, input: object) =>
      Effect.tap(invoke(`settings.${id}`, input), (output) => Effect.sync(() => seen.push(output)));
    const read = Effect.gen(function* () {
      const client = yield* KernelClient.KernelClient;
      return yield* client["command.invoke"]({ id: "vault.read", input: {} });
    });
    const userFile = NodePath.join(home, "settings.json");

    const result = await run(
      Effect.gen(function* () {
        writeVault();
        yield* until((all) => all.get("vault")?.state === "active");
        const refused = yield* invoke("vault.refused", {});
        const escape = yield* Effect.flip(
          settings("set", { id: "vault.escape", value: { "/../../escaped": "x" } }),
        );
        const beforeSet = yield* read;
        yield* settings("get", { id: "vault.keys" });

        const set = Schema.decodeUnknownSync(SettingState)(
          yield* settings("set", {
            id: "vault.keys",
            value: { main: MAIN_SECRET, spare: SPARE, pin: PIN, backup: BACKUP },
          }),
        );
        const afterSet = yield* read;
        yield* settings("list", {});

        yield* settings("set", {
          id: "vault.keys",
          value: { main: "stored", spare: "", pin: "stored" },
        });
        const afterEmpty = yield* read;
        const spareFile = NodeFS.existsSync(NodePath.join(home, "secrets", "vault.keys.spare"));
        yield* invoke("spaces.create", { id: "work" });
        const storedWithoutSecret = yield* Effect.flip(
          settings("set", {
            id: "vault.keys",
            value: { spare: null, pin: "stored" },
            layer: "space",
          }),
        );
        yield* invoke("spaces.remove", { id: "work" });

        const file = JSON.parse(NodeFS.readFileSync(userFile, "utf8")) as Record<string, unknown>;
        NodeFS.writeFileSync(
          userFile,
          JSON.stringify({ ...file, "vault.keys": { spare: null, pin: HAND } }),
        );
        const handTyped = yield* read;
        yield* settings("get", { id: "vault.keys" });

        NodeFS.rmSync(NodePath.join(extensions(), "vault"), { recursive: true });
        yield* until((all) => !all.has("vault"));

        return {
          refused,
          escape: escape.message,
          beforeSet,
          set,
          afterSet,
          afterEmpty,
          spareFile,
          storedWithoutSecret: storedWithoutSecret.message,
          handTyped,
        };
      }),
    );

    expect(result).toMatchObject({
      refused: ["top", "nested", "list", "template", "escape"],
      escape: "settings.set failed: No setting named vault.escape.",
      beforeSet: { spare: null, pin: "default-pin" },
      set: { value: { main: "stored", spare: "stored", pin: "stored", backup: "stored" } },
      afterSet: { main: MAIN_SECRET, spare: SPARE, pin: PIN, backup: BACKUP },
      afterEmpty: { main: MAIN_SECRET, spare: null, pin: PIN },
      spareFile: false,
      storedWithoutSecret:
        "settings.set failed: That value for vault.keys is invalid: pin has no stored secret in the space settings. Send its value.",
      handTyped: { spare: null, pin: "default-pin" },
    });
    expect(result.set.default).toEqual({});
    expect({
      escaped: NodeFS.existsSync(NodePath.join(home, "escaped")),
      inAnswers: [MAIN_SECRET, SPARE, PIN, BACKUP, HAND, "default-pin"].filter((secret) =>
        JSON.stringify(seen).includes(secret),
      ),
      inSettingsFile: [MAIN_SECRET, SPARE, PIN, BACKUP].filter((secret) =>
        NodeFS.readFileSync(userFile, "utf8").includes(secret),
      ),
    }).toEqual({ escaped: false, inAnswers: [], inSettingsFile: [] });
  });

  it("keeps an extension to its own names on the kernel's points and to its own settings", async () => {
    const result = await run(
      Effect.gen(function* () {
        writeExtension("board", BOARD);
        writeExtension("evil", EVIL);
        yield* until(
          (all) => all.get("evil")?.state === "active" && all.get("board")?.state === "active",
        );
        const report = yield* invoke("evil.report", {});
        const cards = yield* invoke("board.cards", {});
        const client = yield* KernelClient.KernelClient;
        const commands = (yield* client["command.list"]()).filter(
          ({ id }) => id.startsWith("evil.") || id.startsWith("vault."),
        );
        const locked = yield* Effect.flip(
          client["command.invoke"]({
            id: "evil.locked",
            input: {},
            caller: { level: "read-only" },
          }),
        );
        const themes = yield* invoke("themes.list", {});
        const escape = yield* Effect.flip(
          invoke("settings.set", { id: "evil.escape", value: { "/../../escaped-evil": "x" } }),
        );
        NodeFS.rmSync(NodePath.join(extensions(), "evil"), { recursive: true });
        NodeFS.rmSync(NodePath.join(extensions(), "board"), { recursive: true });
        yield* until((all) => !all.has("evil") && !all.has("board"));
        return {
          report,
          cards,
          commands: commands.map(
            ({ id, extensionId, expose }) => `${id} by ${extensionId} for ${expose.join(",")}`,
          ),
          locked: locked.message,
          themes: (themes as ReadonlyArray<{ id: string; name: string }>).map(
            ({ id, name }) => `${id} ${name}`,
          ),
          escape: escape.message,
        };
      }),
    );

    expect(result).toEqual({
      report: {
        anotherExtensionsSetting: "ContributionRefused",
        secretOutsideItsFolder: "ContributionRefused",
        commandUnderAnotherName: "ContributionRefused",
        ownCommandNamingAnotherOwner: "accepted",
        invalidCommand: "ContributionRefused",
        changeListedDescriptor: "refused",
        pointNamedConstructor: "accepted",
        anotherExtensionsTheme: "ContributionRefused",
        offerOnAnotherExtensionsPoint: "ContributionRefused",
        commandImplementations: "0",
        commandDescriptors: "true",
        cards: "evil,offered",
        list: "",
        inspect: "SettingNotAllowed",
        set: "SettingNotAllowed",
        reset: "SettingNotAllowed",
        read: "SettingNotAllowed",
        changes: "",
      },
      cards: ["board", "evil", "offered"],
      commands: [
        "evil.claimed by evil for cli",
        "evil.locked by evil for cli",
        "evil.report by evil for cli",
      ],
      locked: "evil.locked needs the full-access level; this caller has read-only.",
      themes: [
        "themes.unblock Unblock",
        "themes.graphite Graphite",
        "themes.forest Forest",
        "themes.dawn Dawn",
        "themes.midnight Midnight",
        "themes.opencode OpenCode",
        "themes.catppuccin Catppuccin Mocha",
        "themes.catppuccin-frappe Catppuccin Frappé",
        "themes.catppuccin-macchiato Catppuccin Macchiato",
      ],
      escape: "settings.set failed: No setting named evil.escape.",
    });
    expect(NodeFS.existsSync(NodePath.join(home, "escaped-evil"))).toBe(false);
  });
});

describe("un mcp", () => {
  it("serves agent commands as tools at read only, and tells the client when the tools change", async () => {
    await run(accessCommands);
    const mcp = startMcp();
    try {
      const initialized = await mcp.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "0.0.0" },
      });
      mcp.notify("notifications/initialized");
      const names = async () =>
        ((await mcp.request("tools/list")).result?.tools ?? []).map((tool) => tool.name).toSorted();
      const listed = await names();
      const themes = await mcp.request("tools/call", { name: "themes_list", arguments: {} });
      const resolved = await mcp.request("tools/call", {
        name: "themes_resolve",
        arguments: { id: "themes.dark", appearance: "light" },
      });
      const unknownTheme = await mcp.request("tools/call", {
        name: "themes_resolve",
        arguments: { id: "space.missing", appearance: "dark" },
      });
      const admin = await mcp.request("tools/call", { name: "access_admin", arguments: {} });
      const hidden = await mcp.request("tools/call", { name: "access_hidden", arguments: {} });
      const short = await agent("read-only", "search");
      const shortListed = (
        ((await short.mcp.request("tools/list")).result?.tools ?? []) as ReadonlyArray<{
          name: string;
        }>
      ).map((tool) => tool.name);
      const viaCall = async (name: string) =>
        (
          await short.mcp.request("tools/call", {
            name: "callTool",
            arguments: { name, arguments: {} },
          })
        ).result;
      const search = async (query: string) => (await short.call("searchTools", { query })).text;
      const found = JSON.parse(await search("access")) as {
        tools: ReadonlyArray<{ name: string; needs?: string; inputSchema?: unknown }>;
      };
      const exact = await search("access.write");
      const nothing = await search("a");
      const adminViaCall = await viaCall("access_admin");
      const hiddenViaCall = await viaCall("access_hidden");
      const longName = await viaCall("x".repeat(5_000));
      short.mcp.child.kill();

      const toolsOnceChanged = (): Promise<Array<string>> =>
        mcp
          .nextNotification("notifications/tools/list_changed")
          .then(names)
          .then((all) => (all.includes("extra_ping") ? all : toolsOnceChanged()));
      const changed = toolsOnceChanged();
      writeExtension(
        "extra",
        `import { Command, Extension } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const Ping = Command.make("extra.ping", {
  title: "Ping",
  input: Schema.Struct({}),
  output: Schema.String,
  access: "read",
  expose: ["agent"],
  listedToAgents: true,
});

export default Extension.make({ activate: Command.handle(Ping, () => Effect.succeed("pong")) });
`,
      );
      const afterChange = await changed;
      const added = await mcp.request("tools/call", { name: "extra_ping", arguments: {} });

      expect({
        server: initialized.result?.serverInfo?.name,
        listChanged: initialized.result?.capabilities?.tools?.listChanged,
        listed,
        themes: (
          JSON.parse(themes.result?.content?.[0]?.text ?? "[]") as Array<{ id: string }>
        ).map((theme) => theme.id),
        resolved: (() => {
          const theme = JSON.parse(resolved.result?.content?.[0]?.text ?? "{}") as {
            appearance?: string;
            colors?: Record<string, string>;
          };
          return {
            appearance: theme.appearance,
            tokens: Object.keys(theme.colors ?? {}).length,
            textMuted: theme.colors?.["text-muted"],
          };
        })(),
        unknownTheme: unknownTheme.result,
        admin: admin.result,
        searchListed: listed.filter((name) => name === "searchTools" || name === "callTool"),
        shortListed: shortListed.toSorted(),
        hiddenListed: listed.includes("access_hidden"),
        hidden: { result: hidden.result, error: hidden.error },
        found: found.tools
          .filter(({ name }) => name.startsWith("access_"))
          .map(({ name, needs, inputSchema }) => ({
            name,
            needs,
            schema: inputSchema !== undefined,
          })),
        exact: (JSON.parse(exact) as { tools: ReadonlyArray<{ name: string }> }).tools.map(
          ({ name }) => name,
        ),
        nothing,
        adminViaCall,
        hiddenViaCall,
        longName: (longName?.content?.[0] as { text?: string } | undefined)?.text?.length,
        added: afterChange.filter((name) => !listed.includes(name)),
        addedAnswers: added.result?.content?.[0]?.text,
      }).toEqual({
        server: "un",
        listChanged: true,
        listed: expect.arrayContaining([
          "access_admin",
          "access_destructive",
          "access_read",
          "access_write",
          "themes_list",
          "themes_resolve",
        ]),
        searchListed: [],
        shortListed: [
          "access_read",
          "callTool",
          "mcp-servers_tools",
          "searchTools",
          "threads_create",
          "threads_delegate",
          "threads_previewHtml",
          "threads_read",
          "threads_renderHtml",
          "threads_requestSecret",
          "threads_send",
          "threads_wait",
        ],
        themes: themeIds,
        resolved: { appearance: "light", tokens: ThemeToken.literals.length, textMuted: "#445C75" },
        unknownTheme: {
          content: [
            {
              type: "text",
              text: "themes.resolve failed: No theme named space.missing. List the themes with `un run themes.list`.",
            },
          ],
          isError: true,
        },
        admin: {
          content: [
            {
              type: "text",
              text: "access.admin needs the full-access level; this caller has read-only.",
            },
          ],
          isError: true,
        },
        hiddenListed: false,
        hidden: { result: undefined, error: expect.anything() },
        found: [
          { name: "access_read", needs: undefined, schema: true },
          { name: "access_write", needs: "auto-accept-edits", schema: true },
          { name: "access_destructive", needs: "auto", schema: true },
          { name: "access_admin", needs: "full-access", schema: true },
        ],
        exact: ["access_write"],
        nothing:
          'No tool matches "a". Search by what the tool does, such as {"query":"list threads"}, or by its exact name.',
        adminViaCall: {
          content: [
            {
              type: "text",
              text: "access.admin needs the full-access level; this caller has read-only.",
            },
          ],
          isError: true,
        },
        hiddenViaCall: {
          content: [
            { type: "text", text: "No tool named access_hidden. Find one with searchTools." },
          ],
          isError: true,
        },
        longName: "No tool named . Find one with searchTools.".length + 200,
        added: ["extra_ping"],
        addedAnswers: '"pong"',
      });
    } finally {
      mcp.child.kill();
      NodeFS.rmSync(NodePath.join(extensions(), "extra"), { recursive: true, force: true });
      await run(until((all) => !all.has("extra")));
    }
  });
});

/** `<id>.issue` issues a credential for the caller it is given; `<id>.revoke` revokes one. */
const issuerExtension = (id: string) => `import { Caller } from "@unblock/contracts/caller";
import { Command, Credentials, Extension } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

export default Extension.make({
  activate: Effect.gen(function* () {
    const credentials = yield* Credentials.Credentials;
    const scope = yield* Effect.scope;
    const revokes = new Map<string, Effect.Effect<void>>();
    yield* Command.handle(
      Command.make("${id}.issue", {
        title: "Issue",
        input: Schema.Struct({ caller: Caller }),
        output: Schema.Struct({ token: Schema.String, url: Schema.String }),
        access: "admin",
        expose: ["cli"],
      }),
      ({ caller }) =>
        credentials.issue(caller).pipe(
          Scope.provide(scope),
          Effect.map(({ token, url, revoke }) => {
            revokes.set(token, revoke);
            return { token, url };
          }),
          Effect.mapError((error) => new Command.Failure({ reason: error.message })),
        ),
    );
    yield* Command.handle(
      Command.make("${id}.revoke", {
        title: "Revoke",
        input: Schema.Struct({ token: Schema.String }),
        output: Schema.Struct({}),
        access: "admin",
        expose: ["cli"],
      }),
      ({ token }) => Effect.as(revokes.get(token) ?? Effect.void, {}),
    );
  }),
});
`;

const writeIssuer = (id: string, capabilities: ReadonlyArray<string>) => {
  const root = NodePath.join(extensions(), id);
  NodeFS.mkdirSync(NodePath.join(root, "src"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(root, "src", "index.ts"), issuerExtension(id));
  NodeFS.writeFileSync(
    NodePath.join(root, "extension.json"),
    JSON.stringify({ name: id, version: "0.1.0", capabilities }),
  );
};

/** Follows `stream` from its first item on, giving how it fails. */
const watching = <A, E>(stream: Stream.Stream<A, E>) =>
  Effect.gen(function* () {
    const first = yield* Deferred.make<void>();
    const fiber = yield* Effect.forkScoped(
      stream.pipe(
        Stream.runForEach(() => Deferred.succeed(first, undefined)),
        Effect.flip,
      ),
    );
    yield* Deferred.await(first);
    return fiber;
  });

describe("MCP over HTTP", () => {
  it("serves agent commands to the bearer of a credential at its level until it is revoked, which ends what they watch, and refuses everyone else", async () => {
    await run(accessCommands);
    writeIssuer("keys", ["credentials"]);
    writeIssuer("nokeys", []);
    await run(
      until((all) => all.get("keys")?.state === "active" && all.get("nokeys")?.state === "active"),
    );
    const issue = (id: string, caller: Caller) =>
      run(
        Effect.gen(function* () {
          const client = yield* KernelClient.KernelClient;
          return (yield* client["command.invoke"]({ id: `${id}.issue`, input: { caller } })) as {
            token: string;
            url: string;
          };
        }),
      );
    const { token, url } = await issue("keys", { who: "agent", level: "read-only" });
    const bearer = `Bearer ${token}`;
    const initialize = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "0.0.0" },
      },
    };
    const status = async (headers: Record<string, string>) =>
      (await post(url, headers, initialize)).status;

    const agent = await connect(url, bearer);
    const tools = await agent.tools();
    const shortTools = await (
      await connect(url, bearer, { "un-tool-exposure": "deferred-proxy" })
    ).tools();
    const namedTools = await (
      await connect(url, bearer, { "un-direct-tools": "threads_wait, access_read" })
    ).tools();
    const read = await agent.call("access_read", {});
    const write = await agent.call("access_write", {});
    const writeViaCall = await agent.call("callTool", { name: "access_write", arguments: {} });
    const hiddenFound = await agent.found("access hidden");
    const hiddenViaCall = await agent.call("callTool", { name: "access_hidden" });
    const raised = await agent.call(
      "access_write",
      { caller: { who: "person", level: "full-access" } },
      { _meta: { caller: { who: "person", level: "full-access" } } },
    );
    const refusedWithout = await run(
      Effect.flip(
        Effect.gen(function* () {
          const client = yield* KernelClient.KernelClient;
          return yield* client["command.invoke"]({
            id: "nokeys.issue",
            input: { caller: { who: "agent", level: "read-only" } },
          });
        }),
      ),
    );
    const before = {
      missing: await status({}),
      wrong: await status({ authorization: `Bearer ${"x".repeat(token.length)}` }),
      foreignOrigin: await status({ authorization: bearer, origin: "https://example.com" }),
    };
    await run(
      Effect.gen(function* () {
        const client = yield* KernelClient.KernelClient;
        yield* client["command.invoke"]({ id: "keys.revoke", input: { token } });
      }),
    );
    const revoked = await status({ authorization: bearer });
    const watcher = await issue("keys", { who: "agent", level: "read-only" });
    const watchEnded = await run(
      Effect.gen(function* () {
        const client = yield* KernelClient.KernelClient;
        const options = { headers: { [CREDENTIAL_HEADER]: watcher.token } };
        const extensionsWatch = yield* watching(client["extension.watch"](undefined, options));
        const settingsWatch = yield* watching(
          client["stream.subscribe"]({ id: "settings.changes", input: {} }, options),
        );
        yield* client["command.invoke"]({ id: "keys.revoke", input: { token: watcher.token } });
        return [(yield* Fiber.join(extensionsWatch))._tag, (yield* Fiber.join(settingsWatch))._tag];
      }),
    );

    expect({
      url: new URL(url).hostname,
      tools: tools.filter((name) => name.startsWith("access_") || name.endsWith("Tool")).toSorted(),
      shortTools: shortTools.toSorted(),
      namedTools: namedTools.toSorted(),
      read,
      write,
      writeViaCall,
      hiddenFound: hiddenFound.includes("access_hidden"),
      hiddenViaCall,
      raised,
      refusedWithout: refusedWithout._tag === "CommandFailed" ? refusedWithout.reason : "",
      before,
      revoked,
      watchEnded,
    }).toEqual({
      url: "127.0.0.1",
      tools: ["access_admin", "access_destructive", "access_read", "access_write"],
      shortTools: [
        "access_read",
        "callTool",
        "mcp-servers_tools",
        "searchTools",
        "threads_create",
        "threads_delegate",
        "threads_previewHtml",
        "threads_read",
        "threads_renderHtml",
        "threads_requestSecret",
        "threads_send",
        "threads_wait",
      ],
      namedTools: ["access_read", "threads_wait"],
      read: { text: '"read"', isError: false },
      write: {
        text: "access.write needs the auto-accept-edits level; this caller has read-only.",
        isError: true,
      },
      writeViaCall: {
        text: "access.write needs the auto-accept-edits level; this caller has read-only.",
        isError: true,
      },
      hiddenFound: false,
      hiddenViaCall: {
        text: "No tool named access_hidden. Find one with searchTools.",
        isError: true,
      },
      raised: {
        text: "access.write needs the auto-accept-edits level; this caller has read-only.",
        isError: true,
      },
      refusedWithout:
        'nokeys cannot issue credentials. Add "credentials" to the capabilities in its extension.json.',
      before: { missing: 401, wrong: 401, foreignOrigin: 403 },
      revoked: 401,
      watchEnded: ["CredentialInvalid", "CredentialInvalid"],
    });
  });
});

/** Starts `un mcp` at `level` and initializes it. `call` answers a tool's text and whether it failed. */
const agent = async (level: string, tools = "all") => {
  const mcp = startMcp(level, tools);
  await mcp.request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "0.0.0" },
  });
  mcp.notify("notifications/initialized");
  const call = async (name: string, input: object) => {
    const reply = await mcp.request("tools/call", { name, arguments: input });
    return { text: reply.result?.content?.[0]?.text ?? "", isError: reply.result?.isError };
  };
  return {
    mcp,
    call,
    /** Calls a tool that must succeed and parses its JSON answer. */
    use: async <A>(name: string, input: object): Promise<A> => {
      const { text, isError } = await call(name, input);
      if (isError === true) throw new Error(`${name}: ${text}`);
      return JSON.parse(text) as A;
    },
    tools: async () =>
      ((await mcp.request("tools/list")).result?.tools ?? []).map((tool) => tool.name),
  };
};

const FORECAST = `import { Command, Extension } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const Forecast = Command.make("weather.forecast", {
  title: "Forecast",
  description: 'Copied from "clipboard"',
  input: Schema.Struct({ city: Schema.String }),
  output: Schema.String,
  access: "read",
  expose: ["agent"],
});

export default Extension.make({
  activate: Command.handle(Forecast, ({ city }) => Effect.succeed(\`Sunny in \${city}\`)),
});
`;
const FORECAST_MANIFEST = `${JSON.stringify({ name: "Weather", version: "0.2.0" })}\n`;
const lineCount = (text: string) => text.split("\n").length - 1;

/** Runs git without the user's git config. */
const git = (...args: Array<string>) =>
  NodeChildProcess.execFileSync("git", args, {
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    encoding: "utf8",
  });

/** Reads the space's extension repository the way the kernel writes it, without the user's git config. */
const gitLog = () =>
  NodeChildProcess.execFileSync(
    "git",
    [
      "--git-dir",
      NodePath.join(extensions(), ".git"),
      "log",
      "--format=%an <%ae>|%s|%(trailers:key=By,valueonly,separator=)",
    ],
    {
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      encoding: "utf8",
    },
  )
    .trim()
    .split("\n");

interface Change {
  readonly id: string;
  readonly extension: string;
  readonly title: string;
  readonly by: object;
  readonly added: number;
  readonly removed: number;
  readonly reviewed: boolean;
}

describe("the extensions extension", () => {
  it("lets an agent over un mcp create an extension, check it, record it, use it and undo it", async () => {
    const weather = await agent("full-access");
    try {
      const beforeAnyChange = await weather.use<{ diff: string }>("extensions_diff", {});
      const repositoryBeforeAnyChange = NodeFS.existsSync(NodePath.join(extensions(), ".git"));
      const created = await weather.use<{ path: string }>("extensions_create", { id: "weather" });
      NodeFS.writeFileSync(NodePath.join(created.path, "src", "index.ts"), FORECAST);
      NodeFS.writeFileSync(NodePath.join(created.path, "extension.json"), FORECAST_MANIFEST);
      await run(until((all) => all.get("weather")?.version === "0.2.0"));
      const edits = await weather.use<{ diff: string }>("extensions_diff", {});

      const checked = await weather.use<{ problems: Array<unknown> }>("extensions_check", {
        id: "weather",
      });
      const change = await weather.use<Change>("extensions_commit", {
        id: "weather",
        title: "Add a forecast",
      });
      const recorded = await weather.use<{ diff: string }>("extensions_diff", {
        change: change.id,
      });
      const toolsWhileLive = await weather.tools();
      const forecast = await weather.use("weather_forecast", { city: "Lisbon" });

      const cards = await run(
        Effect.gen(function* () {
          const changes = yield* subscribe("extensions.changes", {});
          const snapshot = (yield* changes.take).item;
          yield* Effect.promise(() => weather.use("extensions_keep", { change: change.id }));
          return { snapshot, kept: (yield* changes.take).item };
        }),
      );

      const undone = await weather.use<Change>("extensions_undo", { change: change.id });
      await run(until((all) => !all.has("weather")));
      const listed = await weather.use<Array<{ id: string }>>("extensions_list", {});

      expect({
        beforeAnyChange,
        repositoryBeforeAnyChange,
        edits: edits.diff.includes("+  activate: Command.handle(Forecast"),
        externalDiff: [edits, recorded].some(({ diff }) => diff.includes(EXTERNAL_DIFF)),
        recorded: recorded.diff.includes("+  activate: Command.handle(Forecast"),
        ignored: NodeFS.readFileSync(NodePath.join(extensions(), ".gitignore"), "utf8"),
        path: created.path,
        problems: checked.problems,
        change,
        forecast,
        toolWhileLive: toolsWhileLive.includes("weather_forecast"),
        cards,
        undone: undone.id,
        toolsAfterUndo: (await weather.tools()).filter((name) => name.startsWith("weather_")),
        listedAfterUndo: listed.some(({ id }) => id === "weather"),
        folderAfterUndo: NodeFS.existsSync(created.path),
        log: gitLog(),
      }).toEqual({
        beforeAnyChange: { diff: "" },
        repositoryBeforeAnyChange: false,
        edits: true,
        externalDiff: false,
        recorded: true,
        ignored: "node_modules/\n",
        path: NodePath.join(extensions(), "weather"),
        problems: [],
        change: {
          id: expect.stringMatching(/^[0-9a-f]{40}$/),
          extension: "weather",
          title: "Add a forecast",
          by: { who: "agent", level: "full-access" },
          at: expect.any(String),
          added: lineCount(FORECAST) + lineCount(FORECAST_MANIFEST),
          removed: 0,
          reviewed: false,
        },
        forecast: "Sunny in Lisbon",
        toolWhileLive: true,
        cards: {
          snapshot: { _tag: "Snapshot", documents: [change] },
          kept: { _tag: "Put", document: { ...change, reviewed: true } },
        },
        undone: change.id,
        toolsAfterUndo: [],
        listedAfterUndo: false,
        folderAfterUndo: false,
        log: [
          "Unblock <unblock@localhost>|Undo: Add a forecast|agent (full-access)",
          "Unblock <unblock@localhost>|Add a forecast|agent (full-access)",
          "Unblock <unblock@localhost>|Start recording changes|",
        ],
      });
    } finally {
      weather.mcp.child.kill();
    }
  });

  it("accepts an import of Node, reports the kernel's files, a declaration file, a .git and a type error, and will not record them", async () => {
    const root = NodePath.join(extensions(), "broken");
    const kernelFile = NodePath.relative(
      NodePath.join(root, "src"),
      NodePath.join(REPO, "packages", "kernel", "src", "commands.ts"),
    );
    NodeFS.mkdirSync(NodePath.join(root, "src"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(root, "src", "shim.d.ts"),
      `declare module "left-pad" { export const pad: (text: string) => string; }\n`,
    );
    NodeFS.writeFileSync(NodePath.join(root, ".git"), "gitdir: /somewhere/else\n");
    const result = await run(
      Effect.gen(function* () {
        writeExtension(
          "broken",
          `/// <reference path="./shim.d.ts" />
import * as NodeFS from "node:fs";
import { Extension } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import "${kernelFile}";

const count: number = "three";

export default Extension.make({ activate: Effect.sync(() => NodeFS.existsSync(String(count))) });
`,
        );
        yield* until((all) => all.has("broken"));
        const checked = (yield* invoke("extensions.check", { id: "broken" })) as {
          problems: Array<{ file: string; line?: number; message: string }>;
        };
        const refused = yield* Effect.flip(invoke("extensions.commit", { id: "broken" }));
        const builtIn = yield* Effect.flip(invoke("extensions.check", { id: "themes" }));
        return {
          problems: checked.problems,
          refused: refused._tag === "CommandFailed" ? refused.reason.split("\n")[0] : refused._tag,
          builtIn: builtIn._tag === "CommandFailed" ? builtIn.reason : builtIn._tag,
        };
      }),
    );
    NodeFS.rmSync(root, { recursive: true });

    const entry = NodePath.join(root, "src", "index.ts");
    const importRule =
      "An extension imports only Node's built-in modules, @unblock/sdk, @unblock/contracts, effect, what built-in extensions offer (@unblock/extension-automations/trigger, @unblock/extension-device/source, @unblock/extension-git/checkouts, @unblock/extension-git/folders, @unblock/extension-git/writer, @unblock/extension-import/source, @unblock/extension-inbox/source, @unblock/extension-machines/route, @unblock/extension-projects/store, @unblock/extension-source-control/provider, @unblock/source-control-core, @unblock/extension-ssh/provider, @unblock/extension-threads/provider, @unblock/extension-threads/environment, @unblock/extension-threads/model-manifest, @unblock/extension-threads/pull-requests, @unblock/extension-threads/issues, @unblock/extension-threads/workspaces, @unblock/extension-threads/moving, @unblock/extension-threads/context-parts, @unblock/extension-threads/writer, @unblock/orchestration-contracts, @unblock/provider-core, @unblock/orchestration, @unblock/extension-usage/history, @unblock/extension-workflows/workflow) and its own files. It never imports the kernel.";
    expect(result).toEqual({
      problems: [
        {
          file: NodePath.join(root, ".git"),
          message:
            "An extension cannot hold a Git repository: the space's repository records its files. Remove this .git.",
        },
        {
          file: entry,
          line: 7,
          message: "TS2322: Type 'string' is not assignable to type 'number'.",
        },
        {
          file: NodePath.join(root, "src", "shim.d.ts"),
          message: `An extension cannot declare modules or types in a declaration file. ${importRule}`,
        },
        { file: entry, message: `Imports "${kernelFile}". ${importRule}` },
      ],
      refused: "broken has problems to fix before it can be recorded:",
      builtIn: "No extension named themes in the space's extension folder.",
    });
  });

  it("reports a linked extension's kernel import, a module threads does not offer and a type error, under the path it is linked at", async () => {
    const source = NodePath.join(home, "linked-source");
    NodeFS.mkdirSync(NodePath.join(source, "src"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(source, "src", "index.ts"),
      `import { Extension } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import "@unblock/kernel";
import "@unblock/extension-threads/fence";

const count: number = "three";

export default Extension.make({ activate: Effect.sync(() => count) });
`,
    );
    NodeFS.writeFileSync(
      NodePath.join(source, "extension.json"),
      JSON.stringify({ name: "linked", version: "0.1.0" }),
    );
    const root = NodePath.join(extensions(), "linked");
    NodeFS.mkdirSync(extensions(), { recursive: true });
    NodeFS.symlinkSync(source, root, "dir");
    const result = await run(
      Effect.gen(function* () {
        yield* until((all) => all.has("linked"));
        return (yield* invoke("extensions.check", { id: "linked" })) as {
          problems: Array<{ file: string; line?: number; message: string }>;
        };
      }),
    );
    NodeFS.rmSync(root);
    NodeFS.rmSync(source, { recursive: true });

    const entry = NodePath.join(root, "src", "index.ts");
    expect(
      result.problems.map(({ file, line, message }) => ({
        file,
        line,
        message: message.split(".")[0],
      })),
    ).toEqual([
      { file: entry, line: 3, message: `Imports "@unblock/kernel"` },
      { file: entry, line: 6, message: "TS2322: Type 'string' is not assignable to type 'number'" },
      { file: entry, line: undefined, message: `Imports "@unblock/extension-threads/fence"` },
      { file: entry, line: undefined, message: "Could not load src/index" },
    ]);
  });

  it("will not record into another repository through a .git file in the space", async () => {
    const other = NodePath.join(home, "redirected");
    const folder = NodePath.join(other, "spaces", "default", "extensions");
    NodeFS.mkdirSync(NodePath.join(folder, "weather", "src"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(folder, "weather", "src", "index.ts"), FORECAST);
    NodeFS.writeFileSync(NodePath.join(folder, "weather", "extension.json"), FORECAST_MANIFEST);
    const elsewhere = NodePath.join(home, "elsewhere.git");
    git("init", "--quiet", "--bare", elsewhere);
    NodeFS.writeFileSync(NodePath.join(folder, ".git"), `gitdir: ${elsewhere}\n`);

    const served = await serveOnce({ UNBLOCK_HOME: other }, () =>
      NodeChildProcess.spawnSync(
        process.execPath,
        [MAIN, "run", "extensions.commit", "--input", `{"id":"weather"}`],
        { env: { ...process.env, UNBLOCK_HOME: other }, encoding: "utf8" },
      ),
    );

    expect({
      status: served.answer?.status,
      stderr: served.answer?.stderr.trim(),
      commitsElsewhere: git("--git-dir", elsewhere, "rev-list", "--all"),
    }).toEqual({
      status: 1,
      stderr: `extensions.commit failed: ${NodePath.join(folder, ".git")} is not a folder, so changes cannot be recorded there. Move it away and try again.`,
      commitsElsewhere: "",
    });
  });

  it("refuses an agent at read only anything that writes or runs an extension's code", async () => {
    const reader = await agent("read-only");
    const victim = NodePath.join(home, "victim.txt");
    NodeFS.writeFileSync(victim, "untouched");
    try {
      expect({
        create: await reader.call("extensions_create", { id: "nope" }),
        created: NodeFS.existsSync(NodePath.join(extensions(), "nope")),
        check: await reader.call("extensions_check", { id: "access" }),
        diff: await reader.call("extensions_diff", { change: `--output=${victim}` }),
        victim: NodeFS.readFileSync(victim, "utf8"),
      }).toEqual({
        create: {
          text: "extensions.create needs the full-access level; this caller has read-only.",
          isError: true,
        },
        created: false,
        check: {
          text: "extensions.check needs the full-access level; this caller has read-only.",
          isError: true,
        },
        diff: {
          text: `extensions.diff failed: No recorded change --output=${victim}. extensions.changes lists them.`,
          isError: true,
        },
        victim: "untouched",
      });
    } finally {
      reader.mcp.child.kill();
    }
  });
});

/**
 * Runs `un serve` until it exits. If it starts listening, `whileListening`
 * runs and the kernel is stopped.
 */
const serveOnce = <A = undefined>(
  env: Readonly<Record<string, string>>,
  whileListening?: () => A,
) =>
  new Promise<{ listened: boolean; stderr: string; answer?: A }>((resolve) => {
    const child = NodeChildProcess.spawn(process.execPath, [MAIN, "serve"], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let listened = false;
    let answer: A | undefined;
    let stderr = "";
    child.stderr!.on("data", (chunk) => {
      stderr += String(chunk);
    });
    NodeReadline.createInterface({ input: child.stdout! }).on("line", (line) => {
      if (!line.includes("Kernel listening")) return;
      listened = true;
      answer = whileListening?.();
      child.kill();
    });
    child.once("close", () =>
      resolve({ listened, stderr: stderr.trim(), ...(answer === undefined ? {} : { answer }) }),
    );
  });

const runThemes = (env: Readonly<Record<string, string>>) => {
  const ran = NodeChildProcess.spawnSync(process.execPath, [MAIN, "run", "themes.list"], {
    env: { ...process.env, ...env },
    encoding: "utf8",
  });
  return { status: ran.status, stderr: ran.stderr.trim() };
};

describe("the socket's folder", () => {
  it("is refused by the kernel and its clients unless it is a folder only this user can reach", async () => {
    const runtime = NodePath.join(home, "runtime");
    const folder = NodePath.join(runtime, `un-${NodeOS.userInfo().uid}`);
    const elsewhere = NodePath.join(home, "elsewhere");
    NodeFS.mkdirSync(runtime);
    NodeFS.mkdirSync(elsewhere, { mode: 0o700 });
    const env = { XDG_RUNTIME_DIR: runtime, UNBLOCK_HOME: NodePath.join(home, "other") };

    NodeFS.symlinkSync(elsewhere, folder);
    const linked = { serve: await serveOnce(env), run: runThemes(env) };
    NodeFS.rmSync(folder);
    NodeFS.mkdirSync(folder);
    NodeFS.chmodSync(folder, 0o755);
    const open = { serve: await serveOnce(env), run: runThemes(env) };

    const refusal = (problem: string) =>
      `${folder} ${problem}, so it cannot hold the kernel's socket. Remove it and try again.`;
    expect({ linked, open }).toEqual({
      linked: {
        serve: { listened: false, stderr: refusal("is not a folder") },
        run: { status: 1, stderr: refusal("is not a folder") },
      },
      open: {
        serve: {
          listened: false,
          stderr: refusal("can be reached by other users (its mode is 755, not 700)"),
        },
        run: {
          status: 1,
          stderr: refusal("can be reached by other users (its mode is 755, not 700)"),
        },
      },
    });
  });

  it("is refused, saying so, when it would give the socket a path too long to open", async () => {
    const runtime = NodePath.join(home, "r".repeat(120));
    NodeFS.mkdirSync(NodePath.join(runtime, `un-${NodeOS.userInfo().uid}`), {
      recursive: true,
      mode: 0o700,
    });
    const env = { XDG_RUNTIME_DIR: runtime, UNBLOCK_HOME: NodePath.join(home, "long") };
    const served = await serveOnce(env);
    const ran = runThemes(env);
    const tooLong = expect.stringMatching(
      new RegExp(
        `^The kernel's socket would be ${runtime}/un-\\d+/\\w+\\.sock, \\d+ bytes, over the 10[37] this system allows\\. Set XDG_RUNTIME_DIR to a shorter folder\\.$`,
      ),
    );
    expect({ served, ran }).toEqual({
      served: { listened: false, stderr: tooLong },
      ran: { status: 1, stderr: tooLong },
    });
  });

  it("is the same for a home reached through a link, so a second kernel cannot start on its data", async () => {
    const link = `${home}-link`;
    NodeFS.symlinkSync(home, link);
    try {
      expect({
        serve: await serveOnce({ UNBLOCK_HOME: link }),
        run: runThemes({ UNBLOCK_HOME: link }),
      }).toEqual({
        serve: { listened: false, stderr: `A kernel is already running on ${socket()}.` },
        run: { status: 0, stderr: "" },
      });
    } finally {
      NodeFS.rmSync(link);
    }
  });
});

const crash = () => new Error("The stand-in kernel crashed.");
const outcome = (ran: { code: number | null; stdout: string; stderr: string }) => ({
  failed: ran.code !== 0,
  stdout: ran.stdout,
  saysWhy: ran.stderr.includes("The stand-in kernel crashed."),
});

describe("the command line", () => {
  it("loads no kernel code to run a command on a kernel", () => {
    const record = NodePath.join(home, "modules.txt");
    const ran = NodeChildProcess.spawnSync(
      process.execPath,
      [
        "--import",
        NodePath.join(REPO, "apps/cli/test/fixtures/record-modules.ts"),
        MAIN,
        "run",
        "themes.list",
      ],
      {
        env: { ...process.env, UNBLOCK_HOME: home, RECORD_MODULES_FILE: record },
        encoding: "utf8",
      },
    );
    const heavy = [
      "/packages/kernel/",
      "/@effect/sql-sqlite-node/",
      "/NodeHttpServer.",
      "/McpServer.",
      "/apps/cli/src/serve.ts",
      "/apps/cli/src/mcp.ts",
      "/apps/cli/src/remote.ts",
    ];
    const loaded = NodeFS.readFileSync(record, "utf8").split("\n");

    expect({
      status: ran.status,
      heavy: loaded.filter((url) => heavy.some((part) => url.includes(part))),
    }).toEqual({ status: 0, heavy: [] });
  });

  it("keeps stdout clean when a crash in the kernel's answer ends `un run` or `un watch`", async () => {
    const env = { UNBLOCK_HOME: NodePath.join(home, "crashing") };
    const crashingPaths = socketPaths(env.UNBLOCK_HOME);
    NodeFS.mkdirSync(crashingPaths.runDirectory, { recursive: true, mode: 0o700 });
    const crashing = RpcServer.layer(KernelRpcs).pipe(
      Layer.provide(
        KernelRpcs.toLayer({
          "kernel.hello": () => Effect.die(crash()),
          "command.list": () => Effect.die(crash()),
          "stream.list": () => Effect.die(crash()),
          "command.invoke": () => Effect.die(crash()),
          "stream.subscribe": () => Stream.die(crash()),
          "extension.list": () => Effect.die(crash()),
          "extension.watch": () => Stream.die(crash()),
          "kernel.status": () => Effect.die(crash()),
          "kernel.stop": () => Effect.die(crash()),
        }),
      ),
      Layer.provide(RpcServer.layerProtocolSocketServer),
      Layer.provide(serialization),
      Layer.provide(NodeSocketServer.layer({ path: crashingPaths.socket })),
    );
    const cli = (...args: ReadonlyArray<string>) =>
      new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
        const child = NodeChildProcess.spawn(process.execPath, [MAIN, ...args], {
          env: { ...process.env, ...env },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout!.on("data", (chunk) => {
          stdout += String(chunk);
        });
        child.stderr!.on("data", (chunk) => {
          stderr += String(chunk);
        });
        child.once("close", (code) => resolve({ code, stdout, stderr }));
      });

    const [ran, watched] = await Effect.runPromise(
      Effect.gen(function* () {
        yield* Layer.build(crashing);
        return yield* Effect.promise(() =>
          Promise.all([cli("run", "themes.list"), cli("watch", "settings.changes")]),
        );
      }).pipe(Effect.scoped),
    );

    expect({ run: outcome(ran), watch: outcome(watched) }).toEqual({
      run: { failed: true, stdout: "", saysWhy: true },
      watch: { failed: true, stdout: "", saysWhy: true },
    });
  });
});
