import { Setting } from "@unblock/sdk";
import * as Schema from "effect/Schema";

import { BotId } from "./model.ts";

export const BotOrder = Setting.make("bots.order", {
  title: "Bot order",
  description:
    "The order the sidebar lists bots in, by id, whichever machine each lives on. The others follow, oldest first.",
  schema: Schema.Array(BotId),
  default: [],
  sync: true,
  ui: { page: "bots", scopes: ["user", "space"], hidden: true },
});

/** `order` with `ids` in the order given, in the places they had, and new ones at the end. */
export const place = (
  order: ReadonlyArray<BotId>,
  ids: ReadonlyArray<BotId>,
): ReadonlyArray<BotId> => {
  const placed = new Set(ids);
  const next = placed.values();
  return [...order.map((id) => (placed.has(id) ? (next.next().value ?? id) : id)), ...next];
};
