import * as Schema from "effect/Schema";

import { AccessLevel } from "./caller.ts";
import { DeviceGranter, DeviceName, MachineId } from "./machine.ts";

/** What this machine calls a machine it links to, such as "bot-box". */
export const LinkName = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,62}$/)),
);
export type LinkName = typeof LinkName.Type;

export const LinkAddress = Schema.Struct({
  url: Schema.String,
  route: Schema.String,
  order: Schema.Int,
});
export type LinkAddress = typeof LinkAddress.Type;

export const Link = Schema.Struct({
  name: LinkName,
  /** Its kernel's key, which every call is pinned to. */
  machine: MachineId,
  /** What it called itself when it was linked, or its address's host when it didn't say. */
  label: DeviceName,
  /** What it granted this machine. */
  level: AccessLevel,
  /** The address that answered first, then the other candidates this machine was given. */
  addresses: Schema.Array(LinkAddress),
  linkedAt: Schema.Int,
  /** The pairing this link holds there, by that machine's clock. A kernel from before it didn't say. */
  pairedAt: Schema.optional(Schema.Int),
  linkedBy: DeviceGranter,
  lastReachedAt: Schema.Int,
  ended: Schema.optional(
    Schema.Struct({ reason: Schema.Literals(["expired", "unpaired"]), at: Schema.Int }),
  ),
});
export type Link = typeof Link.Type;

/** A pairing the user ended here while its machine was away, which that machine is still to be told. */
export const PendingUnlink = Schema.Struct({
  machine: MachineId,
  pairedAt: Schema.Int,
  addresses: Schema.Array(LinkAddress),
  unlinkedAt: Schema.Int,
});
export type PendingUnlink = typeof PendingUnlink.Type;

export const LinksFile = Schema.Struct({
  version: Schema.Literal(1),
  links: Schema.Array(Link),
  unlinking: Schema.optional(Schema.Array(PendingUnlink)),
});
export type LinksFile = typeof LinksFile.Type;

export const LinkStatus = Schema.Literals(["reachable", "unreachable", "expired"]);
export type LinkStatus = typeof LinkStatus.Type;

/** A saved link. Reachability is reported only when explicitly checked. */
export const LinkState = Schema.Struct({
  ...Link.fields,
  status: Schema.optional(LinkStatus),
  problem: Schema.optional(Schema.String),
});
export type LinkState = typeof LinkState.Type;

/** A link as a paired device or linked machine sees it: no key, address or who linked it. */
export const LinkSummary = Schema.Struct({
  name: LinkName,
  label: DeviceName,
  level: AccessLevel,
  ended: Schema.Boolean,
});
export type LinkSummary = typeof LinkSummary.Type;

export class LinksUnavailable extends Schema.TaggedError<LinksUnavailable>()("LinksUnavailable", {
  file: Schema.String,
  reason: Schema.String,
}) {
  override get message() {
    return `The links in ${this.file} can't be used: ${this.reason} Fix or remove the file, then restart the kernel.`;
  }
}

export class LinkNotFound extends Schema.TaggedError<LinkNotFound>()("LinkNotFound", {
  name: Schema.String,
}) {
  override get message() {
    return `No machine named ${this.name} is linked here. Linking needs a person: ask the user to run \`un link <${this.name}'s address>\` here, with a code from \`un pair --link\` on ${this.name}.`;
  }
}

export class LinkNameTaken extends Schema.TaggedError<LinkNameTaken>()("LinkNameTaken", {
  name: Schema.String,
}) {
  override get message() {
    return `A link named ${this.name} already goes to another machine. Name this one with --as.`;
  }
}

export class LinkChainRefused extends Schema.TaggedError<LinkChainRefused>()("LinkChainRefused", {
  via: Schema.Literals(["link", "device", "asked", "unknown", "isolated"]),
}) {
  override get message() {
    switch (this.via) {
      case "link":
        return "Work that came through a link can't call another machine: links don't chain. Ask the user on the machine it came from to link it to that machine directly.";
      case "device":
        return "A paired device can't call other machines through this one. Pair with that machine directly: `un connect <its address>`.";
      case "asked":
        return "This was asked from a paired device with limited access here, so it can't reach other machines. Give that device full access and ask again, or ask from this machine.";
      case "unknown":
        return "Unblock couldn't read who asked for this, so it can't reach other machines. Try again.";
      case "isolated":
        return "An extension added from Git can't reach other machines. To give it full access, clone its repository and add the folder instead.";
    }
  }
}

