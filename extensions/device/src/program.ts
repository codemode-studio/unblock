import * as NodeChildProcess from "node:child_process";

const OUTPUT_MOST = 32 * 1024 * 1024;

export interface RunOptions {
  readonly timeout?: number;
  readonly signal?: AbortSignal | undefined;
  /** What it reads from its input. */
  readonly input?: string;
}

/** A command line program of the platform's own tools. */
export interface Program {
  readonly run: (args: ReadonlyArray<string>, options?: RunOptions) => Promise<string>;
  readonly read: (args: ReadonlyArray<string>, options?: RunOptions) => Promise<Buffer>;
  /** For one that says what it found on its error output. */
  readonly both: (
    args: ReadonlyArray<string>,
  ) => Promise<{ readonly stdout: string; readonly stderr: string }>;
  readonly spawn: (args: ReadonlyArray<string>) => NodeChildProcess.ChildProcess;
  /** For one that keeps reading its input. */
  readonly talk: (args: ReadonlyArray<string>) => NodeChildProcess.ChildProcessWithoutNullStreams;
}

export const make = (path: string): Program => {
  const all = (args: ReadonlyArray<string>, { timeout = 30_000, signal, input }: RunOptions = {}) =>
    new Promise<{ stdout: Buffer; stderr: Buffer }>((resolve, reject) => {
      const child = NodeChildProcess.execFile(
        path,
        [...args],
        { timeout, maxBuffer: OUTPUT_MOST, encoding: "buffer", ...(signal ? { signal } : {}) },
        (error, stdout, stderr) =>
          error === null
            ? resolve({ stdout, stderr })
            : reject(new Error(stderr.toString().trim() || error.message)),
      );
      if (input !== undefined) child.stdin?.end(input);
    });
  const read: Program["read"] = async (args, options) => (await all(args, options)).stdout;
  return {
    read,
    run: async (args, options) => (await read(args, options)).toString(),
    both: async (args) => {
      const { stdout, stderr } = await all(args);
      return { stdout: stdout.toString(), stderr: stderr.toString() };
    },
    spawn: (args) => NodeChildProcess.spawn(path, [...args], { stdio: ["ignore", "pipe", "pipe"] }),
    talk: (args) => NodeChildProcess.spawn(path, [...args]),
  };
};
