import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";

import { AccessLevel, linkConnection, mayGrant } from "@unblock/contracts/caller";
import * as HeadlessBrowser from "@unblock/orchestration/host/headless-browser";
import {
  Calls,
  Command,
  DataDirectory,
  Extension,
  KernelHome,
  Setting,
  Stream,
} from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as EffectStream from "effect/Stream";

import * as Chromium from "./chromium.ts";
import * as Devices from "./devices.ts";
import * as Driver from "./driver.ts";
import { ConsoleEntry } from "./page.ts";
import * as Sessions from "./sessions.ts";
import * as Tunnel from "./tunnel.ts";
import * as Windows from "./windows.ts";

type Caller = NonNullable<Calls.As["for"]>;

const agents = ["palette", "cli", "agent", "link"] as const;
const people = ["palette", "cli", "link"] as const;
const clients = ["cli", "link"] as const;
const ThreadId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128));
const TabId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128));
const Url = Schema.String.check(Schema.isMaxLength(Sessions.MAX_URL_LENGTH));

const Agents = Setting.make("browser.agents", {
  title: "Agents can use the browser",
  description: "Whether an agent can open, read and use pages. A project can say otherwise.",
  sync: true,
  schema: Schema.Boolean,
  default: true,
  ui: {
    page: "browser",
    sectionKey: "section.agents",
    sectionOrder: 20,
    order: 10,
    scopes: ["user", "space"],
    labelKey: "setting.agents.label",
    control: "switch",
  },
});

const AgentPages = Setting.make("browser.agentPages", {
  title: "Pages agents open",
  description:
    "Where a page an agent opens comes up by itself: in the right panel, floating over the thread, or nowhere.",
  sync: true,
  schema: Schema.Literals(["panel", "floating", "hidden"]),
  default: "panel",
  ui: {
    page: "browser",
    sectionKey: "section.agents",
    sectionOrder: 20,
    order: 20,
    scopes: ["user", "space"],
    labelKey: "setting.agentPages.label",
    control: "select",
    options: [
      { value: "panel", labelKey: "setting.agentPages.panel" },
      { value: "floating", labelKey: "setting.agentPages.floating" },
      { value: "hidden", labelKey: "setting.agentPages.hidden" },
    ],
  },
});

const FloatOnClose = Setting.make("browser.floatOnClose", {
  title: "Float the page when the right panel closes",
  description: "Whether a page stays in sight over its thread after its panel closes.",
  sync: true,
  schema: Schema.Boolean,
  default: true,
  ui: {
    page: "browser",
    sectionKey: "page.browser.title",
    sectionOrder: 10,
    order: 60,
    scopes: ["user", "space"],
    labelKey: "setting.floatOnClose.label",
    control: "switch",
  },
});

const PageSize = Setting.make("browser.pageSize", {
  title: "Page size",
  description:
    "The size pages open at: fitting the panel, or that of a device. Change an open one with browser.resize.",
  sync: true,
  schema: Schema.Literals(["fit", ...Devices.DeviceId.literals]),
  default: "fit" as const,
  ui: {
    page: "browser",
    sectionKey: "page.browser.title",
    sectionOrder: 10,
    order: 45,
    scopes: ["user", "space"],
    labelKey: "setting.pageSize.label",
    control: "select",
    options: [
      { value: "fit", labelKey: "setting.pageSize.fit" },
      { value: "iphone-se", label: "iPhone SE" },
      { value: "iphone-16-pro", label: "iPhone 16 Pro" },
      { value: "pixel-7", label: "Pixel 7" },
      { value: "ipad-mini", label: "iPad mini" },
      { value: "ipad-air", label: "iPad Air" },
      { value: "laptop", labelKey: "setting.pageSize.laptop" },
      { value: "desktop", labelKey: "setting.pageSize.desktop" },
      { value: "large-desktop", labelKey: "setting.pageSize.largeDesktop" },
    ],
  },
});

const LinkTarget = Schema.Literals(["unblock", "default-browser"]);
const linkTargets = [
  { value: "unblock", labelKey: "setting.linkTarget.unblock" },
  { value: "default-browser", labelKey: "setting.linkTarget.defaultBrowser" },
];

const OpenItemsIn = Setting.make("browser.openItemsIn", {
  title: "Open pull requests and issues in",
  description:
    "Where a link to a pull request or issue opens: in Unblock's own view, or in the person's default browser.",
  sync: true,
  schema: LinkTarget,
  default: "unblock" as const,
  ui: {
    page: "browser",
    sectionKey: "page.browser.title",
    sectionOrder: 10,
    order: 10,
    scopes: ["user", "space"],
    labelKey: "setting.openItemsIn.label",
    hintKey: "setting.openItemsIn.hint",
    control: "select",
    options: linkTargets,
  },
});

const OpenLinksIn = Setting.make("browser.openLinksIn", {
  title: "Open other links in",
  description: "Where any other web link in a thread or terminal opens.",
  sync: true,
  schema: LinkTarget,
  default: "default-browser" as const,
  ui: {
    page: "browser",
    sectionKey: "page.browser.title",
    sectionOrder: 10,
    order: 20,
    scopes: ["user", "space"],
    labelKey: "setting.openLinksIn.label",
    control: "select",
    options: linkTargets,
  },
});

