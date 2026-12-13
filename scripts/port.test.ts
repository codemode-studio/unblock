import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

const script = path.join(import.meta.dirname, "port.ts");
const scratch = path.join(import.meta.dirname, "..", ".scratch", "tmp");

let base: string;
let upstream: string;
let repo: string;

const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

const gitIn = (cwd: string, ...args: string[]) => {
  const result = spawnSync(
    "git",
    [
      "-c",
      "user.name=port-test",
      "-c",
      "user.email=port-test@example.com",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      ...args,
    ],
    { cwd, encoding: "utf8" },
  );
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim();
};

const commitUpstream = (files: Record<string, string>) => {
  for (const [file, text] of Object.entries(files)) write(path.join(upstream, file), text);
  gitIn(upstream, "add", "-A");
  gitIn(upstream, "commit", "-q", "-m", "change");
  return gitIn(upstream, "rev-parse", "HEAD");
};

const portIn = (cwd: string, env: NodeJS.ProcessEnv, ...args: string[]) => {
  const result = spawnSync("node", [script, ...args], { cwd, encoding: "utf8", env });
  return { code: result.status, out: `${result.stdout}${result.stderr}` };
};

const port = (...args: string[]) => portIn(repo, { ...process.env, PORT_CLONE: upstream }, ...args);

const local = (file: string) => fs.readFileSync(path.join(repo, file), "utf8");

const lines = (n: number, prefix: string) =>
  Array.from({ length: n }, (_, i) => `export const ${prefix}${i} = ${i};`).join("\n");

beforeEach(() => {
  fs.mkdirSync(scratch, { recursive: true });
  base = fs.mkdtempSync(path.join(scratch, "port-test-"));
  upstream = path.join(base, "upstream");
  repo = path.join(base, "repo");
  fs.mkdirSync(upstream);
  gitIn(upstream, "init", "-q");
  commitUpstream({
    "packages/contracts/src/a.ts": `${lines(20, "a")}\n`,
    "packages/contracts/src/b.ts": `import { a0 } from "./a.ts";\nexport const b = a0;\n`,
    "packages/contracts/src/c.ts": `export const c = 1;\n`,
    "packages/contracts/src/index.ts": `export * from "./a.ts";\nexport * from "./c.ts";\nexport * from "./b.ts";\n`,
    "packages/shared/src/x.ts": [
      `// Pairs with @t3tools/shared/y, see "@t3tools/contracts".`,
      `import { b } from "@t3tools/contracts";`,
      `import type { Y } from "@t3tools/shared/y";`,
      `export const x: Y = b;`,
      "",
    ].join("\n"),
    "packages/shared/src/z.ts": `import { q } from "@t3tools/unknown";\nexport const z = q;\n`,
    "packages/shared/src/fixture.ndjson": `{"type":"start","from":"@t3tools/contracts"}\n`,
  });
  write(
    path.join(repo, "packages/demo/port.json"),
    JSON.stringify({
      upstream: {
        name: "Fake",
        url: "https://example.com/fake",
        notice: "Copyright (c) 2026 Fake. MIT License",
        license: "LICENSE-FAKE",
        clone: "missing-clone",
      },
      specifiers: {
        "@t3tools/contracts": "@demo/pkg/contract",
        "@t3tools/shared": "@demo/pkg/shared",
      },
      files: [],
    }),
  );
});

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

