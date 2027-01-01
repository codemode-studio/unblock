import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import * as AgentTool from "../src/agent-tool.ts";

const LIBRARY = NodePath.join(import.meta.dirname, "fixtures", "agent-device.mjs");
let folder: string;
let log: string;

beforeEach(() => {
  folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "un-agent-tool-"));
  log = NodePath.join(folder, "log");
  Object.assign(process.env, {
    ANDROID_FAKE_LOG: log,
    AGENT_DEVICE_SESSION: "the-users",
    SOME_TOKEN: "secret",
  });
});
afterEach(() => {
  for (const name of [
    "ANDROID_FAKE_LOG",
    "ANDROID_FAKE_BROKEN_ONCE",
    "AGENT_DEVICE_SESSION",
    "SOME_TOKEN",
  ]) {
    delete process.env[name];
  }
  NodeFS.rmSync(folder, { recursive: true, force: true });
});
const noted = () =>
  NodeFS.readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((line): unknown => JSON.parse(line));

describe("the agents' tool", () => {
  it("runs in folders of its own with none of the user's settings, and ends its sessions with it", async () => {
    const tool = AgentTool.make(NodePath.join(folder, "tool"), async () => LIBRARY);
    expect(await tool.snapshot("emulator-5554")).toEqual({
      app: "com.android.settings",
      elements: [{ ref: "e1", role: "android.widget.TextView", label: "Battery" }],
    });
    await tool.act("emulator-5554", { do: "tap", ref: "e1" });
    await expect(tool.act("emulator-5554", { do: "tap", ref: "gone" })).rejects.toThrow(
      "That ref is from an older snapshot.",
    );
    await tool.snapshot("emulator-5556");
    await tool.release("emulator-5556");
    expect(noted().at(-1)).toEqual({ closed: "un-emulator-5556" });
    await tool.close();

    expect(noted()).toEqual([
      {
        daemon: {
          AGENT_DEVICE_HOME: NodePath.join(folder, "tool", "home"),
          AGENT_DEVICE_STATE_DIR: NodePath.join(folder, "tool", "state"),
          AGENT_DEVICE_CLAIMS_DIR: NodePath.join(folder, "tool", "claims"),
          HOME: NodePath.join(folder, "tool", "home"),
        },
      },
      { press: "@e1" },
      { press: "@gone" },
      { closed: "un-emulator-5556" },
      { closed: "un-emulator-5554" },
    ]);
  });

  it("uses a device elsewhere without a daemon here, and leaves ending it to its holder", async () => {
    const tool = AgentTool.make(NodePath.join(folder, "tool"), async () => LIBRARY);
    const target = { platform: "ios", leaseId: "one" };
    const far = tool.elsewhere("one", { url: "https://pool.test/agents", token: "slk_1", target });
    await far.act({ do: "open", app: "com.apple.Preferences" });
    await far.act({ do: "open", app: "https://unblock.test" });
    await far.act({ do: "home" });
    expect((await far.screenshot()).toString()).toBe("a picture");
    expect(NodeFS.readdirSync(NodePath.join(folder, "tool"))).toEqual(["home"]);
    await far.forget();
    await tool.close();
    const sent = {
      session: "un-one",
      daemonBaseUrl: "https://pool.test/agents",
      daemonAuthToken: "slk_1",
    };
    expect(noted()).toEqual([
      { open: { ...target, app: "com.apple.Preferences", snapshot: false }, ...sent },
      { open: { ...target, url: "https://unblock.test", snapshot: false }, ...sent },
      { home: target },
    ]);
  });

  it("says where the visible elements are without taking the agents' snapshot", async () => {
    const tool = AgentTool.make(folder, async () => LIBRARY);
    const rect = { x: 10, y: 20, width: 30, height: 40 };
    expect(await tool.observe("emulator-5554")).toEqual([rect]);
    expect(noted().at(-1)).toBe("observed");
    await tool.close();
  });

  it("starts its daemon again once that left with its last session", async () => {
    const tool = AgentTool.make(folder, async () => LIBRARY);
    await tool.snapshot("emulator-5554");
    await tool.release("emulator-5554");
    expect((await tool.snapshot("emulator-5554")).elements).toHaveLength(1);
    await tool.close();
  });

  it("tries again after its daemon didn't start", async () => {
    process.env.ANDROID_FAKE_BROKEN_ONCE = "yes";
    const tool = AgentTool.make(folder, async () => LIBRARY);
    await expect(tool.snapshot("emulator-5554")).rejects.toThrow("didn't start");
    expect((await tool.snapshot("emulator-5554")).elements).toHaveLength(1);
    await tool.close();
  });

  it("tries again after it couldn't be fetched", async () => {
    let offline = true;
    const tool = AgentTool.make(folder, async () => {
      if (offline) throw new Error("registry.npmjs.org couldn’t be reached.");
      return LIBRARY;
    });
    await expect(tool.snapshot("emulator-5554")).rejects.toThrow("couldn’t be reached");
    offline = false;
    expect((await tool.snapshot("emulator-5554")).elements).toHaveLength(1);
    await tool.close();
  });
});
