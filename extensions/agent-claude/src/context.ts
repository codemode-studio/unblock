import * as NodeFS from "node:fs/promises";
import * as NodePath from "node:path";

import * as Parts from "@unblock/extension-threads/context-parts";
import type { ClaudeSettings } from "@unblock/orchestration-contracts";
import * as HostProcess from "@unblock/orchestration-shared/HostProcess";
import * as Effect from "effect/Effect";

import { claudeHostEnvironment } from "./environment.ts";

const { list, record, text } = Parts;
type Entry = Record<string, unknown>;

const BOUNDARY = '"subtype":"compact_boundary"';
const SKILL = /^Base directory for this skill: (.+)/;

/** The skill whose instructions `body` is, which Claude starts with the folder it is in. */
const skillOf = (body: string, name?: string): Parts.Named => {
  const folder = SKILL.exec(body)?.[1]?.trim();
  return {
    name: name || NodePath.basename(folder ?? ""),
    path: folder && NodePath.join(folder, "SKILL.md"),
  };
};

const strings = (values: unknown) => (Array.isArray(values) ? values.map(text) : []);

const contentOf = (entry: Entry) => {
  const { content } = record(entry.message);
  return typeof content === "string" ? [{ type: "text", text: content }] : list(content);
};

const imageOf = (block: Entry) => ({
  tokens: Parts.imageTokens(Parts.imageSize(text(record(block.source).data))),
});

/** The entries Claude still sends: those that lead to the last one, and what came with them. */
const sent = (entries: ReadonlyArray<Entry>) => {
  const own = entries.filter(
    ({ uuid, isSidechain }) => typeof uuid === "string" && isSidechain !== true,
  );
  const byId = new Map(own.map((entry) => [entry.uuid, entry]));
  const kept = new Set<unknown>();
  const answers = new Set<unknown>();
  const calls = new Set<unknown>();
  const keep = (entry: Entry) => {
    kept.add(entry.uuid);
    if (entry.type !== "assistant") return;
    answers.add(record(entry.message).id);
    for (const { type, id } of contentOf(entry)) if (type === "tool_use") calls.add(id);
  };
  let last: Entry | undefined = own.at(-1);
  while (last !== undefined && !kept.has(last.uuid)) {
    keep(last);
    last = byId.get(last.parentUuid);
  }
  return own.filter((entry) => {
    const comes =
      kept.has(entry.uuid) ||
      (entry.type === "assistant" && answers.has(record(entry.message).id)) ||
      (entry.type === "attachment" && kept.has(entry.parentUuid)) ||
      calls.has(entry.sourceToolUseID) ||
      contentOf(entry).some(({ tool_use_id }) => tool_use_id && calls.has(tool_use_id));
    if (comes && !kept.has(entry.uuid)) keep(entry);
    return comes;
  });
};

