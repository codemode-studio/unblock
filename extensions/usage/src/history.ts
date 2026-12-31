import { ExtensionPoint } from "@unblock/sdk";
import * as Schema from "effect/Schema";

export const Descriptor = Schema.Struct({
  /** The agent's id, as threads.providers lists it. */
  agent: Schema.NonEmptyString,
  /** How its session files are written. */
  format: Schema.Literals(["claude", "codex", "grok", "antigravity"]),
  /** Where it saves its sessions. Nothing in them is read before the person allows it. */
  folders: Schema.Array(Schema.String),
});
export type Descriptor = typeof Descriptor.Type;

/** The agents that save what their sessions used in files Unblock can read. */
export const point = ExtensionPoint.make<Descriptor, null>("usage/history");
