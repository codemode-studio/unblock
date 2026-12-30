import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHTTP from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type * as NodeStream from "node:stream";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

const encodeFrame = (text: string): Buffer => {
  const payload = Buffer.from(text, "utf8");
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  const header = Buffer.alloc(4);
  header[0] = 0x81;
  header[1] = 126;
  header.writeUInt16BE(payload.length, 2);
  return Buffer.concat([header, payload]);
};

export interface FakeCdpMessage {
  readonly id: number;
  readonly method: string;
  readonly params?: Record<string, unknown>;
  readonly sessionId?: string;
}

export interface FakeChromium {
  readonly bin: string;
  readonly wsUrl: string;
  readonly seenMethods: Array<string>;
  readonly close: () => Promise<void>;
}

interface FakePageState {
  readonly contextId: string;
  readonly targetId: string;
  readonly sessionId: string;
  url: string;
  title: string;
  entries: Array<string>;
  at: number;
  name: string;
  plan: string;
  out: string;
}

const show = (page: FakePageState, url: string) => {
  page.url = url;
  page.title = url.startsWith("chrome-error:")
    ? ""
    : url.endsWith("/done")
      ? "Done Page"
      : "Demo App";
};

const visit = (page: FakePageState, url: string) => {
  show(page, url);
  page.entries.splice(page.at + 1, Infinity, url);
  page.at = page.entries.length - 1;
};

