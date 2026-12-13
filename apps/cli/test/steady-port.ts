import * as NodeNet from "node:net";

const bindable = (port: number) =>
  new Promise<boolean>((resolve) => {
    const server = NodeNet.createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });

/**
 * A free port on 127.0.0.1 from `base` to `base + 999`, below the ephemeral range of Linux (32768)
 * and macOS (49152), so no other program's port-0 bind is given it after a kernel closes it.
 */
export const steadyPort = (base: number) => {
  const offset = Math.floor(Math.random() * 1000);
  const from = async (tried: number): Promise<number> => {
    if (tried === 1000)
      throw new Error(`No port from ${base} to ${base + 999} is free on 127.0.0.1.`);
    const port = base + ((offset + tried) % 1000);
    return (await bindable(port)) ? port : from(tried + 1);
  };
  return from(0);
};
