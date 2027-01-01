import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as KernelClient from "@unblock/client";
import type { ExtensionStatus } from "@unblock/contracts/extension";
import type { SettingsEvent, SettingState, SettingsUiSnapshot } from "@unblock/contracts/setting";
import type { ResolvedTheme } from "@unblock/contracts/theme";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { ghCalls, signInGh } from "./fake-gh.ts";
import { invoke, invokeAs, type ScriptedKernel, start, why } from "./scripted-kernel.ts";

const SLOW = { timeout: 60_000 };

let kernel: ScriptedKernel;

const spaceExtensions = () => NodePath.join(kernel.home, "spaces", "default", "extensions");

const watchExtensionsUntil = (
  predicate: (statuses: ReadonlyMap<string, ExtensionStatus>) => boolean,
) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    return yield* client["extension.watch"]().pipe(
      Stream.scan(
        (): ReadonlyMap<string, ExtensionStatus> => new Map(),
        (states, event) => {
          if (event._tag === "Snapshot") {
            return new Map(event.extensions.map((status) => [status.id, status]));
          }
          const next = new Map(states);
          if (event._tag === "Removed") next.delete(event.id);
          else next.set(event.status.id, event.status);
          return next;
        },
      ),
      Stream.drop(1),
      Stream.filter(predicate),
      Stream.runHead,
    );
  });

