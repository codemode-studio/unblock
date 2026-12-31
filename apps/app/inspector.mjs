import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { on, once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, relative } from "node:path";
import { connect } from "node:net";
import { createInterface } from "node:readline";

const findMods = process.platform === "darwin" ? { cmd: true } : { cmd: true, shift: true };
export const FIND_IN_TERMINAL = [
  { type: "key", name: "f", ...findMods },
  { type: "key-up", name: "f", ...findMods },
];

export async function settledFrame(call, moving, remaining = 60) {
  await call("clock", { mode: "virtual", advance: 1 / 30 });
  const { tree } = await call("tree");
  const active = tree.elements.find(moving);
  if (!active) return tree;
  assert.ok(remaining, "Did not settle: " + active.path);
  return settledFrame(call, moving, remaining - 1);
}

export async function withApp(args, out, drive, env = process.env, profile = "dev") {
  const cwd = import.meta.dirname;
  execFileSync("cargo", ["build", "--locked", "--profile", profile, "--bin", "unblock"], {
    cwd,
    stdio: "inherit",
  });
  const dir = mkdtempSync(resolve(out, "ui-"));
  const path = resolve(dir, "i");
  const watcher = watch(dir);
  const ready = (async () => {
    for await (const [event, file] of on(watcher, "change", {
      signal: AbortSignal.timeout(15000),
    })) {
      // On Linux the socket appears at bind. Rune sets its permissions after listen.
      if (process.platform === "linux" ? event === "change" && file === "i" : existsSync(path))
        return;
    }
  })();
  const root = resolve(cwd, "../..");
  const app = spawn(
    `.scratch/target/app/${profile === "dev" ? "debug" : profile}/unblock`,
    [...args, "--inspect-socket", relative(root, path)],
    { cwd: root, env, stdio: "inherit" },
  );
  const exited = once(app, "exit");
  let socket;
  try {
    await Promise.race([ready, exited]);
    assert(existsSync(path), "Unblock exited before creating the inspector socket");
    socket = connect(relative(process.cwd(), path));
    socket.on("timeout", () => socket.destroy(new Error("Rune inspector timed out")));

    const replies = createInterface({ input: socket })[Symbol.asyncIterator]();
    let id = 0;
    async function call(method, params = {}) {
      socket.setTimeout(15000);
      socket.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
      const line = await replies.next();
      socket.setTimeout(0);
      assert(!line.done, "Unblock closed the inspector during " + method);
      const reply = JSON.parse(line.value);
      if (reply.error) throw new Error(method + ": " + reply.error.message);
      assert.equal(reply.id, id);
      return reply.result;
    }
    await drive(call);
  } finally {
    watcher.close();
    socket?.destroy();
    app.kill();
    await exited;
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * A headless sway of its own to open the window on, when sway is installed on Linux, and the
 * environment that points the window at it. A compositor sends no frame callbacks to a window it
 * hides, such as one on another workspace, and the inspector's clock, input and waits stall on the
 * frames that never come. Dispose of it to stop sway.
 */
export async function headlessDisplay(env = process.env) {
  if (process.platform !== "linux" || !hasSway()) {
    if (process.platform === "linux") {
      console.warn("sway is not installed; the window stalls whenever the desktop hides it");
    }
    return { env, async [Symbol.asyncDispose]() {} };
  }
  const runtime = mkdtempSync(join(env.XDG_RUNTIME_DIR ?? tmpdir(), "unblock-display-"));
  const config = join(runtime, "config");
  writeFileSync(config, "xwayland disable\noutput HEADLESS-1 resolution 1600x1200\n");
  const watcher = watch(runtime);
  // Arch lets sway take realtime scheduling, and Linux kills a realtime process that outruns the
  // RLIMIT_RTTIME it inherits, which Electron apps set to 200 ms. Without new privileges it can't.
  const sway = spawn("setpriv", ["--no-new-privs", "sway", "-c", config], {
    env: {
      ...env,
      XDG_RUNTIME_DIR: runtime,
      WLR_BACKENDS: "headless",
      WAYLAND_DISPLAY: undefined,
      DISPLAY: undefined,
      SWAYSOCK: undefined,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let log = "";
  sway.stderr.on("data", (chunk) => (log += chunk));
  const exited = once(sway, "exit");
  const stopped = new AbortController();
  sway.once("exit", () => stopped.abort());
  const stop = async () => {
    watcher.close();
    if (sway.exitCode === null && sway.signalCode === null) {
      sway.kill();
      await exited;
    }
    rmSync(runtime, { recursive: true, force: true });
  };
  try {
    for await (const [, name] of on(watcher, "change", {
      signal: AbortSignal.any([stopped.signal, AbortSignal.timeout(15000)]),
    })) {
      if (/^wayland-\d+$/.test(String(name))) {
        watcher.close();
        const control = readdirSync(runtime).find((each) => each.startsWith("sway-ipc."));
        return {
          env: {
            ...env,
            WAYLAND_DISPLAY: join(runtime, String(name)),
            DISPLAY: undefined,
            SWAYSOCK: control && join(runtime, control),
          },
          [Symbol.asyncDispose]: stop,
        };
      }
    }
  } catch (error) {
    await stop();
    throw new Error("sway did not open a headless display:\n" + log, { cause: error });
  }
}

function hasSway() {
  try {
    execFileSync("sway", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
