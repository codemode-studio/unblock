import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type * as Source from "./source.ts";

export interface Session {
  readonly sourceId: string;
  readonly cwd: string;
  readonly remote?: string | undefined;
  readonly model: string;
  readonly title: string;
  readonly messages: ReadonlyArray<Source.SourceMessage>;
}

const readText = (file: string) => {
  try {
    return NodeFS.readFileSync(file, "utf8").trim();
  } catch {
    return undefined;
  }
};

const isDirectory = (path: string) =>
  NodeFS.statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

const mainCheckout = (checkout: string): string => {
  const gitDir = readText(NodePath.join(checkout, ".git"))?.match(/^gitdir: (.+)$/)?.[1];
  if (gitDir === undefined) return checkout;
  const worktreeDir = NodePath.resolve(checkout, gitDir);
  const commonDir = readText(NodePath.join(worktreeDir, "commondir"));
  if (commonDir === undefined) return checkout;
  const shared = NodePath.resolve(worktreeDir, commonDir);
  return NodePath.basename(shared) === ".git" && isDirectory(shared)
    ? NodeFS.realpathSync(NodePath.dirname(shared))
    : checkout;
};

const enclosingRepository = (folder: string): string | undefined => {
  let current = folder;
  while (!NodeFS.existsSync(NodePath.join(current, ".git"))) {
    const parent = NodePath.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
  return mainCheckout(NodeFS.realpathSync(current));
};

const remoteKey = (url: string) =>
  url
    .trim()
    .replace(/^[a-z+]+:\/\//i, "")
    .replace(/^[^@/]+@/, "")
    .replace(/^([^/:]+):(?:\d+\/)?/, "$1/")
    .replace(/\/+$/, "")
    .replace(/\.git$/, "")
    .toLowerCase();

const originOf = (repository: string) => {
  const url = readText(NodePath.join(repository, ".git", "config"))?.match(
    /^\[remote "origin"\][^[]*?^\s*url\s*=\s*(.+)$/m,
  )?.[1];
  return url === undefined ? undefined : remoteKey(url);
};

const siblingsOf = (folders: Iterable<string>) => {
  const siblings = new Set<string>();
  for (const parent of new Set([...folders].map((folder) => NodePath.dirname(folder)))) {
    for (const entry of NodeFS.readdirSync(parent, { withFileTypes: true })) {
      const folder = NodePath.join(parent, entry.name);
      if (entry.isDirectory() && isDirectory(NodePath.join(folder, ".git"))) siblings.add(folder);
    }
  }
  return siblings;
};

const only = (matches: ReadonlySet<string> | undefined) =>
  matches?.size === 1 ? [...matches][0] : undefined;

const add = (index: Map<string, Set<string>>, key: string, folder: string) => {
  const folders = index.get(key);
  if (folders === undefined) index.set(key, new Set([folder]));
  else folders.add(folder);
};

const byOrigin = (repositories: Iterable<string>) => {
  const index = new Map<string, Set<string>>();
  for (const repository of repositories) {
    const origin = originOf(repository);
    if (origin !== undefined) add(index, origin, repository);
  }
  return index;
};

const locateProjects = (sessions: ReadonlyArray<Session>) => {
  const existing = new Map<string, string>();
  const repositories = new Set<string>();
  const byName = new Map<string, Set<string>>();
  for (const cwd of new Set(sessions.map((session) => session.cwd))) {
    if (!isDirectory(cwd)) continue;
    const repository = enclosingRepository(cwd);
    existing.set(cwd, repository ?? NodeFS.realpathSync(cwd));
    if (repository === undefined) continue;
    repositories.add(repository);
    add(byName, NodePath.basename(repository), repository);
    if (NodeFS.realpathSync(cwd) === repository) add(byName, NodePath.basename(cwd), repository);
  }

  const siblings = siblingsOf(repositories);
  const knownOrigins = byOrigin(repositories);
  const siblingOrigins = byOrigin(siblings);
  const siblingNames = new Map<string, Set<string>>();
  for (const sibling of siblings) add(siblingNames, NodePath.basename(sibling), sibling);

  return ({ cwd, remote }: Session): string | undefined => {
    const found = existing.get(cwd);
    if (found !== undefined) return found;
    if (remote !== undefined) {
      const origin = remoteKey(remote);
      const match = only(knownOrigins.get(origin) ?? siblingOrigins.get(origin));
      if (match !== undefined) return match;
    }
    const worktreeOf = cwd.match(/\/worktrees\/([^/]+)\//)?.[1];
    return worktreeOf === undefined
      ? enclosingRepository(cwd)
      : only(byName.get(worktreeOf) ?? siblingNames.get(worktreeOf));
  };
};

export const groupByProject = (
  sessions: ReadonlyArray<Session>,
  options: {
    readonly instanceId: string;
    readonly projectIds?: ReadonlyArray<string> | undefined;
    readonly threadIds?: ReadonlyArray<string> | undefined;
  },
): Pick<Source.Payload, "projects" | "threads" | "warnings"> => {
  const projectFilter = options.projectIds ? new Set(options.projectIds) : undefined;
  const threadFilter = options.threadIds ? new Set(options.threadIds) : undefined;
  const locate = locateProjects(sessions);
  const projects = new Map<string, Source.SourceProject>();
  const threads: Array<Source.SourceThread> = [];
  const missing = new Set<string>();
  let unplaced = 0;

  for (const session of sessions) {
    const wanted = threadFilter === undefined || threadFilter.has(session.sourceId);
    const folder = locate(session);
    if (folder === undefined) {
      if (wanted && projectFilter === undefined) {
        unplaced += 1;
        missing.add(session.cwd);
      }
      continue;
    }
    if (projectFilter !== undefined && !projectFilter.has(folder)) continue;
    projects.set(folder, {
      sourceId: folder,
      title: NodePath.basename(folder) || folder,
      folder,
      pinned: false,
      exists: true,
    });
    if (!wanted) continue;
    threads.push({
      sourceId: session.sourceId,
      projectSourceId: folder,
      title: session.title,
      modelSelection: { instanceId: options.instanceId, model: session.model },
      accessMode: "approval-required",
      pinned: false,
      settled: false,
      messageCount: session.messages.length,
      messages: session.messages,
    });
  }

  const examples = [...missing].slice(0, 5).join(", ");
  return {
    projects: [...projects.values()].toSorted((a, b) => a.folder.localeCompare(b.folder)),
    threads,
    warnings:
      unplaced === 0
        ? []
        : [
            `Left out ${unplaced} thread(s) because their folders no longer exist and match no project (${examples}${missing.size > 5 ? ", …" : ""}).`,
          ],
  };
};