const SearchUrl = Schema.String.check(
  Schema.isMaxLength(Sessions.MAX_URL_LENGTH),
  Schema.makeFilter((url) =>
    /^https?:\/\/[^/?#\s%]+[/?][^\s]*%s/.test(url)
      ? undefined
      : "Enter a web address with %s where the search goes.",
  ),
);

const SearchEngine = Setting.make("browser.searchEngine", {
  title: "Search engine",
  description:
    "What the address bar searches with when what is typed isn't an address. Or the address of another engine with %s where the search goes.",
  sync: true,
  schema: Schema.Union([
    Schema.Literals(["duckduckgo", "google", "bing", "brave", "kagi", "ecosia"]),
    SearchUrl,
  ]),
  default: "duckduckgo",
  ui: {
    page: "browser",
    sectionKey: "page.browser.title",
    sectionOrder: 10,
    order: 30,
    scopes: ["user", "space"],
    labelKey: "setting.searchEngine.label",
    placeholderKey: "setting.searchEngine.placeholder",
    control: "select",
    options: [
      { value: "duckduckgo", label: "DuckDuckGo" },
      { value: "google", label: "Google" },
      { value: "bing", label: "Bing" },
      { value: "brave", label: "Brave Search" },
      { value: "kagi", label: "Kagi" },
      { value: "ecosia", label: "Ecosia" },
    ],
    allowCustom: "string",
  },
});

const ZOOMS = [50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200] as const;

const Zoom = Setting.make("browser.zoom", {
  title: "Page zoom",
  description: "In percent, for every site someone hasn't zoomed by itself.",
  sync: true,
  schema: Schema.Literals(ZOOMS),
  default: 100,
  ui: {
    page: "browser",
    sectionKey: "page.browser.title",
    sectionOrder: 10,
    order: 40,
    scopes: ["user", "space"],
    labelKey: "setting.zoom.label",
    control: "select",
    options: ZOOMS.map((value) => ({ value, label: `${value}%` })),
  },
});

const Appearance = Setting.make("browser.appearance", {
  title: "Page appearance",
  description: "Whether pages that have both are asked for their light or dark colors.",
  sync: true,
  schema: Schema.Literals(["app", "light", "dark"]),
  default: "app",
  ui: {
    page: "browser",
    sectionKey: "page.browser.title",
    sectionOrder: 10,
    order: 50,
    scopes: ["user", "space"],
    labelKey: "setting.appearance.label",
    control: "select",
    options: [
      { value: "app", labelKey: "setting.appearance.app" },
      { value: "light", labelKey: "setting.appearance.light" },
      { value: "dark", labelKey: "setting.appearance.dark" },
    ],
  },
});

const CaptureTo = Setting.make("browser.captureTo", {
  title: "Add screenshots and recordings to",
  description:
    "Where a screenshot or recording a person makes of a page goes: the message they are writing, or their Downloads folder.",
  sync: true,
  schema: Schema.Literals(["message", "downloads"]),
  default: "message",
  ui: {
    page: "browser",
    sectionKey: "section.captures",
    sectionOrder: 30,
    order: 10,
    scopes: ["user", "space"],
    labelKey: "setting.captureTo.label",
    control: "select",
    options: [
      { value: "message", labelKey: "setting.captureTo.message" },
      { value: "downloads", labelKey: "setting.captureTo.downloads" },
    ],
  },
});

const RecordingRate = Setting.make("browser.recordingRate", {
  title: "Recording frame rate",
  description: "The most pictures a second a recording of a page has.",
  sync: true,
  schema: Schema.Literals([30, 60]),
  default: 30,
  ui: {
    page: "browser",
    sectionKey: "section.captures",
    sectionOrder: 30,
    order: 20,
    scopes: ["user", "space"],
    labelKey: "setting.recordingRate.label",
    control: "select",
    options: [30, 60].map((value) => ({ value, label: `${value} fps` })),
  },
});

const RecordPresses = Setting.make("browser.recordPresses", {
  title: "Show mouse presses in recordings",
  description: "Whether a recording marks where the mouse is pressed.",
  sync: true,
  schema: Schema.Boolean,
  default: true,
  ui: {
    page: "browser",
    sectionKey: "section.captures",
    sectionOrder: 30,
    order: 30,
    scopes: ["user", "space"],
    labelKey: "setting.recordPresses.label",
    control: "switch",
  },
});

const RecordKeys = Setting.make("browser.recordKeys", {
  title: "Show keys in recordings",
  description: "Whether a recording shows the keys pressed, except those in a password field.",
  sync: true,
  schema: Schema.Boolean,
  default: true,
  ui: {
    page: "browser",
    sectionKey: "section.captures",
    sectionOrder: 30,
    order: 40,
    scopes: ["user", "space"],
    labelKey: "setting.recordKeys.label",
    hintKey: "setting.recordKeys.hint",
    control: "switch",
  },
});

const AgentProjects = Setting.make("browser.agentProjects", {
  title: "Projects where agents can or can’t use the browser",
  description: "By project id. Change one with browser.projectAccess.",
  schema: Schema.Record(Schema.String, Schema.Boolean),
  default: {},
  ui: { page: "browser", scopes: ["user"], hidden: true },
});

const DeclinedSignIns = Setting.make("browser.declinedSignIns", {
  title: "Sites whose sign-in isn’t offered",
  description: "Add one with browser.declineSignIn.",
  schema: Schema.Array(Schema.String),
  default: [],
  ui: { page: "browser", scopes: ["space"], hidden: true },
});

const List = Command.make("browser.list", {
  title: "List browser tabs",
  description: "A thread's browser tabs with their URL, title and load status.",
  access: "read",
  expose: agents,
  input: Schema.Struct({
    threadId: Schema.optional(ThreadId.annotate({ description: "Omit for your own thread." })),
  }),
  output: Schema.Struct({ tabs: Schema.Array(Sessions.BrowserTab) }),
});

const Open = Command.make("browser.open", {
  title: "Open a browser tab",
  description:
    "Shows url in a thread's browser panel. Reuses your tab, or tabId's; reuseExistingTab false opens another.",
  access: "write",
  expose: ["cli", "agent", "link"],
  input: Schema.Struct({
    threadId: Schema.optional(ThreadId.annotate({ description: "Omit for your own thread." })),
    url: Schema.optional(Url),
    tabId: Schema.optional(TabId),
    reuseExistingTab: Schema.optional(Schema.Boolean),
    reveal: Schema.optional(Schema.Boolean),
  }),
  output: Schema.Struct({ tab: Sessions.BrowserTab }),
});

const Navigate = Command.make("browser.navigate", {
  title: "Navigate a browser tab",
  description: "Loads url in a thread's browser tab.",
  access: "write",
  expose: people,
  input: Schema.Struct({
    threadId: Schema.optional(ThreadId.annotate({ description: "Omit for your own thread." })),
    tabId: Schema.optional(TabId),
    url: Url,
  }),
  output: Schema.Struct({ tab: Sessions.BrowserTab }),
});

const Back = Command.make("browser.back", {
  title: "Go back in browser",
  description: "Navigates back one entry in a thread's browser tab history.",
  access: "write",
  expose: clients,
  input: Schema.Struct({
    threadId: Schema.optional(ThreadId.annotate({ description: "Omit for your own thread." })),
    tabId: Schema.optional(TabId),
  }),
  output: Schema.Struct({ tab: Sessions.BrowserTab, navigated: Schema.Boolean }),
});

const Forward = Command.make("browser.forward", {
  title: "Go forward in browser",
  description: "Navigates forward one entry in a thread's browser tab history.",
  access: "write",
  expose: clients,
  input: Schema.Struct({
    threadId: Schema.optional(ThreadId.annotate({ description: "Omit for your own thread." })),
    tabId: Schema.optional(TabId),
  }),
  output: Schema.Struct({ tab: Sessions.BrowserTab, navigated: Schema.Boolean }),
});

const Reload = Command.make("browser.reload", {
  title: "Reload a browser tab",
  description: "Reloads the current page in a thread's browser tab.",
  access: "write",
  expose: clients,
  input: Schema.Struct({
    threadId: Schema.optional(ThreadId.annotate({ description: "Omit for your own thread." })),
    tabId: Schema.optional(TabId),
  }),
  output: Schema.Struct({ tab: Sessions.BrowserTab, reloaded: Schema.Boolean }),
});

const Resize = Command.make("browser.resize", {
  title: "Resize a browser page",
  description:
    "Gives a tab's page the size of a device, or a width and height. With neither it fits its panel. A phone or tablet also gets touch and its own user agent, which a server sees after a reload.",
  access: "write",
  expose: agents,
  input: Schema.Struct({
    threadId: Schema.optional(ThreadId.annotate({ description: "Omit for your own thread." })),
    tabId: Schema.optional(TabId),
    device: Schema.optional(Devices.DeviceId),
    turned: Schema.optional(Schema.Boolean.annotate({ description: "The device on its side." })),
    width: Schema.optional(Devices.Width),
    height: Schema.optional(Devices.Height),
  }),
  output: Schema.Struct({ tab: Sessions.BrowserTab }),
});

const Close = Command.make("browser.close", {
  title: "Close a browser tab",
  description: "Closes a browser tab in a thread.",
  access: "write",
  expose: agents,
  input: Schema.Struct({
    threadId: Schema.optional(ThreadId.annotate({ description: "Omit for your own thread." })),
    tabId: TabId,
  }),
  output: Schema.Struct({ closed: Schema.Boolean }),
});

const Snapshot = Command.make("browser.snapshot", {
  title: "Snapshot a browser page",
  description:
    "Reads a tab's interactive elements (with @eN refs), visible text, and console errors.",
  access: "read",
  expose: agents,
  input: Schema.Struct({
    threadId: Schema.optional(ThreadId.annotate({ description: "Omit for your own thread." })),
    tabId: Schema.optional(TabId),
    maxElements: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
    maxTextChars: Schema.optional(
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 16_000 })),
    ),
    includeConsole: Schema.optional(Schema.Boolean),
  }),
  output: Schema.Struct({
    tab: Sessions.BrowserTab,
    url: Schema.String,
    title: Schema.String,
    elements: Schema.Array(Driver.SnapshotElement),
    text: Schema.String,
    truncated: Schema.Boolean,
    consoleErrors: Schema.Array(ConsoleEntry),
  }),
});