const writeSpaceExtension = (
  id: string,
  files: {
    readonly version: string;
    readonly panel?: boolean;
    readonly source: string;
    readonly locales?: Readonly<Record<string, string>>;
  },
) => {
  const root = NodePath.join(spaceExtensions(), id);
  NodeFS.mkdirSync(NodePath.join(root, "src"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(root, "src", "index.ts"), files.source);
  const localesDir = NodePath.join(root, "locales");
  if (files.locales !== undefined) {
    NodeFS.mkdirSync(localesDir, { recursive: true });
    for (const [name, content] of Object.entries(files.locales)) {
      NodeFS.writeFileSync(NodePath.join(localesDir, name), content);
    }
  } else {
    NodeFS.rmSync(localesDir, { recursive: true, force: true });
  }
  if (files.panel) {
    NodeFS.mkdirSync(NodePath.join(root, "icons"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(root, "views"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(root, "icons/icon.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>',
    );
    NodeFS.writeFileSync(
      NodePath.join(root, "views/settings.js"),
      'exports.render = () => require("@rune/ui").text("' + files.version + '");',
    );
  }
  NodeFS.writeFileSync(
    NodePath.join(root, "extension.json"),
    JSON.stringify({
      name: id,
      version: files.version,
      ...(files.panel ? { views: [{ id: id + ".overview", entry: "views/settings.js" }] } : {}),
    }),
  );
  return root;
};

beforeAll(async () => {
  kernel = await start("settings-ui-");
  await kernel.run(
    watchExtensionsUntil((all) =>
      [
        "settings",
        "threads",
        "bots",
        "terminal",
        "inbox",
        "themes",
        "git",
        "github",
        "projects",
        "source-control",
        "agent-antigravity",
        "agent-claude",
        "agent-codex",
        "agent-grok",
        "agent-acp",
        "automations",
        "workflows",
        "machines",
        "tailscale",
        "boat",
        "extensions",
        "device",
        "simlock",
        "expo-simulators",
      ].every((id) => all.get(id)?.state === "active"),
    ),
  );
}, 60_000);

afterAll(async () => {
  await kernel.stop();
  NodeFS.rmSync(kernel.home, { recursive: true, force: true });
});

/** What goes to the person's other computers when they sync a space. Everything else stays. */
const SYNCED = [
  "bots.defaultModel",
  "bots.order",
  "browser.agentPages",
  "browser.agents",
  "browser.appearance",
  "browser.captureTo",
  "browser.floatOnClose",
  "browser.openItemsIn",
  "browser.openLinksIn",
  "browser.pageSize",
  "browser.recordKeys",
  "browser.recordPresses",
  "browser.recordingRate",
  "browser.searchEngine",
  "browser.zoom",
  "device.agents",
  "device.showFrame",
  "inbox.pollInterval",
  "machines.icons",
  "settings.developerTools",
  "shortcuts.rules",
  "source-control.mergeMethod",
  "source-control.projectMergeMethods",
  "terminal.confirmEnd",
  "themes.selected",
  "threads.autoResumeLimitedThreads",
  "threads.autoSettleAfterDays",
  "threads.defaultModel",
  "threads.defaultWorkspace",
  "threads.fallbackModel",
  "threads.hiddenModels",
  "threads.modelOrder",
  "threads.modelPresets",
  "threads.notifyApprovals",
  "threads.notifyApprovalsSound",
  "threads.notifyCompleted",
  "threads.notifyCompletedSound",
  "threads.notifyEnabled",
  "threads.notifyFailed",
  "threads.notifyFailedSound",
  "threads.notifyOnlyWhenUnfocused",
  "threads.notifySound",
  "threads.projectOrder",
  "threads.responseStreaming",
  "threads.separateWorking",
  "threads.settleOnMerge",
  "threads.sidebarGrouping",
  "threads.snoozeLimitedThreads",
  "threads.snoozePresets",
  "threads.toastPosition",
  "threads.worktreeSubmodules",
  "threads.writer",
];
/** Programs, folders, accounts, ports, permissions and limits of one computer. */
const LOCAL = [
  "agent-acp.agents",
  "agent-acp.enabled",
  "agent-acp.programs",
  "agent-antigravity.home",
  "agent-antigravity.instances",
  "agent-antigravity.launchArguments",
  "agent-antigravity.program",
  "agent-claude.home",
  "agent-claude.instances",
  "agent-claude.launchArguments",
  "agent-claude.mcpOnFirstUse",
  "agent-claude.program",
  "agent-codex.home",
  "agent-codex.instances",
  "agent-codex.launchArguments",
  "agent-codex.program",
  "agent-grok.home",
  "agent-grok.instances",
  "agent-grok.launchArguments",
  "agent-grok.program",
  "automations.maxRunning",
  "automations.webhookHost",
  "automations.webhookPort",
  "browser.agentProjects",
  "browser.declinedSignIns",
  ...(process.platform === "linux" ? ["device.openh264"] : []),
  "expo-simulators.account",
  "expo-simulators.apiUrl",
  "extensions.autoUpdate",
  "git.fetchInterval",
  "github.apiUrl",
  "machines.listen",
  "machines.name",
  "machines.startup",
  "projects.openIn",
  "settings.updateTrack",
  "simlock.gateway",
  "source-control.accounts",
  "source-control.projectAccounts",
  "source-control.token",
  "tailscale.expose",
  "tailscale.program",
  "terminal.shell",
  "threads.checkProviderUpdates",
  "threads.cloneFolder",
  "threads.continueAfterRestart",
  "threads.defaultPermissions",
  "threads.deleteOldToolCalls",
  "threads.linkFolders",
  "threads.modelListUrl",
  "threads.placement",
  "threads.pruneEventHistory",
  "threads.updateProvidersAutomatically",
  "workflows.maxRunning",
  "workflows.maxSteps",
];

describe("extension-owned Settings UI and locales", () => {
  it("has every built-in setting on one side: synced between computers or not", SLOW, async () => {
    const settings = await kernel.run(invoke<ReadonlyArray<SettingState>>("settings.list", {}));
    const ids = (sync: boolean) =>
      settings
        .filter((each) => each.extensionId !== "scripted" && (each.sync === true) === sync)
        .map((each) => String(each.id))
        .toSorted();

    expect(ids(true)).toEqual(SYNCED);
    expect(ids(false)).toEqual(LOCAL);
  });

  it("never starts a scratch home with the computer, and says so", SLOW, async () => {
    const asked = { id: "machines.startup", value: true };
    const refusal = "Only the Unblock in ~/.un can start with this computer.";
    expect(await kernel.run(why(invoke("settings.set", asked)))).toContain(refusal);
    expect(await kernel.run(invoke<SettingState>("settings.get", { id: asked.id }))).toMatchObject({
      value: false,
      ui: { hint: refusal },
    });
  });

  it("draws the default look while a theme isn't installed, then the theme", SLOW, async () => {
    const id = "far-away";
    const value = { light: `${id}.sepia`, dark: `${id}.sepia` };
    const looks = await kernel.run(
      Effect.gen(function* () {
        yield* invoke("settings.set", { id: "themes.selected", value });
        const client = yield* KernelClient.KernelClient;
        const seen = yield* Queue.unbounded<ResolvedTheme>();
        yield* client["stream.subscribe"]({
          id: "themes.resolved",
          input: { id: value.dark, appearance: "dark" },
        }).pipe(
          Stream.runForEach(({ item }) => Queue.offer(seen, item as ResolvedTheme)),
          Effect.forkScoped,
        );
        const before = yield* Queue.take(seen);
        writeSpaceExtension(id, {
          version: "0.1.0",
          source: `import { Extension, Theme } from "@unblock/sdk";
export default Extension.make({
  activate: Theme.provide({ id: "${id}.sepia", name: "Sepia", dark: { colors: { "bg-base": "#221100" } } }),
});
`,
        });
        const after = yield* Queue.take(seen);
        const kept = yield* invoke<SettingState>("settings.get", { id: "themes.selected" });
        yield* invoke("settings.reset", { id: "themes.selected" });
        return { before: before.id, after: after.colors["bg-base"], kept: kept.value };
      }),
    );

    expect(looks).toEqual({ before: "themes.unblock", after: "#221100", kept: value });
  });

  it(
    "delivers localized Setting.declare UI metadata and Settings pages/sections from all built-in extensions",
    SLOW,
    async () => {
      const result = await kernel.run(
        Effect.gen(function* () {
          const settings = (yield* invoke("settings.list", {})) as ReadonlyArray<SettingState>;
          const ui = (yield* invoke("settings.ui", {})) as SettingsUiSnapshot;
          const client = yield* KernelClient.KernelClient;
          const first = yield* client["stream.subscribe"]({
            id: "settings.changes",
            input: {},
          }).pipe(Stream.runHead);
          return { settings, ui, first };
        }),
      );

      const byId = new Map<string, SettingState>(result.settings.map((entry) => [entry.id, entry]));
      expect(byId.get("settings.developerTools")).toMatchObject({
        value: false,
        ui: { page: "general", control: "switch" },
      });
      expect(byId.get("settings.updateTrack")).toMatchObject({
        value: "stable",
        ui: {
          page: "about",
          control: "segmented",
          options: [
            { value: "stable", label: "Stable" },
            { value: "nightly", label: "Nightly" },
          ],
        },
      });
      const pageIds = new Set<string>(result.ui.pages.map((page) => page.id));
      for (const expectedPage of [
        "general",
        "about",
        "themes",
        "notifications",
        "threads",
        "bots",
        "providers",
        "projects",
        "source-control",
        "machines",
      ]) {
        expect(pageIds.has(expectedPage)).toBe(true);
      }
      const notificationsPage = result.ui.pages.find((page) => page.id === "notifications");
      expect(notificationsPage).toMatchObject({
        id: "notifications",
        title: "Notifications",
        icon: "bell",
        order: 40,
      });
      expect(notificationsPage?.navGroup).toBeUndefined();
      for (const id of [
        "threads.notifyEnabled",
        "threads.notifyApprovals",
        "threads.notifyCompleted",
        "threads.notifyFailed",
        "threads.notifySound",
        "threads.notifyOnlyWhenUnfocused",
        "threads.toastPosition",
      ]) {
        expect(byId.get(id)?.ui?.page).toBe("notifications");
      }
      for (const merged of ["terminal", "worktrees", "accounts"])
        expect(pageIds.has(merged)).toBe(false);
      expect(pageIds.has("automations")).toBe(false);
      for (const id of [
        "automations.maxRunning",
        "automations.webhookHost",
        "automations.webhookPort",
        "workflows.maxSteps",
        "workflows.maxRunning",
        "machines.icons",
      ])
        expect(byId.get(id)?.ui?.hidden).toBe(true);

      const sectionIds = new Set<string>(result.ui.sections.map((section) => section.id));
      expect(sectionIds.has("threads.defaultModel")).toBe(false);
      expect(sectionIds.has("bots.defaultModel")).toBe(true);
      for (const id of ["threads.defaultModel", "threads.fallbackModel"]) {
        expect(byId.get(id)?.ui?.page).toBe("providers");
        expect(byId.get(id)?.ui?.hidden).toBeFalsy();
      }
      expect(byId.get("bots.defaultModel")?.ui?.page).toBe("bots");
      expect(sectionIds.has("threads.writer")).toBe(true);
      expect(result.ui.sections.find((section) => section.id === "threads.writer")?.page).toBe(
        "providers",
      );
      expect(byId.get("threads.worktreeSubmodules")?.ui).toMatchObject({
        page: "threads",
        section: "Worktrees",
      });
      const providersPage = result.ui.pages.find((page) => page.id === "providers");
      const projectsPage = result.ui.pages.find((page) => page.id === "projects");
      expect(providersPage?.navGroup).toBe("Workspace");
      expect(providersPage?.order).toBeLessThan(projectsPage?.order ?? 0);
      expect(sectionIds.has("github.accounts")).toBe(true);
      expect(sectionIds.has("github.accountSummary")).toBe(false);

      expect(byId.get("threads.sidebarGrouping")?.ui).toMatchObject({
        page: "general",
        section: "Sidebar",
        label: "Group threads by",
        control: "segmented",
      });
      expect(byId.get("terminal.confirmEnd")?.ui).toMatchObject({
        page: "general",
        section: "Confirmations",
        label: "Ask before ending a terminal session",
        control: "switch",
      });
      expect(byId.get("terminal.shell")?.ui).toMatchObject({
        page: "threads",
        section: "Terminal",
        label: "Default shell",
        control: "select",
        allowCustom: "string",
      });
      const shellOptions = byId.get("terminal.shell")?.ui?.options ?? [];
      expect(shellOptions[0]).toEqual({ value: "", label: "System default" });
      expect(shellOptions.length).toBeGreaterThan(1);
      expect(byId.get("terminal.shell")?.ui?.sensitive).toBeFalsy();
      expect(byId.get("github.apiUrl")?.ui).toMatchObject({
        page: "source-control",
        section: "GitHub",
        label: "GitHub API address",
        mono: true,
      });
      expect(byId.get("source-control.accounts")?.ui).toMatchObject({
        page: "source-control",
        section: "Source control",
        control: "string-record",
        countOne: "{{count}} host",
        countOther: "{{count}} hosts",
        sensitive: true,
      });
      expect(byId.get("machines.listen")?.ui).toMatchObject({
        page: "machines",
        section: "This machine",
        control: "fields",
        summary: { mode: "template", template: "{{host}}:{{port}}" },
      });
      expect(byId.get("themes.selected")?.ui).toMatchObject({
        page: "themes",
        section: "Appearance",
        control: "fields",
        summary: { mode: "pair", keys: ["light", "dark"], titleCase: true },
      });
      expect(byId.get("source-control.token")?.secrets).toEqual(["token"]);

      expect(result.first._tag).toBe("Some");
      if (result.first._tag === "Some") {
        const item = result.first.value.item as SettingsEvent;
        expect(item._tag).toBe("Snapshot");
        if (item._tag === "Snapshot") {
          expect(item.pages?.length).toBe(result.ui.pages.length);
          expect(item.sections?.length).toBe(result.ui.sections.length);
        }
      }
    },
  );

  it(
    "loads, live-reloads, preserves last good version on failure, validates locales, and removes space extension Settings contributions",
    SLOW,
    async () => {
      const id = "custom-prefs";
      const validSource = (
        sectionView: string,
      ) => `import { Extension, Setting } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const Depth = Setting.make("${id}.depth", {
  title: "Depth",
  schema: Schema.Literals(["fast", "deep"]),
  default: "fast",
  ui: {
    page: "${id}",
    sectionKey: "section.main",
    labelKey: "setting.depth.label",
    hintKey: "setting.depth.hint",
    control: "segmented",
    options: [
      { value: "fast", labelKey: "setting.depth.fast" },
      { value: "deep", labelKey: "setting.depth.deep" },
    ],
  },
});

export default Extension.make({
  activate: Effect.gen(function* () {
    yield* Setting.declarePage({
      id: "${id}",
      titleKey: "page.title",
      icon: "grid",
      navGroup: "Extensions",
      order: 450,
    });
    yield* Setting.declareSection({
      id: "${id}.overview",
      page: "${id}",
      titleKey: "section.overview",
      descriptionKey: "section.overview.desc",
      view: "${sectionView}",
    });
    yield* Setting.declare(Depth);
  }),
});
`;

      const root = writeSpaceExtension(id, {
        version: "0.1.0",
        panel: true,
        source: validSource("custom-prefs.overview"),
        locales: {
          "en.json": JSON.stringify({
            "page.title": "Custom prefs",
            "section.main": "Behavior",
            "section.overview": "Overview",
            "section.overview.desc": "Initial overview",
            "setting.depth.label": "Analysis depth",
            "setting.depth.hint": "Choose speed or thoroughness.",
            "setting.depth.fast": "Fast",
            "setting.depth.deep": "Deep",
          }),
        },
      });

      const loaded = await kernel.run(
        Effect.gen(function* () {
          yield* watchExtensionsUntil(
            (all) => all.get(id)?.state === "active" && all.get(id)?.version === "0.1.0",
          );
          const check = (yield* invoke("extensions.check", { id })) as {
            problems: ReadonlyArray<unknown>;
          };
          const setting = (yield* invoke("settings.get", { id: `${id}.depth` })) as SettingState;
          const ui = (yield* invoke("settings.ui", {})) as SettingsUiSnapshot;
          const status = (
            (yield* invoke("extensions.list", {})) as readonly ExtensionStatus[]
          ).find((s) => s.id === id);
          return {
            check,
            setting,
            ui,
            status,
            icons: yield* invoke("extensions.icons", {}),
            views: yield* invoke("extensions.views", {}),
          };
        }),
      );

      expect(loaded.status).toMatchObject({ icon: id + "/icon", views: [id + ".overview"] });
      expect(loaded.icons).toMatchObject({
        icons: expect.arrayContaining([
          expect.objectContaining({ name: id + "/icon", svg: expect.stringContaining("<svg") }),
        ]),
      });
      expect(loaded.views).toMatchObject({
        views: expect.arrayContaining([
          expect.objectContaining({
            id: id + ".overview",
            source: expect.stringContaining("0.1.0"),
          }),
        ]),
      });
      expect(loaded.check.problems).toEqual([]);
      expect(loaded.setting.ui).toMatchObject({
        page: id,
        section: "Behavior",
        label: "Analysis depth",
        hint: "Choose speed or thoroughness.",
      });
      expect(loaded.ui.pages.find((p) => p.id === id)?.title).toBe("Custom prefs");
      expect(loaded.ui.sections.find((s) => s.id === `${id}.overview`)?.description).toBe(
        "Initial overview",
      );

      // Reload with updated locale strings and confirm settings.changes publishes a fresh Snapshot
      const reloaded = await kernel.run(
        Effect.gen(function* () {
          const client = yield* KernelClient.KernelClient;
          const queue = yield* Queue.unbounded<SettingsEvent>();
          yield* client["stream.subscribe"]({ id: "settings.changes", input: {} }).pipe(
            Stream.runForEach(({ item }) => Queue.offer(queue, item as SettingsEvent)),
            Effect.forkScoped,
          );
          yield* Queue.take(queue); // initial snapshot

          writeSpaceExtension(id, {
            version: "0.2.0",
            panel: true,
            source: validSource("custom-prefs.overview"),
            locales: {
              "en.json": JSON.stringify({
                "page.title": "Custom prefs v2",
                "section.main": "Behavior",
                "section.overview": "Overview",
                "section.overview.desc": "Updated overview",
                "setting.depth.label": "Updated depth",
                "setting.depth.hint": "Choose speed or thoroughness.",
                "setting.depth.fast": "Fast",
                "setting.depth.deep": "Deep",
              }),
            },
          });

          yield* watchExtensionsUntil(
            (all) => all.get(id)?.state === "active" && all.get(id)?.version === "0.2.0",
          );

          for (;;) {
            const event = yield* Queue.take(queue);
            if (
              event._tag === "Snapshot" &&
              event.pages?.some((p) => p.id === id && p.title === "Custom prefs v2")
            ) {
              return event;
            }
          }
        }),
      );

      expect(reloaded?.settings.find((s) => s.id === `${id}.depth`)?.ui?.label).toBe(
        "Updated depth",
      );
      expect(reloaded?.sections?.find((s) => s.id === `${id}.overview`)?.description).toBe(
        "Updated overview",
      );

      // Failed reload: invalid non-flat locale catalog must fail check & preserve v0.2.0 live!
      writeSpaceExtension(id, {
        version: "0.3.0",
        panel: true,
        source: validSource("custom-prefs.overview"),
        locales: {
          "en.json": JSON.stringify({ nested: { bad: true } }),
        },
      });

      const failed = await kernel.run(
        Effect.gen(function* () {
          yield* watchExtensionsUntil((all) => all.get(id)?.error !== undefined);
          const check = (yield* invoke("extensions.check", { id })) as {
            problems: ReadonlyArray<{ message: string }>;
          };
          const setting = (yield* invoke("settings.get", { id: `${id}.depth` })) as SettingState;
          const ui = (yield* invoke("settings.ui", {})) as SettingsUiSnapshot;
          return { check, setting, ui, views: yield* invoke("extensions.views", {}) };
        }),
      );

      expect(failed.check.problems.some((p) => p.message.includes("flat JSON object"))).toBe(true);
      expect(failed.views).toMatchObject({
        views: expect.arrayContaining([
          expect.objectContaining({
            id: id + ".overview",
            source: expect.stringContaining("0.2.0"),
          }),
        ]),
      });
      expect(failed.setting.ui?.label).toBe("Updated depth");
      expect(failed.ui.pages.find((p) => p.id === id)?.title).toBe("Custom prefs v2");

      // Removal: deleting the space extension cleans up all Settings pages, sections, and settings!
      NodeFS.rmSync(root, { recursive: true, force: true });
      const removed = await kernel.run(
        Effect.gen(function* () {
          yield* watchExtensionsUntil((all) => !all.has(id));
          const settings = (yield* invoke("settings.list", {})) as ReadonlyArray<SettingState>;
          const ui = (yield* invoke("settings.ui", {})) as SettingsUiSnapshot;
          return {
            settings,
            ui,
            icons: yield* invoke("extensions.icons", {}),
            views: yield* invoke("extensions.views", {}),
          };
        }),
      );
      for (const result of [removed.icons, removed.views])
        expect(JSON.stringify(result)).not.toContain(id);

      expect(removed.settings.some((s) => s.extensionId === id)).toBe(false);
      expect(removed.ui.pages.some((p) => p.extensionId === id)).toBe(false);
      expect(removed.ui.sections.some((s) => s.extensionId === id)).toBe(false);
    },
  );

  it("supports metadata-free space extensions without locales/ or ui metadata", SLOW, async () => {
    const id = "plain-ext";
    const root = writeSpaceExtension(id, {
      version: "0.1.0",
      source: `import { Extension, Setting } from "@unblock/sdk";
import * as Schema from "effect/Schema";

const Enabled = Setting.make("${id}.enabled", {
  title: "Enable plain mode",
  schema: Schema.Boolean,
  default: false,
});

export default Extension.make({
  activate: Setting.declare(Enabled),
});
`,
    });

    const state = await kernel.run(
      Effect.gen(function* () {
        yield* watchExtensionsUntil((all) => all.get(id)?.state === "active");
        const before = (yield* invoke("settings.get", { id: `${id}.enabled` })) as SettingState;
        const after = (yield* invoke("settings.set", {
          id: `${id}.enabled`,
          value: true,
        })) as SettingState;
        return { before, after };
      }),
    );

    NodeFS.rmSync(root, { recursive: true, force: true });
    await kernel.run(watchExtensionsUntil((all) => !all.has(id)));

    expect(state.before.ui).toBeUndefined();
    expect(state.before.value).toBe(false);
    expect(state.after.value).toBe(true);
  });

  it(
    "reads and chooses fake gh accounts without switching global gh or exposing tokens",
    SLOW,
    async () => {
      const SECRET_A = "gho_fake_alpha_secret_token_1111";
      const SECRET_B = "gho_fake_beta_secret_token_2222";
      const SECRET_SAVED = "ghp_fake_saved_secret_token_3333";

      signInGh(kernel.home, [
        { login: "fake-alpha", token: SECRET_A, active: true },
        { login: "fake-beta", token: SECRET_B },
      ]);

      const result = await kernel.run(
        Effect.gen(function* () {
          yield* invoke("settings.set", {
            id: "source-control.token",
            value: { host: "github.com", login: "fake-saved", token: SECRET_SAVED },
          });
          const initial = yield* invoke("source-control.accounts", { host: "github.com" });
          yield* invoke("source-control.chooseAccount", {
            host: "github.com",
            login: "fake-beta",
          });
          const pinned = yield* invoke("source-control.accounts", { host: "github.com" });
          yield* invoke("source-control.chooseAccount", { host: "github.com", login: null });
          const reset = yield* invoke("source-control.accounts", { host: "github.com" });
          return { initial, pinned, reset };
        }).pipe(
          Effect.ensuring(
            Effect.ignore(
              invoke("source-control.chooseAccount", { host: "github.com", login: null }),
            ).pipe(
              Effect.andThen(
                Effect.ignore(invoke("settings.reset", { id: "source-control.token" })),
              ),
            ),
          ),
        ),
      );

      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain(SECRET_A);
      expect(serialized).not.toContain(SECRET_B);
      expect(serialized).not.toContain(SECRET_SAVED);

      expect(result.initial).toMatchObject({
        host: "github.com",
        chosen: { login: "fake-alpha", source: "command", by: "command" },
      });
      expect(result.pinned).toMatchObject({
        host: "github.com",
        chosen: { login: "fake-beta", source: "command", by: "host" },
      });
      expect(result.reset).toMatchObject({
        host: "github.com",
        chosen: { login: "fake-alpha", source: "command", by: "command" },
      });
      expect(ghCalls(kernel.home).some((line) => line.includes("switch"))).toBe(false);
    },
  );

  it("can show machine defaults without losing a space override", async () => {
    const id = "threads.autoSettleAfterDays";
    const [defaults, resolved] = await kernel.run(
      Effect.gen(function* () {
        yield* invoke("spaces.create", { id: "work" });
        yield* invoke("settings.set", { id, layer: "user", value: 7 });
        yield* invoke("settings.set", { id, layer: "space", value: 14 });
        const shared = yield* invoke("settings.list", { layer: "user" });
        const effective = yield* invoke("settings.list", {});
        return [shared, effective];
      }).pipe(
        Effect.ensuring(
          Effect.ignore(invoke("settings.reset", { id, layer: "space" })).pipe(
            Effect.andThen(Effect.ignore(invoke("settings.reset", { id, layer: "user" }))),
            Effect.andThen(Effect.ignore(invoke("spaces.remove", { id: "work" }))),
          ),
        ),
      ),
    );
    expect(defaults).toContainEqual(expect.objectContaining({ id, value: 7, layer: "user" }));
    expect(resolved).toContainEqual(expect.objectContaining({ id, value: 14, layer: "space" }));
  });

  it("refuses a thread's agent that changes or resets a setting, and lets an agent outside a thread", async () => {
    const threadAgent = { who: "agent", level: "full-access", thread: "thread-1" } as const;
    const outsideThread = { who: "agent", level: "full-access" } as const;
    const id = "settings.updateTrack";

    const result = await kernel.run(
      Effect.gen(function* () {
        yield* invokeAs(outsideThread, "settings.reset", { id });
        const set = yield* why(invokeAs(threadAgent, "settings.set", { id, value: "nightly" }));
        const afterSet = yield* invoke<SettingState>("settings.get", { id });
        yield* invokeAs(outsideThread, "settings.set", { id, value: "nightly" });
        const reset = yield* why(invokeAs(threadAgent, "settings.reset", { id }));
        const afterReset = yield* invoke<SettingState>("settings.get", { id });
        return { set, afterSet, reset, afterReset };
      }).pipe(Effect.ensuring(Effect.ignore(invokeAs(outsideThread, "settings.reset", { id })))),
    );

    expect(result.set).toContain("A thread's agent can read settings but not change them");
    expect(result.afterSet.value).toBe("stable");
    expect(result.reset).toContain("A thread's agent can read settings but not change them");
    expect(result.afterReset.value).toBe("nightly");
  });
});
