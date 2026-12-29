// Ported from T3 Code (https://github.com/pingdotgg/t3code), packages/effect-codex-app-server/src/schema.ts
// at commit b8dbec2cb908aaee156880c5237606370132cce8.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/effect-codex-app-server/LICENSE-T3CODE.

export * from "./_generated/schema.gen.ts";
export * from "./_generated/meta.gen.ts";

// Mirrors codex_protocol::protocol::MAX_THREAD_GOAL_OBJECTIVE_CHARS, which the
// generated schema does not carry. Codex counts Unicode scalar values (Rust
// `chars()`), not UTF-16 code units.
export const MAX_THREAD_GOAL_OBJECTIVE_CHARS = 4_000;
