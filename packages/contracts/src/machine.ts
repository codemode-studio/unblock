import * as Schema from "effect/Schema";

import { AccessLevel, CallerKind } from "./caller.ts";
import { DeviceId, MachineId } from "./key.ts";

export { DeviceId, KeyId, MachineId } from "./key.ts";

export const RequestId = Schema.String.pipe(Schema.brand("RequestId"));
export type RequestId = typeof RequestId.Type;

/**
 * What a device or machine is called. It is shown on other screens, so it
 * holds no control, format (bidirectional or invisible) or separator
 * characters that could change what the rest of a line says.
 */
export const DeviceName = Schema.Trimmed.pipe(
  Schema.check(
    Schema.isNonEmpty(),
    Schema.isMaxLength(64),
    Schema.isPattern(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*$/u),
  ),
);
export type DeviceName = typeof DeviceName.Type;

/** What a computer called `hostname` is known as until a person names it. macOS allows 255 characters. */
export const deviceNameFrom = (hostname: string): DeviceName =>
  hostname.slice(0, 64).trim() || "machine";

const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

/** RFC 4648 base32 in lowercase, without padding. */
export const base32 = (bytes: Uint8Array) => {
  let out = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(buffer >> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(buffer << (5 - bits)) & 31];
  return out;
};

/**
 * `un1-<fingerprint>-<secret>`: the fingerprint is the base32 of the first 16
 * bytes of the SHA-256 of the kernel's raw key, so a client sends the code only
 * to that kernel; the secret is the base32 of 10 random bytes.
 */
export const PairingCode = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^un1-[a-z2-7]{26}-[a-z2-7]{16}$/)),
);
export type PairingCode = typeof PairingCode.Type;

/** `ul1-<fingerprint>-<secret>`: pairs a machine as a link, never a device. */
export const LinkCode = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^ul1-[a-z2-7]{26}-[a-z2-7]{16}$/)),
);
export type LinkCode = typeof LinkCode.Type;

/** `ui1-<fingerprint>-<secret>`: pairs either a client device or a linked machine, as the redeemer asks. */
export const InviteCode = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^ui1-[a-z2-7]{26}-[a-z2-7]{16}$/)),
);
export type InviteCode = typeof InviteCode.Type;

const SHORT_CODE_LETTERS = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";

/**
 * Six letters and digits a person reads on one screen and types on another, without the
 * lookalikes 0 O 1 I L. Too short to be a secret by itself: it is only ever proved with a
 * password-authenticated key exchange, never sent.
 */
export const ShortCode = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^[2-9A-HJKMNP-Z]{6}$/)),
  Schema.brand("ShortCode"),
);
export type ShortCode = typeof ShortCode.Type;

export const newShortCode = (): ShortCode => {
  let code = "";
  const fair = 256 - (256 % SHORT_CODE_LETTERS.length);
  while (code.length < 6) {
    const [byte = 0] = crypto.getRandomValues(new Uint8Array(1));
    if (byte < fair) code += SHORT_CODE_LETTERS[byte % SHORT_CODE_LETTERS.length];
  }
  return Schema.decodeSync(ShortCode)(code);
};

const isShortCode = Schema.is(ShortCode);

/** The short code in what a person typed or pasted, in any case, with spaces or dashes. */
export const readShortCode = (text: string): ShortCode | undefined => {
  const code = text.replace(/[\s-]+/g, "").toUpperCase();
  return isShortCode(code) ? code : undefined;
};

/** `K7M 4QX`, as a person reads it out. */
export const spacedShortCode = (code: ShortCode) => `${code.slice(0, 3)} ${code.slice(3)}`;

/** A client is a person's device; a link is another machine's kernel calling this one. */
export const DeviceKind = Schema.Literals(["client", "link"]);
export type DeviceKind = typeof DeviceKind.Type;

/** The fingerprint a pairing code carries for a kernel whose key hashes to `digest`. */
export const codeFingerprint = (digest: Uint8Array) => base32(digest.subarray(0, 16));

