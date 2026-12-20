import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { chosen, locate } from "../src/agents.ts";

describe("agent-acp resolution", () => {
  it("trims program overrides, ignores blank overrides, inherits known defaults, and deduplicates custom ids", () => {
    const resolved = chosen(
      {
        gemini: "  /opt/work/gemini  ",
        opencode: "   ",
        goose: "/opt/work/goose",
      },
      ["gemini", "opencode"],
      [
        { id: "goose", name: "Work Goose", program: "  ", arguments: ["acp", "--work"] },
        { id: "custom-a", name: "First A", program: " /bin/a-one ", arguments: ["--one"] },
        { id: "custom-a", name: "Duplicate A", program: "/bin/a-two", arguments: ["--two"] },
        { id: "constructor", name: "Constructor", program: "/bin/agent" },
      ],
    );

    const byId = new Map(resolved.map((entry) => [entry.id, entry]));
    expect(byId.get("constructor")?.program).toBe("/bin/agent");
    expect(byId.get("gemini")).toMatchObject({
      program: "/opt/work/gemini",
      known: true,
      on: true,
    });
    expect(byId.get("opencode")).toMatchObject({
      program: "opencode",
      known: true,
      on: true,
    });
    expect(byId.get("goose")).toMatchObject({
      name: "Work Goose",
      program: "/opt/work/goose",
      arguments: ["acp", "--work"],
      known: false,
      on: true,
    });
    expect(resolved.filter((entry) => entry.id === "custom-a")).toEqual([
      {
        id: "custom-a",
        name: "First A",
        program: "/bin/a-one",
        arguments: ["--one"],
        known: false,
        on: true,
      },
    ]);
  });

  it("expands a leading tilde when locating an executable path", () => {
    const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "unblock-acp-locate-"));
    const bin = NodePath.join(home, "bin");
    const exe = NodePath.join(bin, "my-acp");
    NodeFS.mkdirSync(bin, { recursive: true });
    NodeFS.writeFileSync(exe, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const previousHome = process.env.HOME;
    process.env.HOME = home;
    try {
      expect(locate("~/bin/my-acp", "")).toBe(exe);
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      NodeFS.rmSync(home, { recursive: true, force: true });
    }
  });
});
