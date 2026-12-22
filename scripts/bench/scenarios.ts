import type { Profile } from "./report.ts";

export const LOOP_FILE_ENV = "UNBLOCK_BENCH_LOOP_FILE";
/**
 * The first one a kernel gets collects its heap in full; the second stops the loop sampler, so
 * the idle CPU window does not count its wakeups.
 */
export const SAMPLER_SIGNAL = "SIGUSR2";

export type Measured = Readonly<Record<string, number>>;

export interface Sizes {
  readonly dispatchWarmup: number;
  readonly dispatchCalls: number;
  readonly dispatchBatches: number;
  readonly dispatchInFlight: number;
  readonly streamSubscribers: number;
  readonly streamItems: number;
  readonly extensions: number;
  readonly commandsPerExtension: number;
  readonly storeOperations: number;
  readonly rpcCalls: number;
  readonly rpcConnections: number;
  readonly cliRuns: number;
  readonly mcpLists: number;
  readonly threadsCreated: number;
  readonly turns: number;
  readonly deltas: number;
  readonly fleetThreads: number;
  readonly fleetTurns: number;
  readonly fleetReads: number;
  readonly idleSeconds: number;
  readonly remoteCalls: number;
  readonly machinesCalls: number;
}

export const PROFILES: Record<Profile, { readonly runs: number; readonly sizes: Sizes }> = {
  quick: {
    runs: 3,
    sizes: {
      dispatchWarmup: 1_000,
      dispatchCalls: 5_000,
      dispatchBatches: 20,
      dispatchInFlight: 300,
      streamSubscribers: 100,
      streamItems: 1_000,
      extensions: 20,
      commandsPerExtension: 20,
      storeOperations: 2_000,
      rpcCalls: 2_000,
      rpcConnections: 100,
      cliRuns: 8,
      mcpLists: 20,
      threadsCreated: 5,
      turns: 20,
      deltas: 2_000,
      fleetThreads: 100,
      fleetTurns: 100,
      fleetReads: 10,
      idleSeconds: 2,
      remoteCalls: 500,
      machinesCalls: 20,
    },
  },
  full: {
    runs: 5,
    sizes: {
      dispatchWarmup: 2_000,
      dispatchCalls: 20_000,
      dispatchBatches: 50,
      dispatchInFlight: 300,
      streamSubscribers: 100,
      streamItems: 3_000,
      extensions: 20,
      commandsPerExtension: 20,
      storeOperations: 5_000,
      rpcCalls: 5_000,
      rpcConnections: 200,
      cliRuns: 30,
      mcpLists: 50,
      threadsCreated: 10,
      turns: 50,
      deltas: 2_000,
      fleetThreads: 300,
      fleetTurns: 100,
      fleetReads: 20,
      idleSeconds: 3,
      remoteCalls: 2_000,
      machinesCalls: 50,
    },
  },
};

export const IN_PROCESS_SCENARIOS = ["dispatch", "stream", "extensions", "store"] as const;
export const KERNEL_SCENARIOS = [
  "startup",
  "rpc",
  "cli",
  "mcp",
  "threads",
  "turn",
  "streaming",
  "fleet",
  "idle",
  "remote",
] as const;
export const SCENARIOS: ReadonlyArray<string> = [...IN_PROCESS_SCENARIOS, ...KERNEL_SCENARIOS];

export const inSequence = <A>(
  items: ReadonlyArray<A>,
  step: (item: A, index: number) => Promise<void>,
) =>
  items.reduce<Promise<void>>(
    (previous, item, index) => previous.then(() => step(item, index)),
    Promise.resolve(),
  );

export const indexes = (count: number) => Array.from({ length: count }, (_, index) => index);