/** What fills the context of a Claude session, from the entries of its transcript. */
export const partsOf = (entries: ReadonlyArray<Entry>, folder: string | null, measured: number) => {
  const tally = Parts.tally();
  const calls = new Map<
    unknown,
    { readonly name: string; readonly item: Parts.Named | undefined }
  >();
  const thought = new Map<unknown, number>();
  let prompt = "";
  let tools: ReadonlyArray<Entry> = [];

  const attached = (attachment: Entry) => {
    switch (attachment.type) {
      case "instructions":
        for (const file of list(attachment.files)) {
          const path = text(file.path);
          tally.add(
            "memory",
            { text: text(file.content) },
            { name: Parts.shownPath(path, folder), path },
          );
        }
        return;
      case "skill_listing":
        return tally.skillList(text(attachment.content));
      case "invoked_skills":
        for (const { name, content } of list(attachment.skills))
          tally.add("skills", { text: text(content) }, skillOf(text(content), text(name)));
        return;
      case "mcp_instructions_delta": {
        const blocks = strings(attachment.addedBlocks);
        for (const [index, name] of strings(attachment.addedNames).entries())
          tally.add("mcp", { text: blocks[index] ?? "" }, { name });
        return;
      }
      case "deferred_tools_delta":
        for (const line of strings(attachment.addedLines)) tally.told(line, line);
        return;
      case "deferred_tools_record":
        for (const tool of list(attachment.entries))
          tally.told(text(tool.name), JSON.stringify(tool));
        return;
      case "agent_listing_delta":
        for (const line of strings(attachment.addedLines))
          tally.add("agents", { text: line }, { name: /^- ([^:]+):/.exec(line)?.[1] ?? "" });
        return;
      case "prompt_snapshot":
        prompt = strings(attachment.systemPrompt).join("");
        if (Array.isArray(attachment.tools)) tools = list(attachment.tools);
        return;
      case "queued_command":
        return tally.add("notices", { text: text(attachment.prompt) });
      case "critical_system_reminder":
        return tally.add("notices", { text: text(attachment.content) });
    }
  };

  const heard = (entry: Entry) => {
    for (const block of contentOf(entry)) {
      if (block.type === "tool_result") {
        const call = calls.get(block.tool_use_id);
        for (const each of typeof block.content === "string"
          ? [{ type: "text", text: block.content }]
          : list(block.content))
          tally.called(
            call?.name ?? "Other",
            each.type === "image" ? imageOf(each) : { text: text(each.text) },
            call?.item,
          );
      } else if (block.type === "image") {
        tally.add("attachments", imageOf(block), { name: "Images" });
      } else {
        const said = { text: text(block.text) };
        if (entry.isCompactSummary === true) tally.add("summary", said);
        else if (entry.isMeta === true && SKILL.test(said.text))
          tally.add(
            "skills",
            said,
            skillOf(said.text, calls.get(entry.sourceToolUseID)?.item?.name),
          );
        else tally.add(entry.isMeta === true ? "notices" : "messages", said);
      }
    }
  };

  const answered = (entry: Entry) => {
    const message = record(entry.message);
    for (const block of contentOf(entry)) {
      if (block.type === "text") tally.add("replies", { text: text(block.text) });
      if (block.type !== "tool_use") continue;
      const input = record(block.input);
      const tool = text(block.name);
      const server = Parts.mcpServer(tool);
      const call = {
        name: server ?? tool,
        item:
          server !== undefined
            ? { name: tool.slice(`mcp__${server}__`.length) }
            : tool === "Skill"
              ? { name: text(input.skill).replace(/^\//, "") }
              : Parts.callFor(input, folder),
      };
      calls.set(block.id, call);
      tally.called(call.name, { text: JSON.stringify(input) }, call.item);
    }
    const { thinking_tokens } = record(record(message.usage).output_tokens_details);
    if (typeof thinking_tokens === "number") thought.set(message.id, thinking_tokens);
  };

  for (const entry of sent(entries)) {
    if (entry.type === "assistant") answered(entry);
    else if (entry.type === "user") heard(entry);
    else if (entry.type === "attachment") attached(record(entry.attachment));
  }
  tally.add("prompt", { text: prompt });
  for (const tool of tools) tally.told(text(tool.name), JSON.stringify(tool));
  for (const tokens of thought.values()) tally.add("thinking", { tokens });
  return tally.parts(measured);
};

const read = async (
  home: string,
  { sessionId, folder, usedTokens }: Parts.Session,
): Promise<ReadonlyArray<Parts.Part> | undefined> => {
  const projects = NodePath.join(home, "projects");
  const copies = await Promise.all(
    (await NodeFS.readdir(projects).catch(() => [])).map(async (project) => {
      const path = NodePath.join(projects, project, `${sessionId}.jsonl`);
      const stat = await NodeFS.stat(path).catch(() => undefined);
      return stat?.isFile() ? [{ path, at: stat.mtimeMs }] : [];
    }),
  );
  const newest = copies.flat().toSorted((a, b) => b.at - a.at)[0];
  if (newest === undefined) return undefined;
  const lines = await Parts.linesSince(newest.path, (line) => line.includes(BOUNDARY));
  return lines && partsOf(await Parts.parsed(lines), folder, usedTokens);
};

/** What fills the context of a session, or undefined when its transcript isn't there. */
export const contextOf = (settings: ClaudeSettings, session: Parts.Session) =>
  Effect.gen(function* () {
    const { environment, homePath } = yield* claudeHostEnvironment(settings.homePath);
    const home =
      homePath ||
      environment.CLAUDE_CONFIG_DIR?.trim() ||
      NodePath.join(yield* HostProcess.HomeDirectory, ".claude");
    return yield* Effect.tryPromise(() => read(NodePath.resolve(home), session));
  });
