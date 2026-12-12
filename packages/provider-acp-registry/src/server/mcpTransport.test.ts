// Ported from T3 Code (https://github.com/pingdotgg/t3code), packages/provider-acp-registry/src/server/mcpTransport.test.ts
// at commit ecc3ba72778f1835c1d6df110f4080e387b8f282.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/provider-acp-registry/LICENSE-T3CODE.

import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { AcpRegistrySettings } from "../settings.ts";
import { prefersHttpMcpTransport } from "./mcpTransport.ts";

const decodeSettings = Schema.decodeSync(AcpRegistrySettings);

const local = (commandPath: string, commandArgs: string[] = []) =>
  decodeSettings({ source: "local", commandPath, commandArgs });

describe("prefersHttpMcpTransport", () => {
  it("uses HTTP for the vendored Command Code launcher", () => {
    expect(
      prefersHttpMcpTransport(
        local("C:\\Users\\me\\.un\\bin\\cmdcode\\node.exe", [
          "C:\\Users\\me\\.un\\bin\\cmdcode\\node_modules\\command-code\\dist\\index.mjs",
          "acp",
        ]),
      ),
    ).toBe(true);
    expect(
      prefersHttpMcpTransport(
        local("C:\\tools\\node.exe", ["C:\\src\\command-code\\dist\\cli.mjs", "acp"]),
      ),
    ).toBe(true);
  });

  it("keeps the stdio bridge for other local agents", () => {
    expect(
      prefersHttpMcpTransport(
        local("C:\\tools\\node.exe", ["C:\\tools\\some-other-agent\\dist\\index.mjs", "acp"]),
      ),
    ).toBe(false);
    expect(prefersHttpMcpTransport(local("C:\\tools\\claude-agent-acp.exe"))).toBe(false);
    expect(prefersHttpMcpTransport(local("C:\\tools\\command-code\\runner.mjs"))).toBe(false);
  });
});
