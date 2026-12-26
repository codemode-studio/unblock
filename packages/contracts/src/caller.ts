import * as Schema from "effect/Schema";

import { DeviceId } from "./key.ts";

export const AccessLevel = Schema.Literals([
  "read-only",
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
]);
export type AccessLevel = typeof AccessLevel.Type;

export const CallerKind = Schema.Literals([
  "person",
  "agent",
  "extension",
  "automation",
  "bot",
  "kernel",
]);
export type CallerKind = typeof CallerKind.Type;

export const rank = (level: AccessLevel) => AccessLevel.literals.indexOf(level);

/** Nobody grants more access than they have: whether `caller` may hand out or change work at `level`. */
export const mayGrant = (caller: Caller, level: AccessLevel) => rank(caller.level) >= rank(level);

/**
 * The most work that came through a link below full access may do: a person
 * on this machine still approves each shell command its agents run.
 */
export const LINK_FENCED_MOST: AccessLevel = "auto-accept-edits";

/** The link a caller came through, set only by the kernel: the link device here and its name. */
export const LinkOrigin = Schema.Struct({ link: DeviceId, label: Schema.String });
export type LinkOrigin = typeof LinkOrigin.Type;

/** A paired device below full access, or "unknown" when who asked can't be read. */
export const AskedFrom = Schema.Union([DeviceId, Schema.Literal("unknown")]);
export type AskedFrom = typeof AskedFrom.Type;

export const Caller = Schema.Struct({
  level: AccessLevel,
  who: Schema.optional(CallerKind),
  space: Schema.optional(Schema.String),
  thread: Schema.optional(Schema.String),
  /** The machine the work runs on. */
  machine: Schema.optional(Schema.String),
  /** The paired device a remote connection proved it is. */
  device: Schema.optional(DeviceId),
  origin: Schema.optional(LinkOrigin),
  /** Set only by the kernel: the linked machine sent this call for one of its agents. */
  sentForAgent: Schema.optional(Schema.Boolean),
  /**
   * Set only by the kernel: the paired device below full access whose person asked for this work,
   * through whatever carries it out. It reaches no other machine.
   */
  askedFrom: Schema.optional(AskedFrom),
  /**
   * The extension that runs this call through the SDK's `Calls`, or that issued the credential it
   * came with. The kernel drops it from the caller a client sends.
   */
  extension: Schema.optional(Schema.String),
});
export type Caller = typeof Caller.Type;

/** Work that came through a link below full access: it reaches only what accepts links. */
export const fenced = (caller: Caller): caller is Caller & { readonly origin: LinkOrigin } =>
  caller.origin !== undefined && caller.level !== "full-access";

/**
 * Work a person approves each shell command of: an agent's, a bot's or an
 * automation's below `auto`, or anything from a link below full access. Git
 * starts none of a repository's hooks for it, since they are shell commands.
 */
export const approvesShell = (caller: Caller) =>
  fenced(caller) ||
  (["agent", "bot", "automation"].includes(caller.who ?? "person") &&
    rank(caller.level) < rank("auto"));

/** A person at this machine itself, at full access: no device, no link, no agent. */
export const localPerson = (caller: Caller) =>
  (caller.who ?? "person") === "person" &&
  caller.device === undefined &&
  caller.origin === undefined &&
  caller.level === "full-access";

/**
 * A linked machine's kernel calling over its link itself: not the agent of a
 * thread that link started, a call it relayed for one of its own agents, or one an extension
 * makes for it.
 */
export const linkConnection = (
  caller: Caller,
): caller is Caller & { readonly origin: LinkOrigin } =>
  caller.origin !== undefined &&
  caller.device === caller.origin.link &&
  caller.thread === undefined &&
  caller.extension === undefined &&
  caller.sentForAgent !== true;
