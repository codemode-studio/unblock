import * as NodeHttp from "node:http";
import type { AddressInfo } from "node:net";

import {
  H264Packetizer,
  MediaStreamTrack,
  RTCPeerConnection,
  useH264,
  useNACK,
  usePLI,
} from "werift";
import { WebSocketServer } from "ws";

export const TOKEN = "expo_secret";
export const PROJECT = "11111111-2222-3333-4444-555555555555";
const PREVIEW_TOKEN = "preview_secret";
const DEVICES = { IOS: "SIM-1", ANDROID: "emulator-5554" };

const START = Buffer.from([0, 0, 0, 1]);
const unit = (kind: number, length: number) =>
  Buffer.concat([START, Buffer.from([0x60 | kind]), Buffer.alloc(length, 7)]);
export const WHOLE = Buffer.concat([unit(7, 20), unit(8, 6), unit(5, 6_000)]);
export const NEXT = unit(1, 2_500);

export interface FakeSession {
  readonly id: string;
  readonly input: Readonly<Record<string, unknown>> & {
    readonly appId: string;
    readonly name: string;
    readonly platform: "ANDROID" | "IOS";
  };
  status: string;
}

/** Expo's API and the previews of its sessions, with pictures over real WebRTC. */
export class FakeExpo {
  readonly sessions: Array<FakeSession> = [];
  /** What its devices were sent, each as text. */
  readonly sent: Array<string> = [];
  readonly tokens = new Set<string | undefined>();
  /** Each viewer's way out. */
  readonly viewers = new Map<string, () => Promise<void>>();
  /** Whether sessions become ready. */
  isReady = true;
  /** Makes the session asked for and then answers nothing useful. */
  loses = false;
  /** Why it stops nothing. */
  keeps: string | undefined;
  projects = [{ id: PROJECT, fullName: "@donnes/unblock" }];
  asked = 0;
  /** What its screens show. */
  pictures = { whole: WHOLE, next: NEXT };
  offers = 0;
  readonly #sockets = new WebSocketServer({ noServer: true });
  readonly #server = NodeHttp.createServer((request, response) => {
    void this.#answer(request).then(({ status = 200, body }) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(Buffer.isBuffer(body) ? body : JSON.stringify(body ?? {}));
    });
  });

  constructor() {
    this.#server.on("upgrade", (request, socket, head) => {
      if (request.headers.authorization !== `Bearer ${PREVIEW_TOKEN}`) return socket.destroy();
      this.#sockets.handleUpgrade(request, socket, head, (client) => {
        if (request.url?.startsWith("/helper/")) {
          client.send(Buffer.concat([Buffer.from([130]), Buffer.from('{"width":10,"height":20}')]));
        }
        client.on("message", (data: Buffer) => this.sent.push(data.toString()));
      });
    });
  }

  async start() {
    await new Promise<void>((resolve) => this.#server.listen(0, "127.0.0.1", resolve));
    return this;
  }
  get origin() {
    return `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
  }
  get url() {
    return `${this.origin}/graphql`;
  }
  get running() {
    return this.sessions.filter(({ status }) => status !== "STOPPED").map(({ input }) => input);
  }
  async stop() {
    await Promise.all([...this.viewers.values()].map((leave) => leave()));
    for (const client of this.#sockets.clients) client.terminate();
    this.#server.closeAllConnections();
    this.#server.close();
  }

  async #answer(request: NodeHttp.IncomingMessage): Promise<{ status?: number; body?: unknown }> {
    const { pathname, searchParams } = new URL(request.url ?? "/", this.origin);
    const chunks: Array<Buffer> = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const said = JSON.parse(Buffer.concat(chunks).toString() || "{}") as Record<string, never>;
    const token = request.headers.authorization?.replace("Bearer ", "");
    if (pathname === "/graphql") return this.#graphql(token, said);
    if (token !== PREVIEW_TOKEN) return { status: 401 };
    const isAndroid = pathname.startsWith("/vendor/serve-emu/");
    if (pathname.endsWith("/api/screenshot")) return { body: Buffer.from("a picture") };
    if (pathname.endsWith("/api")) {
      const stream = { transport: "webrtc", iceServers: [], iceTransportPolicy: "all" };
      return isAndroid
        ? { body: { serial: DEVICES.ANDROID, stream } }
        : { body: { device: DEVICES.IOS, streamSettings: stream } };
    }
    const named = isAndroid ? searchParams.get("device") : pathname.split("/")[2];
    if (named !== (isAndroid ? DEVICES.ANDROID : DEVICES.IOS)) return { status: 404 };
    if (pathname.endsWith("/webrtc/offer")) return { body: await this.#stream(said) };
    if (pathname.endsWith("/webrtc/close")) await this.viewers.get(said.sessionId!)?.();
    return {};
  }

  async #stream({ sdp, sessionId }: { readonly sdp?: string; readonly sessionId?: string }) {
    this.offers++;
    const peer = new RTCPeerConnection({
      codecs: { video: [useH264({ rtcpFeedback: [useNACK(), usePLI()] })] },
      iceServers: [],
    });
    const track = new MediaStreamTrack({ kind: "video" });
    const sender = peer.addTrack(track);
    const packets = new H264Packetizer({ payloadType: 96 });
    let at = 0;
    const show = (picture: Buffer) => {
      for (const packet of packets.packetize(picture, (at += 3_000))) track.writeRtp(packet);
    };
    sender.onPictureLossIndication.subscribe(() => {
      this.asked++;
      show(this.pictures.whole);
    });
    peer.connectionStateChange.subscribe((state) => {
      if (state !== "connected") return;
      show(this.pictures.whole);
      show(this.pictures.next);
    });
    this.viewers.set(sessionId!, async () => {
      this.viewers.delete(sessionId!);
      await peer.close();
    });
    await peer.setRemoteDescription({ type: "offer", sdp: sdp! });
    await peer.setLocalDescription(await peer.createAnswer());
    return { type: "answer", sdp: peer.localDescription!.sdp };
  }

  #graphql(
    token: string | undefined,
    { query, variables }: { readonly query?: string; readonly variables?: Record<string, never> },
  ) {
    this.tokens.add(token);
    if (token !== TOKEN) return { status: 401 };
    if (query!.includes("meActor")) {
      const edges = this.projects.map((node) => ({ node }));
      const accounts = [{ name: "donnes", appsPaginated: { edges } }];
      return { body: { data: { meActor: { __typename: "User", accounts } } } };
    }
    if (query!.includes("createDeviceRunSession")) {
      const id = `session-${this.sessions.length + 1}`;
      this.sessions.push({ id, input: variables!.input!, status: "QUEUED" });
      if (this.loses) return { status: 502 };
      return { body: { data: { deviceRunSession: { createDeviceRunSession: { id } } } } };
    }
    if (query!.includes("deviceRunSessionsPaginated")) {
      const edges = this.sessions
        .filter(({ status, input }) => status !== "STOPPED" && input.appId === variables!.appId)
        .map(({ id, input }) => ({ node: { id, name: input.name } }));
      return { body: { data: { app: { byId: { deviceRunSessionsPaginated: { edges } } } } } };
    }
    const session = this.sessions.find(({ id }) => id === variables!.id)!;
    if (query!.includes("ensureDeviceRunSessionStopped")) {
      if (this.keeps !== undefined) return { body: { errors: [{ message: this.keeps }] } };
      session.status = "STOPPED";
      return { body: { data: { deviceRunSession: {} } } };
    }
    if (this.isReady && session.status === "QUEUED") session.status = "IN_PROGRESS";
    const remoteConfig =
      session.status === "IN_PROGRESS"
        ? {
            agentDeviceRemoteSessionUrl: `${this.origin}/agent-device`,
            agentDeviceRemoteSessionToken: "agent_secret",
            webPreviewToken: PREVIEW_TOKEN,
            previewApiUrl: `${this.origin}/api`,
          }
        : null;
    return {
      body: { data: { deviceRunSessions: { byId: { status: session.status, remoteConfig } } } },
    };
  }
}
