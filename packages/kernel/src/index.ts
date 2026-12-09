import * as Layer from "effect/Layer";

import * as Commands from "./Commands.ts";
import * as ExtensionHost from "./ExtensionHost.ts";
import * as Registry from "./Registry.ts";
import * as Rpc from "./Rpc.ts";

export * as Commands from "./Commands.ts";
export * as ExtensionHost from "./ExtensionHost.ts";
export * as ExtensionLoader from "./ExtensionLoader.ts";
export * as Registry from "./Registry.ts";

/**
 * The whole kernel. The caller provides how extensions are found and loaded,
 * the file system, and the protocol transport.
 */
export const layer = Rpc.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(Commands.layer, ExtensionHost.layer)),
  Layer.provideMerge(Registry.layer),
);
