import * as NodeHttp from "node:http";
import type { AddressInfo } from "node:net";

import { type WebSocket, WebSocketServer } from "ws";

/** The two parameter sets a simulator sends first, in an `avcC` record. */
export const RECORD = Buffer.from(
  "0164 0033ffe1001627640033ac13143c04c0149e6a9a81010103c20108f801000428ee3cb0".replace(" ", ""),
  "hex",
);

const chunk = (kind: number, body: Buffer) => {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length + 1);
  return Buffer.concat([length, Buffer.from([kind]), body]);
};
const unit = (text: string) => {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(Buffer.byteLength(text));
  return Buffer.concat([length, Buffer.from(text)]);
};

/** Serves one simulator's screen as serve-sim does, and writes down what it is sent. */
export class FakeServeSim {
  readonly sent: Array<readonly [kind: number, message: unknown]> = [];
  readonly asked: Array<{ readonly url: string; readonly headers: NodeHttp.IncomingHttpHeaders }> =
    [];
  /** Whoever watches now. */
  readonly watching = new Set<NodeHttp.ServerResponse>();
  status = 200;
  size: { width: number; height: number } | undefined = { width: 1320, height: 2868 };
  /** Answers what isn't the screen. */
  other: NodeHttp.RequestListener = (_, response) => response.writeHead(404).end();
  readonly #sockets = new WebSocketServer({ noServer: true });
  readonly #server = NodeHttp.createServer((request, response) => {
    const url = request.url ?? "";
    if (!url.includes("/stream") || url.includes("/none/")) return this.other(request, response);
    this.asked.push({ url, headers: request.headers });
    if (this.status !== 200) return void response.writeHead(this.status).end();
    this.watching.add(response);
    response.on("close", () => this.watching.delete(response));
    const start = Buffer.concat([
      chunk(4, Buffer.from("a jpeg")),
      chunk(1, RECORD),
      chunk(2, Buffer.concat([unit(`whole${this.asked.length}`), unit("rest")])),
    ]);
    // Cut inside a length, as a network does.
    response.write(start.subarray(0, 2));
    setImmediate(() => {
      response.write(start.subarray(2, 40));
      response.write(start.subarray(40));
    });
  });

  constructor() {
    this.#server.on("upgrade", (request, socket, head) => {
      this.asked.push({ url: request.url ?? "", headers: request.headers });
      this.#sockets.handleUpgrade(request, socket, head, (client: WebSocket) => {
        if (this.size !== undefined) {
          client.send(Buffer.concat([Buffer.from([130]), Buffer.from(JSON.stringify(this.size))]));
        }
        client.on("message", (data: Buffer) => {
          this.sent.push([data[0]!, JSON.parse(data.subarray(1).toString() || "null")]);
        });
      });
    });
  }

  async start() {
    await new Promise<void>((resolve) => this.#server.listen(0, "127.0.0.1", resolve));
    return this;
  }
  get address() {
    return `127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
  }
  next(text: string) {
    for (const response of this.watching) response.write(chunk(3, unit(text)));
  }
  /** The device stopped. */
  end() {
    for (const response of this.watching) response.end(chunk(7, Buffer.alloc(0)));
  }
  stop() {
    for (const client of this.#sockets.clients) client.terminate();
    this.#server.closeAllConnections();
    this.#server.close();
  }
}
