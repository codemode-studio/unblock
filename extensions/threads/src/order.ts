import { activeOrderKeyAt } from "@unblock/orchestration-client-runtime/state/threadSort";
import { pinOrderKeyBetween } from "@unblock/orchestration-shared/pinOrderKey";

/** Sorts after every key a pin is given, with room for one before, between and after. */
const AFTER_EVERY_PIN_KEY = "zzzz";

/** The key of a pin nobody placed: newest first, below those somebody did. */
export const unplacedPinKey = (createdMs: number) =>
  AFTER_EVERY_PIN_KEY + activeOrderKeyAt(createdMs).slice(1);

/** A listed row's own key, without what the list adds to hold groups together and split ties. */
const ownKey = (listed: string | undefined) => listed?.split(" ", 1)[0] || null;

/**
 * The key that lists a thread below the row keyed `above` and over the one keyed `below`, past any
 * that share the key above. Null when a key isn't one the list makes. A thread placed first in
 * Active stays below one that comes back later.
 */
export const orderKeyBetween = (
  section: "pinned" | "active",
  rows: { readonly above?: string | undefined; readonly below?: string | undefined },
  nowMs: number,
): string | null => {
  const below = ownKey(rows.below);
  const now = section === "active" ? activeOrderKeyAt(nowMs) : null;
  const above =
    ownKey(rows.above) ?? (now !== null && (below === null || now < below) ? now : null);
  return pinOrderKeyBetween(above, below) ?? (above && pinOrderKeyBetween(above, `${above}z`));
};
