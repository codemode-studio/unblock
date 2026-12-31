const START = Buffer.from([0, 0, 0, 1]);
const UNIT = { idr: 5, sps: 7, pps: 8, several: 24, part: 28 };
/** How long a missing packet may still come, sent again. */
const LATE_MOST = 250;
const WAITING_MOST = 512;

export interface Packet {
  readonly sequence: number;
  readonly timestamp: number;
  /** Whether it ends its picture. */
  readonly last: boolean;
  readonly payload: Buffer;
}

export interface Options {
  readonly picture: (key: boolean, bytes: Buffer) => void;
  /** Part of a picture is gone for good, so nothing shows until the next whole one. */
  readonly lost: () => void;
}

const kindOf = (unit: Buffer) => unit[0]! & 0x1f;
/** How far `sequence` is past `from`, which starts over after 65535. */
const past = (sequence: number, from: number) => ((sequence - from + 0x8000) & 0xffff) - 0x8000;

/** Puts H.264 that came in RTP packets (RFC 6184) in order and back together as pictures. */
export const make = ({ picture, lost }: Options) => {
  const waiting = new Map<number, Packet>();
  const parameters = new Map<number, Buffer>();
  let next: number | undefined;
  let late: NodeJS.Timeout | undefined;
  let units: Array<Buffer> = [];
  let part: Array<Buffer> | undefined;
  let timestamp: number | undefined;
  let isBroken = true;

  const show = () => {
    const whole = units;
    units = [];
    part = undefined;
    if (whole.length === 0) return;
    for (const unit of whole) {
      const kind = kindOf(unit);
      if (kind === UNIT.sps || kind === UNIT.pps) parameters.set(kind, unit);
    }
    const isKey = whole.some((unit) => kindOf(unit) === UNIT.idr);
    if (isBroken && !isKey) return;
    isBroken = false;
    const has = (kind: number) => whole.some((unit) => kindOf(unit) === kind);
    const missing = isKey
      ? [UNIT.sps, UNIT.pps].flatMap((kind) => (has(kind) ? [] : (parameters.get(kind) ?? [])))
      : [];
    picture(isKey, Buffer.concat([...missing, ...whole].flatMap((unit) => [START, unit])));
  };

  const read = ({ timestamp: at, last, payload }: Packet) => {
    if (timestamp !== undefined && timestamp !== at) show();
    timestamp = at;
    const kind = payload.length === 0 ? 0 : kindOf(payload);
    if (kind === UNIT.several) {
      for (let from = 1; from + 2 < payload.length;) {
        const length = payload.readUInt16BE(from);
        units.push(payload.subarray(from + 2, from + 2 + length));
        from += 2 + length;
      }
    } else if (kind === UNIT.part && payload.length > 2) {
      const flags = payload[1]!;
      if ((flags & 0x80) !== 0) part = [Buffer.from([(payload[0]! & 0xe0) | (flags & 0x1f)])];
      part?.push(payload.subarray(2));
      if ((flags & 0x40) !== 0 && part !== undefined) {
        units.push(Buffer.concat(part));
        part = undefined;
      }
    } else if (kind > 0 && kind < UNIT.several) units.push(payload);
    if (last) show();
  };

  const drain = () => {
    while (next !== undefined) {
      const packet = waiting.get(next);
      if (packet === undefined) break;
      waiting.delete(next);
      next = (next + 1) & 0xffff;
      read(packet);
    }
    clearTimeout(late);
    if (waiting.size > 0) late = setTimeout(skip, LATE_MOST).unref();
  };
  /** Gives up on what is missing, and on the picture it was of. */
  const skip = () => {
    const from = next!;
    next = [...waiting.keys()].reduce((a, b) => (past(b, from) < past(a, from) ? b : a));
    units = [];
    part = undefined;
    isBroken = true;
    lost();
    drain();
  };

  return {
    take: (packet: Packet) => {
      next ??= packet.sequence;
      if (past(packet.sequence, next) < 0) return;
      waiting.set(packet.sequence, packet);
      if (waiting.size > WAITING_MOST) skip();
      else drain();
    },
    close: () => clearTimeout(late),
  };
};
