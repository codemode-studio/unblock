import * as fs from "node:fs";
import * as path from "node:path";

const REPO = path.join(import.meta.dirname, "..");
export const SCRATCH = path.join(REPO, ".scratch");

export const COMPILE_CACHE_ENV = { NODE_COMPILE_CACHE: path.join(SCRATCH, "cache", "compile") };
const HOME = path.join(SCRATCH, "tmp", "home");
const CONFIG = path.join(HOME, ".gitconfig");

/** Upstream's test Git settings (apps/server/src/testUtils/gitConfig.setup.ts), above every config file. */
const UPSTREAM_TEST_GIT_CONFIG = [
  ["core.autocrlf", "false"],
  ["core.filemode", "false"],
  ["core.longpaths", "true"],
  ["commit.gpgsign", "false"],
  ["tag.gpgsign", "false"],
  ["init.defaultBranch", "main"],
] as const;

const configEntries = (pairs: ReadonlyArray<readonly [string, string]>) => ({
  GIT_CONFIG_COUNT: String(pairs.length),
  ...Object.fromEntries(
    pairs.flatMap(([key, value], index) => [
      [`GIT_CONFIG_KEY_${index}`, key],
      [`GIT_CONFIG_VALUE_${index}`, value],
    ]),
  ),
});

/**
 * How `git` runs in tests and scratch kernels: never the developer's global
 * or system config (identity, hooks path, signing, credential helpers,
 * templates), never a prompt, and never this repository found from a scratch
 * folder that is not a repository itself. It needs `writeGitConfig` first.
 */
export const GIT_ENV = {
  GIT_CONFIG_GLOBAL: CONFIG,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CEILING_DIRECTORIES: SCRATCH,
  GIT_TERMINAL_PROMPT: "0",
  GIT_ASKPASS: "",
  SSH_ASKPASS: "",
  ...configEntries(UPSTREAM_TEST_GIT_CONFIG),
};

/** `GIT_ENV` with more settings after its own, such as `url.<bare>.insteadOf` pairs. */
export const gitEnvWith = (pairs: ReadonlyArray<readonly [string, string]>) => ({
  ...GIT_ENV,
  ...configEntries([...UPSTREAM_TEST_GIT_CONFIG, ...pairs]),
});

/** A home of its own for tests, whose `.gitconfig` is the one `GIT_ENV` names. */
export const TEST_HOME_ENV = { HOME, XDG_CONFIG_HOME: path.join(HOME, ".config") };

const GIT_CONFIG = [
  "[user]",
  "\tname = Unblock Tests",
  "\temail = tests@unblock.invalid",
  "[credential]",
  "\thelper =",
  "",
].join("\n");

/**
 * Writes the config `GIT_ENV` names when it differs, as a whole new file, so
 * a `git` that another test process runs meanwhile never reads it half written.
 */
export const writeGitConfig = () => {
  fs.mkdirSync(HOME, { recursive: true });
  if (fs.existsSync(CONFIG) && fs.readFileSync(CONFIG, "utf8") === GIT_CONFIG) return;
  const written = `${CONFIG}.${process.pid}`;
  fs.writeFileSync(written, GIT_CONFIG);
  fs.renameSync(written, CONFIG);
};
