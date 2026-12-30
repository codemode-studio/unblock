import * as NodePath from "node:path";

import * as KernelClient from "@unblock/client";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vite-plus/test";

import * as FakeOAuth from "./fake-mcp-oauth.ts";
import { filesHolding } from "./files-holding.ts";
import { invoke, invokeAs, repository, scripted, start, why } from "./scripted-kernel.ts";

const SLOW = { timeout: 120_000 };

let kernel: Awaited<ReturnType<typeof start>>;

interface Listed {
  readonly name: string;
  readonly auth?: string;
  readonly toolCount?: number;
  readonly error?: string;
}
interface All {
  readonly servers: ReadonlyArray<Listed>;
}
interface Tools {
  readonly servers: ReadonlyArray<{ readonly toolCount: number; readonly error?: string }>;
}

const fake = async () => {
  const made = await FakeOAuth.start();
  onTestFinished(made.stop);
  return made;
};

const add = (name: string, url: string, extra: object = {}) =>
  invoke("mcp-servers.set", { name, url, enabled: true, ...extra });

/** What the stream of servers says of one, once `done` holds. */
const heard = (name: string, done: (server: Listed) => boolean) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    return yield* client["stream.subscribe"]({ id: "mcp-servers.all", input: {} }).pipe(
      Stream.flatMap(({ item }) =>
        Stream.fromIterable((item as All).servers.filter((each) => each.name === name)),
      ),
      Stream.filter(done),
      Stream.runHead,
      Effect.map((found) => (found._tag === "Some" ? found.value : undefined)),
    );
  });

const page = (name: string) =>
  Effect.map(invoke<{ url: string }>("mcp-servers.signIn", { name }), ({ url }) => url);

const signIn = (name: string) =>
  Effect.gen(function* () {
    const opened = yield* page(name);
    const back = yield* Effect.promise(() => FakeOAuth.approve(opened));
    yield* Effect.promise(() => fetch(back));
    return yield* heard(name, ({ auth }) => auth !== "signing-in");
  });

const listTools = (name: string) =>
  Effect.map(invoke<Tools>("mcp-servers.tools", { server: name }), ({ servers }) => servers[0]);

const secretsFolder = () => NodePath.join(kernel.home, "spaces", "default", "secrets");

const holding = (values: ReadonlyArray<string>) =>
  values.flatMap((value) => filesHolding(kernel.home, value));

beforeAll(async () => {
  kernel = await start("mcp-sign-in-", { UNBLOCK_LOG_LEVEL: "debug" });
  repository(NodePath.join(kernel.home, "monodrive"));
}, SLOW.timeout);

afterAll(() => kernel?.stop());

