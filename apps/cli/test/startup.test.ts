import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import type { SettingState } from "@unblock/contracts/setting";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { expect, it } from "vite-plus/test";

import { newHome, startKernel } from "./machines-kernel.ts";

const SLOW = { timeout: 60_000 };
const SOURCE = NodeURL.fileURLToPath(new URL("../../../extensions/machines/", import.meta.url));
const UNIT = "studio.codemode.unblock-default.service";
const REFUSED =
  'This computer lets nothing of yours run before you sign in. Run "sudo loginctl enable-linger ana" on it, then turn this on again.';

/**
 * A person's computer with an installed Unblock, whose machines extension is the real one on a
 * stand-in for systemd. `lingering`, `state` and `refuses` in its folder are what logind keeps.
 */
const computer = (platform: "linux" | "darwin" = "linux") => {
  const person = newHome("person");
  const at = (...parts: ReadonlyArray<string>) => NodePath.join(person, ...parts);
  const write = (file: string, text: string) => {
    NodeFS.mkdirSync(NodePath.dirname(at(file)), { recursive: true });
    NodeFS.writeFileSync(at(file), text);
  };
  const update = (version: string) => {
    write(`app/versions/${version}/bin/un`, "");
    NodeFS.rmSync(at("app/current"), { force: true });
    NodeFS.symlinkSync(`versions/${version}`, at("app/current"));
  };
  update("1");
  write("state", "active");
  const extension = ".un/spaces/default/extensions/machines";
  write(
    `${extension}/src/index.ts`,
    `import * as fs from "node:fs";
import { Extension } from "@unblock/sdk";
import * as Startup from ${JSON.stringify(NodePath.join(SOURCE, "src/startup.ts"))};
const at = (name) => ${JSON.stringify(`${person}/`)} + name;
const answers = {
  "show-user": (property) =>
    property === "--property=State" ? fs.readFileSync(at("state"), "utf8") : fs.existsSync(at("lingering")) ? "yes" : "no",
  "enable-linger": () => fs.existsSync(at("refuses")) ? undefined : (fs.writeFileSync(at("lingering"), ""), ""),
  "disable-linger": () => (fs.rmSync(at("lingering")), ""),
  "is-enabled": () => "enabled",
};
const run = async (command, ...args) => {
  const verb = args.find((each) => each in answers);
  const said = verb === undefined ? "" : answers[verb](args.find((each) => each.startsWith("--property")));
  fs.appendFileSync(at("ran"), [command, ...args].join(" ") + "\\n");
  return { ok: said !== undefined, said: said ?? "Access denied" };
};
export default Extension.make({
  activate: Startup.make(
    { platform: ${JSON.stringify(platform)}, person: "ana", home: ${JSON.stringify(person)}, runsServices: () => true, run },
    at("app/current"),
  ),
});
`,
  );
  NodeFS.cpSync(NodePath.join(SOURCE, "locales"), at(extension, "locales"), { recursive: true });
  write(`${extension}/extension.json`, JSON.stringify({ name: "Machines", version: "1.0.0" }));
  const has = (file: string) => NodeFS.lstatSync(at(file), { throwIfNoEntry: false }) !== undefined;
  return {
    at,
    write,
    update,
    has,
    read: (file: string) => NodeFS.readFileSync(at(file), "utf8"),
    /** Waits for the files to be as `is` says, looking again whenever one changes. */
    until: async (is: () => boolean) => {
      const stop = new AbortController();
      const changes = NodeFS.promises.watch(person, { recursive: true, signal: stop.signal });
      const looking = (async () => {
        for await (const _ of changes) if (is()) return;
      })();
      if (!is()) await looking;
      stop.abort();
      await looking.catch(() => undefined);
    },
    start: async () => {
      const kernel = await startKernel("startup", at(".un"));
      const run = <A>(id: string, input: object) =>
        kernel.run(
          Effect.gen(function* () {
            const client = yield* KernelClient.KernelClient;
            return (yield* client["command.invoke"]({ id, input })) as A;
          }),
        );
      const setting = { id: "machines.startup" };
      return {
        ...kernel,
        run,
        read: () => run<SettingState>("settings.get", setting),
        turn: (value: boolean) => run<SettingState>("settings.set", { ...setting, value }),
        reset: () => run<SettingState>("settings.reset", setting),
        /** The setting once it is as `is` says, as an open window sees it. */
        shown: (is: (state: SettingState) => boolean) =>
          kernel.run(
            Effect.gen(function* () {
              const client = yield* KernelClient.KernelClient;
              return yield* client["stream.subscribe"]({ id: "settings.changes", input: {} }).pipe(
                Stream.flatMap(({ item }) => {
                  const event = item as
                    | { readonly _tag: "Snapshot"; readonly settings: ReadonlyArray<SettingState> }
                    | { readonly _tag: "Changed"; readonly setting: SettingState };
                  return Stream.fromIterable(
                    event._tag === "Snapshot" ? event.settings : [event.setting],
                  );
                }),
                Stream.filter((state) => state.id === setting.id && is(state)),
                Stream.runHead,
              );
            }),
          ),
        stop: () =>
          new Promise((resolve) => {
            kernel.process.once("exit", resolve);
            kernel.process.kill();
          }),
      };
    },
  };
};

