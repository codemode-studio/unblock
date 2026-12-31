import * as fs from "node:fs";
import * as path from "node:path";

/** Licences that let anyone ship the code in a download, as long as their text goes with it. */
const ALLOWED = new Set([
  "0BSD",
  "Apache-2.0",
  "Apache-2.0 WITH LLVM-exception",
  "BlueOak-1.0.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "CC-BY-4.0",
  "CDLA-Permissive-2.0",
  "ISC",
  "MIT",
  "OFL-1.1",
  "Unicode-3.0",
  "Unlicense",
  "Zlib",
]);
const NOTICE = /^(?:licen[cs]e|copying|copyright|notice|ofl|thirdpartynotice)/i;
/** What a part says of the code in it that is others'. */
const THIRD_PARTY = /^third[-_]party/i;
const SKIPPED = new Set(["node_modules", "target", ".git", "test", "tests", "examples"]);

const PERMISSION = `Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.`;

const ISC = `Permission to use, copy, modify, and/or distribute this software for any purpose with or without fee is hereby granted, provided that the above copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.`;

const bsd = (
  extra = "",
) => `Redistribution and use in source and binary forms, with or without modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this list of conditions and the following disclaimer.

2. Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the following disclaimer in the documentation and/or other materials provided with the distribution.${extra}

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.`;

const NO_ENDORSEMENT = `

3. Neither the name of the copyright holder nor the names of its contributors may be used to endorse or promote products derived from this software without specific prior written permission.`;

export interface Part {
  readonly name: string;
  readonly licence: string;
  readonly texts: ReadonlyArray<string>;
  /** The notices of others' code in it, which don't stand in for its own licence. */
  readonly others?: ReadonlyArray<string>;
  /** Who wrote it and where it lives, for one published without its licence text. */
  readonly by?: string;
}

/** The parts of an SPDX expression that `operator` joins, outside any brackets. */
const joinedBy = (operator: "AND" | "OR", expression: string) => {
  const parts = [""];
  let depth = 0;
  for (const word of expression.split(/(\s+|[()])/)) {
    if (word === "(") depth++;
    if (word === ")") depth--;
    if (depth === 0 && word === operator) parts.push("");
    else parts[parts.length - 1] += word;
  }
  return parts.map((part) => part.trim());
};

/** The licence of a part that came without its text, when the text is one everybody shares. */
const standardText = ({ licence, by }: Part, apache: string | undefined) => {
  if (!by) return [];
  const choices = joinedBy("OR", licence);
  const text = choices.includes("MIT")
    ? PERMISSION
    : choices.includes("ISC")
      ? ISC
      : choices.includes("BSD-2-Clause")
        ? bsd()
        : choices.includes("BSD-3-Clause")
          ? bsd(NO_ENDORSEMENT)
          : choices.includes("Apache-2.0")
            ? apache
            : undefined;
  return text === undefined ? [] : [`Copyright (c) ${by}\n\n${text}`];
};

/** Whether an SPDX expression can be met with allowed licences alone. */
export const isAllowed = (expression: string): boolean => {
  const [either, both] = [joinedBy("OR", expression), joinedBy("AND", expression)];
  if (either.length > 1) return either.some(isAllowed);
  if (both.length > 1) return both.every(isAllowed);
  const [, inner] = /^\((.*)\)$/.exec(expression) ?? [];
  return inner === undefined ? ALLOWED.has(expression) : isAllowed(inner.trim());
};

/** The licence and notice files in `folder`, the folders inside it included. */
export const noticesIn = (folder: string, depth = 4, named = NOTICE): ReadonlyArray<string> =>
  fs.readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(folder, entry.name);
    if (entry.isDirectory()) {
      return depth === 0 || SKIPPED.has(entry.name) ? [] : noticesIn(file, depth - 1, named);
    }
    return entry.isFile() &&
      named.test(entry.name) &&
      !/\.(?:[cm]?[jt]sx?|rs|json|map)$/.test(entry.name)
      ? [fs.readFileSync(file, "utf8").trim()]
      : [];
  });

interface PackageJson {
  readonly name: string;
  readonly version: string;
  readonly license?: string | { readonly type?: string };
  readonly author?: string | { readonly name?: string };
  readonly repository?: string | { readonly url?: string };
}

