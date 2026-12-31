const {
  agentIcon,
  botPortrait,
  caretMenu,
  col,
  fileIcon,
  icon,
  label,
  menuLayout,
  noProject,
  radius,
  reveal,
  rich,
  row,
  threadState,
  threadStatus,
  threadStatuses,
  tile,
} = require("./view");
const tags = require("./tags");
const { threadAge } = require("./time");

const KINDS = {
  "@": ["bot", "routine", "model", "machine", "file", "folder", "thread"],
  "#": ["issue", "pull"],
  $: ["skill"],
  "/": ["command", "skill"],
};
const TITLES = {
  bot: "Bots",
  routine: "Routines",
  model: "Models",
  machine: "Machines",
  file: "Files",
  folder: "Folders",
  thread: "Threads",
  issue: "Issues",
  pull: "Pull requests",
  skill: "Skills",
  command: "Commands",
};
/** These are too many to browse, so a group shows the best and typing brings the others. */
const SEARCHED = new Set(["file", "folder", "thread", "issue", "pull"]);
const FEW = 4;
/** Files stay in sight under the models, which typing brings the rest of. */
const FEW_MODELS = 3;
const MORE = 6;
const MOST = 50;
const FRESH_MS = 30_000;
/** GitHub allows few searches a minute, so one waits until the typing rests. */
const REST_MS = 350;
const WIDTH = 380;
const ROW = 32;
/** A longer name ends in an ellipsis, which text in two colors has none of. */
const FITS = 32;

const own = {
  compact: {
    kind: "command",
    name: "compact",
    symbol: "context",
    detail: "Summarize the conversation to free up context",
  },
  btw: {
    kind: "command",
    name: "btw",
    symbol: "chat",
    detail: "Ask a side question in its own chat",
  },
  model: { kind: "command", name: "model", symbol: "agent", detail: "Change the model" },
};

/** The menu a composer has open: what was typed, and what was found for it. */
let open = null;
/** The trigger someone closed the menu of, which stays closed while they type on. */
let closed = null;
const waiting = new Map();
const kept = new Map();
/** The skill lists asked for a message that names one, by the key they are kept under. */
const askedLists = new Set();
let listsRead = 0;
/** The threads and projects the sidebar shows on `machine`, live while `watch` runs. */
let sidebar = { rows: new Map(), projects: new Map() };

const basename = (path) => path.slice(path.lastIndexOf("/") + 1);
const folderOf = (path) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
const escaped = (text) => text.replace(/\s+/g, " ").replace(/[\\[\]]/g, "\\$&");
const address = (path) =>
  path
    .split("/")
    .map(encodeURIComponent)
    .join("/")
    .replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());

/** What the message says for `item`. */
function sourceOf(item) {
  switch (item.kind) {
    case "file":
    case "folder":
      return `[${escaped(item.name)}](${address(item.path)}${item.kind === "folder" ? "/" : ""})`;
    case "bot":
    case "routine":
    case "thread":
      return `[${escaped(item.name)}](unblock://${item.kind}/${item.id})`;
    case "model":
    case "machine":
      return `[${escaped(item.label)}](${item.href})`;
    case "issue":
    case "pull":
      return `[#${item.number} ${escaped(item.name)}](${item.url})`;
    case "skill":
      return "$" + item.name;
    default:
      return "/" + item.name;
  }
}

const keyOf = (place, command, input) =>
  [place.machine ?? "", command, JSON.stringify(input)].join("\n");

/** Asks once for as long as the answer stays fresh, and shows the last one meanwhile. */
function look(place, command, input, then, once) {
  const key = once && keyOf(place, command, input);
  const known = key && kept.get(key);
  if (known) {
    then(known.result);
    if (Date.now() - known.at < FRESH_MS) return;
  }
  const session = open;
  const id = place.ask(command, input);
  if (id)
    waiting.set(id, (result) => {
      if (key && result) kept.set(key, { at: Date.now(), result });
      if (result && open?.session === session.session) then(result);
    });
}

const issueItem = (kind) => (entry) => ({
  kind,
  number: entry.number ?? Number(entry.displayKey?.replace(/\D/g, "")),
  name: entry.title,
  url: entry.url,
  state: typeof entry.state === "string" ? entry.state : entry.state?.kind,
});

