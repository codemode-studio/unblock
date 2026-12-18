import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, watch } from "node:fs";
import { resolve, relative } from "node:path";
import { connect } from "node:net";
import { createInterface } from "node:readline";

export async function withApp(args, out, drive, env = process.env, profile = "dev") {
  const cwd = import.meta.dirname;
  execFileSync("cargo", ["build", "--locked", "--profile", profile, "--bin", "unblock"], {
    cwd,
    stdio: "inherit",
  });
  const dir = mkdtempSync(resolve(out, "ui-"));
  const path = resolve(dir, "i");
  const watcher = watch(dir);
  const ready = once(watcher, "change", { signal: AbortSignal.timeout(15000) });
  const app = spawn(
    `../../.scratch/target/app/${profile === "dev" ? "debug" : profile}/unblock`,
    [...args, "--inspect-socket", relative(cwd, path)],
    { cwd, env, stdio: "inherit" },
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
