import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

import * as FakeOAuth from "../apps/cli/test/fake-mcp-oauth.ts";

const PROGRAM = join(import.meta.dirname, "../apps/cli/test/fixtures/fake-mcp/server.mjs");

/** What an agent of the person's has in its own file. */
const CLAUDE = {
  mcpServers: {
    linear: { type: "http", url: "https://mcp.linear.app/mcp" },
    recorder: {
      command: "no-such-recorder",
      args: ["--stdio"],
      env: { RECORDER_TOKEN: "hidden-recorder-token" },
    },
    events: { type: "sse", url: "https://events.example.com/sse" },
  },
};

const browserIn = (home) => join(home, "../mcp-browser");

/** `env` with a browser that only notes what it is asked to open. */
export function withoutBrowser(env, home) {
  const folder = browserIn(home);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "xdg-open"), `#!/bin/sh\nprintf '%s' "$1" > '${folder}/opened'\n`, {
    mode: 0o755,
  });
  return { ...env, PATH: folder + delimiter + env.PATH };
}

/** Manages the user's MCP servers in Settings, signing in to one as a person does. */
export async function checkMcpServers(tools) {
  const { run, passed, wait, gone, tap, input, capture, home } = tools;
  const notes = await FakeOAuth.start();
  const state = join(home, "../mcp-files");
  mkdirSync(state, { recursive: true });
  const folder = join(home, "../claude");
  mkdirSync(folder, { recursive: true });
  const claude = join(folder, ".claude.json");
  assert.ok(!existsSync(claude), "the journey's own home has no agent's file yet");
  writeFileSync(claude, JSON.stringify(CLAUDE));
  const elsewhere = {
    sentry: "https://mcp.sentry.dev/mcp",
    cloudflare: "https://docs.mcp.cloudflare.com/mcp",
    github: "https://api.githubcopilot.com/mcp/",
  };
  try {
    for (const [name, url] of Object.entries(elsewhere)) {
      await run("mcp-servers.set", { name, url, enabled: false });
    }
    await run("mcp-servers.set", {
      name: "files",
      command: process.execPath,
      args: [PROGRAM, state],
      enabled: true,
    });
    await run("mcp-servers.set", { name: "broken", command: "no-such-mcp-server", enabled: true });
    await run("mcp-servers.set", { name: "notes", url: notes.url, enabled: true });

    await tap("spaces");
    await tap("open-settings");
    await tap("settings-nav-mcp-servers");
    await wait({ key: "mcp-server-tools-files" });
    await wait({ key: "mcp-server-status-broken" });
    await wait({ key: "mcp-server-sign-in-notes" });
    await capture("mcp-servers");
    passed("Settings lists the MCP servers, their tools, one that fails and one to sign in to");

    await tap("mcp-server-sign-in-notes");
    await wait({ key: "mcp-server-open-browser-notes" });
    await capture("mcp-servers-signing-in");
    const page = readFileSync(join(browserIn(home), "opened"), "utf8");
    assert.ok(page.startsWith(notes.issuer), page);
    await fetch(await FakeOAuth.approve(page));
    await tap("mcp-server-tools-notes");
    await wait({ text: "Runs search." });
    await capture("mcp-servers-tools");
    passed("Signing in in the browser shows the server's tools");

    await tap("mcp-server-options-notes");
    await wait({ key: "mcp-server-sign-out" });
    await capture("mcp-servers-options");
    await tap("mcp-server-sign-out");
    await wait({ key: "mcp-server-sign-in-notes" });
    assert.equal(notes.seen.filter(({ at }) => at === "revoke").length, 2);
    passed("Signing out revokes the tokens and offers Sign in again");

    await tap("mcp-server-options-broken");
    await tap("mcp-server-remove");
    await wait({ key: "mcp-server-remove-dialog-confirm" });
    await capture("mcp-servers-remove");
    await tap("mcp-server-remove-dialog-confirm");
    await gone("mcp-server-broken");
    await tap("mcp-server-switch-files");
    await gone("mcp-server-tools-files");
    const { servers } = await run("mcp-servers.list", {});
    assert.deepEqual(servers.map(({ name, enabled }) => [name, enabled]).toSorted(), [
      ["cloudflare", false],
      ["files", false],
      ["github", false],
      ["notes", true],
      ["sentry", false],
    ]);
    await run("mcp-servers.remove", { name: "github" });
    await gone("mcp-server-github");
    passed("The row's switch and menu change the server, and the page follows the CLI");

    const fill = async (key, text) => {
      await tap(key);
      await input({ type: "type", text, every: 0 });
    };
    await tap("mcp-server-add");
    await wait({ key: "mcp-server-form" });
    await tap("mcp-form-save");
    await wait({ key: "mcp-form-name-error" });
    await fill("mcp-form-name", "tracker");
    await fill("mcp-form-command", process.execPath);
    for (const [index, argument] of [PROGRAM, state].entries()) {
      await tap("mcp-form-add-argument");
      await fill("mcp-form-arg-" + (index + 1), argument);
    }
    await tap("mcp-form-add-variable");
    await fill("mcp-form-name-3", "TRACKER_TOKEN");
    await fill("mcp-form-secret-value-3", "hidden-tracker-token");
    await capture("mcp-servers-add-command");
    await tap("mcp-form-kind-url");
    await tap("mcp-form-add-header");
    await tap("mcp-form-registration-manual");
    await fill("mcp-form-client-id", "unblock-desktop");
    await capture("mcp-servers-add-url");
    await tap("mcp-form-kind-command");
    await tap("mcp-form-save");
    await gone("mcp-server-form");
    await wait({ key: "mcp-server-tools-tracker" });
    passed("A server added in the form starts and lists its tools");

    await tap("mcp-server-options-tracker");
    await tap("mcp-server-edit");
    await wait({ key: "mcp-form-save" });
    await capture("mcp-servers-edit");
    await tap("mcp-form-add-variable");
    await fill("mcp-form-name-8", "TRACKER_MODE");
    await tap("mcp-form-secret-8");
    await fill("mcp-form-value-8", "fast");
    await tap("mcp-form-save");
    await gone("mcp-server-form");
    const kept = (await run("mcp-servers.list", {})).servers.find(({ name }) => name === "tracker");
    assert.deepEqual(kept.env, {
      TRACKER_TOKEN: { secret: "stored" },
      TRACKER_MODE: { value: "fast" },
    });
    assert.equal(kept.needs, undefined);
    passed("An edit keeps the secret nobody typed again");

    await wait({ key: "mcp-found-0-import" });
    await capture("mcp-servers-found");
    await tap("mcp-found-1-import");
    await wait({ key: "mcp-found-1-imported" });
    await capture("mcp-servers-imported");
    const recorder = (await run("mcp-servers.list", {})).servers.find(
      ({ name }) => name === "recorder",
    );
    assert.deepEqual(recorder.env, { RECORDER_TOKEN: { secret: "stored" } });
    assert.deepEqual(JSON.parse(readFileSync(claude, "utf8")), CLAUDE);
    passed("A server from Claude Code's own file is imported with its token as a secret");
    await input({ type: "key", name: "Escape" }, { type: "key-up", name: "Escape" });
  } finally {
    notes.stop();
    rmSync(claude, { force: true });
  }
}
