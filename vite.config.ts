import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ignoreInput, ignoreOutput } from "@voidzero-dev/vite-task-client";
import { defineConfig } from "vite-plus";

import { DESKTOP_FILES, TEAR_FILES } from "./scripts/affected.ts";
import { GIT_ENV, SCRATCH, TEST_HOME_ENV, writeGitConfig } from "./scripts/git-isolation.ts";
import { TEST_SETUP_FILES } from "./scripts/port-test-triggers.ts";

const TEST_TMP = path.join(SCRATCH, "tmp", "os");
fs.mkdirSync(TEST_TMP, { recursive: true });
const COMPILE_CACHE = path.join(import.meta.dirname, "node_modules", ".vitest-cache", "compile");
const FAKE_ACP = path.join(import.meta.dirname, "apps/cli/test/fixtures/fake-acp");
writeGitConfig();

// Tests make their scratch homes and never read an earlier run's, so `vp run` caches without them.
ignoreInput(SCRATCH);
ignoreOutput(SCRATCH);

// The lockfile stands in for the thousands of files it installs.
ignoreInput(path.join(import.meta.dirname, "node_modules"));
fs.readFileSync(path.join(import.meta.dirname, "pnpm-lock.yaml"));

const IGNORED = [
  "refs/**",
  ".claude/**",
  "assets/**",
  "apps/app/assets/model-viewer/**",
  "node_modules",
  "dist",
  "target",
  "pnpm-lock.yaml",
];

interface PortManifest {
  files: { local: string }[];
  portOnly?: string[];
}

const MANIFESTS = fs.globSync("packages/*/port.json", { cwd: import.meta.dirname }).map((file) => {
  const manifest: PortManifest = JSON.parse(
    fs.readFileSync(path.join(import.meta.dirname, file), "utf8"),
  );
  return { dir: path.posix.dirname(file), manifest };
});

const PORTED = MANIFESTS.flatMap(({ dir, manifest }) =>
  manifest.files.map((entry) => path.posix.join(dir, entry.local)),
);

const PORT_ONLY = MANIFESTS.flatMap(({ dir, manifest }) =>
  (manifest.portOnly ?? []).map((local) => path.join(import.meta.dirname, dir, local)),
);
const PORT_TESTS = process.env.UNBLOCK_PORT_TESTS === "1";

// An Unblock thread's shell names its live kernel, log and credential, which no test may reach.
const OWN_ENV = new Set(["UNBLOCK_PORT_TESTS", "UNBLOCK_TEST_WORKERS", "UNBLOCK_CHROMIUM"]);
if (process.env.VITEST) {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith("UNBLOCK_") && !OWN_ENV.has(name)) delete process.env[name];
  }
}

const positiveInt = (value: string | undefined) =>
  value !== undefined && /^[1-9]\d*$/.test(value) ? Number.parseInt(value, 10) : undefined;

// Each test runs a kernel with threads of its own: on 32 vCPUs, 31 workers took twice as long a test.
const CI_WORKERS = Math.min(16, os.availableParallelism() - 1);
const TEST_WORKERS =
  positiveInt(process.env.UNBLOCK_TEST_WORKERS) ??
  (process.env.CI ? CI_WORKERS : PORT_TESTS ? 6 : 4);