export const NotSentReason = Schema.Literals([
  "unreachable",
  "wrong-machine",
  "expired",
  "unpaired",
  "busy",
  "refused",
  "too-large",
  "old-kernel",
  "code",
  "stopping",
]);
export type NotSentReason = typeof NotSentReason.Type;

/** A call that never reached the other machine's commands, so it is safe to send again. */
export class CallNotSent extends Schema.TaggedError<CallNotSent>()("CallNotSent", {
  machine: Schema.String,
  reason: NotSentReason,
  detail: Schema.String,
}) {
  override get message() {
    const to = `Nothing was sent to ${this.machine}`;
    switch (this.reason) {
      case "unreachable":
        return `${to}: it didn't answer at ${this.detail}. If it moved, link it again with a new code: \`un link <new address>\`.`;
      case "wrong-machine":
        return `${to}: another machine answers at its saved addresses. It may have been reinstalled; run \`un unlink ${this.machine}\` and link again.`;
      case "expired":
        return `${to}: its link expired after thirty days unused. Link again with a code from \`un pair --link\` there.`;
      case "unpaired":
        return `${to}: it no longer has this link. Link again with a code from \`un pair --link\` there.`;
      case "busy":
        return `${to}: 8 calls to it are already open. Wait for one to finish.`;
      case "too-large":
        return `${to}: the input is over 256 KiB.`;
      case "old-kernel":
        return `${this.machine} paired this machine as a device, not a link, so it runs an older Unblock. Update it, forget this machine there, then link again.`;
      case "stopping":
        return `${to}: it stopped before it finished starting. Try again once it runs.`;
      case "refused":
        return `${to}: ${this.detail}`;
      case "code":
        return this.detail;
    }
  }
}

export class CallRefused extends Schema.TaggedError<CallRefused>()("CallRefused", {
  machine: Schema.String,
  command: Schema.String,
  detail: Schema.String,
}) {
  override get message() {
    return `${this.machine} refused ${this.command}: ${this.detail}`;
  }
}

export class CallFailed extends Schema.TaggedError<CallFailed>()("CallFailed", {
  machine: Schema.String,
  command: Schema.String,
  detail: Schema.String,
}) {
  override get message() {
    return `${this.command} failed on ${this.machine}: ${this.detail}`;
  }
}

/** A stream on another machine that can't go on: it isn't there, isn't allowed or ended. */
export class WatchFailed extends Schema.TaggedError<WatchFailed>()("WatchFailed", {
  machine: Schema.String,
  stream: Schema.String,
  detail: Schema.String,
}) {
  override get message() {
    return `${this.stream} on ${this.machine} stopped: ${this.detail}`;
  }
}

/** A link code was sent and the answer was lost: the other machine may hold the link. */
export class LinkOutcomeUnknown extends Schema.TaggedError<LinkOutcomeUnknown>()(
  "LinkOutcomeUnknown",
  { machine: Schema.String },
) {
  override get message() {
    return `${this.machine} may have linked this machine: the connection ended before it answered. On ${this.machine}, \`un run machines.devices\` shows whether it holds this link; forget it there, or link again with a new code from \`un pair --link\`.`;
  }
}

/** A call that was sent and may have run: never send it again without reading there first. */
export class CallOutcomeUnknown extends Schema.TaggedError<CallOutcomeUnknown>()(
  "CallOutcomeUnknown",
  {
    machine: Schema.String,
    command: Schema.String,
    why: Schema.Literals(["lost", "deadline", "unlinked"]),
  },
) {
  override get message() {
    switch (this.why) {
      case "lost":
        return `${this.machine} may have run ${this.command}: the connection ended before it answered. Don't send it again; check with threads.read or threads.list there first.`;
      case "deadline":
        return `${this.machine} didn't answer ${this.command} within 330 seconds, and it may have run. Don't repeat it; check first.`;
      case "unlinked":
        return `${this.machine} was unlinked while ${this.command} was out, and it may have run there.`;
    }
  }
}

export class AnswerTooLarge extends Schema.TaggedError<AnswerTooLarge>()("AnswerTooLarge", {
  machine: Schema.String,
  command: Schema.String,
}) {
  override get message() {
    return `${this.command} ran on ${this.machine}, but its answer was over 4 MiB and was dropped. Ask for less.`;
  }
}