function add(kind, items) {
  const known = open.found[kind] ?? [];
  const seen = new Set(known.map(sourceOf));
  open.found[kind] = known.concat(items.filter((item) => !seen.has(sourceOf(item))));
}

function searchFiles(place, query) {
  if (!place.folder) return;
  look(place, "projects.searchEntries", { cwd: place.folder, query, limit: 24 }, ({ entries }) => {
    if (open.query !== query) return;
    const of = (kind) =>
      entries
        .filter((entry) => (entry.kind === "directory" ? "folder" : "file") === kind)
        .map(({ path }) => ({ kind, path, name: basename(path), detail: folderOf(path) }));
    open.found.file = of("file");
    open.found.folder = of("folder");
  });
}

function followSidebar(place) {
  if (sidebar.machine !== place.machine) {
    unfollowSidebar();
    sidebar = { machine: place.machine, rows: new Map(), projects: new Map() };
  }
  sidebar.watch ??= place.watch("threads.sidebar", {});
}

function unfollowSidebar() {
  sidebar.watch?.stop();
  sidebar.watch = null;
}

function sidebarChanged(item) {
  const { rows, projects } = sidebar;
  if (item.kind === "snapshot") {
    sidebar.rows = new Map(item.rows.map((thread) => [thread.threadId, thread]));
    sidebar.projects = new Map(item.projects.map((project) => [project.id, project]));
  } else if (item.kind === "row.updated") rows.set(item.row.threadId, item.row);
  else if (item.kind === "row.removed") rows.delete(item.threadId);
  else if (item.kind === "project.updated") projects.set(item.project.id, item.project);
  else if (item.kind === "project.removed") projects.delete(item.projectId);
}

