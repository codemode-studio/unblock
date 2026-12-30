import { execFileSync } from "node:child_process";
import { copyFileSync } from "node:fs";
import { join } from "node:path";

const BOTS = [
  { name: "Chief of Staff", color: "green", style: "soft-matte", character: "rover" },
  { name: "Shipwright", color: "blue", style: "dither", character: "nova" },
  { name: "Courier", color: "pink", style: "soft-matte", character: "bun" },
];

/** Bots drawn as the ones a person makes in New bot. */
export async function addBots(run, modelSelection) {
  for (const { name, color, ...face } of BOTS) {
    await run("bots.create", {
      name,
      avatar: { color, face },
      modelSelection,
      accessMode: "auto-accept-edits",
    });
  }
}

/** Commits an icon to the project's repository, so its checkout stays clean, and shows it on its tile. */
export async function addIcon(run, env, project, folder, icon) {
  copyFileSync(
    new URL(`../apps/app/fixtures/project-icons/${icon}.png`, import.meta.url),
    join(folder, "icon.png"),
  );
  for (const args of [
    ["add", "icon.png"],
    ["commit", "--quiet", "--message", "Add the icon"],
  ]) {
    execFileSync("git", ["-C", folder, ...args], { env });
  }
  await run("projects.update", { projectId: project.id, faviconPath: "icon.png" });
}
