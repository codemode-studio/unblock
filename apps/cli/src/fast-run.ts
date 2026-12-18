import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import { StringDecoder } from "node:string_decoder";

import {
  CREDENTIAL_HEADER,
  invokeFailureMessage,
  PROTOCOL_VERSION,
  THREAD_CREDENTIAL_ENV,
  THREAD_SOCKET_ENV,
} from "@unblock/contracts/wire";

import { homeFolder, isSpaceId, selectedSpace } from "./home-pure.ts";
import { KERNEL_NOT_RUNNING, socketFitsPath, socketPaths } from "./local-kernel.ts";
import { printable } from "./printable.ts";

/** The protocol whose requests and answers this file writes and reads by hand. */
export const SPEAKS_PROTOCOL: number = 1;

const runDirectoryReady = (directory: string) => {
  let info: NodeFS.Stats;
  try {
    info = NodeFS.lstatSync(directory);
  } catch {
    return false;
  }
  return info.isDirectory() && info.uid === process.getuid?.() && (info.mode & 0o777) === 0o700;
};

interface ParsedRun {
  readonly id: string;
  readonly input: unknown;
  readonly space: string | undefined;
}

const parseRunArgs = (args: ReadonlyArray<string>): ParsedRun | undefined => {
  if (args[0] !== "run") return undefined;
  if (process.env.UNBLOCK_MACHINE) return undefined;

  let id: string | undefined;
  let inputText: string | undefined;
  let space: string | undefined;

  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--input") {
      if (inputText !== undefined || i + 1 >= args.length) return undefined;
      inputText = args[++i]!;
    } else if (arg.startsWith("--input=")) {
      if (inputText !== undefined) return undefined;
      inputText = arg.slice("--input=".length);
    } else if (arg === "--space") {
      if (space !== undefined || i + 1 >= args.length) return undefined;
      space = args[++i]!;
    } else if (arg.startsWith("--space=")) {
      if (space !== undefined) return undefined;
      space = arg.slice("--space=".length);
    } else if (arg.startsWith("-")) {
      return undefined;
    } else {
      if (id !== undefined) return undefined;
      id = arg;
    }
  }

  if (id === undefined) return undefined;

  let input: unknown = {};
  if (inputText !== undefined) {
    try {
      input = JSON.parse(inputText);
    } catch {
      return undefined;
    }
  }

  return { id, input, space };
};

const formatDefect = (defect: unknown): string | undefined => {
  if (typeof defect === "string" && defect.length > 0) return defect;
  if (typeof defect === "object" && defect !== null) {
    const rec = defect as Record<string, unknown>;
    if (typeof rec.message === "string" && rec.message.length > 0) return rec.message;
    try {
      return JSON.stringify(defect);
    } catch {
      return String(defect);
    }
  }
  return undefined;
};

const formatRpcError = (rpcError: unknown): string => {
  if (typeof rpcError === "object" && rpcError !== null) {
    const err = rpcError as Record<string, unknown>;
    if (Array.isArray(err.data)) {
      for (const reason of err.data) {
        if (typeof reason !== "object" || reason === null) continue;
        const rec = reason as Record<string, unknown>;
        if (rec._tag === "Fail") {
          const inner = rec.error;
          if (typeof inner === "object" && inner !== null) {
            const formatted = invokeFailureMessage(inner);
            if (formatted !== undefined) return formatted;
            if (typeof (inner as Record<string, unknown>).message === "string") {
              return (inner as Record<string, unknown>).message as string;
            }
          }
        } else if (rec._tag === "Die") {
          const formatted = formatDefect(rec.defect);
          if (formatted !== undefined) return formatted;
        }
      }
    }
    if (err._tag === "Defect") {
      const formatted = formatDefect(err.data);
      if (formatted !== undefined) return formatted;
    }
    if (typeof err.message === "string") return err.message;
  }
  return String(rpcError);
};

/**
 * Pure-Node JSON-RPC 2.0 fast path for local `un run <command> [--input <json>] [--space <space>]`.
 * Returns `true` when it handled the command (success or RPC failure), or `false` before
 * sending anything so the full Effect CLI handles flags, remote machines, or startup errors.
 */
export const tryFastRun = async (args: ReadonlyArray<string>): Promise<boolean> => {
  if (SPEAKS_PROTOCOL !== PROTOCOL_VERSION) return false;
  const parsed = parseRunArgs(args);
  if (parsed === undefined) return false;

  const home = homeFolder();
  const space = selectedSpace(parsed.space);
  if (!isSpaceId(space)) return false;

  const { runDirectory, socket } = socketPaths(home, space);
  const token = process.env[THREAD_CREDENTIAL_ENV];
  const issuingSocket = process.env[THREAD_SOCKET_ENV];
  let presented: string | undefined;
  if (token !== undefined && token !== "" && issuingSocket !== undefined && issuingSocket !== "") {
    if (issuingSocket === socket) {
      presented = token;
    } else {
      return false;
    }
  }

  if (!runDirectoryReady(runDirectory) || !socketFitsPath(socket)) return false;

  return new Promise<boolean>((resolve) => {
    const conn = NodeNet.createConnection(socket);
    const decoder = new StringDecoder("utf8");
    let connected = false;
    let settled = false;
    let buffer = "";

    const onSigint = () => {
      process.exitCode = 130;
      finish(true);
    };
    const onSigterm = () => {
      process.exitCode = 143;
      finish(true);
    };

    const finish = (handled: boolean) => {
      if (settled) return;
      settled = true;
      process.off("SIGINT", onSigint);
      process.off("SIGTERM", onSigterm);
      conn.destroy();
      resolve(handled);
    };

    process.once("SIGINT", onSigint);
    process.once("SIGTERM", onSigterm);

    conn.once("connect", () => {
      connected = true;
      const request: Record<string, unknown> = {
        jsonrpc: "2.0",
        id: "1",
        method: "command.invoke",
        params: { id: parsed.id, input: parsed.input },
      };
      if (presented !== undefined) {
        request.headers = [[CREDENTIAL_HEADER, presented]];
      }
      conn.write(`${JSON.stringify(request)}\n`);
    });

    conn.on("data", (chunk: Buffer) => {
      buffer += decoder.write(chunk);
      let newline = buffer.indexOf("\n");
      while (newline !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (line.length === 0) continue;

        let message: Record<string, unknown>;
        try {
          message = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }

        if (message.method === "@effect/rpc/Ping") {
          conn.write('{"jsonrpc":"2.0","method":"@effect/rpc/Pong"}\n');
          continue;
        }

        const isReply = String(message.id) === "1";
        const isUnscopedError = message.id == null && "error" in message && message.error != null;
        if (!isReply && !isUnscopedError) continue;

        if ("error" in message && message.error != null) {
          process.stderr.write(`${printable(formatRpcError(message.error))}\n`);
          process.exitCode = 1;
          finish(true);
          return;
        }

        process.stdout.write(`${printable(JSON.stringify(message.result, null, 2))}\n`);
        finish(true);
        return;
      }
    });

    conn.once("error", () => {
      if (!connected) {
        finish(false);
        return;
      }
      process.stderr.write(`${KERNEL_NOT_RUNNING}\n`);
      process.exitCode = 1;
      finish(true);
    });

    conn.once("close", () => {
      if (settled) return;
      if (!connected) {
        finish(false);
        return;
      }
      process.stderr.write(`${KERNEL_NOT_RUNNING}\n`);
      process.exitCode = 1;
      finish(true);
    });
  });
};
