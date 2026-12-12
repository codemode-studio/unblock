import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as HostProcess from "@unblock/orchestration-shared/HostProcess";
import * as CodexAdapterV2 from "@unblock/orchestration/orchestration-v2/Adapters/CodexAdapterV2";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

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

describe("agent-codex settings", () => {
  it("leave Codex's own program, home and arguments alone by default", () => {
    const settings = settingsFor({ program: "codex", launchArguments: "", home: "" });
    assert.deepStrictEqual(
      { binaryPath: settings.binaryPath, homePath: settings.homePath, args: settings.launchArgs },
      { binaryPath: "codex", homePath: "", args: "" },
    );
  });
});

describe("the availability probe", () => {
  it.effect("finds a signed-in codex and offers the models it lists", () =>
    Effect.gen(function* () {
      const descriptor = descriptorFor(yield* probeFake(FAKE_CODEX));
      assert.strictEqual(descriptor.reason, undefined);
      assert.strictEqual(descriptor.available, true);
      assert.deepStrictEqual(
        descriptor.models?.map((model) => model.slug),
        ["gpt-6-luna"],
      );
    }),
  );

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
});

describe("the descriptor", () => {
  it("offers the capabilities the Codex adapter reports", () => {
    const descriptor = descriptorFor({ version: null, models: catalogModels });
    assert.deepStrictEqual(descriptor.capabilities, CodexAdapterV2.CodexProviderCapabilitiesV2);
    assert.strictEqual(descriptor.id, CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID);
    assert.strictEqual(descriptor.driver, CodexAdapterV2.CODEX_DRIVER_KIND);
  });
});