/**
 * Both sides derive it from 8 bytes of the TLS exporter
 * `EXPORTER-unblock-pairing-phrase`: 13 base32 letters in groups of four, the last
 * carrying the final 4 bits, so its letter is always an even one.
 */
export const PairingPhrase = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}-[ACEGIKMOQSUWY246]$/)),
);
export type PairingPhrase = typeof PairingPhrase.Type;

export const PHRASE_LABEL = "EXPORTER-unblock-pairing-phrase";
export const PHRASE_BYTES = 8;

/** Both sides bind a short code's proof to the TLS session with this many bytes of this exporter. */
export const CODE_LABEL = "EXPORTER-unblock-pairing-code";
export const CODE_BYTES = 32;

const PAIRING_LINK = /^unblock:\/\/pair\?(url=[^&#\s]+(?:&url=[^&#\s]+)*)#([a-z0-9-]+)$/;

/** One invitation as a person copies or scans it: where to dial, best first, and the one-use code. */
export const pairingLink = (urls: ReadonlyArray<string>, code: string) =>
  `unblock://pair?${urls.map((url) => `url=${encodeURIComponent(url)}`).join("&")}#${code}`;

/** Whether `text` is meant as a pairing link, so its code must stay out of a command line. */
export const isPairingLink = (text: string) => text.trim().startsWith("unblock://pair");

/** What a pairing link holds, or undefined when `text` isn't a whole one. */
export const readPairingLink = (text: string) => {
  const [, query = "", code = ""] = PAIRING_LINK.exec(text.trim()) ?? [];
  if (code === "") return undefined;
  try {
    return { urls: query.split("&").map((each) => decodeURIComponent(each.slice(4))), code };
  } catch {
    return undefined;
  }
};

/** The phrase a person compares on both screens, from one side's exporter output. */
export const phraseOf = (binding: Uint8Array): PairingPhrase => {
  const letters = base32(binding.subarray(0, PHRASE_BYTES)).toUpperCase();
  return `${letters.slice(0, 4)}-${letters.slice(4, 8)}-${letters.slice(8, 12)}-${letters.slice(12)}`;
};

/** Who granted a device its access: who they are, and their device or thread when they had one. */
export const DeviceGranter = Schema.Struct({
  who: Schema.optional(CallerKind),
  device: Schema.optional(DeviceId),
  thread: Schema.optional(Schema.String),
});
export type DeviceGranter = typeof DeviceGranter.Type;

export const Device = Schema.Struct({
  id: DeviceId,
  name: DeviceName,
  /** The grant, which is this device's ceiling. */
  level: AccessLevel,
  pairedAt: Schema.Int,
  pairedBy: Schema.Literals(["code", "approval"]),
  /** "local", or the device that approved this one. */
  grantedBy: Schema.optional(Schema.String),
  granter: Schema.optional(DeviceGranter),
  lastUsedAt: Schema.Int,
  lastRoute: Schema.optional(Schema.String),
  /** Absent means "client". */
  kind: Schema.optional(DeviceKind),
});
export type Device = typeof Device.Type;

export const DeviceState = Schema.Struct({
  ...Device.fields,
  status: Schema.Literals(["active", "expired"]),
  connections: Schema.Int,
});
export type DeviceState = typeof DeviceState.Type;

export const DevicesFile = Schema.Struct({
  version: Schema.Literal(1),
  devices: Schema.Array(Device),
});
export type DevicesFile = typeof DevicesFile.Type;

export const PendingRequest = Schema.Struct({
  id: RequestId,
  device: DeviceId,
  name: DeviceName,
  /** Given only to a caller at full access, who is the only one who may approve. */
  phrase: Schema.optional(PairingPhrase),
  route: Schema.String,
  expiresAt: Schema.Int,
  /** Where the request came from, as the listener saw it. Full access only, and never trust. */
  address: Schema.optional(Schema.String),
  /** What the request's route says about `address`. Full access only, for display, never trust. */
  hint: Schema.optional(Schema.String),
});
export type PendingRequest = typeof PendingRequest.Type;

/** What the access feed sends: the machine's devices and requests once, then each change. */
export const AccessEvent = Schema.Union([
  Schema.TaggedStruct("Snapshot", {
    machine: MachineId,
    devices: Schema.Array(DeviceState),
    requests: Schema.Array(PendingRequest),
  }),
  Schema.TaggedStruct("DeviceChanged", {
    device: DeviceState,
    invitationId: Schema.optional(Schema.String),
  }),
  Schema.TaggedStruct("DeviceRemoved", { id: DeviceId }),
  Schema.TaggedStruct("RequestAdded", { request: PendingRequest }),
  Schema.TaggedStruct("RequestEnded", {
    id: RequestId,
    outcome: Schema.Literals(["approved", "denied", "expired", "withdrawn"]),
  }),
]);
export type AccessEvent = typeof AccessEvent.Type;

/** How the short code of an invitation stands. It never holds the code. */
export const ShortCodeState = Schema.Struct({
  invitationId: Schema.String,
  /** "cancelled" is after too many wrong tries; "closed" is a person's doing. */
  status: Schema.Literals(["open", "used", "cancelled", "expired", "replaced", "closed"]),
  wrongTries: Schema.Int,
  maxTries: Schema.Int,
  expiresAt: Schema.Int,
});
export type ShortCodeState = typeof ShortCodeState.Type;

export const ListenAddress = Schema.Struct({
  enabled: Schema.Boolean,
  host: Schema.String,
  port: Schema.Int,
});
export type ListenAddress = typeof ListenAddress.Type;

export const ListenFailure = Schema.Literals([
  "in-use",
  "not-permitted",
  "no-address",
  "crypto",
  "other",
]);
export type ListenFailure = typeof ListenFailure.Type;

export const ListenStatus = Schema.Union([
  Schema.TaggedStruct("Off", {}),
  Schema.TaggedStruct("Listening", { url: Schema.String }),
  Schema.TaggedStruct("Failed", { reason: ListenFailure, message: Schema.String }),
]);
export type ListenStatus = typeof ListenStatus.Type;

/** A route's id: its extension's id, or that id and a dotted suffix. */
export const RouteId = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^[a-z0-9-]+(\.[a-z0-9-]+)*$/)),
);
export type RouteId = typeof RouteId.Type;

