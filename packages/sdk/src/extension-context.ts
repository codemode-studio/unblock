import type { ExtensionId, ExtensionManifest } from "@unblock/contracts/extension";
import type { LocaleCatalogs } from "@unblock/contracts/locale";
import * as Context from "effect/Context";

export class ExtensionContext extends Context.Service<
  ExtensionContext,
  {
    readonly id: ExtensionId;
    readonly manifest: ExtensionManifest;
    readonly locales?: LocaleCatalogs | undefined;
  }
>()("unblock/sdk/ExtensionContext") {}
