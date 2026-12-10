// Ported from T3 Code (https://github.com/pingdotgg/t3code), packages/shared/src/routineSpan.ts
// at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration-shared/LICENSE-T3CODE.

export const SLOW_ROUTINE_SPAN_NANOS = 10_000_000n;

/** Keep one in 256 even for fast, successful routine work. */
export const keepRoutineSample = (spanId: string) => spanId.endsWith("00");

export const ROUTINE_ATTRIBUTE = "ade.trace.routine";
/** Marks high-volume bookkeeping spans the local trace file may sample. SQLite spans count without it. */
export const routineSpan = { [ROUTINE_ATTRIBUTE]: true } as const;
