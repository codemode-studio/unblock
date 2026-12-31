import * as NodeFS from "node:fs/promises";
import * as NodePath from "node:path";

import * as Parts from "@unblock/extension-threads/context-parts";
import type { CodexSettings } from "@unblock/orchestration-contracts";
import * as HostProcess from "@unblock/orchestration-shared/HostProcess";
import * as Effect from "effect/Effect";

import { effectiveHome } from "./environment.ts";

const { list, record, text } = Parts;
type Entry = Record<string, unknown>;

const COMPACTED = '"type":"compacted"';
const SKILL_FILE = /([^\s"'`]*)\/([\w.-]+)\/SKILL\.md/;
const COMMAND = /\bcmd:\s*(["'`])(.+?)\1/s;
const MEMORY_FILE = /^# (?:AGENTS\.md )?instructions for (.+)$/im;

const kindsOf = (item: Entry) => {
  const kinds = record(item.internal_chat_message_metadata_passthrough).content_item_kinds;
  return Array.isArray(kinds) ? kinds.map(text) : [];
};

/** The items Codex sends, from its last compaction on and without the turns it rolled back. */
const sent = (entries: ReadonlyArray<Entry>) => {
  let items: Array<Entry> = [];
  let thought: Array<{ readonly at: number; readonly tokens: number }> = [];
  for (const { type, payload } of entries) {
    const about = record(payload);
    if (type === "compacted") {
      items = [...list(about.replacement_history)];
      thought = [];
    } else if (type === "response_item") items.push(about);
    else if (type === "token_usage_record") {
      const { reasoning_output_tokens: tokens } = record(about.usage);
      if (typeof tokens === "number") thought.push({ at: items.length, tokens });
    } else if (type === "event_msg" && about.type === "thread_rolled_back") {
      const asked = items.flatMap((item, index) =>
        kindsOf(item).some((kind) => kind.startsWith("user.")) ? [index] : [],
      );
      const from = asked.at(-Number(about.num_turns)) ?? items.length;
      items = items.slice(0, from);
      thought = thought.filter(({ at }) => at <= from);
    }
  }
  return { items, thinking: thought.reduce((sum, { tokens }) => sum + tokens, 0) };
};

/** What fills the context of a Codex session, from the entries of its rollout. */
export const partsOf = (entries: ReadonlyArray<Entry>, folder: string | null, measured: number) => {
  const tally = Parts.tally();
  const calls = new Map<
    unknown,
    { readonly name: string; readonly item: Parts.Named | undefined; readonly skill?: Parts.Named }
  >();
  const { items, thinking } = sent(entries);

  const called = (item: Entry) => {
    const input = text(item.input) || text(item.arguments) || JSON.stringify(item.action ?? {});
    const server = Parts.mcpServer(`${text(item.namespace)}__`);
    const name = text(item.name) || "Shell";
    const [file, within, skill] = SKILL_FILE.exec(input) ?? [];
    const call = {
      name: server ?? name,
      item:
        server === undefined
          ? Parts.callFor(
              item.type === "custom_tool_call"
                ? { command: COMMAND.exec(input)?.[2] ?? input }
                : parsedInput(input),
              folder,
            )
          : { name },
      ...(skill === undefined
        ? {}
        : { skill: { name: skill, path: within?.startsWith("/") ? file : undefined } }),
    };
    calls.set(item.call_id, call);
    tally.called(call.name, { text: input }, call.item);
  };

  const answered = (item: Entry) => {
    const {
      name,
      item: about,
      skill,
    } = calls.get(item.call_id) ?? {
      name: "Other",
      item: undefined,
      skill: undefined,
    };
    for (const each of typeof item.output === "string"
      ? [{ type: "input_text", text: item.output }]
      : list(item.output)) {
      const size = sizeOf(each);
      if (skill === undefined) tally.called(name, size, about);
      else tally.add("skills", size, skill);
    }
  };

  const said = (item: Entry) => {
    const kinds = kindsOf(item);
    for (const [index, block] of list(item.content).entries()) {
      const kind = kinds[index] ?? "";
      const size = sizeOf(block);
      const words = text(block.text);
      if (block.type === "input_image") tally.add("attachments", size, { name: "Images" });
      else if (item.role === "assistant") tally.add("replies", size);
      else if (kind.startsWith("skills.") || words.startsWith("<skill>"))
        tally.add("skills", size, { name: /<name>(.+?)<\/name>/.exec(words)?.[1] ?? "" });
      else if (kind.startsWith("host_skills.")) tally.skillList(words);
      else if (kind.startsWith("agents_md.") || MEMORY_FILE.test(words.slice(0, 400))) {
        const named = MEMORY_FILE.exec(words)?.[1]?.trim();
        const path = named?.endsWith(".md") === false ? NodePath.join(named, "AGENTS.md") : named;
        tally.add(
          "memory",
          size,
          path === undefined ? undefined : { name: Parts.shownPath(path, folder), path },
        );
      } else if (kind.startsWith("tools.") || kind.startsWith("plugins.")) tally.add("tools", size);
      else if (kind.startsWith("multi_agent.")) tally.add("agents", size);
      else if (kind.startsWith("exec.") || kind.startsWith("current_time."))
        tally.add("notices", size);
      else if (item.role === "user") tally.add("messages", size);
      else tally.add("prompt", size);
    }
  };

  for (const item of items) {
    if (item.type === "message") said(item);
    else if (item.type === "agent_message")
      for (const block of list(item.content)) tally.add("notices", sizeOf(block));
    else if (item.type === "additional_tools")
      for (const space of list(item.tools)) {
        const tools = list(space.tools);
        for (const tool of tools.length === 0 ? [space] : tools) {
          const name = text(tool.name);
          const server = Parts.mcpServer(`${text(space.name)}__`);
          tally.told(server === undefined ? name : `mcp__${server}__${name}`, JSON.stringify(tool));
        }
      }
    else if (item.type === "compaction" || item.type === "context_compaction")
      tally.add("summary", { text: text(item.encrypted_content) });
    else if (text(item.type).endsWith("_call")) called(item);
    else if (text(item.type).endsWith("_output")) answered(item);
  }
  if (thinking > 0) tally.add("thinking", { tokens: thinking });
  return tally.parts(measured);
};

function sizeOf(block: Entry): Parts.Size {
  return block.type === "input_image"
    ? { tokens: Parts.imageTokens(Parts.imageSize(text(block.image_url))) }
    : { text: text(block.text) };
}

function parsedInput(input: string) {
  try {
    return record(JSON.parse(input));
  } catch {
    return { command: input };
  }
}

/** The rollout of session `id`: Codex files them by the day they started, newest looked at first. */
const rolloutOf = async (home: string, id: string) => {
  const within = async (folder: string, depth: number): Promise<string | undefined> => {
    const names = (await NodeFS.readdir(folder).catch(() => [])).toSorted().toReversed();
    if (depth === 0) {
      const name = names.find((each) => each.endsWith(`-${id}.jsonl`));
      return name && NodePath.join(folder, name);
    }
    for (const name of names) {
      const found = await within(NodePath.join(folder, name), depth - 1);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  return (
    (await within(NodePath.join(home, "sessions"), 3)) ??
    (await within(NodePath.join(home, "archived_sessions"), 0))
  );
};

const read = async (
  home: string,
  { sessionId, folder, usedTokens }: Parts.Session,
): Promise<ReadonlyArray<Parts.Part> | undefined> => {
  const path = await rolloutOf(home, sessionId);
  if (path === undefined) return undefined;
  const lines = await Parts.linesSince(path, (line) => line.includes(COMPACTED));
  return lines && partsOf(await Parts.parsed(lines), folder, usedTokens);
};

/** What fills the context of a session, or undefined when its rollout isn't there. */
export const contextOf = (settings: CodexSettings, session: Parts.Session) =>
  Effect.gen(function* () {
    const home = effectiveHome(
      settings.homePath,
      yield* HostProcess.HomeDirectory,
      yield* HostProcess.Environment,
    );
    return yield* Effect.tryPromise(() => read(home, session));
  });
