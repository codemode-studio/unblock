// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/claude-history-worker.ts
// at commit 2623dbd0db00159e7a35cfc05083456140dd3a5b.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import { loadGivenClaudeSdk } from "./host/claude-sdk-location.ts";

loadGivenClaudeSdk();
const { runClaudeHistoryWorker } = await import("./claudeHistoryWorker.ts");

const [method, sessionId, rawOptions] = process.argv.slice(2);
await runClaudeHistoryWorker(method, sessionId, rawOptions);
