import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { shellSays } from "./verify-terminal.mjs";

const CODE = "the-code";

/** A Claude Code that is signed out until its own login reads the right code. */
const installClaude = (home) => {
  const signedIn = join(home, "signed-in");
  const program = join(home, "claude");
  mkdirSync(home, { recursive: true });
  writeFileSync(
    program,
    `#!/bin/sh
case "$*" in
  --version) echo "2.1.337 (Claude Code)" ;;
  "auth login"*)
    echo "Opening browser to sign in…"
    echo "If the browser didn't open, visit: https://claude.example/oauth/authorize?code=true"
    echo
    printf "Paste code here if prompted > "
    read code
    if [ "$code" != "${CODE}" ]; then echo "Login failed: Invalid code"; exit 1; fi
    touch "${signedIn}"
    echo "Login successful." ;;
  auth*) if [ -e "${signedIn}" ]; then echo '{"loggedIn":true}'; else echo '{"loggedIn":false}'; exit 1; fi ;;
esac
`,
    { mode: 0o755 },
  );
  return program;
};

/**
 * Signs in to Claude Code as a person does: in its own program, in a terminal over Settings.
 * `run` and `home` belong to the machine it runs on, and `machine` picks a linked one in Settings.
 */
export async function checkSignIn(tools) {
  const { run, passed, wait, gone, tap, input, capture, home, machine } = tools;
  const enter = (code) =>
    input(
      { type: "type", text: code, every: 0 },
      { type: "key", name: "Enter" },
      { type: "key-up", name: "Enter" },
    );
  const prompted = () =>
    shellSays(run, { threadId: "sign-in:claudeAgent" }, /Paste code here if prompted >/);
  const claude = async () =>
    JSON.parse(await run("threads.providers")).find((provider) => provider.id === "claudeAgent");

  await run("settings.set", {
    id: "agent-claude.program",
    value: installClaude(join(home, "claude-signed-out")),
  });
  await run("agent-claude.refresh");
  assert.equal((await claude()).auth.status, "unauthenticated");

  await tap("spaces");
  await tap("open-settings");
  await tap("settings-nav-providers");
  if (machine) {
    await tap("settings-machine");
    await tap(machine);
  }
  await tap("provider-claudeAgent");
  await wait({ key: "provider-sign-in" });
  await capture("sign-in-signed-out");
  await tap("provider-sign-in");
  await wait({ key: "terminal-view" });
  await prompted();
  await capture("sign-in-terminal");
  await enter("wrong");
  await wait({ key: "terminal-restart" });
  await capture("sign-in-failed");
  assert.equal((await claude()).auth.status, "unauthenticated");
  passed("A refused code leaves the agent signed out and offers another try");

  await tap("terminal-restart");
  await gone("terminal-restart");
  await prompted();
  await enter(CODE);
  await gone("provider-sign-in-terminal");
  await gone("provider-sign-in");
  await capture("sign-in-done");
  assert.notEqual((await claude()).auth.status, "unauthenticated");
  passed("Claude Code's own login signs it in, and its terminal closes");

  await run("settings.reset", { id: "agent-claude.program" });
  await input({ type: "key", name: "Escape" }, { type: "key-up", name: "Escape" });
  await gone("settings-nav-providers");
}
