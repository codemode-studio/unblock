import { afterEach, beforeEach } from "vite-plus/test";

let current: AbortSignal | undefined;

beforeEach(({ signal }) => {
  current = signal;
});

afterEach(() => {
  current = undefined;
});

/** Runs an Effect's promise under the running test's signal, so a case that times out stops. */
export const runOptions = () => (current === undefined ? undefined : { signal: current });