const credit = (author: string | undefined, repository: string | null | undefined) =>
  [author, repository && `(${repository})`].filter(Boolean).join(" ");

/** The npm packages under pnpm's store in `modules`. */
export const npmParts = (modules: string): ReadonlyArray<Part> => {
  const parts = new Map<string, Part>();
  for (const manifest of fs.globSync(
    [".pnpm/*/node_modules/*/package.json", ".pnpm/*/node_modules/@*/*/package.json"],
    { cwd: modules },
  )) {
    const folder = path.join(modules, path.dirname(manifest));
    if (fs.lstatSync(folder).isSymbolicLink()) continue;
    const { name, version, license, author, repository } = JSON.parse(
      fs.readFileSync(path.join(folder, "package.json"), "utf8"),
    ) as PackageJson;
    parts.set(`${name} ${version}`, {
      name: `${name} ${version}`,
      licence: typeof license === "string" ? license : (license?.type ?? "none"),
      texts: noticesIn(folder, 1),
      others: noticesIn(folder, 1, THIRD_PARTY),
      by: credit(
        typeof author === "string" ? author : author?.name,
        typeof repository === "string" ? repository : repository?.url,
      ),
    });
  }
  return [...parts.values()];
};

interface Metadata {
  readonly packages: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly version: string;
    readonly license: string | null;
    readonly authors: ReadonlyArray<string>;
    readonly repository: string | null;
    readonly manifest_path: string;
  }>;
  readonly resolve: {
    readonly root: string;
    readonly nodes: ReadonlyArray<{
      readonly id: string;
      readonly deps: ReadonlyArray<{
        readonly pkg: string;
        readonly dep_kinds: ReadonlyArray<{ readonly kind: string | null }>;
      }>;
    }>;
  };
}

/** The crates linked into the desktop. `locate` turns a path in the build container into one here. */
export const crateParts = (
  { packages, resolve }: Metadata,
  locate: (path: string) => string,
): ReadonlyArray<Part> => {
  const nodes = new Map(resolve.nodes.map((node) => [node.id, node]));
  const linked = new Set([resolve.root]);
  for (const id of linked) {
    for (const { pkg, dep_kinds } of nodes.get(id)?.deps ?? []) {
      if (dep_kinds.some(({ kind }) => kind === null)) linked.add(pkg);
    }
  }
  return packages
    .filter(({ id }) => linked.has(id) && id !== resolve.root)
    .map(({ name, version, license, manifest_path, authors, repository }) => {
      let folder = path.dirname(locate(manifest_path));
      let texts = noticesIn(folder);
      while (texts.length === 0 && folder.includes("/checkouts/")) {
        folder = path.dirname(folder);
        texts = noticesIn(folder, 0);
      }
      return {
        by: credit(authors.join(", ") || `the ${name} authors`, repository),
        name: `${name} ${version}`,
        licence: license?.replaceAll("/", " OR ") ?? "none",
        texts,
      };
    });
};

/** The text that goes with a download, or an error naming every part whose licence doesn't let it. */
export const noticesOf = (parts: ReadonlyArray<Part>) => {
  const refused = parts.filter(({ licence }) => !isAllowed(licence));
  if (refused.length > 0) {
    throw new Error(
      `These can’t go in a download under their licence:\n${refused.map(({ name, licence }) => `  ${name}: ${licence}`).join("\n")}`,
    );
  }
  const apache = parts
    .flatMap(({ texts }) => texts)
    .find((text) => /^\s*Apache License\s+Version 2\.0/.test(text));
  const licensed = parts.map((part) =>
    part.texts.length > 0 ? part : { ...part, texts: standardText(part, apache) },
  );
  const bare = licensed.filter(({ texts }) => texts.length === 0);
  if (bare.length > 0) {
    throw new Error(
      `These carry no licence text to include:\n${bare.map(({ name, licence }) => `  ${name}: ${licence}`).join("\n")}`,
    );
  }
  const byText = new Map<string, Array<string>>();
  for (const { name, licence, texts, others = [] } of licensed) {
    const text = [...new Set([...texts, ...others])].join("\n\n");
    byText.set(text, [...(byText.get(text) ?? []), `${name} (${licence})`]);
  }
  return [...byText]
    .map(([text, names]) => `${"=".repeat(78)}\n${names.toSorted().join("\n")}\n\n${text}\n`)
    .toSorted()
    .join("\n");
};