const FOLDER = ".config/systemd/user";
const unit = `${FOLDER}/${UNIT}`;
const link = `${FOLDER}/default.target.wants/${UNIT}`;

it(
  "starts with the computer while the setting is on, through updates, and leaves nothing when it is off",
  SLOW,
  async () => {
    const ana = computer();
    let kernel = await ana.start();
    expect(await kernel.read()).toMatchObject({
      value: false,
      ui: { section: "This machine", label: "Start when this computer starts", control: "switch" },
    });
    expect(ana.has(".config")).toBe(false);
    expect(ana.has("ran")).toBe(false);

    await kernel.turn(true);
    await ana.until(() => ana.has("ran") && ana.read("ran").includes("is-enabled"));
    expect(ana.read(unit)).toContain(
      `ExecStart="${ana.at("app/current/bin/un")}" "serve" "--ensure" "--space" "default"`,
    );
    expect(NodeFS.realpathSync(ana.at(link))).toBe(NodeFS.realpathSync(ana.at(unit)));
    expect(ana.has("lingering")).toBe(true);

    await kernel.stop();
    ana.update("2");
    const before = ana.read("ran");
    kernel = await ana.start();
    await kernel.run("machines.needStartup", { needed: false });
    expect((await kernel.read()).value).toBe(true);

    ana.write("state", "lingering");
    await kernel.turn(false);
    await ana.until(() => !ana.has(".config/systemd"));
    expect(ana.read("ran").slice(before.length)).toContain(`systemctl --user stop ${UNIT}\n`);
    await kernel.stop();
    expect(ana.has("lingering")).toBe(true);

    ana.write("state", "active");
    kernel = await ana.start();
    await ana.until(() => !ana.has("lingering") && !ana.has(".un/lingering"));
  },
);

it(
  "goes back to off and says what to do on a computer that runs nothing before a sign-in",
  SLOW,
  async () => {
    const ana = computer();
    ana.write("refuses", "");
    const kernel = await ana.start();
    const shown = kernel.shown(({ value, ui }) => value === false && ui?.hint === REFUSED);
    await kernel.turn(true);
    await shown;
    expect(ana.has(".config/systemd")).toBe(false);
    expect(ana.has(".un/lingering")).toBe(false);

    NodeFS.rmSync(ana.at("refuses"));
    const allowed = kernel.shown(({ value, ui }) => value === true && ui?.hint === undefined);
    await kernel.turn(true);
    await allowed;
    expect(ana.has(link)).toBe(true);
  },
);

it(
  "is on by itself while something here needs it, unless the person turned it off",
  SLOW,
  async () => {
    const ana = computer();
    const kernel = await ana.start();
    const on = kernel.shown(({ value }) => value === true);
    await kernel.run("machines.needStartup", { needed: true });
    await on;
    await ana.until(() => ana.has(link));

    await kernel.turn(false);
    await ana.until(() => !ana.has(link));
    await kernel.run("machines.needStartup", { needed: false });
    await kernel.run("machines.needStartup", { needed: true });
    expect((await kernel.read()).value).toBe(false);

    await kernel.reset();
    await ana.until(() => ana.has(link));
    await kernel.run("machines.needStartup", { needed: false });
    await ana.until(() => !ana.has(link));
  },
);

it("starts on a Mac once the person signs in, and says so", SLOW, async () => {
  const ana = computer("darwin");
  const plist = "Library/LaunchAgents/studio.codemode.unblock-default.plist";
  const kernel = await ana.start();
  expect((await kernel.read()).ui?.hint).toBe("Starts once you sign in.");
  await kernel.turn(true);
  await ana.until(() => ana.has(plist) && ana.read(plist).includes("</plist>"));
  expect(ana.read(plist)).toContain(`<string>${ana.at("app/current/bin/un")}</string>`);
  await kernel.turn(false);
  await ana.until(() => !ana.has(plist));
  expect(ana.has("ran")).toBe(false);
});
