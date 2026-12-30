import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const INSTALLED = [
  "/usr/bin/chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
];
const DOWNLOADED = [
  "chrome-linux/chrome",
  "chrome-linux64/chrome",
  "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
  "chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium",
];

const isFile = (path: string) =>
  NodeFS.statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;

const downloaded = (home: string) => {
  const folder = NodePath.join(home, ".cache", "ms-playwright");
  if (!NodeFS.existsSync(folder)) return [];
  return NodeFS.readdirSync(folder)
    .filter((name) => name.startsWith("chromium-"))
    .flatMap((name) => DOWNLOADED.map((each) => NodePath.join(folder, name, each)));
};

/** The Chromium or Chrome on this machine. `UNBLOCK_CHROMIUM` names the only one to use. */
export const installedBrowser = (
  environment: Readonly<Record<string, string | undefined>>,
): string | undefined => {
  const named = environment.UNBLOCK_CHROMIUM?.trim();
  if (named) return isFile(named) ? named : undefined;
  return [...INSTALLED, ...(environment.HOME ? downloaded(environment.HOME) : [])].find(isFile);
};