describe("port", () => {
  it("adds files with the header, rewritten specifiers and a filtered barrel, then verifies them", () => {
    const head = gitIn(upstream, "rev-parse", "HEAD");
    expect(
      port(
        "add",
        "packages/contracts/src/a.ts",
        "packages/contracts/src/b.ts",
        "packages/contracts/src/index.ts",
        "--to",
        "packages/demo/src/contract",
      ).code,
    ).toBe(0);
    expect(port("add", "packages/shared/src/x.ts", "--to", "packages/demo/src/shared").code).toBe(
      0,
    );

    expect(local("packages/demo/src/shared/x.ts")).toBe(
      [
        "// Ported from Fake (https://example.com/fake), packages/shared/src/x.ts",
        `// at commit ${head}.`,
        "// Copyright (c) 2026 Fake. MIT License: see packages/demo/LICENSE-FAKE.",
        "",
        `// Pairs with @t3tools/shared/y, see "@t3tools/contracts".`,
        `import { b } from "@demo/pkg/contract";`,
        `import type { Y } from "@demo/pkg/shared/y";`,
        `export const x: Y = b;`,
        "",
      ].join("\n"),
    );
    expect(local("packages/demo/src/contract/index.ts")).toContain(
      `\n\nexport * from "./a.ts";\nexport * from "./b.ts";\n`,
    );
    expect(port("verify")).toEqual({
      code: 0,
      out: "port verify: 4 ported files and stand-ins match upstream.\n",
    });

    const unmapped = port("add", "packages/shared/src/z.ts");
    expect(unmapped.code).toBe(1);
    expect(unmapped.out).toContain(`imports "@t3tools/unknown"`);
  });

  it("copies a data file unchanged, with no header or rewritten specifiers", () => {
    expect(
      port("add", "packages/shared/src/fixture.ndjson", "--to", "packages/demo/src/shared").code,
    ).toBe(0);
    expect(local("packages/demo/src/shared/fixture.ndjson")).toBe(
      `{"type":"start","from":"@t3tools/contracts"}\n`,
    );
    expect(port("verify").code).toBe(0);
  });

  it("fails verify on a hand edit and names the file", () => {
    port("add", "packages/contracts/src/a.ts", "--to", "packages/demo/src/contract");
    fs.appendFileSync(
      path.join(repo, "packages/demo/src/contract/a.ts"),
      "export const edit = 1;\n",
    );

    const result = port("verify");
    expect(result.code).toBe(1);
    expect(result.out).toContain("drifted packages/demo/src/contract/a.ts");
  });

  it("keeps a recorded patch through verify and update, and stops when it no longer applies", () => {
    port(
      "add",
      "packages/contracts/src/a.ts",
      "packages/contracts/src/b.ts",
      "--to",
      "packages/demo/src/contract",
    );
    const file = path.join(repo, "packages/demo/src/contract/a.ts");
    fs.writeFileSync(file, local("packages/demo/src/contract/a.ts").replace("a2 = 2", "a2 = 200"));
    expect(port("patch", "packages/demo/src/contract/a.ts", "--reason", "Local value.").code).toBe(
      0,
    );
    expect(port("verify").code).toBe(0);

    const next = commitUpstream({
      "packages/contracts/src/a.ts": `${lines(20, "a").replace("a18 = 18", "a18 = 1800")}\nexport const tail = 1;\n`,
    });
    const status = port("status", "--against", next);
    expect(status.out).toContain("+2 -1  packages/demo/src/contract/a.ts");
    expect(status.out).toContain("patched: Local value.");
    expect(status.out).not.toContain("b.ts");

    expect(port("update", "packages/demo/src/contract/a.ts", "--to", next).code).toBe(0);
    const updated = local("packages/demo/src/contract/a.ts");
    expect(updated).toContain("a2 = 200");
    expect(updated).toContain("a18 = 1800");
    expect(updated).toContain(`at commit ${next}.`);
    expect(port("verify").code).toBe(0);

    const conflicting = commitUpstream({
      "packages/contracts/src/a.ts": `${lines(20, "a").replace("a2 = 2", "a2 = 3")}\n`,
    });
    const failed = port("update", "packages/demo/src/contract/a.ts", "--to", conflicting);
    expect(failed.code).toBe(1);
    expect(failed.out).toContain("patches/src/contract/a.ts.patch");
    expect(local("packages/demo/src/contract/a.ts")).toBe(updated);
  });

  it("checks that a stand-in exists and reports upstream changes to its source", () => {
    const manifestFile = path.join(repo, "packages/demo/port.json");
    const manifest = JSON.parse(local("packages/demo/port.json"));
    const head = gitIn(upstream, "rev-parse", "HEAD");
    manifest.standins = [
      { upstream: "packages/contracts/src/c.ts", local: "src/contract/c.ts", commit: head },
    ];
    fs.writeFileSync(manifestFile, JSON.stringify(manifest));

    const missing = port("verify");
    expect(missing.code).toBe(1);
    expect(missing.out).toContain(
      "drifted packages/demo/src/contract/c.ts: missing stand-in for packages/contracts/src/c.ts",
    );

    write(path.join(repo, "packages/demo/src/contract/c.ts"), "export const c = 2;\n");
    expect(port("verify")).toEqual({
      code: 0,
      out: "port verify: 1 ported files and stand-ins match upstream.\n",
    });

    const next = commitUpstream({ "packages/contracts/src/c.ts": "export const c = 3;\n" });
    expect(port("status", "--against", next).out).toContain(
      "+1 -1  packages/demo/src/contract/c.ts  (packages/contracts/src/c.ts since",
    );
    expect(port("status", "--against", next).out).toContain("  stand-in");
  });

  it("renames contents and file names, and treats a changed rule as drift until files are updated", () => {
    const head = commitUpstream({
      "packages/shared/src/t3Tools.ts": [
        `import { b } from "@t3tools/contracts";`,
        `// T3 Code stores this under T3CODE_HOME, see https://example.com/fake/t3code.`,
        `export const T3_LABEL = "t3-tools";`,
        "",
      ].join("\n"),
      "packages/shared/src/fixture.ndjson": `{"name":"t3-tools"}\n`,
    });
    const withRenames = (product: string, prefix: string) => {
      const manifest = JSON.parse(local("packages/demo/port.json"));
      manifest.renames = [
        { from: "T3 Code", to: product },
        { from: "(?<!fake/)t3code", to: "demo" },
        { from: "T3CODE_|T3_", to: "DEMO_" },
        { from: "(?<![A-Za-z0-9])t3(?=-|[A-Z])", to: prefix },
      ];
      write(path.join(repo, "packages/demo/port.json"), JSON.stringify(manifest));
    };
    withRenames("Demo", "demo");

    expect(
      port(
        "add",
        "packages/shared/src/t3Tools.ts",
        "packages/shared/src/fixture.ndjson",
        "--to",
        "packages/demo/src/shared",
      ).code,
    ).toBe(0);
    expect(local("packages/demo/src/shared/demoTools.ts")).toBe(
      [
        "// Ported from Fake (https://example.com/fake), packages/shared/src/t3Tools.ts",
        `// at commit ${head}.`,
        "// Copyright (c) 2026 Fake. MIT License: see packages/demo/LICENSE-FAKE.",
        "",
        `import { b } from "@demo/pkg/contract";`,
        `// Demo stores this under DEMO_HOME, see https://example.com/fake/t3code.`,
        `export const DEMO_LABEL = "demo-tools";`,
        "",
      ].join("\n"),
    );
    expect(local("packages/demo/src/shared/fixture.ndjson")).toBe(`{"name":"t3-tools"}\n`);
    expect(port("verify").code).toBe(0);

    withRenames("Other", "demo");
    const drifted = port("verify");
    expect(drifted.code).toBe(1);
    expect(drifted.out).toContain("drifted packages/demo/src/shared/demoTools.ts");

    withRenames("Other", "other");
    expect(port("verify").out).toContain(
      "drifted packages/demo/src/shared/demoTools.ts: the renames name it otherTools.ts",
    );

    expect(port("update", "packages/demo/src/shared/demoTools.ts", "--to", head).code).toBe(0);
    expect(fs.existsSync(path.join(repo, "packages/demo/src/shared/demoTools.ts"))).toBe(false);
    expect(local("packages/demo/src/shared/otherTools.ts")).toContain(
      `// Other stores this under DEMO_HOME`,
    );
    expect(port("verify").code).toBe(0);
  });

  it("adds a file at a given commit, and skips one upstream deleted when updating", () => {
    const pinned = gitIn(upstream, "rev-parse", "HEAD");
    commitUpstream({ "packages/contracts/src/c.ts": "export const c = 2;\n" });
    expect(
      port(
        "add",
        "packages/contracts/src/c.ts",
        "--to",
        "packages/demo/src/contract",
        "--at",
        pinned,
      ).code,
    ).toBe(0);
    expect(local("packages/demo/src/contract/c.ts")).toContain(`at commit ${pinned}.`);
    expect(local("packages/demo/src/contract/c.ts")).toContain("export const c = 1;");
    port(
      "add",
      "packages/contracts/src/b.ts",
      "--to",
      "packages/demo/src/contract",
      "--at",
      pinned,
    );

    fs.rmSync(path.join(upstream, "packages/contracts/src/c.ts"));
    const next = commitUpstream({ "packages/contracts/src/b.ts": "export const b = 2;\n" });
    const result = port(
      "update",
      "packages/demo/src/contract/c.ts",
      "packages/demo/src/contract/b.ts",
      "--to",
      next,
    );
    expect(result.code).toBe(0);
    expect(result.out).toContain(
      `skipped packages/demo/src/contract/c.ts: packages/contracts/src/c.ts was deleted upstream by ${next.slice(0, 7)}`,
    );
    expect(local("packages/demo/src/contract/b.ts")).toContain("export const b = 2;");
    expect(local("packages/demo/src/contract/c.ts")).toContain(`at commit ${pinned}.`);
    expect(port("verify").code).toBe(0);
  });

  it("moves a reviewed stand-in's commit, and removes files with their patches and barrel lines", () => {
    port(
      "add",
      "packages/contracts/src/a.ts",
      "packages/contracts/src/c.ts",
      "packages/contracts/src/index.ts",
      "--to",
      "packages/demo/src/contract",
    );
    fs.writeFileSync(
      path.join(repo, "packages/demo/src/contract/a.ts"),
      local("packages/demo/src/contract/a.ts").replace("a2 = 2", "a2 = 200"),
    );
    port("patch", "packages/demo/src/contract/a.ts", "--reason", "Local value.");
    const manifest = JSON.parse(local("packages/demo/port.json"));
    manifest.standins = [
      {
        upstream: "packages/shared/src/x.ts",
        local: "src/shared/x.ts",
        commit: gitIn(upstream, "rev-parse", "HEAD"),
      },
    ];
    write(path.join(repo, "packages/demo/port.json"), JSON.stringify(manifest));
    write(path.join(repo, "packages/demo/src/shared/x.ts"), "export const x = 1;\n");

    const next = commitUpstream({ "packages/shared/src/x.ts": "export const x = 2;\n" });
    expect(port("update", "packages/demo/src/shared/x.ts", "--to", next).code).toBe(0);
    expect(local("packages/demo/src/shared/x.ts")).toBe("export const x = 1;\n");
    expect(port("status", "--against", next).out).not.toContain("x.ts");

    const removed = port(
      "remove",
      "packages/demo/src/contract/a.ts",
      "packages/demo/src/shared/x.ts",
    );
    expect(removed.code).toBe(0);
    expect(local("packages/demo/src/contract/index.ts")).not.toContain("./a.ts");
    for (const gone of [
      "src/contract/a.ts",
      "patches/src/contract/a.ts.patch",
      "src/shared/x.ts",
    ]) {
      expect(fs.existsSync(path.join(repo, "packages/demo", gone)), gone).toBe(false);
    }
    expect(JSON.parse(local("packages/demo/port.json"))).toMatchObject({
      files: [{ local: "src/contract/c.ts" }, { local: "src/contract/index.ts" }],
      standins: [],
    });
    expect(port("verify").code).toBe(0);
  });

  it("fails verify on a port-only mark that names no ported test, and drops a removed test's mark", () => {
    commitUpstream({ "packages/contracts/src/c.test.ts": `export const t = 1;\n` });
    port(
      "add",
      "packages/contracts/src/c.ts",
      "packages/contracts/src/c.test.ts",
      "--to",
      "packages/demo/src/contract",
    );
    const mark = (portOnly: string[]) => {
      const manifest = JSON.parse(local("packages/demo/port.json"));
      write(path.join(repo, "packages/demo/port.json"), JSON.stringify({ ...manifest, portOnly }));
    };

    for (const wrong of ["src/contract/c.ts", "src/contract/gone.test.ts"]) {
      mark(["src/contract/c.test.ts", wrong]);
      const verified = port("verify");
      expect(verified.code, wrong).toBe(1);
      expect(verified.out).toContain(`"portOnly" names ${wrong}, which is not a ported test`);
    }

    mark(["src/contract/c.test.ts"]);
    expect(port("verify").code).toBe(0);
    expect(port("remove", "packages/demo/src/contract/c.test.ts").code).toBe(0);
    expect(JSON.parse(local("packages/demo/port.json")).portOnly).toEqual([]);
    expect(port("verify").code).toBe(0);
  });

  it("fails verify when the upstream clone is absent, unless told to skip", () => {
    port("add", "packages/contracts/src/a.ts", "--to", "packages/demo/src/contract");
    fs.rmSync(upstream, { recursive: true });

    const failed = port("verify");
    const skipped = port("verify", "--skip-missing-clone");
    expect({ failed: failed.code, skipped: skipped.code }).toEqual({ failed: 1, skipped: 0 });
    expect(failed.out).toContain("port verify: no upstream clone at");
    expect(skipped.out).toContain("port verify skipped packages/demo/port.json: no upstream clone");
  });

  it("finds the clone in the main checkout when run from a worktree", () => {
    port("add", "packages/contracts/src/a.ts", "--to", "packages/demo/src/contract");
    write(path.join(repo, ".gitignore"), "missing-clone\n");
    gitIn(repo, "init", "-q");
    gitIn(repo, "add", "-A");
    gitIn(repo, "commit", "-q", "-m", "ported");
    const worktree = path.join(base, "worktree");
    gitIn(repo, "worktree", "add", "-q", worktree);
    fs.symlinkSync(upstream, path.join(repo, "missing-clone"), "dir");

    const { PORT_CLONE: _, ...withoutClone } = process.env;
    const result = portIn(worktree, withoutClone, "verify");
    expect(result.code).toBe(0);
    expect(result.out).toContain("port verify: 1 ported files and stand-ins match upstream.");
  });

  it("refuses a recorded commit that is not a hash, and a rename that leaves the package", () => {
    port("add", "packages/contracts/src/a.ts", "--to", "packages/demo/src/contract");
    const manifest = JSON.parse(local("packages/demo/port.json"));
    const recorded = manifest.files[0].commit;
    manifest.files[0].commit = "--output=/dev/null";
    write(path.join(repo, "packages/demo/port.json"), JSON.stringify(manifest));
    const notHash = port("verify");

    manifest.files[0].commit = recorded;
    manifest.renames = [{ from: "^c\\.ts$", to: "../../../outside.ts" }];
    write(path.join(repo, "packages/demo/port.json"), JSON.stringify(manifest));
    const outside = port(
      "add",
      "packages/contracts/src/c.ts",
      "--to",
      "packages/demo/src/contract",
    );

    expect({ notHash, outside }).toEqual({
      notHash: {
        code: 1,
        out: `packages/demo/port.json records packages/contracts/src/a.ts at "--output=/dev/null", which is not a commit hash.\n`,
      },
      outside: {
        code: 1,
        out: "The renames turn packages/contracts/src/c.ts into ../../../outside.ts, which is not a file name inside packages/demo.\n",
      },
    });
    expect(fs.existsSync(path.join(repo, "packages", "outside.ts"))).toBe(false);
  });
});