const Act = Command.make("browser.act", {
  title: "Interact with a browser page",
  description:
    "Clicks, fills, types, presses keys, selects, hovers, scrolls, waits, navigates or answers a dialog (accept, dismiss) in a tab, using @eN refs or CSS selectors.",
  access: "write",
  expose: agents,
  input: Schema.Struct({
    threadId: Schema.optional(ThreadId.annotate({ description: "Omit for your own thread." })),
    tabId: Schema.optional(TabId),
    action: Driver.ActionKind,
    ref: Schema.optional(Schema.String.check(Schema.isMaxLength(32))),
    selector: Schema.optional(Schema.String.check(Schema.isMaxLength(512))),
    value: Schema.optional(Schema.String.check(Schema.isMaxLength(16_384))),
    key: Schema.optional(Schema.String.check(Schema.isMaxLength(64))),
    deltaY: Schema.optional(Schema.Number),
    waitMs: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 15_000 }))),
  }),
  output: Schema.Struct({
    tab: Sessions.BrowserTab,
    url: Schema.String,
    title: Schema.String,
    ok: Schema.Boolean,
  }),
});

const Screenshot = Command.make("browser.screenshot", {
  title: "Screenshot a browser page",
  description: "Saves a PNG screenshot of a tab and returns its file path.",
  access: "read",
  expose: agents,
  input: Schema.Struct({
    threadId: Schema.optional(ThreadId.annotate({ description: "Omit for your own thread." })),
    tabId: Schema.optional(TabId),
    fullPage: Schema.optional(Schema.Boolean),
  }),
  output: Schema.Struct({
    tab: Sessions.BrowserTab,
    path: Schema.String,
    bytes: Schema.Int,
    url: Schema.String,
    title: Schema.String,
  }),
});

