// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/testkit/KiroReplayFixtures.integration.test.ts
// at commit fc9d1b57cf517bac7375d82b9d6fffec1985aef0.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import { describe } from "@effect/vitest";

import { KiroOrchestratorReplayHarness } from "../Adapters/KiroAdapterV2.testkit.ts";
import { itRunsReplayFixtures, runReplayFixture } from "./ProviderReplayFixtures.ts";

describe("Kiro replay fixtures", () => {
  itRunsReplayFixtures("kiro", (input) =>
    runReplayFixture({ ...input, harness: KiroOrchestratorReplayHarness }).pipe(
      Effect.provide(NodeCrypto.layerSecureRandom),
    ),
  );
});
