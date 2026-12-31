/**
 * How a preview is asked for its pictures comes from T3 Code's device stream.
 * Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeTimers from "node:timers/promises";

import type { Pictures } from "@unblock/extension-device/source";

import * as H264Packets from "./h264-packets.ts";

const ANSWER_MOST = 15_000;
/** Without a picture for this long it asks for one, and after as long again it connects anew. */
const QUIET_MOST = 10_000;
const AGAIN_AFTER = 1_000;
/** How often in a row a connection may show nothing. */
const TRIES = 4;
/** High and baseline, both as large as a phone's own screen. */
const PROFILES = ["640c34", "42e034"];

interface IceServer {
  readonly urls: string | ReadonlyArray<string>;
  readonly username?: string;
  readonly credential?: string;
}
interface Streaming {
  readonly iceServers?: ReadonlyArray<IceServer>;
  readonly iceTransportPolicy?: "all" | "relay";
}

/** Where a device's preview answers. */
export interface Place {
  readonly about: string;
  readonly offer: string;
  readonly close: string;
  readonly headers: Readonly<Record<string, string>>;
}

/** Another try could go no better. */
class Refused extends Error {}

/** A device's pictures from a preview that only sends them over WebRTC, as Expo's do. */
export const make = ({ about, offer, close, headers }: Place): Pictures => {
  let refresh: (() => void) | undefined;

  const post = (url: string, body: object, signal: AbortSignal) =>
    fetch(url, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });

  const streaming = async (signal: AbortSignal): Promise<Streaming> => {
    const response = await fetch(about, { headers, signal });
    if (response.status === 401 || response.status === 403) {
      throw new Refused("Expo's preview of this device refused to show it.");
    }
    if (!response.ok) throw new Error(`Expo's preview of this device answered ${response.status}.`);
    const answer = (await response.json()) as {
      readonly streamSettings?: Streaming;
      readonly stream?: Streaming;
    };
    return answer.streamSettings ?? answer.stream ?? {};
  };

  /** Shows pictures over one connection until it ends, and answers whether any came. */
  const connect = async (signal: AbortSignal, picture: Parameters<Pictures["run"]>[1]) => {
    const asking = AbortSignal.any([signal, AbortSignal.timeout(ANSWER_MOST)]);
    const [webrtc, { iceServers = [], iceTransportPolicy = "all" }] = await Promise.all([
      import("werift"),
      streaming(asking),
    ]);
    const connection = new webrtc.RTCPeerConnection({
      codecs: {
        video: PROFILES.map((profile) =>
          webrtc.useH264({
            parameters: `level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=${profile}`,
            rtcpFeedback: [webrtc.useNACK(), webrtc.usePLI(), webrtc.useREMB(), webrtc.useTWCC()],
          }),
        ),
      },
      headerExtensions: { video: [webrtc.useTransportWideCC()] },
      iceServers: iceServers.map((server) => ({
        ...server,
        urls: typeof server.urls === "string" ? server.urls : [...server.urls],
      })),
      iceTransportPolicy,
    });
    const sessionId = NodeCrypto.randomUUID();
    const over = Promise.withResolvers<void>();
    let shown = 0;
    let quiet: NodeJS.Timeout | undefined;
    let ask: (() => void) | undefined;
    const expect = (then: () => void) => {
      clearTimeout(quiet);
      quiet = setTimeout(then, QUIET_MOST).unref();
    };
    const waitLonger = () => {
      ask?.();
      expect(over.resolve);
    };
    const packets = H264Packets.make({
      picture: (key, bytes) => {
        shown++;
        expect(waitLonger);
        picture(key, bytes);
      },
      lost: () => ask?.(),
    });
    connection.onTrack.subscribe((track) => {
      ask = () => {
        const [transceiver] = connection.getTransceivers();
        if (track.ssrc !== undefined) void transceiver?.receiver.sendRtcpPLI(track.ssrc);
      };
      refresh = ask;
      track.onReceiveRtp.subscribe(({ header, payload }) =>
        packets.take({
          sequence: header.sequenceNumber,
          timestamp: header.timestamp,
          last: header.marker,
          payload,
        }),
      );
    });
    connection.connectionStateChange.subscribe((state) => {
      if (state === "failed" || state === "closed") over.resolve();
    });
    signal.addEventListener("abort", () => over.resolve(), { once: true });

    let isAsked = false;
    try {
      connection.addTransceiver("video", { direction: "recvonly" });
      await connection.setLocalDescription(await connection.createOffer());
      const sdp = connection.localDescription?.sdp;
      signal.throwIfAborted();
      isAsked = true;
      const response = await post(offer, { type: "offer", sdp, sessionId, codec: "h264" }, asking);
      if (response.status === 401 || response.status === 403) {
        throw new Refused("Expo's preview of this device refused to show it.");
      }
      if (!response.ok) throw new Error(`Expo's preview answered ${response.status}.`);
      const answer = (await response.json()) as { readonly type: "answer"; readonly sdp: string };
      await connection.setRemoteDescription({ type: "answer", sdp: answer.sdp });
      expect(waitLonger);
      await over.promise;
    } finally {
      clearTimeout(quiet);
      packets.close();
      refresh = undefined;
      void connection.close().catch(() => {});
      // The simulator keeps encoding for a viewer that doesn't say goodbye.
      if (isAsked) {
        void post(close, { sessionId }, AbortSignal.timeout(ANSWER_MOST)).catch(() => {});
      }
    }
    return shown > 0;
  };

  return {
    refresh: () => refresh?.(),
    run: async (signal, picture) => {
      let why: unknown;
      for (let tries = 0; tries < TRIES && !signal.aborted; tries++) {
        try {
          if (await connect(signal, picture)) tries = -1;
          why = undefined;
        } catch (error) {
          if (signal.aborted) return;
          if (error instanceof Refused) throw error;
          why = error;
        }
        await NodeTimers.setTimeout(AGAIN_AFTER, undefined, { signal }).catch(() => {});
      }
      if (!signal.aborted) throw why ?? new Error("Expo sent no pictures of this device.");
    },
  };
};