const Eval = Command.make("browser.eval", {
  title: "Evaluate JS in a browser page",
  description: "Evaluates a JavaScript expression in a tab and returns its JSON value.",
  access: "write",
  expose: agents,
  input: Schema.Struct({
    threadId: Schema.optional(ThreadId.annotate({ description: "Omit for your own thread." })),
    tabId: Schema.optional(TabId),
    expression: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(16_384)),
  }),
  output: Schema.Struct({
    tab: Sessions.BrowserTab,
    url: Schema.String,
    title: Schema.String,
    value: Schema.Unknown,
    truncated: Schema.Boolean,
    error: Schema.NullOr(Schema.String),
  }),
});

const ReportStatus = Command.make("browser.reportStatus", {
  title: "Report browser tab state",
  description: "Updates a tab's load status, URL, title or error from the client rendering it.",
  access: "write",
  expose: clients,
  input: Schema.Struct({
    threadId: ThreadId,
    tabId: TabId,
    revision: Schema.Int,
    status: Schema.Literals(["loading", "ready", "error"]),
    url: Schema.optional(Url),
    title: Schema.optional(Schema.String.check(Schema.isMaxLength(Sessions.MAX_TITLE_LENGTH))),
    error: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(2_048)))),
    canGoBack: Schema.optional(Schema.Boolean),
    canGoForward: Schema.optional(Schema.Boolean),
  }),
  output: Schema.Struct({ tab: Schema.NullOr(Sessions.BrowserTab) }),
});

const Tabs = Stream.make("browser.tabs", {
  title: "Browser tabs as they change",
  description:
    "A thread's browser tabs, or all tabs when threadId is omitted: snapshot, then changes.",
  input: Schema.Struct({ threadId: Schema.optional(ThreadId) }),
  item: Sessions.TabEvent,
  access: "read",
});

const ProjectAccess = Command.make("browser.projectAccess", {
  title: "Let a project's agents use the browser",
  description:
    "Shows whether the project's agents can use the browser. agents changes it: null follows the browser.agents setting again. Only a person can change it.",
  access: "write",
  expose: clients,
  input: Schema.Struct({
    projectId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
    agents: Schema.optional(Schema.NullOr(Schema.Boolean)),
  }),
  output: Schema.Struct({
    /** The project's own answer, or null when it follows the setting. */
    agents: Schema.NullOr(Schema.Boolean),
    setting: Schema.Boolean,
  }),
});

/** An icon file in the answer's icons folder. */
const Icon = Schema.optional(Schema.NullOr(Schema.String));
/** The same for a site, and whether the icon needs something light behind it. */
const SiteIcon = Schema.Struct({ file: Schema.String, dark: Schema.Boolean });
const Site = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255));
const Sites = Schema.Array(Site).check(Schema.isMinLength(1), Schema.isMaxLength(5_000));

const ImportSources = Command.make("browser.importSources", {
  title: "List browsers to import sign-ins from",
  description: "The other browsers on this computer and their profiles, the one used last first.",
  access: "read",
  expose: ["cli"],
  input: Schema.Struct({}),
  output: Schema.Struct({
    icons: Schema.String,
    sources: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        name: Schema.String,
        icon: Icon,
        profiles: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
      }),
    ),
  }),
});

const ImportSites = Command.make("browser.importSites", {
  title: "List the sites a browser knows",
  description:
    "The sites a profile from browser.importSources keeps cookies for and whether it looks signed in to them. Reads no cookie's value.",
  access: "read",
  expose: ["cli"],
  input: Windows.Source,
  output: Schema.Struct({
    icons: Schema.String,
    sites: Schema.Array(
      Schema.Struct({
        site: Schema.String,
        signedIn: Schema.Boolean,
        icon: Schema.optional(Schema.NullOr(SiteIcon)),
      }),
    ),
  }),
});

const SiteIcons = Command.make("browser.siteIcons", {
  title: "Fetch the icons of sites",
  description:
    "Asks each site for its own icon, for those browser.importSites has none of. Files are in the icons folder it named.",
  access: "read",
  expose: ["cli"],
  input: Schema.Struct({
    sites: Schema.Array(Site).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
  }),
  output: Schema.Struct({ icons: Schema.Record(Schema.String, SiteIcon) }),
});

const ImportSignIns = Command.make("browser.importSignIns", {
  title: "Import sign-ins from another browser",
  description:
    "Copies the cookies of sites from browser.importSites, or of every site, into this space's browser, which its agents use too. The other browser keeps its own.",
  access: "write",
  expose: ["cli"],
  input: Schema.Struct({ ...Windows.Source.fields, sites: Schema.optional(Sites) }),
  output: Schema.Struct({
    imported: Schema.Int,
    /** Cookies that were expired, unreadable or locked to the other browser. */
    skipped: Schema.Int,
  }),
});

const ClearData = Command.make("browser.clearData", {
  title: "Clear cookies and site data",
  description:
    "Signs this space's browser out of every site and deletes what sites stored in it. Other spaces and browsers keep theirs.",
  access: "write",
  expose: ["cli"],
  input: Schema.Struct({}),
  output: Schema.Struct({}),
});

const Offer = Schema.Struct({
  site: Schema.String,
  icons: Schema.String,
  from: Schema.Array(Schema.Struct({ ...Windows.Source.fields, name: Schema.String, icon: Icon })),
});

