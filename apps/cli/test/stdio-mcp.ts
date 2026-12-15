import { spawn } from "node:child_process";
import { once } from "node:events";
import * as path from "node:path";
import { createInterface } from "node:readline";

import type { AccessLevel } from "@unblock/contracts/caller";

/** Opens un mcp for sequential requests. A JSON-RPC refusal has no result. */
export const overMcp = async <A>(
  home: string,
  use: (request: (method: string, params?: object) => Promise<unknown>) => Promise<A>,
  level: AccessLevel = "full-access",
  env = process.env,
) => {
  const main = path.join(import.meta.dirname, "../src/main.ts");
  const child = spawn(process.execPath, [main, "mcp", "--level", level], {
    env: { ...env, UNBLOCK_HOME: home, UNBLOCK_MACHINE: "" },
    stdio: ["pipe", "pipe", "inherit"],
    timeout: 60_000,
  });
  const exited = once(child, "close");
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const reply = async (id: number, method: string): Promise<unknown> => {
    const line = await lines.next();
    if (line.done) throw new Error(`un mcp closed before replying to ${method}.`);
    const message: { id?: number; result?: unknown } = JSON.parse(line.value);
    return message.id === id ? message.result : reply(id, method);
  };
  const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`);
  let id = 0;
  const request = async (method: string, params: object = {}) => {
    send({ jsonrpc: "2.0", id: ++id, method, params });
    return reply(id, method);
  };
  try {
    await request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "0.0.0" },
    });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    return await use(request);
  } finally {
    child.stdin.end();
    child.kill();
    await exited;
  }
};