/** The route `machines.nearby` lists computers under that share a code on the same network. */
export const LOCAL_NETWORK = Schema.decodeSync(RouteId)("machines.local-network");

/** Why a route can't make this machine reachable, or can't look for others. */
export const RouteProblem = Schema.Literals([
  "missing",
  "stopped",
  "not-running",
  "logged-out",
  "needs-approval",
  "no-permission",
  "no-address",
  "port-taken",
  "shields-up",
  "other",
]);
export type RouteProblem = typeof RouteProblem.Type;

/** Where a client can dial this machine; clients try them in ascending `order`. */
export const RouteAddress = Schema.Struct({
  route: RouteId,
  url: Schema.String,
  order: Schema.Int,
});
export type RouteAddress = typeof RouteAddress.Type;

export const RouteStatus = Schema.Union([
  Schema.TaggedStruct("Off", {}),
  Schema.TaggedStruct("Unavailable", { reason: RouteProblem, message: Schema.String }),
  Schema.TaggedStruct("Ready", {
    addresses: Schema.Array(RouteAddress),
    note: Schema.optional(Schema.String),
  }),
]);
export type RouteStatus = typeof RouteStatus.Type;

export const RouteState = Schema.Struct({
  id: RouteId,
  title: Schema.String,
  /** The setting that turns the route on. */
  setting: Schema.optional(Schema.String),
  status: RouteStatus,
});
export type RouteState = typeof RouteState.Type;