const SignInOffer = Command.make("browser.signInOffer", {
  title: "Look for a page's sign-in in another browser",
  description:
    "The browsers on this computer that are signed in to the site of url, when this space's browser is not.",
  access: "read",
  expose: ["cli"],
  input: Schema.Struct({ url: Url }),
  output: Schema.Struct({ offer: Schema.NullOr(Offer) }),
});

const DeclineSignIn = Command.make("browser.declineSignIn", {
  title: "Stop offering a site's sign-in",
  description: "browser.signInOffer leaves the site out from now on.",
  access: "write",
  expose: ["cli"],
  input: Schema.Struct({ site: Site }),
  output: Schema.Struct({}),
});

const Hold = Command.make("browser.hold", {
  title: "Show a browser tab in a window",
  description:
    "Opens the tab's page in this desktop window. take moves it here from the window that has it, which loads it again.",
  access: "write",
  expose: clients,
  input: Schema.Struct({
    threadId: ThreadId,
    tabId: TabId,
    window: Windows.WindowId,
    take: Schema.optional(Schema.Boolean),
  }),
  output: Schema.Struct({ tab: Sessions.BrowserTab }),
});

const Attend = Command.make("browser.attend", {
  title: "Use a window's browser",
  description: "Says a person uses this desktop window, so tabs agents open next load there.",
  access: "write",
  expose: clients,
  input: Schema.Struct({ window: Windows.WindowId }),
  output: Schema.Struct({}),
});

const Answer = Command.make("browser.answer", {
  title: "Answer for a page",
  description: "What a page in a desktop window answered to an ask from browser.window.",
  access: "write",
  expose: clients,
  input: Schema.Struct({
    window: Windows.WindowId,
    id: Schema.Int,
    result: Schema.optional(Schema.Unknown),
    error: Schema.optional(Schema.String.check(Schema.isMaxLength(2_048))),
  }),
  output: Schema.Struct({}),
});

const TunnelWrite = Command.make("browser.tunnelWrite", {
  title: "Write to a browser tunnel",
  description: "Sends base64 bytes into a connection browser.tunnel opened, or ends it.",
  access: "write",
  expose: clients,
  input: Schema.Struct({
    id: Tunnel.TunnelId,
    data: Schema.optional(Tunnel.Data),
    end: Schema.optional(Schema.Boolean),
  }),
  output: Schema.Struct({}),
});

const WindowWork = Stream.make("browser.window", {
  title: "Pages a desktop window shows",
  description:
    "Attaches a desktop window that can show pages and streams what its pages should do. It answers with browser.answer. Only a person with full access can attach one.",
  access: "write",
  input: Schema.Struct({
    window: Windows.WindowId,
    /** Whether it can draw pages. One that can't yet is asked only about sign-ins. */
    draws: Schema.optional(Schema.Boolean),
    /** The epoch it was last attached in, and the pages it still has open. */
    epoch: Schema.optional(Schema.String),
    kept: Schema.optional(
      Schema.Array(Windows.Kept).check(Schema.isMaxLength(Sessions.MAX_TABS_PER_THREAD * 16)),
    ),
  }),
  item: Windows.Work,
});

const TunnelOpen = Stream.make("browser.tunnel", {
  title: "A connection from this machine",
  description:
    "Connects to host and port from this machine and streams its base64 bytes, so a page shown on a linked machine can load what runs here. Only a person with full access can open one.",
  access: "write",
  input: Schema.Struct({
    id: Tunnel.TunnelId,
    host: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
    port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 })),
  }),
  item: Tunnel.TunnelItem,
});

const fail = (reason: string) => new Command.Failure({ reason });
const Exists = Schema.Struct({
  exists: Schema.Boolean,
  accessMode: Schema.optional(AccessLevel),
  projectId: Schema.optional(Schema.String),
});

const FoundOffer = Schema.NullOr(Offer);
/** How long a window that just opened a space may take to attach. */
const ARRIVES_MS = 2_000;

const isAddress = (host: string) => /^[\d.]+$|:/.test(host);
/** Whether a site is on the internet, and not something running nearby. */
const isPublic = (site: string) =>
  site.includes(".") &&
  !isAddress(site) &&
  !/\.(localhost|local|internal|test|example|invalid|home\.arpa)$/.test(site);

const threadOf = (
  caller: Caller,
  given: string | undefined,
  scope: "list" | "inspect" | "write",
): Effect.Effect<string, Command.Failure> => {
  const threadId = given ?? caller.thread;
  if (threadId === undefined) {
    return Effect.fail(fail("Pass threadId: only a thread's own agent can leave it out."));
  }
  if (
    scope !== "list" &&
    caller.who === "agent" &&
    caller.thread !== undefined &&
    caller.thread !== threadId
  ) {
    return Effect.fail(
      fail(
        scope === "write"
          ? `An agent can change only its own thread's browser, not thread ${threadId}.`
          : `An agent can inspect only its own thread's browser, not thread ${threadId}.`,
      ),
    );
  }
  return Effect.succeed(threadId);
};

/** A person here or at a linked machine: never an agent, whoever it works for. */
const isPerson = (caller: Caller) =>
  linkConnection(caller) || (caller.origin === undefined && (caller.who ?? "person") === "person");

const onlyPeople = (caller: Caller, does: string) =>
  isPerson(caller) && caller.level === "full-access"
    ? Effect.void
    : Effect.fail(fail(`Only a person with full access can ${does}.`));

const ownerOf = (caller: Caller): Sessions.TabOwner =>
  caller.who === "agent" && !isPerson(caller) ? "agent" : "person";

