// Stand-in for T3 Code's apps/server/src/project/ManagedProjectFolders.ts at commit b8dbec2cb908aaee156880c5237606370132cce8.

import { ProjectId } from "@unblock/orchestration-contracts";
import type * as Path from "effect/Path";

/** The orchestrator requires a project key even when the person chose No project. */
export const scratchProjectId = ProjectId.make("project:scratch");

export const isUserProject = (project: { readonly id: ProjectId }) =>
  project.id !== scratchProjectId;

export const scratchFolderRoot = (baseDir: string, path: Path.Path) =>
  path.resolve(baseDir, "scratch");
