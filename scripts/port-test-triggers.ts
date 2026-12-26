export const TEST_SETUP_FILES = [
  "apps/cli/test/fake-gh.ts",
  "apps/cli/test/loopback-only.ts",
  "scripts/fake-acp-check.ts",
];

const TRIGGER_FILES = new Set([
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "vite.config.ts",
  "scripts/port-tests.ts",
  "scripts/port-test-triggers.ts",
  "scripts/port.ts",
  "scripts/git-isolation.ts",
  "scripts/test-shard.ts",
  ...TEST_SETUP_FILES,
]);

const isTrigger = (ported: ReadonlySet<string>) => (file: string) =>
  TRIGGER_FILES.has(file) ||
  file === "package.json" ||
  file.endsWith("/package.json") ||
  /^packages\/[^/]+\/port\.json$/.test(file) ||
  /^packages\/[^/]+\/patches\//.test(file) ||
  ported.has(file);

export const portTestsDecision = (changed: readonly string[], ported: ReadonlySet<string>) => {
  const triggers = changed.filter(isTrigger(ported));
  if (triggers.length === 0)
    return { run: false, why: "nothing the port-only tests depend on changed" };
  const more = triggers.length > 1 ? ` and ${triggers.length - 1} more` : "";
  return { run: true, why: `${triggers[0]}${more} changed` };
};
