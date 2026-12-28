import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { invoke, invokeAs, repository, start, why } from "./scripted-kernel.ts";

const SLOW = { timeout: 120_000 };

interface Listing {
  readonly apps: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  readonly preferred?: string;
}

const mac = process.platform === "darwin";
const work = NodeFS.realpathSync(
  NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "unblock-apps-")),
);
const at = (...parts: Array<string>) => NodePath.join(work, ...parts);
const code = at("home", "Applications", "Visual Studio Code.app");
const opened = () => NodeFS.readFileSync(at("opened"), "utf8").trim().split("\n");
const inFiles = (folder: string) => (mac ? `-a Finder ${folder}` : folder);
const inCode = (folder: string) => (mac ? `-a ${code} ${folder}` : folder);

let kernel: Awaited<ReturnType<typeof start>>;

beforeAll(async () => {
  NodeFS.mkdirSync(at("bin"));
  NodeFS.mkdirSync(mac ? code : at("home"), { recursive: true });
  for (const name of ["open", "xdg-open", "code"]) {
    NodeFS.writeFileSync(
      at("bin", name),
      `#!/bin/sh\ncase "$*" in *refuses) exit 3;; esac\necho "$*" >> "${at("opened")}"\n`,
      { mode: 0o755 },
    );
  }
  kernel = await start("apps-", {
    HOME: at("home"),
    PATH: `${at("bin")}${NodePath.delimiter}${process.env["PATH"]}`,
  });
});

afterAll(async () => {
  await kernel.stop();
  NodeFS.rmSync(work, { recursive: true, force: true });
});

describe("opening a project's folder in an app", () => {
  it(
    "starts in the file manager, then stays with the app chosen last, and keeps it after a failure",
    SLOW,
    async () => {
      const root = repository(at("monodrive"));
      const refuses = repository(at("refuses"));
      const result = await kernel.run(
        Effect.gen(function* () {
          yield* invoke("projects.add", { folder: root });
          yield* invoke("projects.add", { folder: refuses });
          const before = yield* invoke<Listing>("projects.apps", {});
          yield* invoke("projects.openIn", { cwd: root });
          yield* invoke("projects.openIn", { cwd: root, app: "vscode" });
          yield* invoke("projects.openIn", { cwd: root });
          return {
            before,
            failed: yield* why(
              invoke("projects.openIn", { cwd: refuses, app: before.apps[0]!.id }),
            ),
            missing: yield* why(invoke("projects.openIn", { cwd: root, app: "no-such-app" })),
            after: yield* invoke<Listing>("projects.apps", {}),
          };
        }),
      );
      expect(result.before.preferred).toBe("file-manager");
      expect(result.before.apps[0]?.id).toBe("file-manager");
      expect(result.before.apps.map(({ name }) => name)).toContain("VS Code");
      expect(opened()).toEqual([inFiles(root), inCode(root), inCode(root)]);
      expect(result.failed).toContain("exited with code 3");
      expect(result.missing).toContain("no-such-app is not installed");
      expect(result.after.preferred).toBe("vscode");
    },
  );

  it("opens nothing for an agent or outside the folders a caller reaches", SLOW, async () => {
    const loose = at("loose");
    NodeFS.mkdirSync(loose);
    const cwd = repository(at("bot-box"));
    const result = await kernel.run(
      Effect.gen(function* () {
        yield* invoke("projects.add", { folder: cwd });
        return {
          agent: yield* why(
            invokeAs({ who: "agent", level: "full-access" }, "projects.openIn", { cwd }),
          ),
          loose: yield* why(
            invokeAs({ who: "person", level: "auto" }, "projects.openIn", { cwd: loose }),
          ),
        };
      }),
    );
    expect(result.agent).toBeTruthy();
    expect(result.loose).toContain("is not a project folder");
  });
});
