// Ported from T3 Code (https://github.com/pingdotgg/t3code), packages/provider-core/src/server/textGenerationPolicy.ts
// at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/provider-core/LICENSE-T3CODE.

import * as Schema from "effect/Schema";

export const TextGenerationPolicyKind = Schema.Literals([
  "default",
  "conventional_commits",
  "repo_conventions",
  "custom",
]);
export type TextGenerationPolicyKind = typeof TextGenerationPolicyKind.Type;

export const TextGenerationPolicy = Schema.Struct({
  kind: TextGenerationPolicyKind,
  commitInstructions: Schema.optional(Schema.String),
  changeRequestInstructions: Schema.optional(Schema.String),
  branchInstructions: Schema.optional(Schema.String),
  inferRepositoryConventions: Schema.Boolean,
});
export type TextGenerationPolicy = typeof TextGenerationPolicy.Type;
