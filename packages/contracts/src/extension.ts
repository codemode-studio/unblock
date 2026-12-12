import * as Schema from "effect/Schema";

export const ExtensionId = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^[a-z][a-z0-9-]*$/)),
  Schema.brand("ExtensionId"),
);
export type ExtensionId = typeof ExtensionId.Type;

export const ExtensionManifest = Schema.Struct({
  name: Schema.String,
  version: Schema.String,
  description: Schema.optional(Schema.String),
  entry: Schema.optional(Schema.String),
  /**
   * What the extension may do beyond the defaults. `secrets` lets it read its
   * own secrets; `settings` lets it reach other extensions' settings;
   * `credentials` lets it issue bearer tokens that act on the kernel as a caller;
   * `devices` lets it pair, list and forget the devices that reach this machine,
   * and listen for them; `links` lets it link this machine to others and call them;
   * `commands` lets it run other extensions' commands and subscribe to their
   * streams as an automation or a bot, never an admin one.
   */
  capabilities: Schema.optional(
    Schema.Array(
      Schema.Literals(["secrets", "settings", "credentials", "devices", "links", "commands"]),
    ),
  ),
  /**
   * Modules a built-in extension lets every other extension import: a
   * package, or one module of it such as `@unblock/extension-threads/Provider`.
   * They resolve to the built-in extension's own copies.
   */
  offers: Schema.optional(Schema.Array(Schema.String)),
});
export type ExtensionManifest = typeof ExtensionManifest.Type;

export const ExtensionSource = Schema.Literals(["builtin", "space"]);
export type ExtensionSource = typeof ExtensionSource.Type;

export const ExtensionStatus = Schema.Struct({
  id: ExtensionId,
  source: ExtensionSource,
  path: Schema.String,
  state: Schema.Literals(["active", "failed"]),
  generation: Schema.Int,
  name: Schema.optional(Schema.String),
  version: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
});
export type ExtensionStatus = typeof ExtensionStatus.Type;

/** What `extension.watch` sends: every extension once, then each change as it happens. */
export const ExtensionEvent = Schema.Union([
  Schema.TaggedStruct("Snapshot", { extensions: Schema.Array(ExtensionStatus) }),
  Schema.TaggedStruct("Updated", { status: ExtensionStatus }),
  Schema.TaggedStruct("Removed", { id: ExtensionId }),
]);
export type ExtensionEvent = typeof ExtensionEvent.Type;
