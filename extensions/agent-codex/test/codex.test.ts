import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as HostProcess from "@unblock/orchestration-shared/HostProcess";
import { ProviderInstanceId } from "@unblock/orchestration-contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { catalogModels, descriptorFor, probe, settingsFor } from "../src/codex.ts";

const SCRATCH = NodeURL.fileURLToPath(new URL("../../../.scratch/tmp/", import.meta.url));
const FAKE_CODEX = NodeURL.fileURLToPath(
  new URL("../../../apps/cli/test/fixtures/fake-codex/codex", import.meta.url),
);
const NODE_FOLDER = NodePath.dirname(process.execPath);

const made: Array<string> = [];
afterAll(() => {
  for (const folder of made) NodeFS.rmSync(folder, { recursive: true, force: true });
});

const scratchFolder = () => {
  NodeFS.mkdirSync(SCRATCH, { recursive: true });
  const folder = NodeFS.mkdtempSync(NodePath.join(SCRATCH, "agent-codex-"));
  made.push(folder);
  return folder;
};

/** Probes the fake codex, in a state made of the named flag files. */
const probeFake = (program: string, ...flags: ReadonlyArray<string>) => {
  const state = scratchFolder();
  for (const flag of flags) NodeFS.writeFileSync(NodePath.join(state, flag), "");
  return probe(settingsFor({ program, launchArguments: "", home: "" })).pipe(
    Effect.scoped,
    Effect.provideService(HostProcess.Environment, {
      PATH: NODE_FOLDER,
      HOME: state,
      CODEX_HOME: NodePath.join(state, "home"),
      FAKE_CODEX_STATE: state,
    }),
    Effect.provideService(HostProcess.HomeDirectory, state),
    Effect.provide(NodeServices.layer),
  );
};

describe("the availability probe", () => {
  it.effect("says to install codex or set the program when it is not on PATH", () =>
    Effect.gen(function* () {
      const descriptor = descriptorFor(yield* probeFake("codex"));
      assert.strictEqual(descriptor.available, false);
      assert.strictEqual(
        descriptor.reason,
        "Codex (`codex`) is not on PATH. Install it, or set agent-codex.program to where it is.",
      );
      assert.deepStrictEqual(descriptor.models, catalogModels);
    }),
  );

  it.effect("says how to sign in when codex reports it is signed out", () =>
    Effect.gen(function* () {
      const probed = yield* probeFake(FAKE_CODEX, "signed-out");
      assert.strictEqual(
        probed.reason,
        `Codex is not signed in. Run \`${FAKE_CODEX} login\` in a terminal, then agent-codex.refresh.`,
      );
    }),
  );

  it.effect("says what failed when codex cannot run", () =>
    Effect.gen(function* () {
      const probed = yield* probeFake(FAKE_CODEX, "broken");
      assert.match(probed.reason ?? "", /^Codex app-server provider probe failed: /);
    }),
  );

  it("applies custom instance identity fields to the provider descriptor", () => {
    const descriptor = descriptorFor(
      { version: "0.200.0", installed: true, models: catalogModels },
      {
        id: Schema.decodeSync(ProviderInstanceId)("codex-work"),
        name: "Codex (Work)",
        accentColor: "green",
      },
    );
    assert.strictEqual(descriptor.id, "codex-work");
    assert.strictEqual(descriptor.driver, "codex");
    assert.strictEqual(descriptor.name, "Codex (Work)");
    assert.strictEqual(descriptor.accentColor, "green");
    assert.strictEqual(descriptor.available, true);
  });

  it.effect("expands a leading tilde in agent-codex.program when probing", () =>
    Effect.gen(function* () {
      const home = scratchFolder();
      const bin = NodePath.join(home, "bin");
      NodeFS.mkdirSync(bin, { recursive: true });
      const target = NodePath.join(bin, "my-codex");
      NodeFS.symlinkSync(FAKE_CODEX, target);
      const probed = yield* probe(
        settingsFor({ program: "~/bin/my-codex", launchArguments: "", home: "~/.codex-work" }),
      ).pipe(
        Effect.scoped,
        Effect.provideService(HostProcess.Environment, {
          PATH: NODE_FOLDER,
          HOME: home,
          FAKE_CODEX_STATE: home,
        }),
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provide(NodeServices.layer),
      );
      assert.strictEqual(probed.installed, true);
      assert.strictEqual(probed.version, "0.200.0");
      assert.strictEqual(probed.reason, undefined);
    }),
  );
});
