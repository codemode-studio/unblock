import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import { APP_ID } from "./desktop.ts";

/** The oldest macOS that Node, and so the kernel, runs on. */
export const OLDEST_MACOS = "13.5";

/** What macOS asks a person in Unblock's name when an agent, a command or a terminal in it wants to. */
const ASKED = {
  NSAppleEventsUsageDescription: "Agents and commands you run in Unblock can control other apps.",
  NSDesktopFolderUsageDescription:
    "Agents, commands and projects in Unblock can use files on your Desktop.",
  NSDocumentsFolderUsageDescription:
    "Agents, commands and projects in Unblock can use files in your Documents.",
  NSDownloadsFolderUsageDescription:
    "Agents, commands and projects in Unblock can use files in your Downloads.",
  NSLocalNetworkUsageDescription:
    "Unblock finds and connects to your other computers on this network.",
  NSNetworkVolumesUsageDescription:
    "Agents, commands and projects in Unblock can use files on network drives.",
  NSRemovableVolumesUsageDescription:
    "Agents, commands and projects in Unblock can use files on removable drives.",
};

/** `build` orders the versions for macOS, which compares numbers only. */
export const infoPlist = (release?: { readonly version: string; readonly build: string }) => {
  const strings = {
    CFBundleExecutable: "unblock",
    CFBundleIconFile: "classic",
    CFBundleIconName: "classic",
    CFBundleIdentifier: APP_ID,
    CFBundleName: "Unblock",
    CFBundlePackageType: "APPL",
    ...(release && {
      CFBundleShortVersionString: release.version,
      CFBundleVersion: release.build,
      LSMinimumSystemVersion: OLDEST_MACOS,
    }),
    LSApplicationCategoryType: "public.app-category.developer-tools",
    NSPrincipalClass: "NSApplication",
    ...ASKED,
  };
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
${Object.entries(strings)
  .map(([key, value]) => `  <key>${key}</key><string>${value}</string>`)
  .join("\n")}
  <key>CFBundleURLTypes</key>
  <array>
    <dict>
      <key>CFBundleURLName</key><string>${APP_ID}</string>
      <key>CFBundleURLSchemes</key><array><string>unblock</string></array>
    </dict>
  </array>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
`;
};

/** Compiles the app icon in `icons` into an app's `resources`, from its PNG where Xcode can't read the project. */
export const compileIcon = (icons: string, resources: string) => {
  const partial = path.join(resources, "icon.plist");
  const compiled = spawnSync(
    "xcrun",
    [
      "actool",
      path.join(icons, "classic.icon"),
      "--compile",
      resources,
      "--app-icon",
      "classic",
      "--output-partial-info-plist",
      partial,
      "--platform",
      "macosx",
      "--minimum-deployment-target",
      OLDEST_MACOS,
    ],
    { stdio: "ignore" },
  );
  fs.rmSync(partial, { force: true });
  const icon = path.join(resources, "classic.icns");
  if (compiled.status === 0 && fs.existsSync(icon)) return;
  const converted = spawnSync(
    "sips",
    ["-s", "format", "icns", path.join(icons, "unblock-1024.png"), "--out", icon],
    { stdio: ["ignore", "ignore", "inherit"] },
  );
  if (converted.status !== 0) throw new Error("The app icon could not be made.");
};

/** Puts the notification sounds in `resources` as WAV, since Notification Center finds no FLAC or CAF by name. */
export const addSounds = (sounds: string, resources: string) => {
  for (const file of fs.globSync("*.flac", { cwd: sounds })) {
    const sound = path.join(resources, `${path.basename(file, ".flac")}.wav`);
    const args = ["-f", "WAVE", "-d", "LEI16", path.join(sounds, file), sound];
    const converted = spawnSync("afconvert", args, { stdio: ["ignore", "ignore", "inherit"] });
    if (converted.status !== 0) throw new Error(`The sound ${file} could not be made.`);
  }
};
