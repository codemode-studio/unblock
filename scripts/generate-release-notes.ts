// The notes' shape, the model's instructions and how what it answers is checked follow T3 Code
// (https://github.com/pingdotgg/t3code), scripts/generate-release-notes.ts at commit b8dbec2cb.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration-shared/LICENSE-T3CODE.

import { spawnSync } from "node:child_process";
import * as path from "node:path";

import { compare, parse, type Release, releases, REPOSITORY } from "./release-tags.ts";

const REPO = path.join(import.meta.dirname, "..");
const MODEL = "gpt-6.1-terra";
const HIGHLIGHTS_MOST = 7;
const BODY_MOST = 300;
const ANSWERS_WITHIN = 3 * 60 * 1000;

const INSTRUCTIONS = `Write up to ${HIGHLIGHTS_MOST} bullet points for the Unblock update popover. Unblock is an app for working with coding agents. Cover the desktop app, the web app, the kernel and the un command.

Give a feature a bullet only when it lets users do something they could not do before, removes a real limitation they hit in normal use, or cuts meaningful steps or wait time from a common task. Judge the outcome, regardless of the commit prefix. A new setting, a large diff, or support for one more edge case is not enough.

Lead with new capabilities. Give a bug fix its own bullet only when the source shows lost work or a core workflow that users could not complete in normal use. Leave isolated failures, cosmetic polish, and routine fixes in the count. Skip internal work, docs, tests, and dependency bumps. Group commits only when they deliver the same user outcome. ${HIGHLIGHTS_MOST} is a ceiling. Stop when the qualifying changes run out, even if that leaves zero bullets.

Each bullet has a short feature name and one sentence of at most 20 words. Say what the user can do or what now works. Use product names people see in the app and leave out protocol or implementation details. Describe the shipped behavior at the end of the range. No title, headings, introduction, example prompts, hype, commit hashes, or em dashes.

Return JSON with a "highlights" array. For each highlight, give "label" (plain text, no final period), "detail" (one sentence), and "commits" (the bracketed input numbers of all commits it covers). Use the subjects and descriptions as source material. The release script adds the formatting, count of remaining fixes and performance improvements, and contributor credit.`;

export interface Commit {
  readonly subject: string;
  readonly author: string;
  readonly body: string;
}

export interface Highlight {
  readonly label: string;
  readonly detail: string;
  /** The commits it covers, counted from 1. */
  readonly commits: ReadonlyArray<number>;
}

const SUBJECT = /^([a-z]+)(?:\(([^)]*)\))?!?:\s*(.+)$/i;

const counted = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const nameOf = (scope: string) =>
  /^(?:api|cli|mcp|ssh|ui)$/i.test(scope) ? scope.toUpperCase() : capital(scope);

/** The features as their commits name them, for when no model writes the notes. */
export const highlightsOf = (commits: ReadonlyArray<Commit>): ReadonlyArray<Highlight> =>
  commits
    .flatMap(({ subject }, index) => {
      const [, type, scope, summary] = SUBJECT.exec(subject) ?? [];
      return type?.toLowerCase() === "feat" && summary
        ? [
            {
              label: nameOf(scope || "New"),
              detail: `${capital(summary).replace(/\.$/, "")}.`,
              commits: [index + 1],
            },
          ]
        : [];
    })
    .slice(0, HIGHLIGHTS_MOST);

const isText = (value: unknown) => typeof value === "string" && value.trim() !== "";

/** What a model answered, or nothing when any of it isn't about these commits. */
export const readHighlights = (
  text: string,
  commits: number,
): ReadonlyArray<Highlight> | undefined => {
  let answer: { readonly highlights?: unknown } | null;
  try {
    answer = JSON.parse(text) as { readonly highlights?: unknown } | null;
  } catch {
    return undefined;
  }
  const said = answer?.highlights;
  if (!Array.isArray(said)) return undefined;
  const sound = (said as ReadonlyArray<Partial<Highlight> | null>).every(
    (each) =>
      isText(each?.label) &&
      isText(each?.detail) &&
      Array.isArray(each?.commits) &&
      each.commits.length > 0 &&
      each.commits.every((id) => Number.isInteger(id) && id >= 1 && id <= commits),
  );
  return sound ? (said as ReadonlyArray<Highlight>).slice(0, HIGHLIGHTS_MOST) : undefined;
};

const leftOver = (commits: ReadonlyArray<Commit>, highlights: ReadonlyArray<Highlight>) => {
  const covered = new Set(highlights.flatMap((highlight) => highlight.commits));
  const kinds = commits.flatMap(({ subject }, index) => {
    const type = SUBJECT.exec(subject)?.[1]?.toLowerCase();
    return !covered.has(index + 1) && (type === "fix" || type === "perf") ? [type] : [];
  });
  if (kinds.length === 0) return undefined;
  const one = kinds.length === 1;
  const kind = !kinds.includes("perf")
    ? one
      ? "bug fix"
      : "bug fixes"
    : !kinds.includes("fix")
      ? one
        ? "performance improvement"
        : "performance improvements"
      : "bug fixes and performance improvements";
  return { count: kinds.length, kind };
};

