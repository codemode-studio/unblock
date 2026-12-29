import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";

import { APP_ID, launcherEntry } from "../desktop.ts";
import { REPOSITORY } from "../release-tags.ts";

const USAGE = `Usage: node scripts/aur/package.ts --tag <tag> --out <folder> [--sums <file>]
Writes the AUR package of a published release: unblock-nightly-bin for a nightly, unblock-bin for a
stable one. --sums takes a SHA256SUMS that isn't on the release.`;

const TREE = "/usr/lib/unblock";
const ENTRY = `${APP_ID}.desktop`;
const ARCHES = { x86_64: "x64", aarch64: "arm64" } as const;

/** A build between releases has the commit after a plus, which only a trial packages. */
const TAG = /^v(\d+\.\d+\.\d+)(-nightly\.\d+)?(\+[0-9a-f]{8})?$/;

const { values } = parseArgs({
  options: { tag: { type: "string" }, out: { type: "string" }, sums: { type: "string" } },
});
const [, release = "", nightly = "", commit = ""] = TAG.exec(values.tag ?? "") ?? [];
if (release === "" || values.out === undefined) throw new Error(USAGE);

const name = nightly ? "unblock-nightly-bin" : "unblock-bin";
const version = `${release}${nightly}${commit}`;
/** pacman puts 1.0nightly.9 before 1.0nightly.10 and both before 1.0, and allows no hyphen. */
const pkgver = version.replace("-", "");

const fetched = async (url: string) => {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`${url} answered ${response.status}.`);
  return response.text();
};
const sums = values.sums
  ? fs.readFileSync(values.sums, "utf8")
  : await fetched(`${REPOSITORY}/releases/download/v${version}/SHA256SUMS`);

const sumOf = (file: string) => {
  const line = sums.split("\n").find((each) => each.endsWith(` ${file}`));
  const sum = /^([0-9a-f]{64}) {2}/.exec(line ?? "")?.[1];
  if (sum === undefined) throw new Error(`The release has no checksum for ${file}.`);
  return sum;
};

const entry = launcherEntry(`${TREE}/bin/unblock`, APP_ID);

const single = {
  pkgdesc: `Development environment for people who work through coding agents${nightly && ", built nightly"}`,
  pkgver,
  pkgrel: "1",
  url: REPOSITORY,
  install: `${name}.install`,
};
/** In the order makepkg writes them, which try.sh compares. */
const lists: Record<string, ReadonlyArray<string>> = {
  arch: Object.keys(ARCHES),
  license: ["MIT"],
  depends: [
    "fontconfig",
    "git",
    "glibc",
    "libgcc",
    "libstdc++",
    "libxkbcommon",
    "vulkan-driver",
    "vulkan-icd-loader",
    "wayland",
  ],
  optdepends: [
    "bubblewrap: stronger sandbox for extensions added from Git",
    "github-cli: sign in to GitHub",
    "gst-libav: play videos",
    "gst-plugins-good: play videos",
    "libnotify: say when a restart to update goes wrong",
    "libx11: run without Wayland",
    "libxkbcommon-x11: run without Wayland",
    "openssh: clone over SSH and set up other machines",
    "tailscale: reach your other machines",
    "xdg-utils: open links in your browser",
  ],
  provides: [`unblock=${pkgver}`],
  conflicts: ["unblock"],
  options: ["!strip", "!debug"],
  source: [ENTRY],
  sha256sums: [crypto.createHash("sha256").update(entry).digest("hex")],
};
for (const [arch, target] of Object.entries(ARCHES)) {
  const file = `unblock-${version}-linux-${target}.tar.gz`;
  lists[`source_${arch}`] = [`${REPOSITORY}/releases/download/v${version}/${file}`];
  lists[`sha256sums_${arch}`] = [sumOf(file)];
}

const quoted = (value: string) => `'${value}'`;
const pkgbuild = `# Maintainer: Codemode Studio <${REPOSITORY}/issues>
# Written by scripts/aur/package.ts in that repository, where changes to it belong.

pkgname=${name}
${Object.entries(single)
  .map(([key, value]) => `${key}=${quoted(value)}`)
  .join("\n")}
${Object.entries(lists)
  .map(([key, list]) =>
    list.length === 1
      ? `${key}=(${quoted(list[0]!)})`
      : `${key}=(\n${list.map((each) => `  ${quoted(each)}\n`).join("")})`,
  )
  .join("\n")}

package() {
  install -d "$pkgdir"/usr/{bin,lib,share/pixmaps}
  cp -a --no-preserve=ownership 'unblock-${version}' "$pkgdir${TREE}"
  echo "$pkgname" >"$pkgdir${TREE}/packaged-as"
  ln -s ${TREE}/bin/un "$pkgdir/usr/bin/un"
  ln -s ${TREE}/bin/un "$pkgdir/usr/bin/unblock"
  ln -s ${TREE}/icon.png "$pkgdir/usr/share/pixmaps/${APP_ID}.png"
  install -Dm644 ${ENTRY} -t "$pkgdir/usr/share/applications"
  install -Dm644 "$pkgdir${TREE}"/{LICENSE,NOTICES} -t "$pkgdir/usr/share/licenses/$pkgname"
}
`;

const fields: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
  ...Object.entries(single).map(([key, value]) => [key, [value]] as const),
  ...Object.entries(lists),
];
const srcinfo = `pkgbase = ${name}
${fields.flatMap(([key, list]) => list.map((each) => `\t${key} = ${each}\n`)).join("")}
pkgname = ${name}
`;

fs.mkdirSync(values.out, { recursive: true });
const write = (file: string, text: string) => fs.writeFileSync(path.join(values.out!, file), text);
write("PKGBUILD", pkgbuild);
write(".SRCINFO", srcinfo);
write(ENTRY, entry);
for (const [from, to] of [
  ["unblock.install", `${name}.install`],
  ["LICENSE", "LICENSE"],
] as const) {
  write(to, fs.readFileSync(path.join(import.meta.dirname, from), "utf8"));
}
console.log(`${name} ${pkgver}`);
