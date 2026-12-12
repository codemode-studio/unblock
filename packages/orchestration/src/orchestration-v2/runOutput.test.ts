// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/runOutput.test.ts
// at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import { checkOutput, outputRequestProblem } from "./runOutput.ts";

const open = { type: "object", properties: { verdict: { type: "string" } }, required: ["verdict"] };
const closed = { ...open, additionalProperties: false };

it.effect("a closed schema turns down a key it does not name, and an open one keeps it", () =>
  Effect.gen(function* () {
    const extra = '{"verdict":"merge","note":"kept"}';
    assert.deepStrictEqual(yield* checkOutput(open, extra), Result.succeed(JSON.parse(extra)));
    const rejected = yield* checkOutput(closed, extra);
    assert.isTrue(Result.isFailure(rejected));
    assert.isTrue(Result.isSuccess(yield* checkOutput(closed, '{"verdict":"merge"}')));
  }),
);

it.effect("a schema that refers back to itself without end is refused, never a crash", () =>
  Effect.gen(function* () {
    const endless = { $defs: { A: { $ref: "#/$defs/A" } } };
    assert.isNotNull(outputRequestProblem({ ...endless, $ref: "#/$defs/A" }, { text: "go" }));
    const onlyDeeper = {
      ...endless,
      anyOf: [{ type: "null" }, { type: "object", properties: { a: { $ref: "#/$defs/A" } } }],
    };
    assert.isNull(outputRequestProblem(onlyDeeper, { text: "go" }));
    assert.isTrue(Result.isFailure(yield* checkOutput(onlyDeeper, '{"a":1}')));
  }),
);

it("a pattern is refused as not supported", () => {
  assert.include(
    outputRequestProblem({ type: "string", pattern: "^a$" }, { text: "go" }),
    "`pattern` is not supported",
  );
});
