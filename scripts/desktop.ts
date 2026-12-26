import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout } from "node:timers/promises";

export const APP_ID = "studio.codemode.unblock";
const WINDOW_SOCKET = path.join(
  process.env.XDG_RUNTIME_DIR || "/nonexistent",
  `rune-instance-${APP_ID}.sock`,
);
const WINDOW_CLOSES_WITHIN = 5_000;

export interface Window {
  readonly binary: string;
  readonly home: string;
  readonly log: string;
}

/** xdg-open runs a quoted program only through some desktops, so quote just a path that needs it. */
const program = (binary: string) =>
  /^[\w@+=:,./-]+$/.test(binary)
    ? binary
    : `"${binary
        .replaceAll(/["`$\\]/g, "\\$&")
        .replaceAll("\\", "\\\\")
        .replaceAll("%", "%%")}"`;

export const launcherEntry = (binary: string, icon: string) => `[Desktop Entry]
Type=Application
Name=Unblock
Exec=${program(binary)} %u
Icon=${icon}
Terminal=false
Categories=Development;
MimeType=x-scheme-handler/unblock;
`;

/** Adds Unblock to the app launcher and opens `unblock://` links in it. */
export const addToLauncher = (entry: string, binary: string, icon: string) => {
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  const written = `${entry}.${process.pid}`;
  fs.writeFileSync(written, launcherEntry(binary, icon));
  fs.renameSync(written, entry);
  spawnSync("xdg-mime", ["default", path.basename(entry), "x-scheme-handler/unblock"], {
    stdio: "ignore",
  });
};

/** Says something where a person sees it when there is no window to say it in. */
export const notify = (title: string, body: string) => {
  spawnSync("notify-send", ["--app-name=Unblock", title, body], { stdio: "ignore" });
};

export const openWindow = ({ binary, home, log }: Window, space?: string) => {
  fs.mkdirSync(path.dirname(log), { recursive: true });
  const out = fs.openSync(log, "a", 0o600);
  const child = spawn(binary, space === undefined ? [] : ["--space", space], {
    cwd: os.homedir(),
    env: { ...process.env, UNBLOCK_HOME: home },
    detached: true,
    stdio: ["ignore", out, out],
  });
  fs.closeSync(out);
  child.unref();
  return { pid: child.pid ?? null, log };
};

const windowAnswers = () =>
  new Promise<boolean>((resolve) => {
    const socket = net.connect(WINDOW_SOCKET, () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });

/**
 * Opens the window of the version now in use. The one before is closing, and a launch that
 * reaches it would be handed to the old version, so this waits for it. If it stays, the new window
 * opens beside it.
 */
export const openSwitchedWindow = async (window: Window, space: string | undefined) => {
  if (space !== undefined && space !== "default") return openWindow(window, space);
  for (let waited = 0; waited < WINDOW_CLOSES_WITHIN; waited += 100) {
    if (!(await windowAnswers())) return openWindow(window);
    await setTimeout(100);
  }
  return openWindow(window, "default");
};
