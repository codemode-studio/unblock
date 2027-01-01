// Stands for agent-device: writes what it was told to the file the test names, one line each.
import { appendFileSync, writeFileSync } from "node:fs";

const note = (what) => appendFileSync(process.env.ANDROID_FAKE_LOG, `${JSON.stringify(what)}\n`);
const mine = (name) => /^(AGENT_DEVICE_(HOME|SESSION|.*_DIR)|HOME|SOME_TOKEN)$/.test(name);
let broken = process.env.ANDROID_FAKE_BROKEN_ONCE !== undefined;

let isRunning = false;
const open = new Set();

export const ensureDaemon = async () => {
  if (broken) {
    broken = false;
    throw new Error("The daemon didn't start.");
  }
  if (isRunning) return;
  isRunning = true;
  note({ daemon: Object.fromEntries(Object.entries(process.env).filter(([name]) => mine(name))) });
};

export const createAgentDeviceClient = ({ session, daemonBaseUrl, daemonAuthToken }) => ({
  apps: {
    open: async (options) => note({ open: options, session, daemonBaseUrl, daemonAuthToken }),
  },
  command: { home: async (options) => note({ home: options }) },
  capture: {
    screenshot: async ({ path }) => writeFileSync(path, "a picture"),
    snapshot: async ({ observeOnly }) => {
      if (!isRunning) throw new Error("No daemon is running for this state directory.");
      open.add(session);
      if (observeOnly) note("observed");
      const rect = { x: 10, y: 20, width: 30, height: 40 };
      return {
        appName: "com.android.settings",
        nodes: [
          { ref: "e1", type: "android.widget.TextView", label: "Battery", value: "", rect },
          ...(observeOnly ? [{ ref: "e2", type: "hidden", rect, visibleToUser: false }] : []),
        ],
      };
    },
  },
  interactions: {
    press: async ({ ref }) => {
      note({ press: ref });
      if (ref === "@gone") throw new Error("That ref is from an older snapshot.");
    },
  },
  sessions: {
    close: async () => {
      note({ closed: session });
      open.delete(session);
      // The real one leaves a few seconds after its last session.
      if (open.size === 0) isRunning = false;
    },
  },
});