export default Extension.make({
  activate: Effect.gen(function* () {
    yield* Setting.declarePage({
      id: "browser",
      titleKey: "page.browser.title",
      icon: "globe",
      navGroupKey: "navGroup.workspace",
      order: 110,
      scopes: ["user", "space"],
      keywords: [
        "cookies",
        "import",
        "sign-ins",
        "agents",
        "links",
        "search",
        "recording",
        "device",
        "floating",
      ],
    });
    yield* Setting.declareSection({
      id: "browser.signIns",
      page: "browser",
      titleKey: "section.signIns",
      sectionOrder: 40,
      order: 10,
      scopes: ["user", "space"],
      view: "browser.settings.signIns",
      searchTerms: [
        {
          titleKey: "setting.import.label",
          keywords: ["cookies", "import", "chrome", "safari", "firefox", "sign-ins"],
        },
      ],
    });
    yield* Setting.declare(OpenItemsIn);
    yield* Setting.declare(OpenLinksIn);
    yield* Setting.declare(SearchEngine);
    yield* Setting.declare(Zoom);
    yield* Setting.declare(PageSize);
    yield* Setting.declare(Appearance);
    yield* Setting.declare(FloatOnClose);
    yield* Setting.declare(Agents);
    yield* Setting.declare(AgentPages);
    yield* Setting.declare(CaptureTo);
    yield* Setting.declare(RecordingRate);
    yield* Setting.declare(RecordPresses);
    yield* Setting.declare(RecordKeys);
    yield* Setting.declare(AgentProjects);
    yield* Setting.declare(DeclinedSignIns);
    const calls = yield* Calls.Calls;
    const { path: dataDir } = yield* DataDirectory;
    const sessions = yield* Sessions.make;
    const windows = Windows.make(NodeCrypto.randomUUID());
    const tunnels = Tunnel.make();
    const { path: home } = yield* KernelHome;
    const hidden = yield* Chromium.makeHidden().pipe(
      Effect.provideContext(yield* Layer.build(HeadlessBrowser.layer(home))),
    );

    /** The page the tab has open now, if any. */
    const livePage = (tab: Sessions.BrowserTab) =>
      tab.window !== null && windows.has(tab.window)
        ? windows.page(tab.window)
        : hidden.get(tab.threadId, tab.tabId);

    const driver = Driver.make({
      capturesDir: NodePath.join(dataDir, "captures"),
      current: sessions.find,
      pageOf: async (tab) => {
        const { threadId, tabId } = tab;
        const live = livePage(tab);
        if (live !== undefined) return live;
        const window = windows.latest();
        if (window === undefined) {
          return hidden.open(threadId, tabId, () => sessions.find(threadId, tabId) === undefined);
        }
        await Effect.runPromise(sessions.setWindow(threadId, tabId, window));
        return windows.page(window);
      },
      loaded: (tab, state) =>
        Effect.runPromise(
          sessions
            .reportStatus({
              threadId: tab.threadId,
              tabId: tab.tabId,
              revision: tab.revision,
              status: "ready",
              ...state,
            })
            .pipe(Effect.map((updated) => updated ?? tab)),
        ),
      failed: (tab, reason) =>
        Effect.runPromise(
          sessions
            .reportStatus({
              threadId: tab.threadId,
              tabId: tab.tabId,
              revision: tab.revision,
              status: "error",
              error: reason.slice(0, 2_048),
            })
            .pipe(Effect.asVoid),
        ),
    });

    /** Has the page the tab already has open follow it, without waiting for it to load. */
    const follow = (tab: Sessions.BrowserTab) =>
      Effect.sync(() => {
        livePage(tab)
          ?.sync(tab)
          .catch(() => undefined);
      });

    const lookUp = (threadId: string, caller: Caller) =>
      calls
        .run(
          "threads.exists",
          { threadId },
          { who: "automation", level: caller.level, for: caller },
        )
        .pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Exists)),
          Effect.mapError((error) => fail(error.message)),
        );
    /** Changing what a thread's agent sees takes at least the access its work has. */
    const mayChange = (threadId: string, caller: Caller) =>
      Effect.tap(lookUp(threadId, caller), ({ accessMode }) =>
        accessMode === undefined || mayGrant(caller, accessMode)
          ? Effect.void
          : Effect.fail(
              fail(
                `Thread ${threadId} works at ${accessMode}, so changing its browser needs that level; this caller has ${caller.level}.`,
              ),
            ),
      );
    const agentsMay = (projectId: string | undefined) =>
      Effect.gen(function* () {
        const own =
          projectId === undefined ? undefined : (yield* Setting.get(AgentProjects))[projectId];
        return own ?? (yield* Setting.get(Agents));
      }).pipe(Effect.mapError((error) => fail(error.message)));
    const ensureThread = (threadId: string, caller: Caller, scope: "inspect" | "write") =>
      Effect.gen(function* () {
        const { exists, projectId } = yield* scope === "write"
          ? mayChange(threadId, caller)
          : lookUp(threadId, caller);
        if (!exists) return yield* fail(`Thread ${threadId} was not found.`);
        if (ownerOf(caller) === "agent" && !(yield* agentsMay(projectId))) {
          return yield* fail(
            "Agents can’t use the browser in this project. The person can allow it in the project’s settings.",
          );
        }
      });

    yield* Command.handle(List, (input, caller) =>
      Effect.gen(function* () {
        const threadId = yield* threadOf(caller, input.threadId, "list");
        yield* ensureThread(threadId, caller, "inspect");
        return { tabs: sessions.list(threadId) };
      }),
    );

    yield* Command.handle(Open, (input, caller) =>
      Effect.gen(function* () {
        const threadId = yield* threadOf(caller, input.threadId, "write");
        yield* ensureThread(threadId, caller, "write");
        const device = yield* Setting.get(PageSize).pipe(
          Effect.mapError((error) => fail(error.message)),
        );
        const tab = yield* sessions.open({
          threadId,
          size: device === "fit" ? null : Devices.sizeOf(device),
          url: input.url,
          tabId: input.tabId,
          reuseExistingTab: input.reuseExistingTab,
          reveal: input.reveal,
          openedBy: ownerOf(caller),
        });
        yield* follow(tab);
        return { tab };
      }),
    );

    yield* Command.handle(Navigate, (input, caller) =>
      Effect.gen(function* () {
        const threadId = yield* threadOf(caller, input.threadId, "write");
        yield* ensureThread(threadId, caller, "write");
        const tab = yield* sessions.navigate({
          threadId,
          tabId: input.tabId,
          url: input.url,
        });
        yield* follow(tab);
        return { tab };
      }),
    );

    const step = (delta: -1 | 1) =>
      Effect.fnUntraced(function* (
        input: { readonly threadId?: string | undefined; readonly tabId?: string | undefined },
        caller: Caller,
      ) {
        const threadId = yield* threadOf(caller, input.threadId, "write");
        yield* ensureThread(threadId, caller, "write");
        const tab = yield* sessions.get(threadId, input.tabId);
        if (livePage(tab) === undefined) return { tab, navigated: false };
        const { tab: now, navigated } = yield* driver.step(tab, delta);
        return { tab: now, navigated };
      });
    yield* Command.handle(Back, step(-1));
    yield* Command.handle(Forward, step(1));

    yield* Command.handle(Reload, (input, caller) =>
      Effect.gen(function* () {
        const threadId = yield* threadOf(caller, input.threadId, "write");
        yield* ensureThread(threadId, caller, "write");
        const result = yield* sessions.reload(threadId, input.tabId);
        yield* follow(result.tab);
        return result;
      }),
    );

    yield* Command.handle(Resize, ({ tabId, device, turned, width, height, ...input }, caller) =>
      Effect.gen(function* () {
        const threadId = yield* threadOf(caller, input.threadId, "write");
        yield* ensureThread(threadId, caller, "write");
        const byHand = width !== undefined || height !== undefined;
        if (byHand && (device !== undefined || width === undefined || height === undefined)) {
          return yield* fail("Pass a device, or both width and height.");
        }
        const size =
          device !== undefined
            ? Devices.sizeOf(device, turned)
            : width !== undefined && height !== undefined
              ? { width, height, device: null, kind: "desktop" as const }
              : null;
        const tab = yield* sessions.resize(threadId, tabId, size);
        yield* follow(tab);
        return { tab };
      }),
    );

    yield* Command.handle(Close, (input, caller) =>
      Effect.gen(function* () {
        const threadId = yield* threadOf(caller, input.threadId, "write");
        yield* mayChange(threadId, caller);
        const tab = sessions.find(threadId, input.tabId);
        const closed = yield* sessions.close(threadId, input.tabId);
        if (tab?.window) windows.release(tab.window, threadId, input.tabId);
        yield* Effect.promise(() => hidden.close(threadId, input.tabId));
        return { closed };
      }),
    );

    yield* Command.handle(Snapshot, (input, caller) =>
      Effect.gen(function* () {
        const threadId = yield* threadOf(caller, input.threadId, "inspect");
        yield* ensureThread(threadId, caller, "inspect");
        const tab = yield* sessions.get(threadId, input.tabId);
        return yield* driver.snapshot(tab, {
          maxElements: input.maxElements,
          maxTextChars: input.maxTextChars,
          includeConsole: input.includeConsole,
        });
      }),
    );

    yield* Command.handle(Act, (input, caller) =>
      Effect.gen(function* () {
        const threadId = yield* threadOf(caller, input.threadId, "write");
        yield* ensureThread(threadId, caller, "write");
        const tab = yield* sessions.get(threadId, input.tabId);
        if (input.action === "reload") yield* sessions.reload(threadId, tab.tabId);
        return yield* driver.act(tab, input);
      }),
    );

    yield* Command.handle(Screenshot, (input, caller) =>
      Effect.gen(function* () {
        const threadId = yield* threadOf(caller, input.threadId, "inspect");
        yield* ensureThread(threadId, caller, "inspect");
        const tab = yield* sessions.get(threadId, input.tabId);
        return yield* driver.screenshot(tab, { fullPage: input.fullPage });
      }),
    );

    yield* Command.handle(Eval, (input, caller) =>
      Effect.gen(function* () {
        const threadId = yield* threadOf(caller, input.threadId, "write");
        yield* ensureThread(threadId, caller, "write");
        const tab = yield* sessions.get(threadId, input.tabId);
        return yield* driver.evaluate(tab, input.expression);
      }),
    );

    yield* Command.handle(ReportStatus, (input, caller) =>
      Effect.gen(function* () {
        const threadId = yield* threadOf(caller, input.threadId, "write");
        yield* mayChange(threadId, caller);
        return { tab: yield* sessions.reportStatus({ ...input, threadId }) };
      }),
    );

    yield* Command.handle(ProjectAccess, ({ projectId, agents: may }, caller) =>
      Effect.gen(function* () {
        if (may !== undefined) {
          yield* onlyPeople(caller, "change what agents can use");
          const { [projectId]: _, ...others } = yield* Setting.get(AgentProjects);
          const next = may === null ? others : { ...others, [projectId]: may };
          yield* Setting.set(AgentProjects.id, next, "user");
        }
        const own = (yield* Setting.get(AgentProjects))[projectId] ?? null;
        return { agents: own, setting: yield* Setting.get(Agents) };
      }).pipe(Effect.catch((error) => Effect.fail(fail(error.message)))),
    );

    /** Asks a window of this space here: sign-ins stay on the computer that has them. */
    const askWindow = <A>(
      caller: Caller,
      ask: Parameters<Windows.Windows["signIns"]>[1],
      answer: Schema.ConstraintDecoder<A, never>,
    ) =>
      Effect.gen(function* () {
        yield* onlyPeople(caller, "change the browser's sign-ins");
        if (linkConnection(caller)) {
          return yield* fail("Change a browser’s sign-ins on its own computer.");
        }
        const window = yield* Effect.promise(() => windows.arrival(ARRIVES_MS));
        if (window === undefined) {
          return yield* fail("Open this space in the Unblock app on this computer first.");
        }
        return yield* Effect.tryPromise({
          try: async () => Schema.decodeUnknownSync(answer)(await windows.signIns(window, ask)),
          catch: (error) => fail(error instanceof Error ? error.message : String(error)),
        });
      });
    const declinedSites = Setting.get(DeclinedSignIns).pipe(
      Effect.mapError((error) => fail(error.message)),
    );
    const changing = yield* Semaphore.make(1);

    yield* Command.handle(ImportSources, (_, caller) =>
      askWindow(caller, { do: "sources" }, ImportSources.output),
    );
    yield* Command.handle(ImportSites, (from, caller) =>
      askWindow(caller, { do: "sites", ...from }, ImportSites.output),
    );
    yield* Command.handle(SiteIcons, ({ sites }, caller) =>
      Effect.gen(function* () {
        const reachable = sites.filter(isPublic);
        if (!reachable.length) return { icons: {} };
        const ask = { do: "icons", sites: reachable } as const;
        return yield* askWindow(caller, ask, SiteIcons.output);
      }),
    );
    yield* Command.handle(ImportSignIns, (asked, caller) =>
      askWindow(caller, { do: "import", ...asked }, ImportSignIns.output),
    );
    yield* Command.handle(ClearData, (_, caller) =>
      askWindow(caller, { do: "clear" }, ClearData.output),
    );
    yield* Command.handle(SignInOffer, ({ url }, caller) =>
      Effect.gen(function* () {
        const host = URL.canParse(url) ? new URL(url).hostname : "";
        if (!host.includes(".") || isAddress(host)) return { offer: null };
        const offer = yield* askWindow(caller, { do: "offer", host }, FoundOffer);
        const declined = offer !== null && (yield* declinedSites).includes(offer.site);
        return { offer: declined ? null : offer };
      }),
    );
    yield* Command.handle(DeclineSignIn, ({ site }, caller) =>
      Effect.gen(function* () {
        yield* onlyPeople(caller, "decline a sign-in");
        const declined = yield* declinedSites;
        if (declined.includes(site)) return {};
        yield* Setting.set(DeclinedSignIns.id, [...declined, site], "space");
        return {};
      }).pipe(
        Effect.catch((error) => Effect.fail(fail(error.message))),
        changing.withPermits(1),
      ),
    );

    yield* Command.handle(Hold, ({ threadId, tabId, window, take }, caller) =>
      Effect.gen(function* () {
        yield* onlyPeople(caller, "show a page in a window");
        yield* ensureThread(threadId, caller, "write");
        if (!windows.used(window)) return yield* fail("This window is not attached. Try again.");
        const tab = yield* sessions.get(threadId, tabId);
        const holder = tab.window !== null && windows.has(tab.window) ? tab.window : null;
        if (holder === window || (holder !== null && take !== true)) return { tab };
        const held = yield* sessions.setWindow(threadId, tabId, window);
        if (holder !== null) windows.release(holder, threadId, tabId);
        yield* Effect.promise(() => hidden.close(threadId, tabId));
        return { tab: held };
      }),
    );

    yield* Command.handle(Attend, ({ window }, caller) =>
      Effect.gen(function* () {
        yield* onlyPeople(caller, "use a window's browser");
        windows.used(window);
        return {};
      }),
    );

    yield* Command.handle(Answer, ({ window, id, result, error }, caller) =>
      Effect.gen(function* () {
        yield* onlyPeople(caller, "answer for a page");
        windows.answer(window, id, { result, error });
        return {};
      }),
    );

    yield* Command.handle(TunnelWrite, (input, caller) =>
      Effect.gen(function* () {
        yield* onlyPeople(caller, "use a browser tunnel");
        yield* tunnels.write(input);
        return {};
      }),
    );

    yield* Stream.handle(TunnelOpen, (input, { caller }) =>
      EffectStream.unwrap(
        Effect.as(onlyPeople(caller, "open a browser tunnel"), tunnels.open(input)),
      ),
    );

    yield* Stream.handle(WindowWork, ({ window, draws = true, epoch, kept = [] }, { caller }) =>
      EffectStream.unwrap(
        Effect.gen(function* () {
          yield* onlyPeople(caller, "attach a window");
          for (const page of kept) {
            const tab = sessions.find(page.threadId, page.tabId);
            if (tab === undefined) {
              // A tab this kernel had is closed. One an earlier kernel had comes back.
              if (epoch === windows.epoch) continue;
              const { exists } = yield* lookUp(page.threadId, caller);
              if (exists) yield* sessions.restore(window, page);
            } else if (tab.window === null) {
              yield* sessions.setWindow(page.threadId, page.tabId, window);
              yield* Effect.promise(() => hidden.close(page.threadId, page.tabId));
            }
          }
          const held = () => sessions.list().filter((tab) => tab.window === window);
          const detached = Effect.suspend(() =>
            Effect.forEach(
              held(),
              (tab) => sessions.setWindow(tab.threadId, tab.tabId, null).pipe(Effect.ignore),
              { discard: true },
            ),
          );
          return windows.attach(window, draws, held, detached);
        }),
      ),
    );

    yield* Stream.handle(Tabs, (input, { after }) => sessions.subscribe(input.threadId, after));
  }),
});
