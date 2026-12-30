import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import type { Caller } from "@unblock/contracts/caller";
import type { SettingState } from "@unblock/contracts/setting";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { expect, it } from "vite-plus/test";

import { invoke, listenOn, newHome, startKernel } from "./machines-kernel.ts";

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
      /** What it answers `caller`, or why it refuses. */
      const as = (caller: Caller, id: string, input: object) =>
        kernel.run(
          Effect.gen(function* () {
            const client = yield* KernelClient.KernelClient;
            return yield* client["command.invoke"]({ id, input, caller });
          }).pipe(Effect.catch((error) => Effect.succeed(error.message))),
        );
      const setting = { id: "machines.startup" };
      return {
        ...kernel,
        run,
        as,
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
const radar = {
  name: "Radar",
  accessMode: "approval-required",
  modelSelection: { instanceId: "scripted", model: "scripted-1" },
};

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

it("turns on at the first start after an update when a bot already lived here", SLOW, async () => {
  const ana = computer();
  const entry = ".un/spaces/default/extensions/machines/src/index.ts";
  const updated = ana.read(entry);
  ana.write(
    entry,
    `import { Extension } from "@unblock/sdk";
import * as Effect from "effect/Effect";
export default Extension.make({ activate: Effect.void });
`,
  );
  const before = await ana.start();
  await before.run("bots.create", radar);
  await before.stop();

  ana.write(entry, updated);
  const kernel = await ana.start();
  await kernel.shown(({ value }) => value === true);
  await ana.until(() => ana.has(link));
});

it("is on by itself while a bot lives here, unless the person turned it off", SLOW, async () => {
  const ana = computer();
  const kernel = await ana.start();
  const create = async () => {
    const needed = kernel.shown((state) => state.default === true);
    const { bot } = await kernel.run<{ bot: { id: string } }>("bots.create", radar);
    await needed;
    return () => kernel.run("bots.remove", { bot: bot.id });
  };
  const removeFirst = await create();
  await ana.until(() => ana.has(link));

  await kernel.turn(false);
  await ana.until(() => !ana.has(link));
  const free = kernel.shown((state) => state.default === false);
  await removeFirst();
  await free;
  const removeSecond = await create();
  expect((await kernel.read()).value).toBe(false);

  await kernel.reset();
  await ana.until(() => ana.has(link));
  await removeSecond();
  await ana.until(() => !ana.has(link));
});

it(
  "is asked for by an extension itself, never for an agent, an automation or a link",
  SLOW,
  async () => {
    const ana = computer();
    const asker = ".un/spaces/default/extensions/asker";
    ana.write(
      `${asker}/src/index.ts`,
      `import { Calls, Command, Extension } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
const Ask = Command.make("asker.ask", {
  title: "Ask", access: "write", expose: [], input: Schema.Unknown, output: Schema.Unknown,
});
export default Extension.make({
  activate: Effect.gen(function* () {
    const calls = yield* Calls.Calls;
    yield* Command.handle(Ask, (as) =>
      calls.run("machines.needStartup", { needed: true }, as).pipe(
        Effect.as("asked"),
        Effect.catch((error) => Effect.succeed(error.message)),
      ),
    );
  }),
});
`,
    );
    ana.write(
      `${asker}/extension.json`,
      JSON.stringify({ name: "Asker", version: "1.0.0", capabilities: ["commands"] }),
    );
    const kernel = await ana.start();
    const level = "full-access";
    const refused = expect.stringContaining("Only an extension itself");
    const agent = { who: "agent", level, thread: "thread-1" };

    expect(await kernel.run("asker.ask", { who: "automation", level })).toEqual(refused);
    expect(await kernel.run("asker.ask", { who: "bot", level, for: agent })).toEqual(refused);
    expect(
      await kernel.as({ who: "agent", level }, "machines.needStartup", { needed: true }),
    ).toContain("is not available");
    expect((await kernel.read()).value).toBe(false);

    expect(await kernel.run("asker.ask", { who: "bot", level })).toBe("asked");
    expect((await kernel.read()).value).toBe(true);

    const [studio, laptop] = [await startKernel("studio"), await startKernel("laptop")];
    await studio.run(listenOn(0));
    const invitation = (await studio.run(invoke("machines.pair", { level, kind: "link" }))) as {
      link: string;
    };
    await laptop.run(invoke("machines.link", { link: invitation.link, name: "studio" }));
    const call = { machine: "studio", command: "machines.needStartup", input: { needed: true } };
    const linked = invoke("machines.call", call).pipe(
      Effect.catch((error) => Effect.succeed(error.message)),
    );
    expect(await laptop.run(linked)).toContain("studio refused");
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
