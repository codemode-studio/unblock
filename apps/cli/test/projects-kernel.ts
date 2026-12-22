import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { afterAll, beforeAll } from "vite-plus/test";

import { start } from "./scripted-kernel.ts";

export const SLOW = { timeout: 120_000 };

export interface Project {
  readonly id: string;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly pinnedAt?: string | null;
  readonly archivedAt?: string | null;
  readonly defaultThreadEnvMode?: string | null;
}

export let kernel: Awaited<ReturnType<typeof start>>;

const work = () => `${kernel.home}-work`;

export const at = (...parts: Array<string>) => NodePath.join(work(), ...parts);

beforeAll(async () => {
  kernel = await start("projects-");
  NodeFS.mkdirSync(work());
});

afterAll(async () => {
  await kernel.stop();
  NodeFS.rmSync(work(), { recursive: true, force: true });
});
