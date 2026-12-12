// Ported from T3 Code (https://github.com/pingdotgg/t3code), packages/provider-fx/src/testing.ts
// at commit ecc3ba72778f1835c1d6df110f4080e387b8f282.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/provider-fx/LICENSE-T3CODE.

/**
 * fx internals the server's replay tests and fixture recorder drive directly.
 *
 * @module provider-fx/testing
 */
export { FX_DRIVER_KIND, makeFxAdapterV2 } from "./server/adapter.ts";
export {
  FX_ACP_CANCEL_BEHAVIOR,
  FX_SUPPORTED_RUNTIME_MODES,
  makeFxAcpRuntime,
} from "./server/acpSupport.ts";
