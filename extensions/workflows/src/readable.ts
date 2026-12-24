import type { WorkflowQuestion, WorkflowStep } from "@unblock/orchestration-contracts";
import * as Schema from "effect/Schema";

import type * as Workflow from "./workflow.ts";

const TEXT_CHARS = 4_000;
const TOO_LONG = "Too long to show here.";
const WORDS: Record<string, string> = { api: "API", ci: "CI", id: "ID", pr: "PR", url: "URL" };

/** What a person reads of a step, beside the engine's own fields. */
export const Step = {
  title: Schema.optional(Schema.String),
  /** What it produced or why it failed, as Markdown. */
  text: Schema.optional(Schema.NullOr(Schema.String)),
  /** What a person chose, for a question they answered. */
  choice: Schema.optional(Schema.String),
};

export const Choice = Schema.Struct({
  value: Schema.String,
  description: Schema.optional(Schema.String),
  needsReason: Schema.optional(Schema.Boolean),
});

/** What a person reads of an open question. */
export const Question = {
  title: Schema.optional(Schema.String),
  /** What they decide on, as Markdown: the question's data, or what the step before it produced. */
  text: Schema.optional(Schema.NullOr(Schema.String)),
  choices: Schema.optional(Schema.Array(Choice)),
  links: Schema.optional(Schema.Array(Schema.Struct({ label: Schema.String, url: Schema.String }))),
};

/** `runChecks` or `run-checks` as "Run checks". */
export const words = (name: string) => {
  const [first = "", ...rest] = name
    .replaceAll(/([a-z\d])([A-Z])/g, "$1 $2")
    .split(/[\s._/:-]+/)
    .filter((word) => word !== "" && !/^(?=.*\d)[\da-f]{8,}$/i.test(word))
    .map((word) => WORDS[word.toLowerCase()] ?? word.toLowerCase());
  return first === "" ? "Step" : [`${first[0]!.toUpperCase()}${first.slice(1)}`, ...rest].join(" ");
};

type Outline = NonNullable<Workflow.Descriptor["outline"]>;

const FIXED: Record<string, Outline[number]> = {
  onEnd: {
    name: "onEnd",
    kind: "step",
    title: "Clean up",
    doing: "Cleaning up",
    done: "Cleaned up",
  },
};

const outlined = (outline: Outline | undefined, name: string) =>
  outline?.find((each) => each.name === name) ?? FIXED[name];

/** A step in the workflow's own words, or in its name's when the outline leaves it out. */
export const titleOf = (
  outline: Outline | undefined,
  step: { readonly name: string; readonly kind: string; readonly status: string },
) => {
  if (step.kind === "queue") return "Wait for its turn";
  const known = outlined(outline, step.name);
  if (known === undefined) return words(step.name);
  if (step.status === "running") return known.doing ?? known.title;
  return step.status === "completed" ? (known.done ?? known.title) : known.title;
};

const isObject = (value: Schema.Json | undefined): value is Schema.JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const hidden = (key: string, value: Schema.Json) =>
  value === null ||
  value === "" ||
  key === "_tag" ||
  /^ids?$|[a-z\d]Ids?$|_ids?$/.test(key) ||
  (typeof value === "string" && /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value));

const factsOf = (value: Schema.JsonObject) =>
  Object.entries(value).filter(([key, field]) => field !== undefined && !hidden(key, field));

const isLog = (key: string) => /^(stdout|stderr|output|logs?|diff)$/i.test(key);

const isShort = (value: Schema.Json): value is string | number | boolean =>
  typeof value === "string"
    ? value.length <= 200 && !value.includes("\n")
    : typeof value === "number" || typeof value === "boolean";

const plain = (value: string | number | boolean) =>
  typeof value === "boolean" ? (value ? "Yes" : "No") : String(value);

/** One line for a value inside a list, without what does not fit one. */
const inline = (value: Schema.Json): string => {
  if (value === null) return "";
  if (typeof value !== "object") return plain(value).replaceAll(/\s*\n\s*/g, " ");
  if (Array.isArray(value)) return value.map(inline).filter(Boolean).join(", ");
  return factsOf(value as Schema.JsonObject)
    .map(([key, field]) => [key, inline(field)] as const)
    .filter(([, text]) => text !== "")
    .map(([key, text]) => (/^(title|name|label)$/.test(key) ? text : `${words(key)}: ${text}`))
    .join(" · ");
};