/** The threads the sidebar shows, last changed first, then the older ones a search found. */
function threadItems() {
  const { rows, projects } = sidebar;
  const shown = [...rows.values()]
    .toSorted((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .map((thread) => ({
      kind: "thread",
      id: thread.threadId,
      name: thread.title,
      project: thread.noProject ? noProject : projects.get(thread.projectId),
      status: threadStatus(thread),
      thread,
    }));
  const older = (open.matches ?? [])
    .filter(({ threadId }) => !rows.has(threadId))
    .map(({ threadId, title, projectId }) => ({
      kind: "thread",
      id: threadId,
      name: title,
      project: projects.get(projectId),
    }));
  return shown.concat(older).filter(({ id }) => id !== open.threadId);
}

function searchThreads(place, query) {
  followSidebar(place);
  if (query.trim().length > 1)
    look(place, "threads.search", { query, limit: 20 }, ({ matches }) => {
      if (open.query === query)
        open.matches = matches.filter(({ matchedIn }) => matchedIn === "title");
    });
}

function searchIssues(place, query) {
  const { folder } = place;
  if (!folder) return;
  look(
    place,
    "source-control.issues",
    { folder, limit: MOST },
    ({ issues }) => add("issue", issues.map(issueItem("issue"))),
    true,
  );
  look(
    place,
    "source-control.list",
    { folder, limit: MOST },
    ({ pullRequests }) => add("pull", pullRequests.map(issueItem("pull"))),
    true,
  );
  clearTimeout(open.rest);
  if (!query) return;
  const asked = open;
  open.rest = setTimeout(() => {
    if (open?.session !== asked.session || open.query !== query) return;
    if (/^\d+$/.test(query)) {
      const number = Number(query);
      look(place, "source-control.issue", { folder, issue: query }, (issue) =>
        add("issue", [issueItem("issue")(issue)]),
      );
      look(place, "source-control.read", { folder, number }, (pull) =>
        add("pull", [issueItem("pull")(pull)]),
      );
    } else
      look(place, "source-control.issues", { folder, query, state: "all", limit: 20 }, (found) =>
        add("issue", found.issues.map(issueItem("issue"))),
      );
  }, REST_MS);
}

function setFound(kind, items) {
  open.found[kind] = items;
}

/** The presets and linked machines where the thread runs: the window's own, or asked for there. */
function findTags(place) {
  const { tags: known } = place;
  if (!known) return;
  if (!place.machine) {
    setFound("model", tags.modelItems(known.presets, known.providers()));
    setFound("machine", tags.machineItems(known.machines));
    return;
  }
  look(
    place,
    "threads.listPresets",
    {},
    ({ presets }) => setFound("model", tags.modelItems(presets, known.providers())),
    true,
  );
  look(
    place,
    "machines.links",
    {},
    ({ links }) => {
      const linked = links.filter(({ ended }) => !ended);
      const labels = Object.fromEntries(linked.map((each) => [each.name, each.label]));
      setFound("machine", tags.machineItems({ names: Object.keys(labels), labels }));
    },
    true,
  );
}

const skillsInput = ({ instanceId, folder }) => ({ instanceId, ...(folder && { folder }) });

/** What the agent at `place` offers, asked for once, or nothing until it answers. */
function skillsAt(place) {
  if (!place?.instanceId) return null;
  const input = skillsInput(place);
  const key = keyOf(place, "threads.skills", input);
  const known = kept.get(key);
  if (known || askedLists.has(key)) return known;
  askedLists.add(key);
  const id = place.ask("threads.skills", input);
  if (id)
    waiting.set(id, (result) => {
      if (!result) return;
      kept.set(key, { at: Date.now(), result });
      listsRead++;
    });
  return null;
}

/** How many skill lists were asked for, so a row that asks for one sends its call. */
const asks = () => askedLists.size;

/** Changes when a message drawn before its agent's skills were known can link them. */
const skillsVersion = () => ":" + listsRead;

const names = /(?<!\S)\$([a-z](?:[a-z\d:_-]*[a-z\d])?)/g;

/** The skills `text` names whose file can be opened. */
function skillsIn(place, text) {
  const named = new Set(Array.from(text?.matchAll(names) ?? [], ([, name]) => name));
  if (!named.size) return [];
  return (skillsAt(place)?.result.skills ?? [])
    .filter(({ name, path }) => path && named.has(name))
    .map(({ name }) => name);
}

/** Where the file of the skill `name` is, when it can be opened. */
function skillFile(place, name) {
  return skillsAt(place)?.result.skills.find((skill) => skill.name === name)?.path;
}

function offline() {
  waiting.clear();
  askedLists.clear();
  sidebar.watch = null;
}

function searchSkills(place) {
  open.found.command = place.commands?.map((name) => own[name]) ?? [];
  if (!place.instanceId) return;
  const input = skillsInput(place);
  look(
    place,
    "threads.skills",
    input,
    ({ skills, commands }) => {
      open.found.skill = skills.map(({ name, title, description }) => ({
        kind: "skill",
        name,
        title,
        detail: description,
      }));
      if (!place.commands) return;
      add(
        "command",
        commands
          .filter(({ name }) => !own[name])
          .map(({ name, description }) => ({
            kind: "command",
            name,
            symbol: "terminal",
            detail: description,
          })),
      );
    },
    true,
  );
}

let sessions = 0;
/** Follows the word at the caret, which names something while `sign` is there. */
function follow(place, { sign, query, start }) {
  if (!sign || (sign === "#" && !place.folder)) return leave();
  const { threadId } = place;
  if (closed?.threadId === threadId && closed.sign === sign && closed.start === start) return;
  closed = null;
  if (sign !== "@") unfollowSidebar();
  if (open?.threadId !== threadId || open.sign !== sign || open.start !== start)
    open = { session: ++sessions, threadId, sign, start, found: {} };
  open.query = query;
  open.on = null;
  if (sign === "@") {
    Object.assign(open.found, place.known);
    findTags(place);
    searchFiles(place, query);
    searchThreads(place, query);
  } else if (sign === "#") searchIssues(place, query);
  else if (!open.found.command) searchSkills(place);
}

function leave() {
  clearTimeout(open?.rest);
  unfollowSidebar();
  open = closed = null;
}

function dismiss() {
  const { threadId, sign, start } = open;
  leave();
  closed = { threadId, sign, start };
}

function receive(frame) {
  if (sidebar.watch && frame.id === sidebar.watch.key) {
    if (frame.chunk) for (const { item } of frame.result) sidebarChanged(item);
    else sidebar.watch = null;
    return true;
  }
  const then = waiting.get(frame.id);
  if (!then || frame.chunk) return false;
  waiting.delete(frame.id);
  then(frame.error ? null : frame.result);
  return true;
}

const wordsOf = (text) =>
  text
    .toLowerCase()
    .split(/[\s·-]+/)
    .filter(Boolean);

/** Whether each word of `query` starts one of the model or machine: `astra-high`, `mac`. */
function namesAll({ name, about = "", label: full }, query) {
  const words = wordsOf([full, name, about].join(" "));
  return wordsOf(query).every((part) => words.some((word) => word.startsWith(part)));
}

/** How well `item` fits what was typed, nothing when it doesn't. */
function fit(item, query) {
  if (!query) return 1;
  const name = item.name.toLowerCase();
  if (item.number) {
    if (String(item.number) === query) return 4;
    if (String(item.number).startsWith(query)) return 3;
    return name.includes(query) ? 1 : 0;
  }
  if (item.href) return namesAll(item, query) ? 3 : 0;
  if (name.startsWith(query)) return 3;
  if (name.includes(query)) return 2;
  if (item.title?.toLowerCase().includes(query)) return 2;
  return item.path ? 1 : 0;
}

/** The groups to show, each with its items best first. */
function groups() {
  const query = open.query.toLowerCase();
  return KINDS[open.sign].flatMap((kind) => {
    const fits = (kind === "thread" ? threadItems() : (open.found[kind] ?? []))
      .map((item) => [fit(item, query), item])
      .filter(([score]) => score)
      .toSorted(([a], [b]) => b - a)
      .map(([, item]) => item);
    const few = kind === "model" ? FEW_MODELS : SEARCHED.has(kind) ? FEW : MOST;
    const items = fits.slice(0, !query ? few : SEARCHED.has(kind) ? MORE : MOST);
    return items.length ? [{ kind, items }] : [];
  });
}

function matched(text, query) {
  const at = query ? text.toLowerCase().indexOf(query.toLowerCase()) : -1;
  if (at < 0 || text.length > FITS)
    return label(text, "control", { truncate: true, minW: 0, color: "text-strong" });
  const end = at + query.length;
  return rich(
    [
      { text: text.slice(0, at) },
      { text: text.slice(at, end), color: "text-interactive" },
      { text: text.slice(end) },
    ].filter((span) => span.text),
    { size: 13, lineHeight: 16, color: "text-strong", maxLines: 1, minW: 0 },
  );
}

const symbols = { folder: "folder", thread: "chat", issue: "issue", skill: "book" };
function markOf({ kind, symbol, state }) {
  if (kind === "pull")
    return state === "merged"
      ? ["merge", "text-interactive"]
      : ["pull-request", state === "open" ? "status-success" : "icon-weak"];
  if (kind === "issue") return ["issue", state === "closed" ? "icon-weak" : "status-success"];
  return [symbol ?? symbols[kind], "icon-base"];
}

function leading(item) {
  if (item.kind === "file") return fileIcon({ path: item.path, size: 16 });
  if (item.kind === "bot") return botPortrait(item.name, item.avatar, 16);
  if (item.kind === "machine") return tags.leading(item);
  if (item.kind === "model") {
    const { driver, id, accentColor } = item.provider;
    return agentIcon(driver, 16, id, accentColor);
  }
  if (item.project) return tile(item.project, 16);
  const [symbol, color] = markOf(item);
  return row({ w: 16, justify: "center" }, [icon(symbol, color, 16)]);
}

function itemRow(item, index, at, take) {
  const { query } = open;
  const shown = item.kind === "command" ? "/" + item.name : item.name;
  return row(
    {
      key: "reference-" + index,
      role: "menuitem",
      label: [
        item.number && "#" + item.number,
        shown,
        item.about,
        item.detail,
        item.away && "Offline",
        item.status && threadStatuses[item.status].text,
      ]
        .filter(Boolean)
        .join(", "),
      selected: index === at,
      onPress: () => item.away || take(item),
      w: "full",
      h: ROW,
      px: menuLayout.rowPad,
      gap: menuLayout.gap,
      align: "center",
      shrink: false,
      radius: menuLayout.rowRadius,
      fill: index === at ? "surface-hover" : undefined,
      hover: item.away ? undefined : "surface-hover",
      opacity: item.away ? 0.5 : undefined,
    },
    [
      leading(item),
      item.number ? label("#" + item.number, "reference", { shrink: false }) : null,
      row({ minW: 0, shrink: item.kind !== "command" && item.kind !== "skill" }, [
        matched(shown, query),
      ]),
      item.about
        ? label(item.about, "control", { color: "text-weaker", truncate: true, minW: 0 })
        : null,
      item.detail || item.away
        ? row({ grow: 1, minW: 72, justify: "end" }, [
            label(item.away ? "Offline" : item.detail, "meta", { truncate: true, minW: 0 }),
          ])
        : null,
      item.thread
        ? row({ grow: 1, shrink: false, justify: "end" }, [
            threadState(item.thread, {
              age: threadAge(item.thread, Date.now()),
              prefix: "reference-",
            }),
          ])
        : null,
    ],
  );
}

/**
 * The menu over `field` for `threadId`, or nothing while no word there names something. `choose`
 * is given what the message says for the item someone takes, or the command to run in its place.
 */
function menu(threadId, field, choose) {
  if (open?.threadId !== threadId) return null;
  const shown = groups();
  const listed = shown.flatMap((group) => group.items);
  const items = listed.filter((item) => !item.away);
  if (!listed.length && !open.query) return null;
  // More can come above the one someone went to, which stays the one they take.
  const best = (item) =>
    open.on ? sourceOf(item) === open.on : String(item.number) === open.query;
  const at = Math.max(0, items.findIndex(best));
  const take = (item) => {
    leave();
    if (item === own.model) choose("", item.name);
    else choose(sourceOf(item));
  };
  let index = 0;
  const list = shown.flatMap(({ kind, items: group }) => [
    row({ w: "full", h: 26, px: menuLayout.rowPad, align: "center", shrink: false }, [
      label(TITLES[kind], "meta", { color: "text-weak", weight: 500 }),
    ]),
    ...group.map((item) => itemRow(item, item.away ? "away-" + item.name : index++, at, take)),
  ]);
  const surface = col(
    {
      key: "references",
      role: "menu",
      label: TITLES[KINDS[open.sign][0]],
      w: WIDTH,
      maxH: 330,
      pad: menuLayout.pad,
      scrollY: true,
      fill: "surface-floating",
      radius: radius.panel,
      shadow: "floating",
    },
    listed.length
      ? list
      : [
          row({ w: "full", h: ROW, px: menuLayout.rowPad, align: "center" }, [
            label(`Nothing matches “${open.query}”`, "meta", { truncate: true }),
          ]),
        ],
  );
  return {
    node: caretMenu({ anchor: field + "-trigger-" + open.start, gap: 8 }, [
      items.length ? reveal({ target: "reference-" + at }, [surface]) : surface,
    ]),
    dismiss,
    /** Keys only while there is something to choose, so Return still sends the message. */
    onChoose: items.length
      ? ({ key }) => {
          if (key === "close") return dismiss();
          if (key === "take") return take(items[at]);
          const next = (at + (key === "up" ? items.length - 1 : 1)) % items.length;
          open.on = sourceOf(items[next]);
        }
      : undefined,
  };
}

const link = /\[((?:\\.|[^\\[\]\n])+)\]\(([^\s)]+)\)/g;

/** `content` as it reads, each file, thread and issue in it by its name. */
function plain(content) {
  return content.replace(link, (_, name) => name.replace(/\\(.)/g, "$1"));
}

const MENTIONS_MOST = 20;
const mentions = {
  bot: (id, name) => ({ kind: "bot", id, name }),
  routine: (automationId, name) => ({ kind: "routine", automationId, name }),
  thread: (threadId, title) => ({ kind: "thread", threadId, title }),
};

/** The bots, routines and threads that `text` names, each once. */
function mentionsIn(text) {
  const found = new Map();
  for (const [source, , href] of text.matchAll(link)) {
    const [, kind, id] = href.match(/^unblock:\/\/(bot|routine|thread)\/([^#]+)$/) ?? [];
    if (kind && !found.has(href)) found.set(href, mentions[kind](id, plain(source)));
  }
  return [...found.values()].slice(0, MENTIONS_MOST);
}

/** Where the reference `source` leads. */
const hrefOf = (source) =>
  source.startsWith("$")
    ? "unblock://skill/" + source.slice(1)
    : source.slice(source.lastIndexOf("](") + 2, -1);

module.exports = {
  asks,
  follow,
  hrefOf,
  leave,
  mentionsIn,
  menu,
  offline,
  plain,
  receive,
  skillFile,
  skillsIn,
  skillsVersion,
};
