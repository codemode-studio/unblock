// Stand-in for T3 Code's apps/server/src/project/ManagedProjectFolders.ts at commit ecc3ba72778f1835c1d6df110f4080e387b8f282.

import { ProjectId } from "@unblock/orchestration-contracts";
import type * as Path from "effect/Path";

/** The orchestrator requires a project key even when the person chose No project. */
export const scratchProjectId = ProjectId.make("project:scratch");

export const isUserProject = (project: { readonly id: ProjectId }) =>
  project.id !== scratchProjectId;

export const scratchFolderRoot = (baseDir: string, path: Path.Path) =>
  path.resolve(baseDir, "scratch");
