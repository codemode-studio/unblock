import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as HostProcess from "@unblock/orchestration-shared/HostProcess";
import { ProviderInstanceId } from "@unblock/orchestration-contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { descriptorFor, probe, settingsFor } from "../src/claude.ts";

const SCRATCH = NodeURL.fileURLToPath(new URL("../../../.scratch/tmp/", import.meta.url));

const defaults = { program: "claude", launchArguments: "", home: "" };
const made: Array<string> = [];
afterAll(() => {
  for (const folder of made) NodeFS.rmSync(folder, { recursive: true, force: true });
});

/** A folder holding a `claude` that answers `--version` and `auth status` as the script says. */
const fakePath = (script?: string) => {
  NodeFS.mkdirSync(SCRATCH, { recursive: true });
  const folder = NodeFS.mkdtempSync(NodePath.join(SCRATCH, "agent-claude-"));
  made.push(folder);
  if (script !== undefined) {
    NodeFS.writeFileSync(NodePath.join(folder, "claude"), `#!/bin/sh\n${script}\n`, {
      mode: 0o755,
    });
  }
  return folder;
};

const probeOn = (folder: string) =>
  probe(settingsFor(defaults)).pipe(
    Effect.provideService(HostProcess.Environment, { PATH: folder }),
    Effect.provideService(HostProcess.HomeDirectory, folder),
    Effect.provide(NodeServices.layer),
  );

describe("agent-claude settings", () => {
  it("carry the program, home folder and launch arguments a person chose", () => {
    const settings = settingsFor({
      program: " /opt/claude/bin/claude ",
      launchArguments: "--chrome",
      home: "~/.claude-work",
    });
    assert.deepStrictEqual(
      { binaryPath: settings.binaryPath, homePath: settings.homePath, args: settings.launchArgs },
      { binaryPath: "/opt/claude/bin/claude", homePath: "~/.claude-work", args: "--chrome" },
    );
  });

  it("applies custom instance identity fields to the provider descriptor", () => {
    const descriptor = descriptorFor(
      { version: "2.1.337", installed: true },
      {
        id: Schema.decodeSync(ProviderInstanceId)("claude-work"),
        name: "Claude (Work)",
        accentColor: "blue",
      },
    );
    assert.strictEqual(descriptor.id, "claude-work");
    assert.strictEqual(descriptor.driver, "claudeAgent");
    assert.strictEqual(descriptor.name, "Claude (Work)");
    assert.strictEqual(descriptor.accentColor, "blue");
    assert.strictEqual(descriptor.available, true);
  });
});

describe("the availability probe", () => {
  it.effect("says to install claude or set the program when it is not on PATH", () =>
    Effect.gen(function* () {
      const descriptor = descriptorFor(yield* probeOn(fakePath()));
      assert.strictEqual(descriptor.available, false);
      assert.strictEqual(
        descriptor.reason,
        "Claude Code (`claude`) is not on PATH. Install it, or set agent-claude.program to where it is.",
      );
    }),
  );

  it.effect("says how claude failed when it cannot run", () =>
    Effect.gen(function* () {
      const probed = yield* probeOn(fakePath(`echo "libc not found" >&2; exit 127`));
      assert.deepStrictEqual(probed, {
        version: null,
        installed: true,
        reason: "claude --version failed with exit code 127: libc not found",
      });
    }),
  );

  it.effect("names the account claude is signed in with", () =>
    Effect.gen(function* () {
      const probed = yield* probeOn(
        fakePath(`case "$1" in
  --version) echo "2.1.337 (Claude Code)" ;;
  auth) echo '{"loggedIn": true, "email": "me@monodrive.invalid", "subscriptionType": "max"}' ;;
esac`),
      );
      assert.deepStrictEqual(probed, {
        version: "2.1.337",
        installed: true,
        auth: { status: "authenticated", label: "Claude Max", email: "me@monodrive.invalid" },
      });
    }),
  );

  it.effect("says how to sign in when claude reports it is signed out", () =>
    Effect.gen(function* () {
      const probed = yield* probeOn(
        fakePath(`case "$1" in
  --version) echo "2.1.337 (Claude Code)" ;;
  auth) echo '{"loggedIn": false}'; exit 1 ;;
esac`),
      );
      assert.deepStrictEqual(probed, {
        version: "2.1.337",
        installed: true,
        auth: { status: "unauthenticated" },
        reason:
          "Claude Code is not signed in. Run `claude auth login` in a terminal, then agent-claude.refresh.",
      });
    }),
  );

  it.effect("expands a leading tilde in agent-claude.program when probing", () =>
    Effect.gen(function* () {
      const home = fakePath();
      const bin = NodePath.join(home, "bin");
      NodeFS.mkdirSync(bin, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(bin, "my-claude"),
        `#!/bin/sh
case "$1" in
  --version) echo "2.1.400 (Claude Code)" ;;
  auth) echo '{"loggedIn": true, "email": "tilde@monodrive.invalid", "subscriptionType": "pro"}' ;;
esac
`,
        { mode: 0o755 },
      );
      const probed = yield* probe(
        settingsFor({ program: "~/bin/my-claude", launchArguments: "", home: "" }),
      ).pipe(
        Effect.provideService(HostProcess.Environment, { PATH: "" }),
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provide(NodeServices.layer),
      );
      assert.deepStrictEqual(probed, {
        version: "2.1.400",
        installed: true,
        auth: { status: "authenticated", label: "Claude Pro", email: "tilde@monodrive.invalid" },
      });
    }),
  );
});