export default defineConfig({
  plugins: [
    {
      name: "unblock:shard-by-test",
      configureVitest: ({ vitest, project }) => {
        project.provide("shard", vitest.config.shard);
        vitest.config.shard = undefined;
      },
    },
  ],
  // These name their inputs, because the runner sees neither what Bun imports nor what Cargo skips.
  run: {
    tasks: {
      tear: {
        command: [
          "tear test packages/kernel/test/devices.tear.ts --runs 300 --schedule random",
          "tear test packages/kernel/test/links.tear.ts --runs 300 --schedule random",
          "tear test packages/orchestration/test/thread-moves.tear.ts --runs 300 --schedule random",
          "tear test extensions/sync/test/engine.tear.ts --runs 300 --schedule random",
          "tear test extensions/sync/test/engine.tear.ts --test sync --replay tpbt1_VFBCVAEB0SnaKoWh3o8GABgaAAUAAQAAAwAAAgAABAAAKQACAAAFAwABAQACAAAAGgAKAAEAAAMAAAIAAAQAACkAAAEAAAMAAAIAAAQAACkABAAABQMAAQAFBQMFAQIBAgALGgAAGBoABQABAAADAAACAAAEAAApAAIAAAUDAAEBAAIAABkaAAUAAQAAAwAAAgAABAAAKQACAAAFAwABAQACAAAAGgAKAAEAAAMAAAIAAAQAACkAAAEAAQMAAAIAAAQAACkABAAABQMAAQAFBQMFAQIBAgALGgAAGRoABQABAAADAAACAAAEAAApAAIAAAUDAAEBAAIA3V_vSA",
        ],
        cache: {
          input: TEAR_FILES.map((pattern) => ({ pattern, base: "workspace" as const })),
          output: [],
        },
      },
      "check:desktop": {
        command: [
          "cargo clippy --locked --all-targets -- -D warnings",
          "cargo test --locked --all-targets",
        ],
        cwd: "apps/app",
        cache: {
          input: DESKTOP_FILES.map((pattern) => ({ pattern, base: "workspace" as const })),
          output: [],
        },
      },
    },
  },
  // Tests list the other packages' folders, so a cache in each would be an input of theirs.
  cacheDir: path.join(
    import.meta.dirname,
    "node_modules",
    ".vitest-cache",
    path.basename(process.cwd()),
  ),
  fmt: {
    ignorePatterns: [...IGNORED, ...PORTED, "packages/*/port.json", "apps/app/port.json"],
    sortPackageJson: {},
  },
  lint: {
    ignorePatterns: IGNORED,
    plugins: ["eslint", "oxc", "unicorn", "typescript"],
    categories: {
      correctness: "error",
      suspicious: "error",
      perf: "warn",
    },
    rules: {
      "eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
      ],
      "typescript/no-explicit-any": "error",
      // Effect tags its unions with `_tag`.
      "eslint/no-underscore-dangle": ["error", { allow: ["_tag"] }],
    },
    overrides: [
      {
        files: ["packages/orchestration-contracts/src/**"],
        rules: {
          "eslint/no-shadow": "off",
          "oxc/no-map-spread": "off",
          "typescript/no-explicit-any": "off",
          "unicorn/consistent-function-scoping": "off",
          "unicorn/no-array-sort": "off",
        },
      },
      {
        files: ["packages/orchestration-shared/src/**"],
        rules: {
          "eslint/no-await-in-loop": "off",
          "eslint/no-cond-assign": "off",
          "eslint/no-control-regex": "off",
          "eslint/no-misleading-character-class": "off",
          "eslint/no-shadow": "off",
          "eslint/no-underscore-dangle": "off",
          "eslint/no-unmodified-loop-condition": "off",
          "unicorn/no-new-array": "off",
          "oxc/no-map-spread": "off",
          "oxc/no-this-in-exported-function": "off",
          "typescript/no-explicit-any": "off",
          "unicorn/consistent-function-scoping": "off",
          "unicorn/no-array-reverse": "off",
          "unicorn/no-array-sort": "off",
          "unicorn/prefer-array-find": "off",
        },
      },
      {
        files: PORTED.filter((file) => file.startsWith("packages/orchestration-client-runtime/")),
        rules: {
          "eslint/no-control-regex": "off",
          "unicorn/no-new-array": "off",
          "eslint/no-shadow": "off",
          "unicorn/consistent-function-scoping": "off",
          "unicorn/no-array-sort": "off",
        },
      },
      {
        files: PORTED.filter((file) =>
          /^packages\/(effect-acp|provider-acp|provider-acp-registry|provider-kiro|provider-fx)\//.test(
            file,
          ),
        ),
        rules: {
          "eslint/no-shadow": "off",
          "eslint/no-underscore-dangle": "off",
          "oxc/no-map-spread": "off",
          "unicorn/consistent-function-scoping": "off",
          "unicorn/no-array-sort": "off",
          "unicorn/prefer-set-size": "off",
        },
      },
      {
        files: PORTED.filter((file) => file.startsWith("packages/effect-codex-app-server/")),
        rules: {
          "eslint/no-shadow": "off",
          "unicorn/consistent-function-scoping": "off",
        },
      },
      {
        files: ["packages/provider-core/src/**"],
        rules: {
          "eslint/no-shadow": "off",
          "oxc/no-map-spread": "off",
          "typescript/no-explicit-any": "off",
          "unicorn/consistent-function-scoping": "off",
          "unicorn/no-array-sort": "off",
          "unicorn/prefer-set-has": "off",
        },
      },
      {
        files: PORTED.filter(
          (file) =>
            file.startsWith("packages/source-control-core/") ||
            file.startsWith("packages/source-control-github/"),
        ),
        rules: {
          "eslint/no-shadow": "off",
          "eslint/no-underscore-dangle": "off",
          "oxc/no-map-spread": "off",
          "typescript/no-explicit-any": "off",
          "unicorn/consistent-function-scoping": "off",
          "unicorn/no-array-reverse": "off",
          "unicorn/no-array-sort": "off",
        },
      },
      {
        files: PORTED.filter((file) => file.startsWith("packages/tailscale/")),
        rules: {
          "oxc/no-map-spread": "off",
          "unicorn/consistent-function-scoping": "off",
        },
      },
      {
        files: PORTED.filter((file) => file.startsWith("packages/orchestration/")),
        rules: {
          "eslint/no-await-in-loop": "off",
          "eslint/no-control-regex": "off",
          "eslint/no-shadow": "off",
          "eslint/no-underscore-dangle": "off",
          "oxc/no-map-spread": "off",
          "unicorn/consistent-function-scoping": "off",
          "unicorn/no-array-reverse": "off",
          "typescript/no-explicit-any": "off",
          "unicorn/no-array-sort": "off",
          "unicorn/prefer-array-find": "off",
          "unicorn/prefer-set-has": "off",
          "unicorn/prefer-set-size": "off",
          "unicorn/prefer-string-starts-ends-with": "off",
        },
      },
    ],
  },
  test: {
    environment: "node",
    // Tests run from inside a Claude Code session must not inherit its task list, nor from a
    // thread's shell its credential, which no test kernel knows.
    env: {
      TMPDIR: TEST_TMP,
      // Every ACP agent program a kernel may look for is the fake one, never the user's own.
      PATH: `${FAKE_ACP}${path.delimiter}${process.env.PATH ?? ""}`,
      CLAUDE_CODE_TASK_LIST_ID: "",
      UNBLOCK_THREAD_CREDENTIAL: "",
      UNBLOCK_MODEL_LIST_URL: "",
      UNBLOCK_AGENT_UPDATE_CHECKS: "off",
      ...TEST_HOME_ENV,
      ...GIT_ENV,
      // `vp test` reports Vitest's cache folder as tool-managed, so a compile cache there is no
      // task's input: under `.scratch` every `node -e` script, which Node caches under one name,
      // made the other packages' test tasks miss `vp run`'s cache.
      NODE_COMPILE_CACHE: COMPILE_CACHE,
    },
    runner: path.join(import.meta.dirname, "scripts/test-shard.ts"),
    setupFiles: TEST_SETUP_FILES.map((file) => path.join(import.meta.dirname, file)),
    include: PORT_TESTS ? PORT_ONLY : ["**/*.{test,spec,story}.?(c|m)[jt]s?(x)"],
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "refs/**",
      ".claude/**",
      ".scratch/**",
      ...(PORT_TESTS ? [] : PORT_ONLY),
    ],
    retry: 0,
    maxWorkers: TEST_WORKERS,
    // Ported tests run real git and SQLite; upstream gives them two minutes under parallel load.
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
