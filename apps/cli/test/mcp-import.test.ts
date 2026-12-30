import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { filesHolding } from "./files-holding.ts";
import { invoke, invokeAs, start, why } from "./scripted-kernel.ts";

const SLOW = { timeout: 120_000 };
const SCRATCH = NodePath.join(import.meta.dirname, "../../../.scratch/tmp");

interface Found {
  readonly id: string;
  readonly agent: string;
  readonly name: string;
  readonly imported?: string;
  readonly problem?: string;
}
interface Listed {
  readonly name: string;
  readonly enabled: boolean;
  readonly needs?: ReadonlyArray<string>;
}

let kernel: Awaited<ReturnType<typeof start>>;
let person: string;

const HIDDEN = [
  "hidden-notes-1",
  "hidden-path-2",
  "hidden-codex-3",
  "hidden-args-4",
  "hidden-env-5",
];

const CLAUDE = `{
  // Written by hand.
  "mcpServers": {
    "My Notes": {
      "command": "no-such-notes", "args": ["--stdio"],
      "env": { "NOTES_TOKEN": "${HIDDEN[0]}", "NOTES_KEY": "\${NOT_SET_HERE}" },
    },
    "events": { "type": "sse", "url": "https://events.example.com/sse" },
    "private": { "type": "http", "url": "https://private.example.com/mcp?key=${HIDDEN[1]}" }
  },
  "projects": {
    "HOME/unblock": { "mcpServers": { "only-here": { "command": "no-such-only-here" } } }
  }
}`;
const CODEX = `
[mcp_servers.linear]
url = "https://mcp.example.com/linear"
http_headers = { "X-Key" = "${HIDDEN[2]}", Accept = "text/html" }
bearer_token_env_var = "IMPORT_TEST_TOKEN"
enabled = false

[mcp_servers.leaky]
command = "no-such-leaky"
args = ["--token", "${HIDDEN[3]}"]
`;
const GROK = `
[mcp_servers.notes]
command = "no-such-notes"
args = ["--stdio"]
`;

const write = (path: string, text: string) => {
  const file = NodePath.join(person, path);
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  NodeFS.writeFileSync(file, text.replace("HOME", person));
  return file;
};

const find = Effect.map(
  invoke<{ servers: ReadonlyArray<Found> }>("mcp-servers.found", {}),
  ({ servers }) => servers,
);
const importing = (id: string) => invoke<Listed>("mcp-servers.import", { id });
const named = (servers: ReadonlyArray<Found>, name: string) =>
  servers.find((each) => each.name === name)?.id ?? "";

beforeAll(async () => {
  NodeFS.mkdirSync(SCRATCH, { recursive: true });
  person = NodeFS.mkdtempSync(NodePath.join(SCRATCH, "mcp-import-person-"));
  write(".claude.json", CLAUDE);
  write(".codex/config.toml", CODEX);
  write(".grok/config.toml", GROK);
  kernel = await start("mcp-import-", {
    HOME: person,
    // None of the agents themselves is started, or looks after its file.
    PATH: [NodePath.dirname(process.execPath), "/usr/bin", "/bin"].join(NodePath.delimiter),
    CLAUDE_CONFIG_DIR: "",
    CODEX_HOME: "",
    GROK_HOME: "",
    IMPORT_TEST_TOKEN: HIDDEN[4]!,
  });
}, SLOW.timeout);

afterAll(async () => {
  await kernel?.stop();
  if (person) NodeFS.rmSync(person, { recursive: true, force: true });
});

describe("the MCP servers of other agents", () => {
  it("are found without a value of theirs, and only by a person here", SLOW, async () => {
    const { found, refused } = await kernel.run(
      Effect.gen(function* () {
        return {
          found: yield* find,
          refused: yield* why(
            invokeAs({ level: "full-access", who: "automation" }, "mcp-servers.found", {}),
          ),
        };
      }),
    );
    expect(found.map(({ id: _id, ...server }) => server)).toEqual([
      { agent: "Claude Code", name: "My Notes", command: "no-such-notes --stdio" },
      {
        agent: "Claude Code",
        name: "events",
        problem: "Unblock doesn’t use SSE servers",
      },
      { agent: "Claude Code", name: "private", origin: "https://private.example.com" },
      {
        agent: "Claude Code",
        name: "only-here",
        command: "no-such-only-here",
        folder: "~/unblock",
      },
      { agent: "Codex", name: "linear", origin: "https://mcp.example.com" },
      {
        agent: "Codex",
        name: "leaky",
        problem:
          "Its command has a secret or a variable in it. Add it with the secret as an environment variable",
      },
      { agent: "Grok", name: "notes", command: "no-such-notes --stdio" },
    ]);
    expect(HIDDEN.filter((value) => JSON.stringify(found).includes(value))).toEqual([]);
    expect(refused).toContain("Only a person at this computer");
  });

  it("come in with their values as secrets, leaving the agents' files alone", SLOW, async () => {
    const files = [".claude.json", ".codex/config.toml", ".grok/config.toml"].map((file) =>
      NodePath.join(person, file),
    );
    const before = files.map((file) => NodeFS.readFileSync(file, "utf8"));
    const { notes, linear, after, twice, leaky, secret } = await kernel.run(
      Effect.gen(function* () {
        const found = yield* find;
        return {
          notes: yield* importing(named(found, "My Notes")),
          secret: yield* importing(named(found, "private")),
          only: yield* importing(named(found, "only-here")),
          linear: yield* importing(named(found, "linear")),
          after: yield* find,
          twice: yield* why(importing(named(found, "notes"))),
          leaky: yield* why(importing(named(found, "leaky"))),
        };
      }),
    );
    const stored = { secret: "stored" };
    expect(notes).toMatchObject({
      name: "my-notes",
      enabled: true,
      env: { NOTES_TOKEN: stored, NOTES_KEY: stored },
      needs: ["NOTES_KEY"],
    });
    expect(secret).toMatchObject({ url: { ...stored, origin: "https://private.example.com" } });
    expect(linear).toMatchObject({
      enabled: false,
      headers: { "x-key": stored, authorization: stored },
    });
    expect(linear).not.toHaveProperty("needs");
    expect(after.map(({ name, imported }) => [name, imported])).toEqual([
      ["My Notes", "my-notes"],
      ["events", undefined],
      ["private", "private"],
      ["only-here", "only-here"],
      ["linear", "linear"],
      ["leaky", undefined],
      ["notes", "my-notes"],
    ]);
    expect(twice).toContain("You already have this server, as my-notes.");
    expect(leaky).toContain("Its command has a secret");

    expect(files.map((file) => NodeFS.readFileSync(file, "utf8"))).toEqual(before);
    const secrets = NodePath.join(kernel.home, "spaces", "default", "secrets");
    const kept = [HIDDEN[0]!, HIDDEN[1]!, HIDDEN[2]!, HIDDEN[4]!];
    for (const value of kept) {
      const holding = filesHolding(kernel.home, value);
      expect(holding.length, value).toBeGreaterThan(0);
      expect(holding.filter((file) => !file.startsWith(secrets))).toEqual([]);
    }
  });

  it("are looked at again when a file changed since", SLOW, async () => {
    const gone = await kernel.run(
      Effect.gen(function* () {
        const found = yield* find;
        yield* Effect.sync(() => write(".grok/config.toml", GROK.replace("--stdio", "--other")));
        return yield* why(importing(named(found, "notes")));
      }),
    );
    expect(gone).toContain("Look again.");
  });
});
