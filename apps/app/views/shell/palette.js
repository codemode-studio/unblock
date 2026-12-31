const { shortcuts } = require("@rune/ui");
const rpc = require("./rpc");
const { ageOf } = require("./sidebar");
const {
  box,
  button,
  col,
  dialog,
  confirmDialog,
  divider,
  feedback,
  icon,
  iconButton,
  keycap,
  keymap,
  label,
  menuItem,
  menuLayout,
  noProject,
  radius,
  reveal,
  row,
  searchField,
  tile,
  tooltip,
} = require("./view");

const RECENT_THREAD_LIMIT = 12;
const THREAD_LIMIT = 20;
const SECONDARY_LIMIT = 3;
const OPENERS = new Set(["commandPalette.toggle", "projectSearch.toggle"]);
const NUMBERED = /^(thread|modelPicker)\.jump\./;
const JUMPS = Array.from({ length: 9 }, (_, index) => "thread.jump." + (index + 1));
const WITHOUT_PROJECT = "chat.newWithoutProject";
const SUGGESTED = 6;
const ACTION_ORDER = [
  "chat.new",
  "add-project",
  "inbox",
  "modelPicker.toggle",
  "terminal.toggle",
  "settings",
  "diff.toggle",
  "rightPanel.toggle",
  "sidebar.toggle",
  "chat.find",
  "thread.copyReference",
  "pullRequest.copyNumber",
  "thread.previous",
  "thread.next",
  "preview.refresh",
  "preview.focusUrl",
  "extensions",
  "machines",
  "new-space",
  "spaces",
  "setup",
];
function place(item) {
  const at = ACTION_ORDER.indexOf(item.id);
  return at < 0 ? ACTION_ORDER.length : at;
}

const ACTION_ICONS = {
  "chat.new": "compose",
  [WITHOUT_PROJECT]: "compose",
  "modelPicker.toggle": "preset",
  "terminal.toggle": "terminal",
  "diff.toggle": "diff",
  "rightPanel.toggle": "panel",
  "sidebar.toggle": "sidebar",
  "chat.find": "find",
  "thread.copyReference": "link",
  "pullRequest.copyNumber": "hash",
  "thread.previous": "up",
  "thread.next": "down",
  "preview.refresh": "reload",
  "preview.focusUrl": "globe",
};
const MATCH_LABELS = {
  branch: "Branch",
  project: "Project",
  "pull-request": "PR",
  issue: "Issue",
  environment: "Environment",
  reference: "ID or link",
};

