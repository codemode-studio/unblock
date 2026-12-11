import { describe, expect, it } from "vite-plus/test";

import {
  parseBudgetObjects,
  parseConstant,
  parseJsonNumbers,
  parseWireCeilings,
} from "./upstream.ts";

describe("reading upstream's budgets from its source", () => {
  it("takes the remote mode's wire and decoded ceilings per scenario", () => {
    const source = `
// Calibrated from measured baselines.
const SCENARIO_CEILINGS: Readonly<
  Record<WireTransportMode, Readonly<Record<WireScenarioId, WireMetricCeiling>>>
> = {
  remote: {
    "shell-snapshot-cold": { totalWireBytes: 2_900, totalDecodedBytes: 50_500 },
    "resume-idle-thread": { totalWireBytes: 500, totalDecodedBytes: 650 },
  },
  uncompressed: {
    "shell-snapshot-cold": { totalWireBytes: 51_000, totalDecodedBytes: 50_500 },
  },
};
const COMPOSITE_CEILINGS = { remote: { totalWireBytes: 488_500, totalDecodedBytes: 1 } };`;
    expect(parseWireCeilings(source)).toEqual({
      "shell-snapshot-cold": { wire: 2_900, decoded: 50_500 },
      "resume-idle-thread": { wire: 500, decoded: 650 },
    });
  });

  it("takes each budget object's numbers, nested ones by their key, and skips references", () => {
    const source = `
const TRANSFER_BUDGET = {
  totalWireBytes: 7_000,
  measuredTurnWebSocketMessages: 8,
} satisfies ProviderTransferBudget;
const SOCKET_BUDGETS = {
  // One ordinary turn replays in 11 KB.
  shortTurnResume: { decodedBytes: 13_000, messages: 1 },
  longTurnColdOpen: { decodedBytes: LONG_TURN_FINISHED_BUDGET.decodedBytes, messages: 1 },
};
const FLEET_SHELL_BUDGET = {
  decodedBytes: 55_000,
  rows: 27,
};`;
    expect(parseBudgetObjects(source)).toEqual({
      TRANSFER_BUDGET: { totalWireBytes: 7_000, measuredTurnWebSocketMessages: 8 },
      SOCKET_BUDGETS: {},
      "SOCKET_BUDGETS.shortTurnResume": { decodedBytes: 13_000, messages: 1 },
      "SOCKET_BUDGETS.longTurnColdOpen": { messages: 1 },
      FLEET_SHELL_BUDGET: { decodedBytes: 55_000, rows: 27 },
    });
  });

  it("takes a numeric constant and a JSON file's numbers", () => {
    expect(parseConstant("const MAX_SEND_BYTES = 1_024;\n", "MAX_SEND_BYTES")).toBe(1_024);
    expect(parseConstant("const OTHER = 3;", "MAX_SEND_BYTES")).toBeUndefined();
    expect(parseJsonNumbers('{ "mcpToolListJsonBytes": 64033, "note": "x" }')).toEqual({
      mcpToolListJsonBytes: 64_033,
    });
  });
});