export const notesOf = (
  tag: string,
  previous: string,
  commits: ReadonlyArray<Commit>,
  highlights: ReadonlyArray<Highlight>,
) => {
  const people = new Set(
    commits.flatMap(({ author }) => (author.endsWith("[bot]") ? [] : [author])),
  );
  const left = leftOver(commits, highlights);
  const bullets = highlights
    .map(({ label, detail }) => `- **${label.trim().replace(/\.$/, "")}.** ${detail.trim()}`)
    .join("\n");
  const footer =
    left &&
    (bullets ? `### Plus ${left.count} more ${left.kind}.` : `**${left.count} ${left.kind}.**`);
  const changelog = commits.map(({ subject }) => `- ${subject}`).join("\n");
  return [
    `**${tag}** · ${counted(commits.length, "change")} from ${counted(people.size, "contributor")}`,
    bullets,
    footer,
    `<details>\n<summary>Full changelog</summary>\n\n${changelog}\n\n${REPOSITORY}/compare/${previous}...${tag}\n\n</details>`,
  ]
    .filter(Boolean)
    .join("\n\n");
};

/** The release before `tag` that its track offered: nightlies follow any, stable ones a stable. */
export const releaseBefore = (list: ReadonlyArray<Release>, tag: string) => {
  const version = parse(tag);
  if (version === undefined) throw new Error(`${tag} isn’t a release.`);
  return list
    .filter(
      (release) =>
        compare(release.version, version) < 0 &&
        (version.nightly !== undefined || release.version.nightly === undefined),
    )
    .toSorted((a, b) => compare(b.version, a.version))[0];
};

const git = (...args: ReadonlyArray<string>) => {
  const ran = spawnSync("git", args, { cwd: REPO, encoding: "utf8", maxBuffer: 64 * 1024 ** 2 });
  if (ran.status !== 0) throw new Error(`git ${args[0]} failed: ${ran.stderr.trim()}`);
  return ran.stdout;
};

const written = async (commits: ReadonlyArray<Commit>, key: string) => {
  const source = commits
    .map(({ subject, body }, index) => {
      const about = body
        .split("\n")
        .filter((line) => line.trim() !== "" && !/^[\w-]+-by:/i.test(line))
        .join(" ")
        .replace(/\s+/g, " ")
        .slice(0, BODY_MOST)
        .replace(/\p{Surrogate}$/u, "");
      return `[${index + 1}] ${subject}${about ? `\n  > ${about}` : ""}`;
    })
    .join("\n");
  const response = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: MODEL,
      reasoning: { effort: "low" },
      instructions: INSTRUCTIONS,
      text: { format: { type: "json_object" } },
      input: `Choose highlights as JSON from these commits:\n${source}`,
    }),
    signal: AbortSignal.timeout(ANSWERS_WITHIN),
  });
  if (!response.ok) throw new Error(`OpenAI answered ${response.status}.`);
  const answer = (await response.json()) as {
    readonly status: string;
    readonly output: ReadonlyArray<{
      readonly content?: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
    }>;
  };
  const text = answer.output
    .flatMap(({ content }) => content ?? [])
    .map((part) => (part.type === "output_text" ? (part.text ?? "") : ""))
    .join("");
  const highlights =
    answer.status === "completed" ? readHighlights(text, commits.length) : undefined;
  if (highlights === undefined) throw new Error("OpenAI answered something else than highlights.");
  return highlights;
};

const main = async (tag: string) => {
  const tags = git("tag", "--list")
    .split("\n")
    .map((each) => ({ tag: each, commit: "" }));
  const previous = releaseBefore(releases(tags), tag)?.tag;
  if (previous === undefined) return;
  const commits = git("log", "--reverse", "--format=%s%x1f%an%x1f%b%x1e", `${previous}..${tag}`)
    .split("\x1e")
    .filter((entry) => entry.trim() !== "")
    .map((entry): Commit => {
      const [subject = "", author = "", body = ""] = entry.trimStart().split("\x1f");
      return { subject, author, body };
    });
  if (commits.length === 0) return;
  const key = process.env.OPENAI_API_KEY;
  const highlights = key
    ? await written(commits, key).catch((error: Error) => {
        console.error(`::warning title=Release notes::${error.message}`);
        return highlightsOf(commits);
      })
    : highlightsOf(commits);
  console.log(notesOf(tag, previous, commits, highlights));
};

if (import.meta.main) {
  const [tag] = process.argv.slice(2);
  if (tag === undefined) throw new Error("Usage: node scripts/generate-release-notes.ts <tag>");
  await main(tag);
}
