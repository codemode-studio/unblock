import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const MAX_NOTE_BYTES = 64 * 1024;
export const MAX_INDEX_BYTES = 8 * 1024;
export const MAX_MEMORY_NOTES = 200;
export const INDEX_FILE = "index.md";

export class MemoryError extends Schema.TaggedError<MemoryError>()("BotMemoryError", {
  message: Schema.String,
}) {}

const fail = (message: string) => Effect.fail(new MemoryError({ message }));

const isCode = (error: unknown, code: string) =>
  error instanceof Error && "code" in error && error.code === code;

const lstatOrMissing = (path: string) => {
  try {
    return NodeFS.lstatSync(path);
  } catch (error) {
    if (isCode(error, "ENOENT")) return undefined;
    throw error;
  }
};

const isWithin = (parent: string, child: string) => {
  const rel = NodePath.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !NodePath.isAbsolute(rel));
};

export const ensureMemoryDir = (memoryPath: string) =>
  Effect.try({
    try: () => {
      const botDir = NodePath.dirname(memoryPath);
      NodeFS.mkdirSync(NodePath.dirname(botDir), { recursive: true });
      for (const folder of [botDir, memoryPath]) {
        try {
          NodeFS.mkdirSync(folder);
        } catch (error) {
          if (!isCode(error, "EEXIST")) throw error;
        }
        if (!NodeFS.lstatSync(folder).isDirectory()) {
          throw new Error(
            `${folder} is a symlink or a file, and a bot's memory never follows one. Make it a real folder again.`,
          );
        }
      }
      try {
        NodeFS.writeFileSync(NodePath.join(memoryPath, INDEX_FILE), "", { flag: "wx" });
      } catch (error) {
        if (!isCode(error, "EEXIST")) throw error;
      }
    },
    catch: (error) =>
      new MemoryError({
        message: `Could not prepare bot memory folder: ${error instanceof Error ? error.message : String(error)}`,
      }),
  });

export const removeMemoryDir = (botDir: string) =>
  Effect.try({
    try: () => {
      NodeFS.rmSync(botDir, { recursive: true, force: true });
    },
    catch: (error) =>
      new MemoryError({
        message: `Could not clean up bot memory folder: ${error instanceof Error ? error.message : String(error)}`,
      }),
  });

const validateRelative = (notePath: string) => {
  if (
    notePath.length === 0 ||
    notePath.length > 256 ||
    notePath.includes("\0") ||
    notePath.includes("\\") ||
    notePath.startsWith("/") ||
    notePath.endsWith("/")
  ) {
    return "Note path must be a relative path like index.md or notes/topic.md.";
  }
  const segments = notePath.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === ".." || segment === ".git") {
      return "Note path cannot contain empty segments, '.', '..' or '.git'.";
    }
  }
  return undefined;
};

const resolveSafePath = (memoryPath: string, notePath: string) =>
  Effect.gen(function* () {
    const problem = validateRelative(notePath);
    if (problem !== undefined) return yield* fail(problem);
    yield* ensureMemoryDir(memoryPath);
    return yield* Effect.try({
      try: () => {
        const realRoot = NodeFS.realpathSync(memoryPath);
        const candidate = NodePath.resolve(realRoot, notePath);
        if (!isWithin(realRoot, candidate) || candidate === realRoot) {
          throw new Error("Note path escapes the bot's memory folder.");
        }
        let cursor = realRoot;
        for (const segment of notePath.split("/")) {
          cursor = NodePath.join(cursor, segment);
          const stat = lstatOrMissing(cursor);
          if (stat === undefined) break;
          if (stat.isSymbolicLink()) {
            throw new Error(
              "Note path goes through a symlink, which a bot's memory never follows.",
            );
          }
        }
        return { realRoot, target: candidate };
      },
      catch: (error) =>
        new MemoryError({
          message: error instanceof Error ? error.message : String(error),
        }),
    });
  });

export const listNotes = (memoryPath: string): Effect.Effect<ReadonlyArray<string>, MemoryError> =>
  Effect.gen(function* () {
    yield* ensureMemoryDir(memoryPath);
    return yield* Effect.try({
      try: () => {
        const realRoot = NodeFS.realpathSync(memoryPath);
        const found: Array<string> = [];
        const walk = (dir: string, prefix: string) => {
          const entries = NodeFS.readdirSync(dir, { withFileTypes: true }).toSorted((a, b) =>
            a.name.localeCompare(b.name),
          );
          for (const entry of entries) {
            if (found.length >= MAX_MEMORY_NOTES) return;
            if (entry.name === ".git" || entry.isSymbolicLink()) continue;
            const full = NodePath.join(dir, entry.name);
            const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
            if (entry.isDirectory()) {
              walk(full, rel);
            } else if (entry.isFile()) {
              found.push(rel);
            }
          }
        };
        walk(realRoot, "");
        return found;
      },
      catch: (error) =>
        new MemoryError({
          message: `Could not list bot memory notes: ${error instanceof Error ? error.message : String(error)}`,
        }),
    });
  });

