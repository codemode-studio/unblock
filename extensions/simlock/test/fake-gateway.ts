import type { IncomingMessage, ServerResponse } from "node:http";

import { FakeServeSim } from "../../device/test/fake-serve-sim.ts";

export const TOKEN = "slk_agent";

/** Answers as Simlock 0.13.0 does, and serves every lease's screen. */
export class FakeGateway {
  readonly screens = new FakeServeSim();
  /** What was asked for, but the screens. */
  readonly calls: Array<string> = [];
  readonly tokens = new Set<string | undefined>();
  readonly leases = new Map<string, Record<string, unknown>>();
  role = "agent";
  /** What the gateway and its worker have off. */
  readonly off = { gateway: new Set<string>(), worker: new Set<string>() };
  /** Why it lends nothing. */
  refusal: string | undefined;
  /** Holds a request for a device until it settles. */
  busy: Promise<void> | undefined;
  hungUp = 0;
  devices: ReadonlyArray<object> = [];
  platforms: ReadonlyArray<object> = [
    {
      platform: "ios",
      modelRuntimes: { "iPhone 17 Pro": ["27.0"], "iPhone 8": [], "Apple Watch": ["13.0"] },
      modelClasses: { "Apple Watch": "watch" },
    },
    { platform: "android", modelRuntimes: { "Pixel 9": ["35"] } },
  ];

  async start() {
    this.screens.other = (request, response) => void this.#answer(request, response);
    await this.screens.start();
    return this;
  }
  get url() {
    return `http://${this.screens.address}`;
  }
  stop() {
    this.screens.stop();
  }

  async #answer(request: IncomingMessage, response: ServerResponse) {
    const parts: Array<Buffer> = [];
    for await (const part of request) parts.push(part as Buffer);
    const body = JSON.parse(Buffer.concat(parts).toString() || "{}") as {
      readonly params?: { readonly leaseId: string } & Record<string, unknown>;
    };
    const say = (status: number, answer: unknown) =>
      response
        .writeHead(status, { "content-type": "application/json" })
        .end(JSON.stringify(answer));
    const { method = "", url = "" } = request;
    this.calls.push(`${method} ${url}`);
    this.tokens.add(request.headers.authorization);
    if (request.headers.authorization !== `Bearer ${TOKEN}`) {
      return say(401, { error: { code: "UNAUTHENTICATED" } });
    }
    const [, id, does] = /^\/v1\/leases\/([^/]+)(?:\/(\w+))?$/.exec(url) ?? [];
    if (url === "/v1/identity") return say(200, { name: "unblock", role: this.role });
    if (url === "/v1/catalog") return say(200, { platforms: this.platforms });
    if (url === "/v1/status") {
      const capabilities = ["agent-device", "input", "stream", "tunnel"].map((name) => ({
        name,
        state: this.off.worker.has(name) ? "off" : "available",
      }));
      const worker = { connection: "connected", drained: false, capabilities };
      return say(200, {
        daemon: { mode: "gateway" },
        devices: this.devices,
        workers: [
          { id: "w1", ...worker },
          { id: "w2", ...worker, drained: true },
        ],
      });
    }
    if (url === "/v1/agent-device/health") {
      if (this.off.gateway.has("agent-device")) return response.writeHead(404).end("404 Not Found");
      return say(200, { ok: true });
    }
    if (url === "/v1/agent-device/rpc") {
      const { params } = body;
      response.on("close", () => {
        if (!response.writableFinished) this.hungUp++;
      });
      await this.busy;
      if (this.refusal !== undefined) return say(400, { error: { message: this.refusal } });
      this.leases.set(params!.leaseId, params!);
      const deviceKey = `${String(params!.platform)}:mobile:one`;
      return say(200, { result: { ok: true, data: { lease: { deviceKey } } } });
    }
    if (id === "none" && this.off.gateway.has(does ?? "")) {
      return response.writeHead(404).end("404 Not Found");
    }
    if (id === undefined || !this.leases.has(id)) return say(404, { error: "UNKNOWN_LEASE" });
    if (does === "renew") return say(200, { leaseId: id });
    if (method === "DELETE") this.leases.delete(id);
    return say(202, { released: true });
  }
}