/**
 * What a machine's address answered to a bare WebSocket upgrade. "unblock"
 * means it accepted the `unblock.1` subprotocol, which proves nothing about
 * whose kernel it is.
 */
export const ProbeResult = Schema.Literals([
  "unblock",
  "other",
  "none",
  "no-answer",
  "offline",
  "not-probed",
]);
export type ProbeResult = typeof ProbeResult.Type;

/** A machine a route can see, and what its addresses answered. */
export const NearbyMachine = Schema.Struct({
  route: RouteId,
  name: Schema.String,
  dnsName: Schema.optional(Schema.String),
  addresses: Schema.Array(Schema.String),
  answers: ProbeResult,
  lastSeen: Schema.optional(Schema.Int),
  /** What the route says about the machine, for display, such as "your Tailscale account". */
  hint: Schema.optional(Schema.String),
});
export type NearbyMachine = typeof NearbyMachine.Type;

/** Sent in the clear in the WebSocket upgrade; it names the version and nothing else. */
export const CHANNEL_SUBPROTOCOL = "unblock.1";

/** The client's opening line, sent inside TLS before any RPC. */
export const Open = Schema.Union([
  /** `name` is what the peer is called now, in place of the name it was paired with. */
  Schema.TaggedStruct("Connect", { name: Schema.optional(DeviceName) }),
  Schema.TaggedStruct("Redeem", {
    code: Schema.Union([PairingCode, LinkCode, InviteCode]),
    name: DeviceName,
    /** Which connection kind a shared invite should create; omitted defaults to the code's fixed kind, or "client". */
    kind: Schema.optional(DeviceKind),
  }),
  Schema.TaggedStruct("Request", { name: DeviceName }),
  /** Starts proving a short code, which stays on this side; the answer is a `Challenge`. */
  Schema.TaggedStruct("Code", { start: Schema.String }),
  /** Unpairs the key that opened, whatever its kind. With `pairedAt`, only from that pairing, not a later one. */
  Schema.TaggedStruct("Leave", { pairedAt: Schema.optional(Schema.Int) }),
]);
export type Open = typeof Open.Type;

/** The line that answers a `Challenge`, sent only to a machine that proved it knows the code. */
export const CodeProof = Schema.TaggedStruct("Proof", {
  finish: Schema.String,
  name: DeviceName,
  kind: DeviceKind,
});
export type CodeProof = typeof CodeProof.Type;

/** The most an opening line may take, newline included. */
export const OPENING_LIMIT = 4096;

export const RefusalReason = Schema.Literals([
  "unpaired",
  "expired",
  "code-invalid",
  "denied",
  "timed-out",
  "busy",
  "self",
  "malformed",
  "unavailable",
]);
export type RefusalReason = typeof RefusalReason.Type;

/** The kernel's reply to an opening line. It never carries the phrase. */
export const Reply = Schema.Union([
  Schema.TaggedStruct("Waiting", { request: RequestId, expiresAt: Schema.Int }),
  /** Sent only for a `Code` opening. */
  Schema.TaggedStruct("Challenge", { response: Schema.String }),
  Schema.TaggedStruct("Accepted", {
    machine: MachineId,
    device: DeviceId,
    level: AccessLevel,
    /** When this machine paired the key, by its own clock: which pairing let the connection in. */
    pairedAt: Schema.optional(Schema.Int),
    kind: Schema.optional(DeviceKind),
    /** The kind of the pairing of this key that a code just replaced. */
    replaced: Schema.optional(DeviceKind),
  }),
  Schema.TaggedStruct("Refused", { reason: RefusalReason, message: Schema.String }),
  Schema.TaggedStruct("Left", {}),
]);
export type Reply = typeof Reply.Type;

export class DevicesUnavailable extends Schema.TaggedError<DevicesUnavailable>()(
  "DevicesUnavailable",
  { file: Schema.String, reason: Schema.String },
) {
  override get message() {
    return `The paired devices in ${this.file} can't be used: ${this.reason} Fix or remove the file, then restart the kernel.`;
  }
}