export const readNote = (
  memoryPath: string,
  notePath: string,
): Effect.Effect<string, MemoryError> =>
  Effect.gen(function* () {
    const { target } = yield* resolveSafePath(memoryPath, notePath);
    return yield* Effect.try({
      try: () => {
        if (!NodeFS.existsSync(target)) {
          throw new Error(`No memory note at ${notePath}.`);
        }
        const stat = NodeFS.statSync(target);
        if (!stat.isFile()) throw new Error(`${notePath} is not a file.`);
        if (stat.size > MAX_NOTE_BYTES) {
          throw new Error(
            `${notePath} is ${stat.size} bytes, over the ${MAX_NOTE_BYTES}-byte note limit.`,
          );
        }
        return NodeFS.readFileSync(target, "utf8");
      },
      catch: (error) =>
        new MemoryError({
          message: error instanceof Error ? error.message : String(error),
        }),
    });
  });

export const readIndex = (memoryPath: string): Effect.Effect<string, MemoryError> =>
  Effect.gen(function* () {
    yield* ensureMemoryDir(memoryPath);
    return yield* Effect.try({
      try: () => {
        const realRoot = NodeFS.realpathSync(memoryPath);
        const index = NodePath.join(realRoot, INDEX_FILE);
        if (!NodeFS.existsSync(index)) return "";
        const stat = NodeFS.lstatSync(index);
        if (stat.isSymbolicLink() || !stat.isFile()) return "";
        const raw = NodeFS.readFileSync(index);
        if (raw.byteLength <= MAX_INDEX_BYTES) return raw.toString("utf8");
        const cut = raw.subarray(0, MAX_INDEX_BYTES).toString("utf8");
        return `${cut}\n[cut: index.md is ${raw.byteLength} bytes; the first ${MAX_INDEX_BYTES} are included]`;
      },
      catch: (error) =>
        new MemoryError({
          message: `Could not read bot memory index: ${error instanceof Error ? error.message : String(error)}`,
        }),
    });
  });

export const writeNote = (
  memoryPath: string,
  notePath: string,
  content: string,
): Effect.Effect<void, MemoryError> =>
  Effect.gen(function* () {
    const bytes = Buffer.byteLength(content, "utf8");
    if (bytes > MAX_NOTE_BYTES) {
      return yield* fail(
        `Note ${notePath} is ${bytes} bytes, over the ${MAX_NOTE_BYTES}-byte limit.`,
      );
    }
    const { target } = yield* resolveSafePath(memoryPath, notePath);
    const exists = NodeFS.existsSync(target);
    if (!exists) {
      const notes = yield* listNotes(memoryPath);
      if (notes.length >= MAX_MEMORY_NOTES) {
        return yield* fail(
          `This bot already has ${MAX_MEMORY_NOTES} memory notes, the most kept. Remove one first.`,
        );
      }
    }
    yield* Effect.try({
      try: () => {
        NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
        const file = NodeFS.openSync(
          target,
          NodeFS.constants.O_WRONLY |
            NodeFS.constants.O_CREAT |
            NodeFS.constants.O_TRUNC |
            NodeFS.constants.O_NOFOLLOW,
        );
        try {
          NodeFS.writeFileSync(file, content, "utf8");
        } finally {
          NodeFS.closeSync(file);
        }
      },
      catch: (error) =>
        new MemoryError({
          message: `Could not write note ${notePath}: ${error instanceof Error ? error.message : String(error)}`,
        }),
    });
  });

export const deleteNote = (
  memoryPath: string,
  notePath: string,
): Effect.Effect<boolean, MemoryError> =>
  Effect.gen(function* () {
    const { target } = yield* resolveSafePath(memoryPath, notePath);
    return yield* Effect.try({
      try: () => {
        if (!NodeFS.existsSync(target)) return false;
        const stat = NodeFS.lstatSync(target);
        if (!stat.isFile()) throw new Error(`${notePath} is not a file.`);
        NodeFS.unlinkSync(target);
        return true;
      },
      catch: (error) =>
        new MemoryError({
          message: error instanceof Error ? error.message : String(error),
        }),
    });
  });

/** Whether any note says something. A new bot's index is empty. */
export const hasText = (memoryPath: string) =>
  Effect.gen(function* () {
    for (const note of yield* listNotes(memoryPath)) {
      if ((yield* readNote(memoryPath, note)).trim() !== "") return true;
    }
    return false;
  });
