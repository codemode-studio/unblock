import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

import * as FakeOAuth from "../apps/cli/test/fake-mcp-oauth.ts";

const PROGRAM = join(import.meta.dirname, "../apps/cli/test/fixtures/fake-mcp/server.mjs");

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
    await input({ type: "key", name: "Escape" }, { type: "key-up", name: "Escape" });
  } finally {
    notes.stop();
  }
}
