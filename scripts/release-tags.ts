import { execFileSync } from "node:child_process";

// The nightly version, the rule that a nightly ships only a commit ahead of the last one and the
// promotion of the latest nightly's commit to stable follow T3 Code
// (https://github.com/pingdotgg/t3code), .github/scripts/check-nightly-release.cjs and
// scripts/resolve-nightly-release.ts at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration-shared/LICENSE-T3CODE.

export const REPOSITORY = "https://github.com/codemode-studio/unblock";

/** The numbers GitHub gives the repository and its owner, which no other ever gets, even under this name. */
export const REPOSITORY_ID = "1494465466";
export const OWNER_ID = "255200752";

export type Track = "stable" | "nightly";

export interface Version {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  /** The N of `-nightly.N`, absent on a stable release. */
  readonly nightly?: number;
}

export interface Release {
  readonly tag: string;
  readonly commit: string;
  readonly version: Version;
}

const TAG = /^v(\d+)\.(\d+)\.(\d+)(?:-nightly\.(\d+))?$/;
const STABLE_VERSION = /^(\d+)\.(\d+)\.(\d+)$/;

export const parse = (tag: string): Version | undefined => {
  const match = TAG.exec(tag);
  if (!match) return undefined;
  const [, major, minor, patch, nightly] = match;
  return {
    major: Number(major),
    minor: Number(minor),
    patch: Number(patch),
    ...(nightly === undefined ? {} : { nightly: Number(nightly) }),
  };
};

export const format = (version: Version) =>
  `${version.major}.${version.minor}.${version.patch}` +
  (version.nightly === undefined ? "" : `-nightly.${version.nightly}`);

/** Orders versions as semver does: a nightly comes before the release of its version. */
export const compare = (a: Version, b: Version) =>
  a.major - b.major ||
  a.minor - b.minor ||
  a.patch - b.patch ||
  (a.nightly === b.nightly
    ? 0
    : a.nightly === undefined
      ? 1
      : b.nightly === undefined
        ? -1
        : a.nightly - b.nightly);

/** The release tags among `tags`, each with the commit it names. Other tags are left out. */
export const releases = (tags: ReadonlyArray<{ readonly tag: string; readonly commit: string }>) =>
  tags.flatMap(({ tag, commit }): ReadonlyArray<Release> => {
    const version = parse(tag);
    return version ? [{ tag, commit, version }] : [];
  });

const newestOf = (list: ReadonlyArray<Release>) =>
  list.reduce<Release | undefined>(
    (best, release) => (best && compare(best.version, release.version) >= 0 ? best : release),
    undefined,
  );

const isStable = (release: Release) => release.version.nightly === undefined;

/** The newest release a track offers: stable releases only, or nightlies and stable releases. */
export const newest = (list: ReadonlyArray<Release>, track: Track) =>
  newestOf(track === "stable" ? list.filter(isStable) : list);

/** The version of the commit, the newest release that names it. */
export const versionOf = (list: ReadonlyArray<Release>, commit: string) =>
  newestOf(list.filter((release) => release.commit === commit));

const core = ({ major, minor, patch }: Version): Version => ({ major, minor, patch });

const bump = (version: Version | undefined): Version => ({
  major: version?.major ?? 0,
  minor: version?.minor ?? 0,
  patch: (version?.patch ?? 0) + 1,
});

export type Decision =
  | { readonly tag: string; readonly commit: string }
  | { readonly skip: string };

/**
 * The nightly to tag for `candidate`, the newest main commit whose CI passed. It previews the
 * version after the newest stable release, and ships only a commit ahead of the last nightly.
 * `isAncestor(a, b)` says whether `b` contains `a`.
 */
export const nextNightly = (
  list: ReadonlyArray<Release>,
  candidate: string,
  isAncestor: (ancestor: string, descendant: string) => boolean,
): Decision => {
  const nightlies = list.filter((release) => !isStable(release));
  const last = newestOf(nightlies);
  if (last && (last.commit === candidate || !isAncestor(last.commit, candidate))) {
    return { skip: `${candidate.slice(0, 12)} is not ahead of ${last.tag}.` };
  }
  const base = bump(newestOf(list.filter(isStable))?.version);
  const previews = nightlies.filter((release) => compare(core(release.version), base) === 0);
  const n = Math.max(0, ...previews.map((release) => release.version.nightly ?? 0)) + 1;
  return { tag: `v${format({ ...base, nightly: n })}`, commit: candidate };
};

export class PromotionRefused extends Error {}

/**
 * The stable release that promotes the latest nightly's commit, as the version that nightly
 * previewed or as `override`. Stable only ships what nightly users already ran.
 */
export const promote = (list: ReadonlyArray<Release>, override?: string) => {
  const nightly = newestOf(list.filter((release) => !isStable(release)));
  if (!nightly) {
    throw new PromotionRefused(
      "There is no nightly yet. A stable release promotes the latest nightly's commit.",
    );
  }
  const raw = override?.replace(/^v/, "") ?? format(core(nightly.version));
  const match = STABLE_VERSION.exec(raw);
  if (!match) throw new PromotionRefused(`${raw} is not a version such as 1.2.3.`);
  const version: Version = {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
  const stable = list.filter(isStable);
  const shipped = stable.find((release) => release.commit === nightly.commit);
  if (shipped) {
    throw new PromotionRefused(`${nightly.tag} already shipped as ${shipped.tag}.`);
  }
  const latest = newestOf(stable);
  if (latest && compare(version, latest.version) <= 0) {
    throw new PromotionRefused(`${format(version)} is not newer than ${latest.tag}.`);
  }
  return { tag: `v${format(version)}`, commit: nightly.commit, from: nightly.tag };
};

/** The newest commit on main whose push passed CI. */
export const passedOnMain = (repository: string) => {
  const runs: ReadonlyArray<{ headSha: string }> = JSON.parse(
    execFileSync(
      "gh",
      [
        "run",
        "list",
        "--repo",
        repository,
        "--workflow",
        "CI",
        "--branch",
        "main",
        "--event",
        "push",
        "--status",
        "success",
        "--limit",
        "1",
        "--json",
        "headSha",
      ],
      { encoding: "utf8" },
    ),
  );
  return runs[0]?.headSha;
};