const parsed = (text: string): Schema.Json | undefined => {
  if (!/^\s*(\{|\[\s*(["{[\]\d-]|true|false|null))/.test(text)) return undefined;
  try {
    return JSON.parse(text) as Schema.Json;
  } catch {
    return undefined;
  }
};

const parsedText = (json: string) => {
  try {
    return `${String(JSON.parse(json))}…`;
  } catch {
    return undefined;
  }
};

/** The text of a JSON string the journal cut short, which ends in "…" instead of its quote. */
const cutText = (text: string) =>
  text.startsWith('"') && text.endsWith("…")
    ? parsedText(`${text.slice(0, -1).replace(/(?<!\\)((?:\\\\)*)\\(u[\da-f]{0,3})?$/i, "$1")}"`)
    : undefined;

const written = (text: string): string => {
  const value = parsed(text);
  if (value !== undefined && typeof value === "object") return markdown(value);
  const whole = cutText(text) ?? text;
  return whole.endsWith("…") && /^\s*(\{\s*"|\[\s*[\d{["tfn-])/.test(whole)
    ? TOO_LONG
    : whole.trim();
};

const markdown = (value: Schema.Json): string => {
  if (value === null) return "";
  if (typeof value === "string") return written(value);
  if (typeof value !== "object") return plain(value);
  if (Array.isArray(value)) {
    return value
      .map(inline)
      .filter(Boolean)
      .map((line) => `- ${line}`)
      .join("\n");
  }
  const fields = factsOf(value as Schema.JsonObject);
  const [only] = fields;
  if (only === undefined) return "";
  if (fields.length === 1) return isLog(only[0]) ? logged(only[1]) : markdown(only[1]);
  const facts = fields
    .filter(([, field]) => isShort(field))
    .map(([key, field]) => `- ${words(key)}: ${inline(field)}`);
  const sections = fields
    .filter(([, field]) => !isShort(field))
    .map(([key, field]) => [words(key), isLog(key) ? logged(field) : markdown(field)] as const)
    .filter(([, text]) => text !== "")
    .map(([title, text]) => `**${title}**\n\n${text}`);
  return [facts.join("\n"), ...sections].filter(Boolean).join("\n\n");
};

const logged = (value: Schema.Json) =>
  typeof value === "string" && value.trim() !== ""
    ? `\`\`\`text\n${value.trimEnd().replaceAll("```", "'''")}\n\`\`\``
    : markdown(value);

/** A result as Markdown a person reads: text, a list or facts. Never JSON, and no ids. */
export const textOf = (value: Schema.Json): string | null => {
  const text = markdown(value);
  if (text === "") return null;
  if (text.length <= TEXT_CHARS) return text;
  const cut = text.slice(0, TEXT_CHARS);
  const whole = cut.slice(0, Math.max(cut.lastIndexOf("\n"), TEXT_CHARS / 2));
  return `${whole}${(whole.match(/^```/gm)?.length ?? 0) % 2 === 1 ? "\n```" : ""}\n\n…`;
};

const keysOf = (value: Schema.JsonObject) => Object.keys(value).toSorted().join();

/** Why a `step.try` failed, or what a tried step or agent gave. */
const attempted = (value: Schema.Json) => {
  if (!isObject(value)) return { value };
  if (value["outcome"] === "failed" && typeof value["reason"] === "string") {
    return { failed: value["reason"] };
  }
  return value["outcome"] === "done" && /^outcome,(thread,)?value$/.test(keysOf(value))
    ? { value: value["value"] ?? null }
    : { value };
};

/** A step as a person reads it, in place of its raw result. */
export const step = (outline: Outline | undefined, each: WorkflowStep) => {
  const result = attempted(each.result);
  const status = result.failed === undefined ? each.status : "failed";
  const answer = each.kind === "ask" && isObject(each.result) ? each.result : undefined;
  const text =
    status === "failed"
      ? (result.failed ?? each.detail)
      : textOf(answer === undefined ? (result.value ?? null) : (answer["reason"] ?? null));
  return {
    ...each,
    status,
    result: null,
    said: null,
    title: titleOf(outline, { ...each, status }),
    text: text ?? (each.said === null ? null : textOf(each.said)),
    ...(typeof answer?.["choice"] === "string" ? { choice: answer["choice"] } : {}),
  };
};

const Request = Schema.Struct({
  title: Schema.String,
  choices: Schema.Array(Schema.String),
  choiceDetails: Schema.optional(
    Schema.Array(
      Schema.Struct({
        value: Schema.String,
        description: Schema.optional(Schema.String),
        requireReason: Schema.optional(Schema.Boolean),
      }),
    ),
  ),
  links: Question.links,
  data: Schema.optional(Schema.Json),
});
const isRequest = Schema.is(Request);

/** What an open question asks, or null when it was not asked with `ask`. */
export const titleOfQuestion = (question: WorkflowQuestion) =>
  isRequest(question.request) ? question.request.title : null;

/** An open question as a person reads it, with `before` the text of the last step that ended. */
export const question = (each: WorkflowQuestion, before: string | null) => {
  if (!isRequest(each.request)) return each;
  const { title, choices, choiceDetails, links, data } = each.request;
  return {
    ...each,
    request: null,
    title,
    text: data === undefined ? before : textOf(data),
    choices: choices.map((value) => {
      const detail = choiceDetails?.find((one) => one.value === value);
      return {
        value,
        ...(detail?.description === undefined ? {} : { description: detail.description }),
        ...(detail?.requireReason === true ? { needsReason: true } : {}),
      };
    }),
    ...(links === undefined ? {} : { links }),
  };
};
