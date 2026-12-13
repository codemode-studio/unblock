import type { ExtensionId, ExtensionManifest } from "@unblock/contracts/extension";
import * as Context from "effect/Context";

export class ExtensionContext extends Context.Service<
  ExtensionContext,
  { readonly id: ExtensionId; readonly manifest: ExtensionManifest }
>()("unblock/sdk/ExtensionContext") {}
