import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as HostProcess from "@unblock/orchestration-shared/HostProcess";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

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

const signedIn = `case "$1" in
  --version) echo "2.1.337 (Claude Code)" ;;
  auth) echo '{"loggedIn": true}' ;;
esac`;

const probeOn = (folder: string) =>
  probe(settingsFor(defaults)).pipe(
    Effect.provideService(HostProcess.Environment, { PATH: folder }),
    Effect.provideService(HostProcess.HomeDirectory, folder),
    Effect.provide(NodeServices.layer),
  );

describe("agent-claude settings", () => {
  it("leave Claude Code's own program, home and arguments alone by default", () => {
    const settings = settingsFor(defaults);
    assert.deepStrictEqual(
      { binaryPath: settings.binaryPath, homePath: settings.homePath, args: settings.launchArgs },
      { binaryPath: "claude", homePath: "", args: "" },
    );
  });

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
});

describe("the availability probe", () => {
  it.effect("finds a signed-in claude on PATH and offers the models its version runs", () =>
    Effect.gen(function* () {
      const descriptor = descriptorFor(yield* probeOn(fakePath(signedIn)));
      assert.strictEqual(descriptor.available, true);
      assert.strictEqual(descriptor.reason, undefined);
      assert.isTrue(descriptor.models?.some((model) => model.slug === "claude-haiku-5-5"));
    }),
  );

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
});
