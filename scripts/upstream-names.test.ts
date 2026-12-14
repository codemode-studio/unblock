import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { expect, it } from "vite-plus/test";

const root = path.join(import.meta.dirname, "..");

const UPSTREAM_NAME = /(?<![A-Za-z0-9])[tT]3(?![0-9])|(?<=[a-z])T3(?![a-z0-9])/;

const EVERYWHERE = [
  /^\/\/ Ported from T3 Code \(.*/g,
  /Copyright \(c\) 2026 T3 Tools Inc\./g,
  /\/\/ Stand-in for T3 Code's /g,
  /\/\/ Follows the order of T3 Code's /g,
  /LICENSE-T3CODE/g,
  /pingdotgg\/t3code/g,
  /refs\/src\/t3code/g,
];

const IN_FILES: { files: RegExp; allowed: RegExp[] }[] = [
  {
    files: /(^|\/)port\.json$/,
    allowed: [/^\s*"(name|notice|upstream|from)": .*/g, /^\s*"@t3tools\/[^"]+": /g],
  },
  {
    files: /^(AGENTS\.md|ARCHITECTURE\.md|DESIGN\.md|README\.md|pnpm-workspace\.yaml)$/,
    allowed: [/T3 Code/g],
  },
  { files: /\/testkit\/fixtures\/.*\.ndjson$/, allowed: [/.*/g] },
  {
    files: /\/AcpAdapterV2\.testkit\.ts(\.patch)?$/,
    allowed: [
      /"t3_code_instructions>"/g,
      /"running in T3 Code through"/g,
      /"in T3 Code's files viewer"/g,
    ],
  },
  {
    files: /\/testkit\/fixtures\/claude_local_bash_task\/output\.ts$/,
    allowed: [/@t3tools\/web/g],
  },
  { files: /\/provider\/model-manifest\.json$/, allowed: [/"t3CodeRange"/g] },
  { files: /\/patches\/.*\.patch$/, allowed: [/^-.*/g] },
  { files: /\/paletteSearch\.test\.ts(\.patch)?$/, allowed: [/t3code#22889/g] },
  { files: /^pnpm-lock\.yaml$|^scripts\/(port|upstream-names)\.test\.ts$/, allowed: [/.*/g] },
];

it("names no file or part of the product after T3 Code outside its provenance and references", () => {
  const listed = spawnSync("git", ["ls-files", "-z", "-co", "--exclude-standard"], {
    cwd: root,
    encoding: "utf8",
  }).stdout;
  const found: string[] = [];
  for (const file of listed.split("\0").filter(Boolean)) {
    if (UPSTREAM_NAME.test(file.replaceAll("LICENSE-T3CODE", ""))) found.push(file);
    const full = path.join(root, file);
    const stat = fs.lstatSync(full, { throwIfNoEntry: false });
    if (!stat) continue;
    const bytes = stat.isSymbolicLink()
      ? fs.readlinkSync(full, { encoding: "buffer" })
      : fs.readFileSync(full);
    if (bytes.includes(0)) continue;
    const allowed = [
      ...EVERYWHERE,
      ...IN_FILES.filter((entry) => entry.files.test(file)).flatMap((entry) => entry.allowed),
    ];
    bytes
      .toString("utf8")
      .split("\n")
      .forEach((line, index) => {
        const rest = allowed.reduce((text, pattern) => text.replace(pattern, ""), line);
        if (UPSTREAM_NAME.test(rest)) found.push(`${file}:${index + 1}: ${line.trim()}`);
      });
  }
  expect(found).toEqual([]);
});
