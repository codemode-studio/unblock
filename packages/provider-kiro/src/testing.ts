// Ported from T3 Code (https://github.com/pingdotgg/t3code), packages/provider-kiro/src/testing.ts
// at commit ecc3ba72778f1835c1d6df110f4080e387b8f282.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/provider-kiro/LICENSE-T3CODE.

export { KIRO_PROVIDER, makeKiroAdapterV2, type KiroAdapterV2Options } from "./server/adapter.ts";
export {
  kiroApprovalOptions,
  kiroAutopilotValue,
  kiroPermissionDisposition,
  makeKiroAcpRuntime,
} from "./server/acpSupport.ts";
export { checkKiroProviderStatus } from "./server/status.ts";