describe("signing in to an MCP server", () => {
  it(
    "signs in in the browser, sends the token only to the server and revokes it on sign-out",
    SLOW,
    async () => {
      const notes = await fake();
      const said = await kernel.run(
        Effect.gen(function* () {
          yield* add("notes", notes.url);
          const refused = yield* listTools("notes");
          const needed = yield* heard("notes", ({ auth }) => auth === "needed");
          const signedIn = yield* signIn("notes");
          const listing = yield* listTools("notes");
          const { threadId } = yield* invoke<{ threadId: string }>("threads.create", {
            folder: NodePath.join(kernel.home, "monodrive"),
            modelSelection: scripted,
            accessMode: "auto",
            workspace: { type: "folder" },
          });
          const called = yield* invoke<{ text: string }>("mcp-servers.call", {
            server: "notes",
            tool: "config",
            threadId,
          });
          const all = yield* invoke<All>("mcp-servers.list", {});
          return { refused, needed, signedIn, listing, called, all };
        }),
      );
      const kept = holding(notes.issued);

      expect(said.refused?.error).toBe(
        "notes needs a person to sign in, in Settings under Tools & MCP or with mcp-servers.signIn.",
      );
      expect(said.needed).toMatchObject({ auth: "needed" });
      expect(said.signedIn).toMatchObject({ auth: "signed-in" });
      expect(said.listing).toMatchObject({ toolCount: 2 });
      expect(said.called.text).toMatch(/^config was sent (?!access)/);
      const asked = notes.seen.find(({ at }) => at === "authorize");
      const redeemed = notes.seen.find(({ at }) => at === "token");
      expect(asked?.fields).toMatchObject({ resource: notes.url, scope: "notes.read" });
      expect(redeemed?.fields).toMatchObject({ resource: notes.url });
      expect(notes.seen).toContainEqual({ at: "register", fields: { type: "native" } });

      expect(kept.length).toBeGreaterThan(0);
      expect(kept.filter((path) => !path.startsWith(secretsFolder()))).toEqual([]);

      const out = await kernel.run(
        Effect.gen(function* () {
          const answer = yield* invoke("mcp-servers.signOut", { name: "notes" });
          return {
            answer,
            now: yield* heard("notes", () => true),
            after: yield* listTools("notes"),
          };
        }),
      );

      expect(out.answer).toEqual({ revoked: true });
      expect(out.now).toMatchObject({ auth: "needed" });
      expect(out.after?.error).toContain("needs a person to sign in");
      expect(
        notes.seen.flatMap(({ at, fields }) => (at === "revoke" ? [fields.token] : [])),
      ).toEqual([expect.stringMatching(/^refresh-/), expect.stringMatching(/^access-/)]);
      expect(holding(notes.issued)).toEqual([]);
      const text = JSON.stringify([said, out, kernel.log]);
      expect(notes.issued.filter((value) => text.includes(value))).toEqual([]);
    },
  );

  it("renews a token that ends, and asks a person again once it can't", SLOW, async () => {
    const wiki = await fake();
    wiki.options.expiresIn = 5;
    const said = await kernel.run(
      Effect.gen(function* () {
        yield* add("wiki", wiki.url);
        yield* signIn("wiki");
        const renewed = yield* listTools("wiki");
        wiki.options.expiresIn = 3600;
        yield* listTools("wiki");
        yield* Effect.sync(wiki.expire);
        const recovered = yield* listTools("wiki");
        yield* Effect.sync(() => {
          wiki.expire();
          wiki.options.refusesRefresh = true;
        });
        const ended = yield* listTools("wiki");
        return { renewed, recovered, ended, now: yield* heard("wiki", () => true) };
      }),
    );

    expect(said.renewed).toMatchObject({ toolCount: 2 });
    expect(said.recovered).toMatchObject({ toolCount: 2 });
    expect(said.ended?.error).toContain("wiki needs a person to sign in");
    expect(said.now).toMatchObject({ auth: "needed" });
    expect(
      wiki.seen
        .filter(({ fields }) => fields.grant_type === "refresh_token")
        .map(({ fields }) => fields.resource),
    ).toContain(wiki.url);
    expect(holding(wiki.issued)).toEqual([]);
  });

  it("refuses an answer with another state or from another service", SLOW, async () => {
    const forum = await fake();
    const said = await kernel.run(
      Effect.gen(function* () {
        yield* add("forum", forum.url);
        const opened = yield* page("forum");
        const back = yield* Effect.promise(() => FakeOAuth.approve(opened));
        const forged = new URL(back);
        forged.searchParams.set("state", "a-state-of-someone-else");
        const wrongState = yield* Effect.promise(() => fetch(forged));
        const still = yield* heard("forum", () => true);
        const other = new URL(back);
        other.searchParams.set("iss", "https://evil.example.com");
        const wrongIssuer = yield* Effect.promise(() => fetch(other));
        const ended = yield* heard("forum", ({ error }) => error !== undefined);
        return { wrongState: wrongState.status, wrongIssuer: wrongIssuer.status, still, ended };
      }),
    );

    expect(said).toMatchObject({
      wrongState: 400,
      wrongIssuer: 400,
      still: { auth: "signing-in" },
      ended: {
        error:
          "Signing in to forum was answered by another service than the one it started at, so it was refused.",
      },
    });
    expect(forum.seen.filter(({ at }) => at === "token")).toEqual([]);
  });

  it("signs in as an app a person registered, keeping its secret", SLOW, async () => {
    const files = await fake();
    Object.assign(files.options, { service: { registration_endpoint: undefined } });
    const clientSecret = files.register("unblock-app");
    const said = await kernel.run(
      Effect.gen(function* () {
        yield* add("files", files.url);
        const unregistered = yield* why(page("files"));
        yield* add("files", files.url, {
          clientId: "unblock-app",
          clientSecret: { secret: clientSecret },
        });
        const signedIn = yield* signIn("files");
        yield* add("files", files.url, {
          clientId: "unblock-app",
          clientSecret: { secret: "stored" },
          readOnlyTools: ["search"],
        });
        const kept = yield* listTools("files");
        const all = yield* invoke<All>("mcp-servers.list", {});
        return { unregistered, signedIn, kept, all };
      }),
    );

    expect(said.unregistered).toContain("give its client ID in Settings under Tools & MCP");
    expect(said.signedIn).toMatchObject({
      auth: "signed-in",
      client: { id: "unblock-app", issuer: files.issuer, secret: "stored" },
    });
    expect(said.kept).toMatchObject({ toolCount: 2 });
    expect(JSON.stringify(said)).not.toContain(clientSecret);
    expect(holding([clientSecret]).filter((file) => !file.startsWith(secretsFolder()))).toEqual([]);

    await kernel.run(invoke("mcp-servers.remove", { name: "files" }));
    expect(holding([clientSecret])).toEqual([]);
  });

  it("starts at no service it can't trust, and for nobody but a person here", SLOW, async () => {
    const tasks = await fake();
    const told = (service: object, resource: object = {}) =>
      Effect.suspend(() => {
        Object.assign(tasks.options, { service, resource });
        return why(page("tasks"));
      });
    const said = await kernel.run(
      Effect.gen(function* () {
        yield* add("tasks", tasks.url);
        return {
          plain: yield* told({ code_challenge_methods_supported: ["plain"] }),
          issuer: yield* told({ issuer: "https://login.example.com" }),
          resource: yield* told({}, { resource: "https://api.example.com/mcp" }),
          http: yield* told({}, { authorization_servers: ["http://login.example.com"] }),
          token: yield* told({ token_endpoint: "http://login.example.com/token" }),
          automation: yield* why(
            invokeAs({ level: "full-access", who: "automation" }, "mcp-servers.signIn", {
              name: "tasks",
            }),
          ),
        };
      }),
    );

    expect(said).toEqual({
      plain: expect.stringContaining("doesn't support PKCE with S256"),
      issuer: expect.stringContaining("says it is another service"),
      resource: expect.stringContaining("says its sign-in is for another address"),
      http: expect.stringContaining("http://login.example.com"),
      token: expect.stringContaining("http://login.example.com"),
      automation: expect.stringContaining("Only a person at the computer a server is on"),
    });
    expect(tasks.seen.filter(({ at }) => at !== "mcp")).toEqual([]);
  });
});
