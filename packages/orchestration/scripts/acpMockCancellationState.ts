// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/scripts/acpMockCancellationState.ts
// at commit ecc3ba72778f1835c1d6df110f4080e387b8f282.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

export function beginAcpMockPrompt(cancelledSessions: Set<string>, sessionId: string): void {
  cancelledSessions.delete(sessionId);
}
