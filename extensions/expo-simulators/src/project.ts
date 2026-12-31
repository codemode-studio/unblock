import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const ID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const IN_CODE = new RegExp(`\\bprojectId["']?\\s*:\\s*["'\`](${ID})["'\`]`, "gi");
const MENTION = /\bprojectId\b/g;
const CODE = ["ts", "mts", "js", "mjs", "cjs"].map((ending) => `app.config.${ending}`);
const DATA = ["app.config.json", "app.json"];

interface AppJson {
  readonly expo?: AppJson;
  readonly extra?: { readonly eas?: { readonly projectId?: unknown } };
}

const read = (folder: string, name: string) => {
  try {
    return NodeFS.readFileSync(NodePath.join(folder, name), "utf8");
  } catch {
    return undefined;
  }
};

const inData = (text: string): ReadonlyArray<string> => {
  try {
    const json = JSON.parse(text) as AppJson;
    const id = (json.expo ?? json).extra?.eas?.projectId;
    return typeof id === "string" && new RegExp(`^${ID}$`, "i").test(id) ? [id] : [];
  } catch {
    return [];
  }
};

/** What a config names a project as when only running it would tell which. */
const UNKNOWN = "unknown";

const inCode = (text: string): ReadonlyArray<string> => {
  const written = [...text.matchAll(IN_CODE)].map(([, id]) => id!);
  return written.length === (text.match(MENTION)?.length ?? 0) ? written : [UNKNOWN];
};

const namedIn = (folder: string) => [
  ...CODE.flatMap((name) => inCode(read(folder, name) ?? "")),
  ...DATA.flatMap((name) => inData(read(folder, name) ?? "")),
];

const foldersIn = (folder: string) => {
  try {
    return NodeFS.readdirSync(folder, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map(({ name }) => NodePath.join(folder, name));
  } catch {
    return [];
  }
};

/**
 * The Expo project of the app in `folder`: at its root, or below `apps` or `packages`. None when
 * several are named, since each session bills the one it runs under.
 */
export const of = (folder: string): string | undefined => {
  const folders = [
    folder,
    ...foldersIn(NodePath.join(folder, "apps")),
    ...foldersIn(NodePath.join(folder, "packages")),
  ];
  const named = new Set(folders.flatMap(namedIn).map((id) => id.toLowerCase()));
  const [only] = named;
  return named.size === 1 && only !== UNKNOWN ? only : undefined;
};