export class DeviceNotFound extends Schema.TaggedError<DeviceNotFound>()("DeviceNotFound", {
  id: Schema.String,
}) {
  override get message() {
    return `No device ${this.id} is paired with this machine.`;
  }
}

export class RequestNotWaiting extends Schema.TaggedError<RequestNotWaiting>()(
  "RequestNotWaiting",
  { id: Schema.String },
) {
  override get message() {
    return "That request is no longer waiting.";
  }
}

export class LevelTooHigh extends Schema.TaggedError<LevelTooHigh>()("LevelTooHigh", {
  level: AccessLevel,
  granter: AccessLevel,
}) {
  override get message() {
    return `You can't grant ${this.level}: you have ${this.granter}. Grant ${this.granter} or less, or ask someone who has ${this.level}.`;
  }
}

export class NotNarrower extends Schema.TaggedError<NotNarrower>()("NotNarrower", {
  id: Schema.String,
  level: AccessLevel,
  current: AccessLevel,
}) {
  override get message() {
    return `${this.id} has ${this.current}, and narrowing can only lower it, not set ${this.level}. To give it more, pair it again.`;
  }
}

export class LinkNeedsPerson extends Schema.TaggedError<LinkNeedsPerson>()("LinkNeedsPerson", {
  action: Schema.Literals(["code", "link", "unlink", "narrow", "forget", "refresh"]),
}) {
  override get message() {
    const [what, run] = {
      code: ["Making a link code", "`un pair --link --level <level>`"],
      link: ["Linking", "`un link <address>`"],
      refresh: ["Checking linked machines", "`un run machines.links --input '{\"refresh\":true}'`"],
      unlink: ["Unlinking", "`un unlink <name>`"],
      narrow: ["Narrowing a linked machine", "`un run machines.narrow`"],
      forget: ["Forgetting a linked machine", "`un run machines.forget`"],
    }[this.action];
    return `${what} needs a person at the machine this ran on, not an agent, a paired device or a linked machine. Ask its owner to run ${run} there.`;
  }
}

export class LinkLevelRefused extends Schema.TaggedError<LinkLevelRefused>()("LinkLevelRefused", {
  level: AccessLevel,
}) {
  override get message() {
    return "A link is at most auto-accept-edits, or full-access. Until agents run isolated, a link at auto could run shell commands here without anyone approving them.";
  }
}

export class OriginManagesNoDevice extends Schema.TaggedError<OriginManagesNoDevice>()(
  "OriginManagesNoDevice",
  { link: Schema.String },
) {
  override get message() {
    return `Work that came through ${this.link}'s link can't pair, approve, narrow or forget devices here.`;
  }
}

export class KeyIsLinked extends Schema.TaggedError<KeyIsLinked>()("KeyIsLinked", {
  name: Schema.String,
}) {
  override get message() {
    return `This key is linked here as ${this.name}. A request can't change that; pair it with a code from \`un pair\`, or unlink it first.`;
  }
}

export class ListenFailed extends Schema.TaggedError<ListenFailed>()("ListenFailed", {
  reason: ListenFailure,
  address: Schema.String,
  detail: Schema.String,
}) {
  override get message() {
    switch (this.reason) {
      case "in-use":
        return `${this.address} is already in use. Choose another port in the machines.listen setting.`;
      case "not-permitted":
        return `This machine doesn't allow listening on ${this.address}. Choose another port or host in the machines.listen setting.`;
      case "no-address":
        return `This machine has no address ${this.address}. Choose another host in the machines.listen setting.`;
      case "crypto":
        return "This Node's OpenSSL lacks the post-quantum key exchange; use Node 22.20 or newer.";
      case "other":
        return `Can't listen on ${this.address}: ${this.detail}`;
    }
  }
}