export const startFakeChromium = async (options?: {
  readonly launchDelayMs?: number | undefined;
}): Promise<FakeChromium> => {
  const sockets = new Set<NodeStream.Duplex>();
  const seenMethods: Array<string> = [];
  const storageByContext = new Map<string, Map<string, string>>();
  const targets = new Map<string, FakePageState>();
  const sessions = new Map<string, FakePageState>();
  let seq = 0;

  const server = NodeHTTP.createServer();
  server.on("upgrade", (req, socket) => {
    sockets.add(socket);
    const key = req.headers["sec-websocket-key"];
    if (typeof key !== "string") {
      socket.destroy();
      return;
    }
    const accept = NodeCrypto.createHash("sha1")
      .update(key + WS_GUID)
      .digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );

    const send = (payload: object) => {
      if (!socket.destroyed) socket.write(encodeFrame(JSON.stringify(payload)));
    };

    const handle = (msg: FakeCdpMessage) => {
      seenMethods.push(msg.method);
      switch (msg.method) {
        case "Target.createBrowserContext": {
          const id = `ctx-${++seq}`;
          storageByContext.set(id, new Map());
          send({ id: msg.id, result: { browserContextId: id } });
          return;
        }
        case "Target.createTarget": {
          const targetId = `target-${++seq}`;
          const contextId = String(msg.params?.browserContextId ?? "default");
          targets.set(targetId, {
            contextId,
            targetId,
            sessionId: "",
            url: "about:blank",
            title: "",
            entries: ["about:blank"],
            at: 0,
            name: "",
            plan: "free",
            out: "",
          });
          send({ id: msg.id, result: { targetId } });
          return;
        }
        case "Target.attachToTarget": {
          const targetId = String(msg.params?.targetId ?? "");
          const sessionId = `session-${++seq}`;
          const state = targets.get(targetId);
          if (state) {
            const bound: FakePageState = { ...state, sessionId };
            targets.set(targetId, bound);
            sessions.set(sessionId, bound);
          }
          send({ id: msg.id, result: { sessionId } });
          return;
        }
        case "Target.closeTarget": {
          const targetId = String(msg.params?.targetId ?? "");
          const state = targets.get(targetId);
          if (state) {
            targets.delete(targetId);
            sessions.delete(state.sessionId);
          }
          send({ id: msg.id, result: { success: true } });
          return;
        }
        case "Target.disposeBrowserContext": {
          storageByContext.delete(String(msg.params?.browserContextId ?? ""));
          send({ id: msg.id, result: {} });
          return;
        }
        case "Page.getFrameTree": {
          send({ id: msg.id, result: { frameTree: { frame: { id: "f1" } } } });
          return;
        }
        case "Page.navigate": {
          const page = sessions.get(msg.sessionId ?? "");
          const nextUrl = String(msg.params?.url ?? "about:blank");
          if (nextUrl.includes("/fail-nav")) {
            send({
              id: msg.id,
              result: { frameId: "f1", errorText: "net::ERR_CONNECTION_REFUSED" },
            });
            return;
          }
          if (nextUrl.includes("/hang-nav")) {
            if (page) {
              page.url = nextUrl;
              page.title = "Hanging";
            }
            send({ id: msg.id, result: { frameId: "f1", loaderId: `loader-${++seq}` } });
            return;
          }
          const prevBase = page ? page.url.split("#")[0] : "";
          const nextBase = nextUrl.split("#")[0];
          const sameDocument = page !== undefined && prevBase === nextBase && nextUrl.includes("#");
          if (page) visit(page, nextUrl);
          if (sameDocument) {
            send({ id: msg.id, result: { frameId: "f1" } });
            send({
              method: "Page.navigatedWithinDocument",
              sessionId: msg.sessionId,
              params: { frameId: "f1", url: nextUrl },
            });
            return;
          }
          send({ id: msg.id, result: { frameId: "f1", loaderId: `loader-${++seq}` } });
          send({
            method: "Page.loadEventFired",
            sessionId: msg.sessionId,
            params: { timestamp: 1 },
          });
          return;
        }
        case "Page.getNavigationHistory": {
          const page = sessions.get(msg.sessionId ?? "");
          const entries = (page?.entries ?? []).map((url, id) => ({ id, url, title: "" }));
          send({ id: msg.id, result: { currentIndex: page?.at ?? 0, entries } });
          return;
        }
        case "Page.navigateToHistoryEntry": {
          const page = sessions.get(msg.sessionId ?? "");
          const at = Number(msg.params?.entryId ?? 0);
          if (page) {
            page.at = at;
            show(page, page.entries[at] ?? page.url);
          }
          send({ id: msg.id, result: {} });
          send({
            method: "Page.loadEventFired",
            sessionId: msg.sessionId,
            params: { timestamp: 4 },
          });
          return;
        }
        case "Page.reload": {
          const page = sessions.get(msg.sessionId ?? "");
          send({ id: msg.id, result: {} });
          if (page?.url.includes("/hang-reload")) {
            return;
          }
          send({
            method: "Page.frameStartedLoading",
            sessionId: msg.sessionId,
            params: { frameId: "f1" },
          });
          send({
            method: "Page.loadEventFired",
            sessionId: msg.sessionId,
            params: { timestamp: 3 },
          });
          send({
            method: "Page.frameStoppedLoading",
            sessionId: msg.sessionId,
            params: { frameId: "f1" },
          });
          return;
        }
        case "Input.dispatchMouseEvent": {
          const page = sessions.get(msg.sessionId ?? "");
          if (page && msg.params?.type === "mouseReleased") {
            const x = Number(msg.params?.x ?? 0);
            if (x === 140) {
              page.out = `Hello ${page.name} (${page.plan})`;
              send({
                method: "Runtime.consoleAPICalled",
                sessionId: msg.sessionId,
                params: { type: "error", args: [{ value: "demo-error-line" }] },
              });
            } else if (x === 240) {
              const base = new URL(page.url);
              visit(page, `${base.origin}/done`);
              send({
                method: "Page.frameStartedLoading",
                sessionId: msg.sessionId,
                params: { frameId: "f1" },
              });
              send({
                method: "Page.loadEventFired",
                sessionId: msg.sessionId,
                params: { timestamp: 2 },
              });
            } else if (x === 340) {
              send({
                method: "Page.frameStartedLoading",
                sessionId: msg.sessionId,
                params: { frameId: "subframe-99" },
              });
            } else if (x === 440) {
              visit(page, "chrome-error://chromewebdata/");
              send({
                method: "Page.frameStartedLoading",
                sessionId: msg.sessionId,
                params: { frameId: "f1" },
              });
              send({
                method: "Page.frameStoppedLoading",
                sessionId: msg.sessionId,
                params: { frameId: "f1" },
              });
            } else if (x === 540) {
              send({
                method: "Page.frameStartedLoading",
                sessionId: msg.sessionId,
                params: { frameId: "f1" },
              });
            }
          }
          send({ id: msg.id, result: {} });
          return;
        }
        case "Runtime.evaluate": {
          const page = sessions.get(msg.sessionId ?? "");
          const expr = String(msg.params?.expression ?? "");
          if (!page) {
            send({ id: msg.id, result: { result: { value: null } } });
            return;
          }
          if (expr.includes("window.__unblockRefs = refs")) {
            const isDone = page.url.endsWith("/done");
            send({
              id: msg.id,
              result: {
                result: {
                  value: {
                    url: page.url,
                    title: page.title,
                    elements: isDone
                      ? [
                          {
                            ref: "e1",
                            role: "link",
                            tag: "a",
                            name: "Back home",
                            href: `${new URL(page.url).origin}/`,
                          },
                        ]
                      : [
                          {
                            ref: "e1",
                            role: "textbox",
                            tag: "input",
                            name: "Your name",
                            value: page.name,
                          },
                          {
                            ref: "e2",
                            role: "textbox",
                            tag: "input",
                            name: "Secret",
                            value: "•••",
                          },
                          {
                            ref: "e3",
                            role: "combobox",
                            tag: "select",
                            name: "Plan",
                            value: page.plan,
                          },
                          { ref: "e4", role: "button", tag: "button", name: "Greet" },
                          {
                            ref: "e5",
                            role: "link",
                            tag: "a",
                            name: "Go to done",
                            href: `${new URL(page.url).origin}/done`,
                          },
                        ],
                    text: isDone
                      ? "Submitted OK Back home"
                      : `Unblock Browser Demo ${page.out}`.trim(),
                    truncated: false,
                  },
                },
              },
            });
            return;
          }
          if (expr.includes("getBoundingClientRect")) {
            const isHangClick = expr.includes('"#hang-link"');
            const isBadLink = expr.includes('"#bad-link"');
            const isSubframe = expr.includes('"#iframe-btn"');
            const isNext = expr.includes('"#next"') || expr.includes('"e5"');
            send({
              id: msg.id,
              result: {
                result: {
                  value: {
                    x: isHangClick ? 540 : isBadLink ? 440 : isSubframe ? 340 : isNext ? 240 : 140,
                    y: 20,
                  },
                },
              },
            });
            return;
          }
          if (expr.includes('"#locked"') || expr.includes('"#fs-input"')) {
            send({
              id: msg.id,
              result: {
                result: {
                  value: {
                    error: page.url.endsWith("/done")
                      ? "No element matched selector."
                      : "Target element is disabled or read-only.",
                  },
                },
              },
            });
            return;
          }
          if (expr.includes('"#fs-select"')) {
            send({
              id: msg.id,
              result: {
                result: {
                  value: {
                    error: page.url.endsWith("/done")
                      ? "No element matched selector: #fs-select"
                      : "Target element is disabled.",
                  },
                },
              },
            });
            return;
          }
          if (expr.includes("const wanted =") && expr.includes('"blocked"')) {
            send({
              id: msg.id,
              result: { result: { value: { error: "Option is disabled: blocked" } } },
            });
            return;
          }
          if (expr.includes("document.querySelector('#name').value")) {
            send({ id: msg.id, result: { result: { value: page.name } } });
            return;
          }
          if (expr.includes("const nextValue =")) {
            const match = /const nextValue = ("(?:\\.|[^"])*")/.exec(expr);
            if (match?.[1]) page.name = JSON.parse(match[1]) as string;
            send({ id: msg.id, result: { result: { value: { ok: true } } } });
            return;
          }
          if (expr.includes("const wanted =")) {
            const match = /const wanted = ("(?:\\.|[^"])*")/.exec(expr);
            if (match?.[1]) page.plan = JSON.parse(match[1]) as string;
            send({ id: msg.id, result: { result: { value: { ok: true } } } });
            return;
          }
          if (expr.includes("localStorage.setItem(")) {
            const match = /localStorage\.setItem\('([^']+)',\s*'([^']+)'\)/.exec(expr);
            if (match?.[1] && match[2]) {
              storageByContext.get(page.contextId)?.set(match[1], match[2]);
            }
            send({ id: msg.id, result: { result: { value: page.out } } });
            return;
          }
          if (expr.includes("localStorage.getItem(")) {
            const match = /localStorage\.getItem\('([^']+)'\)/.exec(expr);
            const value = match?.[1]
              ? (storageByContext.get(page.contextId)?.get(match[1]) ?? null)
              : null;
            send({ id: msg.id, result: { result: { value } } });
            return;
          }
          if (expr.includes("location.href")) {
            send({
              id: msg.id,
              result: {
                result: {
                  value: {
                    url: page.url,
                    title: page.title,
                    text: page.url.startsWith("chrome-error://") ? "ERR_CONNECTION_REFUSED" : "",
                  },
                },
              },
            });
            return;
          }
          send({ id: msg.id, result: { result: { value: 42 } } });
          return;
        }
        case "Page.captureScreenshot": {
          const png = Buffer.concat([
            Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
            Buffer.alloc(128, 0),
          ]);
          send({ id: msg.id, result: { data: png.toString("base64") } });
          return;
        }
        default:
          send({ id: msg.id, result: {} });
      }
    };

    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 2) {
        const opcode = buffer[0]! & 0x0f;
        const masked = (buffer[1]! & 0x80) !== 0;
        let len = buffer[1]! & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buffer.length < 4) return;
          len = buffer.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (buffer.length < 10) return;
          len = Number(buffer.readBigUInt64BE(2));
          offset = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (buffer.length < offset + maskLen + len) return;
        const mask = masked ? buffer.subarray(offset, offset + 4) : null;
        const data = Buffer.from(buffer.subarray(offset + maskLen, offset + maskLen + len));
        buffer = buffer.subarray(offset + maskLen + len);
        if (mask) {
          for (let i = 0; i < data.length; i++) data[i] = data[i]! ^ mask[i % 4]!;
        }
        if (opcode === 0x8) {
          socket.end();
          return;
        }
        if (opcode === 0x1) {
          handle(JSON.parse(data.toString("utf8")) as FakeCdpMessage);
        }
      }
    });
    socket.on("close", () => sockets.delete(socket));
  });

  const wsUrl = await new Promise<string>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      resolve(`ws://127.0.0.1:${port}/devtools/browser/fake`);
    });
  });

  const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "unblock-cdp-test-"));
  const bin = NodePath.join(tempDir, "fake-chromium");
  const delayMs = options?.launchDelayMs ?? 0;
  const startLine =
    delayMs > 0
      ? `setTimeout(() => console.error("DevTools listening on ${wsUrl}"), ${delayMs});`
      : `console.error("DevTools listening on ${wsUrl}");`;
  NodeFS.writeFileSync(
    bin,
    `#!${process.execPath}\n${startLine}\nsetInterval(() => {}, 60_000);\n`,
    {
      mode: 0o755,
    },
  );

  return {
    bin,
    wsUrl,
    seenMethods,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      NodeFS.rmSync(tempDir, { recursive: true, force: true });
    },
  };
};
