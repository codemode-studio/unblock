import * as fs from "node:fs";
import * as path from "node:path";

export const MYNAUI_ICONS = {
  "accept-edits": "edit",
  access: "shield-check",
  account: "user",
  agent: "smile-square",
  "arrow-down": "arrow-down",
  ask: "hand",
  at: "at",
  attach: "paperclip",
  attention: "danger-circle",
  audio: "signal",
  automations: "lightning",
  bell: "bell",
  blocked: "ban",
  book: "book-open",
  bot: "smile-square",
  branch: "git-branch",
  build: "tool",
  calendar: "calendar",
  "calendar-down": "calendar-arrow-down",
  "calendar-up": "calendar-arrow-up",
  camera: "camera",
  chat: "chat",
  check: "check",
  circuitry: "microchip",
  clock: "clock-circle",
  close: "x",
  cloud: "cloud",
  code: "code",
  "collapse-all": "chevrons-up-down",
  comment: "chat",
  commit: "git-commit",
  compose: "edit-one",
  configure: "wrench",
  context: "circle-notch",
  copy: "copy",
  debug: "bug",
  delete: "trash",
  details: "file-text",
  diff: "git-diff",
  done: "check",
  down: "chevron-down",
  edit: "pencil",
  events: "radio",
  expand: "maximize-one",
  extensions: "puzzle",
  eye: "eye",
  "eye-off": "eye-off",
  failed: "danger-circle",
  fast: "zap",
  file: "file",
  filter: "filter",
  find: "search",
  folder: "folder",
  forward: "chevron-right",
  "full-access": "shield-x",
  frame: "frame",
  gauge: "activity",
  globe: "globe",
  grid: "grid",
  grip: "grip-vertical",
  group: "layers-two",
  hammer: "tool",
  handoff: "share",
  hash: "hash",
  home: "home",
  image: "image",
  import: "login",
  inbox: "inbox",
  info: "info-circle",
  issue: "target",
  "issue-closed": "check-circle",
  key: "key",
  keyboard: "keyboard",
  left: "chevron-left",
  link: "link",
  lint: "check-square",
  lock: "lock",
  machines: "monitor",
  markdown: "type-text",
  merge: "git-merge",
  minus: "minus",
  mode: "leaf",
  more: "dots",
  move: "arrow-left-right",
  mute: "volume-x",
  "open-file": "external-link",
  palette: "swatches",
  panel: "panel-right",
  passed: "check-circle",
  pause: "pause",
  phone: "mobile",
  pin: "pin",
  play: "play",
  plus: "plus",
  preset: "bookmark",
  power: "power",
  "pull-request": "git-pull-request",
  queue: "add-queue",
  recents: "square",
  regenerate: "sparkles",
  reload: "refresh",
  rename: "pencil",
  restore: "minimize-one",
  revert: "undo",
  right: "chevron-right",
  search: "search",
  send: "arrow-up",
  servers: "servers",
  settings: "cog-four",
  settled: "check-circle",
  sidebar: "panel-left",
  snooze: "moon",
  snoozed: "moon",
  sort: "arrow-up-down",
  spinner: "spinner",
  steer: "corner-up-right",
  stop: "stop-circle",
  terminal: "terminal",
  test: "flask-conical",
  theme: "circle-half",
  thought: "chat-dots",
  "to-thread": "message-reply",
  tools: "config",
  ultracode: "code",
  ultrafast: "rocket",
  unlink: "unlink",
  unread: "notification",
  up: "chevron-up",
  update: "download",
  "update-all": "arrow-up-circle",
  usage: "chart-no-axes-column",
  waiting: "circle-dashed",
  workflows: "path",
  video: "video",
  volume: "volume-high",
  working: "circle",
} as const satisfies Record<string, string>;

export const MYNAUI_PACKAGE_DIR = path.join(import.meta.dirname, "node_modules/@mynaui/icons");
export const APP_ICONS_DIR = path.join(import.meta.dirname, "../apps/app/icons");

export function sourceSvg(variant: "regular" | "solid", mynaName: string): string {
  const dir = variant === "regular" ? "icons" : "icons-solid";
  return fs.readFileSync(path.join(MYNAUI_PACKAGE_DIR, dir, `${mynaName}.svg`), "utf8");
}

function sync(): void {
  const names = Object.keys(MYNAUI_ICONS).toSorted();
  for (const variant of ["regular", "solid"] as const) {
    const outDir = path.join(APP_ICONS_DIR, variant);
    fs.mkdirSync(outDir, { recursive: true });
    const expected = new Set(names.map((name) => `${name}.svg`));
    for (const entry of fs.readdirSync(outDir)) {
      if (!expected.has(entry)) fs.rmSync(path.join(outDir, entry));
    }
    for (const name of names) {
      const mynaName = MYNAUI_ICONS[name as keyof typeof MYNAUI_ICONS];
      fs.writeFileSync(path.join(outDir, `${name}.svg`), sourceSvg(variant, mynaName));
    }
  }
  console.log(`Synced ${names.length} MynaUI icons (regular + solid) to ${APP_ICONS_DIR}`);
}

if (import.meta.main) {
  sync();
}