function fold(text) {
  return String(text ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

function rank(query, title, ...terms) {
  const name = fold(title);
  if (name.startsWith(query)) return 2;
  const words = query.split(/\s+/);
  const texts = [name, ...terms.filter(Boolean).map(fold)];
  if (!words.every((word) => texts.some((text) => text.includes(word)))) return 0;
  return words.every((word) => name.includes(word)) ? 1.5 : 1;
}

function ranked(entries, query, terms) {
  return entries
    .map((entry) => Object.assign(entry, { score: rank(query, entry.title, ...terms(entry)) }))
    .filter(({ score }) => score > 0)
    .toSorted((left, right) => right.score - left.score)
    .map((entry) => Object.assign(entry, { strong: entry.score >= 1.5 }));
}

function searchTerm(text) {
  const trimmed = text.trim();
  return text.startsWith(">") || trimmed.length < 2 ? null : trimmed;
}

function strong(group) {
  return group.id !== "messages" && group.items.some((item) => item.strong);
}

function trailing(item, running) {
  return [
    running ? icon("working", "text-interactive", 11) : null,
    item.status === "attention"
      ? tooltip({ text: "Needs attention" }, [icon("attention", "status-warning", 13)])
      : null,
    item.status === "working"
      ? tooltip({ text: "Working" }, [icon("working", "text-interactive", 11)])
      : null,
    item.status === "waiting"
      ? tooltip({ text: "Waiting on background work" }, [icon("waiting", "icon-weaker", 13)])
      : null,
    item.pin
      ? box({ shrink: false, ...(item.pin.on ? {} : { revealOnHover: true }) }, [
          iconButton({
            key: item.key + "-pin",
            title: item.pin.on ? "Unpin project" : "Pin project",
            symbol: "pin",
            size: 22,
            onPress: item.pin.toggle,
          }),
        ])
      : null,
    item.age ? label(item.age, "meta", { tabular: true }) : null,
    item.shortcut ? label(item.shortcut, "reference") : null,
    item.submenu ? icon("right", "text-weaker", 12) : null,
  ];
}

function hint(keys, action) {
  return row({ align: "center", gap: 6, shrink: false }, [
    ...keys.map((text) => keycap(text, 20)),
    label(action, "control", { color: "text-weak" }),
  ]);
}

const footerHeight = 41;

function footer(inSubmenu) {
  return row(
    {
      key: "palette-footer",
      w: "full",
      h: footerHeight - 1,
      px: 16,
      gap: 16,
      align: "center",
      shrink: false,
    },
    [
      hint(["↑", "↓"], "Navigate"),
      hint(["Enter"], "Select"),
      inSubmenu ? hint(["Backspace", "Esc"], "Back") : hint(["Esc"], "Close"),
    ],
  );
}

module.exports = function createPalette({
  ctx,
  invoke,
  request,
  close,
  selectThread,
  startThread,
  openProject,
  pageActions,
  contextActions,
  extensionIcon,
}) {
  const state = {
    query: "",
    revision: 0,
    available: new Set(),
    kernel: [],
    listKey: null,
    runKey: null,
    running: null,
    done: null,
    error: null,
    searchKey: null,
    searching: null,
    searched: null,
    searchError: null,
    submitWhenSearched: false,
    highlighted: null,
    submenu: null,
  };

  function contextInput() {
    const values = {};
    const thread = ctx.activeThread;
    if (thread?.threadId) {
      values.threadId = thread.threadId;
      const project = !thread.noProject
        ? (ctx.projects?.get(thread.projectId) ?? ctx.projectById.get(thread.projectId))
        : null;
      if (!thread.noProject && !thread.machine && thread.projectId)
        values.projectId = thread.projectId;
      const folder = thread.worktreePath ?? project?.workspaceRoot;
      if (folder) {
        values.folder = folder;
        values.cwd = folder;
      }
    }
    return values;
  }

  function openSubmenu(submenu) {
    state.submenu = submenu;
    state.query = "";
    state.highlighted = null;
    state.error = null;
    state.searchKey = null;
    state.submitWhenSearched = false;
    state.revision++;
  }

  function exitSubmenu() {
    state.submenu = null;
    state.query = "";
    state.highlighted = null;
    state.error = null;
    state.revision++;
  }

  function picksProject() {
    return ctx.projectsReady && ctx.projects.size > 1;
  }

  function newThread() {
    if (!picksProject()) return startThread();
    ctx.rereadProjects();
    const order = projectOrder();
    openSubmenu({
      title: "Projects",
      placeholder: "Search projects",
      empty: "No matching projects.",
      picksProject: true,
      get items() {
        return projectItems(order);
      },
    });
  }

  function projectOrder() {
    const pinned = [...ctx.projects.values()].filter(({ pinnedAt }) => pinnedAt);
    const first = [...pinned.map(({ id }) => id), ctx.currentProject, noProject.id];
    return [...first, ...ctx.projects.keys()];
  }

  function projectItems(order) {
    const projects = new Map([[noProject.id, noProject], ...ctx.projects]);
    return [...new Set([...order, ...projects.keys()])]
      .filter((id) => projects.has(id))
      .map((id) => {
        const project = projects.get(id);
        return {
          key: "palette-new-thread-" + (id ?? "none"),
          title: project.title,
          detail:
            [id === ctx.currentProject ? "Current" : null, project.workspaceRoot]
              .filter(Boolean)
              .join(" · ") || undefined,
          project,
          shortcut: project.noProject ? keymap.label(WITHOUT_PROJECT) : undefined,
          pin: project.noProject
            ? undefined
            : {
                on: !!project.pinnedAt,
                toggle() {
                  ctx.pinProject(project, !project.pinnedAt);
                  state.revision++;
                },
              },
          run: () => startThread(project),
        };
      });
  }

  function confirm({ id, title, detail, danger = false, action = title }, onConfirm) {
    openSubmenu({ confirmation: { id, title, detail, danger, action, onConfirm } });
  }

  /** Runs a command, on the machine of the open thread when it is about that thread or its folder. */
  function invokeKernel(id, input, done) {
    state.done = done;
    const about = input.threadId ?? input.folder ?? input.cwd;
    state.runKey = invoke(id, input, undefined, about && ctx.activeThread?.machine);
  }

  function search(text) {
    state.searchError = null;
    state.searchKey = null;
    const term = searchTerm(text);
    if (!term || !ctx.connected || state.searched?.query === term) return;
    state.searching = term;
    state.searchKey = invoke("threads.search", { query: term, limit: THREAD_LIMIT });
  }

  function setQuery(text) {
    state.query = text;
    state.highlighted = null;
    state.submitWhenSearched = false;
    if (!state.submenu) search(text);
  }

  function open(available) {
    state.available = new Set(available);
    state.error = null;
    state.searched = null;
    state.submenu = null;
    setQuery("");
    state.revision++;
    if (!ctx.connected || state.listKey) return;
    state.listKey = request("command.list", { schemas: "input", expose: "palette" });
  }

  function receive(frame) {
    if (frame.id === state.listKey) {
      state.listKey = null;
      if (!frame.error)
        state.kernel = frame.result
          .filter((entry) => entry.expose.includes("palette") && entry.access !== "read")
          .toSorted((left, right) => left.title.localeCompare(right.title));
      return true;
    }
    if (frame.id === state.runKey) {
      state.runKey = null;
      if (frame.error) state.error = rpc.reason(frame.error, "Couldn’t run the command.");
      else {
        close();
        state.done?.(frame.result);
      }
      return true;
    }
    if (frame.id === state.searchKey) {
      state.searchKey = null;
      if (frame.error) {
        state.submitWhenSearched = false;
        state.searchError = rpc.reason(frame.error, "Unable to search threads.");
        return true;
      }
      state.searched = { query: state.searching, matches: frame.result.matches };
      if (state.submitWhenSearched) {
        state.submitWhenSearched = false;
        run(items()[0]);
      }
      return true;
    }
    return false;
  }

  function closed() {
    state.searchKey = null;
    state.submitWhenSearched = false;
    state.submenu = null;
  }

  function disconnect() {
    state.listKey = null;
    state.searchKey = null;
    state.submitWhenSearched = false;
    if (state.runKey) state.error = "Connection lost. Check before running the command again.";
    state.runKey = null;
  }

  function actions(searching) {
    const pages = pageActions().map((page) =>
      Object.assign(page, {
        key: "palette-page-" + page.id,
        shortcut: page.shortcut ?? (keymap.label(page.id + ".toggle") || undefined),
      }),
    );
    const pageCommands = new Set(pages.map((page) => page.id + ".toggle"));
    const local = keymap
      .snapshot()
      .commands.filter(
        ({ id }) =>
          state.available.has(id) &&
          !OPENERS.has(id) &&
          !NUMBERED.test(id) &&
          !pageCommands.has(id),
      )
      .map(({ id, title }) => ({
        key: "palette-" + id,
        id,
        title,
        symbol: ACTION_ICONS[id],
        ...(id === "chat.new"
          ? { submenu: picksProject(), run: newThread }
          : { run: () => keymap.run(id) }),
      }));
    const contextual = (contextActions?.(invokeKernel, openSubmenu, confirm) ?? [])
      .filter((item) => searching || !item.searchOnly)
      .map((item) => Object.assign(item, { key: "palette-" + item.id }));
    const covered = new Set([...local, ...pages, ...contextual].map((item) => item.id));
    const bound = contextInput();
    const kernel = state.kernel
      .filter((entry) => {
        if (covered.has(entry.id)) return false;
        const required = entry.input?.required ?? [];
        return required.every((field) => bound[field] !== undefined);
      })
      .map((entry) => {
        const { id, title, description, extensionId, access } = entry;
        const required = entry.input?.required ?? [];
        const properties = entry.input?.properties ?? {};
        const input = Object.fromEntries(required.map((field) => [field, bound[field]]));
        if (
          Object.hasOwn(properties, "threadId") &&
          input.threadId === undefined &&
          bound.threadId !== undefined
        ) {
          input.threadId = bound.threadId;
        }
        const dangerous = access === "destructive" || access === "admin";
        return {
          key: "palette-" + id,
          id,
          title,
          description,
          extensionId,
          symbol: extensionIcon(extensionId) ?? "extensions",
          run() {
            const invokeIt = () => invokeKernel(id, input);
            if (dangerous)
              confirm(
                id === "threads.cleanup"
                  ? {
                      id,
                      title: "Clean up thread storage",
                      detail:
                        "This permanently removes deleted threads and unused attachments. It also prunes event history if enabled.",
                      danger: true,
                      action: "Clean up",
                    }
                  : {
                      id,
                      title,
                      detail: description,
                      danger: access === "destructive",
                      action: "Run command",
                    },
                invokeIt,
              );
            else invokeIt();
          },
        };
      });
    return [
      ...[...local, ...pages].toSorted((left, right) => place(left) - place(right)),
      ...contextual,
      ...kernel,
    ].map((item) => Object.assign(item, { shortcut: keymap.label(item.id) }));
  }

  function threadItem(threadId, { title, projectId, detail, at, prefix = "palette-thread-" }) {
    const thread = ctx.threads.get(threadId) ?? { threadId, title, projectId };
    const project = thread.noProject
      ? noProject
      : (ctx.projectById.get(thread.projectId) ?? { title: thread.projectId });
    const current = threadId === ctx.activeThread?.threadId;
    return {
      key: prefix + threadId,
      title: thread.title || title || "Untitled thread",
      detail:
        detail ??
        ([
          project.noProject ? null : project.title,
          thread.branch,
          current ? "Current thread" : null,
        ]
          .filter(Boolean)
          .join(" · ") ||
          undefined),
      project,
      status: thread.needsYou
        ? "attention"
        : thread.working
          ? "working"
          : thread.waitingSince
            ? "waiting"
            : null,
      age: ageOf(at ? { updatedAt: at } : thread, ctx.now),
      current,
      run: () => selectThread(threadId),
    };
  }

  function recentThreads() {
    return [...ctx.threads.values()]
      .filter((thread) => thread.threadId !== ctx.activeThread?.threadId)
      .toSorted((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))
      .slice(0, RECENT_THREAD_LIMIT)
      .map((thread) => threadItem(thread.threadId, {}));
  }

  function matchedThreads(matches) {
    const found = matches
      .filter((match) => match.matchedIn !== "message")
      .map((match) =>
        Object.assign(
          threadItem(match.threadId, {
            title: match.title,
            projectId: match.projectId,
            detail:
              match.matchedIn === "title"
                ? undefined
                : MATCH_LABELS[match.matchedIn] + ": " + match.excerpt,
          }),
          { strong: match.matchedIn === "title" },
        ),
      );
    return [...found.filter((item) => !item.current), ...found.filter((item) => item.current)];
  }

  function messageThreads(matches, listed) {
    return matches
      .filter((match) => match.matchedIn === "message" && !listed.has(match.threadId))
      .map((match) =>
        threadItem(match.threadId, {
          title: match.title,
          projectId: match.projectId,
          detail: match.excerpt,
          at: match.messageCreatedAt,
          prefix: "palette-message-",
        }),
      );
  }

  function groups() {
    if (state.submenu) {
      const query = fold(state.query.trim());
      const subItems = query
        ? ranked(state.submenu.items, query, (item) => [item.detail])
        : state.submenu.items;
      return [{ id: "submenu", label: state.submenu.title, items: subItems }];
    }
    const actionsOnly = state.query.startsWith(">");
    const query = fold((actionsOnly ? state.query.slice(1) : state.query).trim());
    if (!query) {
      const all = actions(false);
      if (actionsOnly) return [{ id: "actions", label: "Actions", items: all }];
      return [
        { id: "actions", label: "Actions", items: all.slice(0, SUGGESTED) },
        { id: "recent", label: "Recent threads", items: recentThreads() },
        { id: "more", label: "More actions", items: all.slice(SUGGESTED) },
      ];
    }
    const found = [
      {
        id: "actions",
        label: "Actions",
        items: ranked(actions(true), query, (item) => [
          item.id,
          item.detail,
          item.description,
          item.extensionId,
          item.terms,
        ]),
      },
    ];
    if (!actionsOnly) {
      const allProjects = new Map(ctx.projectById);
      if (ctx.projects) {
        for (const [id, project] of ctx.projects) allProjects.set(id, project);
      }
      const projects = [...allProjects.values()].map((project) => ({
        key: "palette-project-" + project.id,
        title: project.title,
        detail: project.workspaceRoot,
        workspaceRoot: project.workspaceRoot,
        project,
        run: () => openProject(project),
      }));
      const matches =
        state.searched?.query === searchTerm(state.query) ? state.searched.matches : [];
      const threads = matchedThreads(matches);
      const listed = new Set(
        matches.filter((m) => m.matchedIn !== "message").map((m) => m.threadId),
      );
      found.push(
        { id: "threads", label: "Threads", items: threads.slice(0, THREAD_LIMIT) },
        {
          id: "projects",
          label: "Projects",
          items: ranked(projects, query, (project) => [project.workspaceRoot]),
        },
        { id: "messages", label: "In messages", items: messageThreads(matches, listed) },
      );
      if (threads.length) {
        for (const group of found)
          if (group.id === "actions" || group.id === "projects")
            group.items = group.items.slice(0, SECONDARY_LIMIT);
      }
    }
    return found.toSorted((left, right) => Number(strong(right)) - Number(strong(left)));
  }

  function items() {
    return groups().flatMap((group) => group.items);
  }

  function run(item) {
    if (!item || state.runKey) return;
    const beforeSubmenu = state.submenu;
    item.run();
    state.running = state.runKey ? item.key : null;
    if (!state.runKey && !item.stayOpen && state.submenu === beforeSubmenu) close();
  }

  function waitingForSearch() {
    const term = searchTerm(state.query);
    return !!term && !!state.searchKey && state.searched?.query !== term;
  }

  function render(chrome) {
    const prompt = state.submenu?.confirmation;
    if (prompt) {
      return confirmDialog({
        key: "palette-confirmation",
        title: prompt.title + "?",
        message:
          state.error ??
          prompt.detail ??
          (prompt.danger ? "This action cannot be undone." : undefined),
        danger: prompt.danger,
        confirmSymbol: null,
        confirmTitle: prompt.action,
        cancelKey: "palette-cancel-" + prompt.id,
        confirmKey: "palette-confirm-" + prompt.id,
        disabled: !!state.runKey,
        confirmDisabled: !ctx.connected,
        onCancel: exitSubmenu,
        onConfirm: prompt.onConfirm,
      });
    }
    const shown = groups().filter((group) => group.items.length);
    const list = shown.flatMap((group) => group.items);
    const active = list.find((item) => item.key === state.highlighted) ?? list[0] ?? null;
    const waiting = waitingForSearch();
    const jumps = new Map();
    if (state.submenu?.picksProject) {
      const numbered = list.filter((item) => !item.project.noProject);
      for (const [index, item] of numbered.slice(0, JUMPS.length).entries()) {
        item.shortcut = keymap.label(JUMPS[index]);
        jumps.set(JUMPS[index], item);
      }
      jumps.set(WITHOUT_PROJECT, { run: () => startThread(noProject) });
    }

    function move(step) {
      if (!list.length) return;
      const at = active ? list.indexOf(active) : 0;
      state.highlighted = list[(at + step + list.length) % list.length].key;
    }

    function submit() {
      if (waiting && !state.highlighted) state.submitWhenSearched = true;
      else run(active);
    }

    const results = col(
      {
        key: "palette-results",
        w: "full",
        maxH: Math.min(460, chrome.height - 48) - 49 - footerHeight,
        pad: 8,
        gap: 2,
        scrollY: true,
      },
      list.length
        ? shown.flatMap((group, index) =>
            [
              row(
                {
                  key: "palette-group-" + group.id,
                  w: "full",
                  h: 24,
                  pt: index === 0 ? 2 : 6,
                  px: menuLayout.rowPad,
                  align: "center",
                  shrink: false,
                },
                [label(group.label, "section")],
              ),
            ].concat(
              group.items.map((item) =>
                menuItem({
                  key: item.key,
                  leading: item.project
                    ? tile(item.project, 18)
                    : item.symbol
                      ? row({ w: 18, h: 18, center: true, shrink: false }, [
                          icon(
                            item.symbol,
                            item.danger ? "status-danger" : "text-weak",
                            15,
                            "extensions",
                          ),
                        ])
                      : undefined,
                  title: item.title,
                  detail: item.detail,
                  danger: item.danger,
                  trailing: trailing(item, !!state.runKey && state.running === item.key),
                  active: item === active,
                  onPress: () => run(item),
                }),
              ),
            ),
          )
        : waiting
          ? []
          : [
              label(
                state.submenu?.empty ??
                  (state.query.startsWith(">")
                    ? "No matching actions."
                    : "No matching commands, projects, or threads."),
                "meta",
                { key: "palette-empty", px: 6, py: 8 },
              ),
            ],
    );

    const message = state.error ?? state.searchError;
    const keys = {
      key: "palette-keys",
      commands: [...OPENERS, ...jumps.keys()],
      onPress: ({ command }) => (jumps.has(command) ? run(jumps.get(command)) : close()),
      w: "full",
    };
    return dialog(
      {
        key: "page-palette",
        label: "Command palette",
        width: Math.min(600, chrome.width - 48),
        focusReturn: "search",
        onDismiss: close,
        header: null,
        flush: true,
      },
      [
        shortcuts(keys, [
          col({ w: "full", radius: radius.panel, clip: true }, [
            row(
              {
                key: "palette-header",
                w: "full",
                h: 48,
                px: 16,
                gap: 8,
                align: "center",
                shrink: false,
              },
              [
                state.submenu
                  ? button({
                      key: "palette-back",
                      title: "Back",
                      symbol: "left",
                      compact: true,
                      onPress: exitSubmenu,
                    })
                  : null,
                searchField(
                  {
                    id: "palette-query",
                    focusRequest: state.revision,
                    placeholder:
                      state.submenu?.placeholder ?? "Search commands, projects, and threads",
                    autoFocus: true,
                    value: state.query,
                    valueVersion: state.revision,
                    keepText: true,
                    onChange: ({ text }) => setQuery(text),
                    onHistory: ({ step }) => move(step),
                    onSubmit: submit,
                    onSubmitBlank: submit,
                    onEscape: state.submenu ? exitSubmenu : close,
                    onBackspace: state.submenu
                      ? ({ text }) => {
                          if (!text) exitSubmenu();
                        }
                      : undefined,
                  },
                  state.query
                    ? () => {
                        setQuery("");
                        state.revision++;
                      }
                    : null,
                  true,
                ),
              ],
            ),
            divider({ key: "palette-header-rule" }),
            message
              ? box({ w: "full", px: 16, pt: 8, shrink: false }, [
                  feedback("palette-error", message, {
                    action: state.error
                      ? undefined
                      : button({
                          key: "palette-retry",
                          title: "Retry",
                          compact: true,
                          disabled: !ctx.connected || !!state.searchKey,
                          onPress: () => search(state.query),
                        }),
                    dismiss: () => {
                      state.error = null;
                      state.searchError = null;
                    },
                  }),
                ])
              : null,
            active ? reveal({ target: active.key }, [results]) : results,
            divider(),
            footer(Boolean(state.submenu)),
          ]),
        ]),
      ],
    );
  }

  return { open, picksProject, newThread, closed, receive, disconnect, render };
};
