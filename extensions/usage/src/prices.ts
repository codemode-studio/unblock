import { parseRateTable, type RateTable } from "@unblock/orchestration/usage/usagePricing";

import { readJson, write } from "./saved.ts";

const SOURCE =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
const KEPT_MS = 24 * 60 * 60 * 1000;

export interface Prices {
  readonly rates: RateTable;
  readonly at?: number;
}

const read = async (path: string): Promise<Prices> => {
  const saved = (await readJson(path)) as { readonly at: number; document: unknown } | undefined;
  return saved === undefined
    ? { rates: new Map() }
    : { rates: parseRateTable(saved.document), at: saved.at };
};

/** Each model's API prices as LiteLLM publishes them, fetched once a day and the last ones without a network. */
export const prices = async (path: string, now: number): Promise<Prices> => {
  const saved = await read(path);
  if (saved.at !== undefined && now - saved.at < KEPT_MS) return saved;
  try {
    const answer = await fetch(SOURCE, { signal: AbortSignal.timeout(10_000) });
    if (!answer.ok) return saved;
    const document: unknown = await answer.json();
    const rates = parseRateTable(document);
    if (rates.size === 0) return saved;
    await write(path, JSON.stringify({ at: now, document }));
    return { rates, at: now };
  } catch {
    return saved;
  }
};
