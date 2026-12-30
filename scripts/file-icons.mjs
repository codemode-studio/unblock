// Writes assets/files/icons.json from @pierre/trees and T3 Code's additions to it:
//   npm pack @pierre/trees@1.0.0 && tar -xzf pierre-trees-1.0.0.tgz
//   node scripts/file-icons.mjs package refs/src/t3code
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [pierre, t3code] = process.argv.slice(2);
if (!pierre || !t3code) throw new Error("Pass the unpacked @pierre/trees and a T3 Code checkout.");
const source = readFileSync(join(pierre, "dist/builtInIcons.js"), "utf8");
const style = readFileSync(join(pierre, "dist/style.js"), "utf8");
const { T3_FILE_ICON_SPRITE, T3_PIERRE_ICONS } = await import(
  pathToFileURL(resolve(t3code, "packages/shared/src/fileTreeIcons.ts"))
);

/** A constant of the package that is a plain table of strings. */
const table = (name) =>
  Object.fromEntries(
    new RegExp(`const ${name} = \\{([\\s\\S]*?)\\n\\};`)
      .exec(source)[1]
      .matchAll(/^\s*"?([^":\s][^":]*)"?: "([^"]+)"/gm)
      .map(([, key, value]) => [key.toLowerCase(), value]),
  );
const palette = Object.fromEntries(
  style
    .matchAll(/--trees-icon-([a-z]+): ?light-dark\((#[0-9a-f]{6}), (#[0-9a-f]{6})\)/g)
    .map(([, name, light, dark]) => [name, [light, dark]]),
);
const colors = Object.fromEntries(
  style
    .matchAll(/--trees-file-icon-color-([a-z]+): var\([^,]+, var\(--trees-icon-([a-z]+)\)\)/g)
    .map(([, token, name]) => [token, palette[name]]),
);

const icons = {};
const add = (sprite, prefix, colorOf) => {
  for (const [, id, attributes, body] of sprite.matchAll(
    /<symbol id="([^"]+)"([^>]*)>([\s\S]*?)<\/symbol>/g,
  )) {
    if (!id.startsWith(prefix)) continue;
    const name = id.slice(prefix.length);
    const box = /viewBox="([^"]+)"/.exec(attributes)[1];
    const drawn = body
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/ class="[^"]*"/g, "")
      .replace(/ style="(stroke|fill): [^"]*"/g, ' $1="currentColor"')
      .replace(/\s*\n\s*/g, "");
    const [light, dark] = colorOf(name, attributes) ?? palette.gray;
    icons[name] = {
      svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${box}">${drawn}</svg>`,
      light,
      dark,
    };
  }
};
add(source, "file-tree-builtin-", (name) => colors[name]);
const documents = {
  pdf: "red",
  word: "blue",
  spreadsheet: "green",
  slides: "orange",
  epub: "indigo",
};
add(T3_FILE_ICON_SPRITE, "t3-file-icon-", (name, attributes) => {
  const own = /light-dark\((#[0-9a-f]{6}), (#[0-9a-f]{6})\)/.exec(attributes);
  return own ? own.slice(1) : palette[documents[name]];
});

const named = (entries) =>
  Object.fromEntries(
    Object.entries(entries).map(([key, value]) => [
      key.toLowerCase(),
      (value.token ?? value).replace("t3-file-icon-", ""),
    ]),
  );
const kept = {
  icons,
  names: { ...table("BUILT_IN_FILE_NAME_TOKENS"), ...named(T3_PIERRE_ICONS.byFileName) },
  extensions: {
    ...table("BUILT_IN_FILE_EXTENSION_TOKENS"),
    ...table("COMPLETE_EXTENSION_OVERRIDES"),
    ...named(T3_PIERRE_ICONS.byFileExtension),
  },
};
for (const name of [...Object.values(kept.names), ...Object.values(kept.extensions)]) {
  if (!icons[name]) throw new Error(`No icon ${name}`);
}
writeFileSync(
  join(import.meta.dirname, "../assets/files/icons.json"),
  `${JSON.stringify(kept, null, 1)}\n`,
);
console.log(Object.keys(icons).length, "icons");
