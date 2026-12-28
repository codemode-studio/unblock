import * as Schema from "effect/Schema";

export const ExtensionId = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^[a-z][a-z0-9-]*$/)),
  Schema.brand("ExtensionId"),
);
export type ExtensionId = typeof ExtensionId.Type;

/** Where a view shows: a page of its own with a sidebar entry, or a tab in a thread's right panel. */
export const ExtensionViewSlot = Schema.Literals(["page", "panel"]);
export type ExtensionViewSlot = typeof ExtensionViewSlot.Type;

const placement = {
  /** Left out by a view the extension places in Settings. */
  slot: Schema.optional(ExtensionViewSlot),
  /** The page's or tab's name. The extension's own when left out. */
  title: Schema.optional(Schema.String),
  /** As `ExtensionManifest.icon`. The extension's own when left out. */
  icon: Schema.optional(Schema.String),
  /** One of this extension's streams. The view draws its latest item as `item`. */
  stream: Schema.optional(Schema.String),
};

export const ExtensionViewManifest = Schema.Struct({
  id: Schema.String,
  entry: Schema.String,
  ...placement,
});
export type ExtensionViewManifest = typeof ExtensionViewManifest.Type;

export const ExtensionIcon = Schema.Struct({
  name: Schema.String,
  extensionId: ExtensionId,
  svg: Schema.String,
});
export type ExtensionIcon = typeof ExtensionIcon.Type;

export const ExtensionViewSource = Schema.Struct({
  id: Schema.String,
  extensionId: ExtensionId,
  entry: Schema.String,
  source: Schema.String,
  ...placement,
});
export type ExtensionViewSource = typeof ExtensionViewSource.Type;

export const ExtensionManifest = Schema.Struct({
  name: Schema.String,
  version: Schema.String,
  description: Schema.optional(Schema.String),
  entry: Schema.optional(Schema.String),
  /** Icon stem inside `icons/` (e.g. `"logo"`) or a built-in icon name (e.g. `"github"`). */
  icon: Schema.optional(Schema.String),
  /** Declarative JS view modules inside this extension (e.g. Settings pages/sections). */
  views: Schema.optional(Schema.Array(ExtensionViewManifest)),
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
   * package, or one module of it such as `@unblock/extension-threads/provider`.
   * They resolve to the built-in extension's own copies.
   */
  offers: Schema.optional(Schema.Array(Schema.String)),
  /** Extension ids that must be enabled for this extension to run. */
  requires: Schema.optional(Schema.Array(ExtensionId)),
});
export type ExtensionManifest = typeof ExtensionManifest.Type;

export const ExtensionSource = Schema.Literals(["builtin", "space"]);
export type ExtensionSource = typeof ExtensionSource.Type;

/** What keeps an extension added from Git from the rest of the machine: the system's sandbox, or Node alone. */
export const ExtensionIsolation = Schema.Literals(["system", "node"]);
export type ExtensionIsolation = typeof ExtensionIsolation.Type;

export const ExtensionStatus = Schema.Struct({
  id: ExtensionId,
  source: ExtensionSource,
  path: Schema.String,
  state: Schema.Literals(["active", "failed", "disabled"]),
  generation: Schema.Int,
  name: Schema.optional(Schema.String),
  version: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
  enabled: Schema.optional(Schema.Boolean),
  canDisable: Schema.optional(Schema.Boolean),
  /** The enabled extensions to turn off before this one can be. Left out by an extension that is always on. */
  neededBy: Schema.optional(Schema.Array(ExtensionId)),
  icon: Schema.optional(Schema.String),
  hasIcons: Schema.optional(Schema.Boolean),
  views: Schema.optional(Schema.Array(Schema.String)),
  /** Left out by an extension that runs in the kernel. */
  isolation: Schema.optional(ExtensionIsolation),
});
export type ExtensionStatus = typeof ExtensionStatus.Type;

/** What `extension.watch` sends: every extension once, then each change as it happens. */
export const ExtensionEvent = Schema.Union([
  Schema.TaggedStruct("Snapshot", { extensions: Schema.Array(ExtensionStatus) }),
  Schema.TaggedStruct("Updated", { status: ExtensionStatus }),
  Schema.TaggedStruct("Removed", { id: ExtensionId }),
]);
export type ExtensionEvent = typeof ExtensionEvent.Type;
