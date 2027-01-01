const act = require("@unblock/browser");
const ui = require("./view");
const { label, col, row, box, icon, iconButton, radius, tooltip } = ui;
const release = require("@unblock/releasePicked");
const comments = require("./browser-comments");
const addressOf = require("./browser-address");
const pageSize = require("./browser-size");
const tabs = new Map();

const hostOf = (url) => (url ?? "").replace(/^[a-z]+:\/\//i, "").split("/")[0];

function addressBar(state, url, go) {
  const edit = () => {
    state.editing = true;
  };
  const cancel = () => {
    state.editing = false;
  };
  const size = {
    grow: 1,
    minW: 0,
    h: ui.toolbarLayout.size,
    px: 10,
    align: "center",
    gap: 8,
    fill: "bg-base",
    shadow: "input",
    radius: radius.lg,
    clip: true,
  };
  if (state.editing)
    return ui.input({
      key: "browser-edit",
      id: "browser-url",
      name: "Address",
      mono: true,
      placeholder: "Search or enter address",
      autoFocus: true,
      selectAll: true,
      transient: true,
      initial: url ?? "",
      w: undefined,
      grow: 1,
      minW: 0,
      compact: true,
      trailing: iconButton({
        key: "browser-cancel",
        title: "Cancel",
        symbol: "close",
        size: 20,
        onPress: cancel,
      }),
      onSubmit: ({ text }) => {
        state.editing = false;
        go(text);
      },
      onSubmitBlank: cancel,
      onEscape: cancel,
    });
  return tooltip({ text: url || "Edit address", side: "bottom" }, [
    row(
      {
        ...size,
        key: "browser-address",
        focusable: true,
        role: "button",
        label: "Edit address",
        onPress: edit,
      },
      [
        icon(url?.startsWith("https://") ? "lock" : "globe", "icon-weak", 14),
        label(
          url ? url.replace(/^https?:\/\//, "").replace(/\/$/, "") : "Search or enter address",
          "reference",
          {
            grow: 1,
            minW: 0,
            truncate: true,
            color: url ? "text-weak" : "text-weaker",
          },
        ),
      ],
    ),
  ]);
}

function agentBadge() {
  return tooltip({ text: "Opened by the agent", side: "bottom" }, [
    row(
      {
        key: "browser-agent",
        label: "Opened by the agent",
        w: ui.toolbarLayout.size,
        h: ui.toolbarLayout.size,
        shrink: false,
        center: true,
      },
      [icon("agent", "text-interactive", 16)],
    ),
  ]);
}

const TOOLBAR = 44;
const TYPING_MS = 120;

function findState(state) {
  const { found } = state.told;
  const { find } = state;
  find.result = {
    query: find.query.trim(),
    total: found?.total ?? 0,
    index: Math.max(0, (found?.index ?? 1) - 1),
  };
  return find;
}

function startFind(state) {
  if (state.find) {
    state.find.revision++;
    return;
  }
  const find = {
    query: "",
    revision: 0,
    placeholder: "Find in page",
    search(text, index) {
      const query = text.trim();
      const { total, index: at } = find.result ?? {};
      const next = index !== undefined && query === find.query.trim();
      find.query = text;
      const back = next && index !== (at + 1) % total;
      clearTimeout(find.typing);
      // Chromium drops a search that another one follows at once.
      find.typing = setTimeout(
        () => act(state.id, "find", { query, next, back }),
        next ? 0 : TYPING_MS,
      );
    },
  };
  state.find = find;
}

function endFind(state) {
  clearTimeout(state.find?.typing);
  state.find = null;
  act(state.id, "find", { query: "" });
  act(state.id, "focus");
}

function contextMenu(state, input) {
  const { menu, at } = state;
  const done = (run) => () => {
    state.menu = null;
    run();
  };
  const command = (kind) => done(() => act(state.id, "menu", { id: menu.id, run: { kind } }));
  const dismiss = done(() => act(state.id, "menu", { id: menu.id }));
  const beside = (url) =>
    done(() => {
      act(state.id, "menu", { id: menu.id });
      input.open({ kind: "browser", url });
    });
  const item = (kind, title, symbol) =>
    ui.menuItem({ key: "browser-menu-" + kind, title, symbol, onPress: command(kind) });
  const { told } = state;
  return [
    box({
      key: "browser-menu-at",
      pin: { left: menu.x * at.scale, top: menu.y * at.scale },
      w: 1,
      h: 1,
    }),
    ui.anchored(
      { anchor: "browser-menu-at", side: "bottom", align: "start", gap: 4, onDismiss: dismiss },
      [
        ui.menu({ key: "browser-menu", width: 232, label: "Page" }, [
          ...(menu.link
            ? [
                ui.menuItem({
                  key: "browser-menu-open-link",
                  title: "Open link in new tab",
                  symbol: "plus",
                  onPress: beside(menu.link),
                }),
                ui.copyText({ text: menu.link }, [
                  ui.menuItem({
                    key: "browser-menu-copy-link",
                    title: "Copy link",
                    symbol: "copy",
                    onPress: dismiss,
                  }),
                ]),
                ui.menuDivider(),
              ]
            : []),
          menu.cut ? item("cut_to_host", "Cut") : null,
          menu.copy ? item("copy_to_host", "Copy") : null,
          menu.paste ? item("paste", "Paste") : null,
          menu.selection || menu.editable ? item("select_all", "Select all") : null,
          ...(menu.link || menu.selection || menu.editable
            ? []
            : [
                told.canGoBack ? item("back", "Back", "left") : null,
                told.canGoForward ? item("forward", "Forward", "forward") : null,
                item("reload", "Reload", "reload"),
              ]),
        ]),
      ],
    ),
  ];
}

const site = (origin) => hostOf(origin) || "This page";

/** What the page asks with `alert`, `confirm`, `prompt` or before it is left. */
function pageDialog(state) {
  const { dialog } = state.told;
  const answer = (accept) => () => {
    const text = state.said ?? dialog.text;
    state.said = undefined;
    delete state.told.dialog;
    act(state.id, "dialog", { id: dialog.id, accept, text });
    act(state.id, "focus");
  };
  const leaving = dialog.kind === "leave";
  return ui.confirmDialog(
    {
      key: "browser-dialog",
      title: leaving ? "Leave this page?" : site(dialog.origin),
      message: leaving ? "What you entered may not be saved." : dialog.message,
      confirmTitle: leaving ? "Leave" : "OK",
      cancelTitle: dialog.kind === "alert" ? "Close" : leaving ? "Stay" : "Cancel",
      danger: false,
      onCancel: answer(false),
      onConfirm: dialog.kind === "alert" ? undefined : answer(true),
    },
    dialog.kind === "prompt"
      ? [
          ui.input({
            id: "browser-dialog-" + dialog.id,
            name: "Answer",
            initial: dialog.text,
            transient: true,
            autoFocus: true,
            onChange: ({ text }) => {
              state.said = text;
            },
            onSubmit: answer(true),
          }),
        ]
      : null,
  );
}

function signIn(state) {
  const { auth } = state.told;
  const said = (state.signIn ??= { name: "", password: "" });
  const answer = (value) => {
    state.signIn = null;
    delete state.told.auth;
    act(state.id, "auth", { id: auth.id, ...value });
    act(state.id, "focus");
  };
  const field = (key, name, secure) =>
    ui.input({
      id: "browser-auth-" + key + "-" + auth.id,
      name,
      placeholder: name,
      secure,
      transient: true,
      autoFocus: !secure,
      onChange: ({ text }) => {
        said[key] = text;
      },
      onSubmit: () => answer(said),
    });
  return ui.confirmDialog(
    {
      key: "browser-auth",
      title: "Sign in to " + auth.host,
      message: auth.again ? "That name or password didn’t work." : undefined,
      confirmTitle: "Sign in",
      danger: false,
      onCancel: () => answer({}),
      onConfirm: () => answer(said),
    },
    [col({ w: "full", gap: 8 }, [field("name", "Name"), field("password", "Password", true)])],
  );
}

const PERMISSIONS = {
  camera: "your camera",
  microphone: "your microphone",
  location: "your location",
  notifications: "notifications",
  "clipboard-read": "your clipboard",
};

const bar = (key, message, children) =>
  row(
    {
      key,
      w: "full",
      h: TOOLBAR,
      px: 12,
      gap: 8,
      align: "center",
      shrink: false,
      enter: "none",
      exit: "none",
    },
    [label(message, "control", { grow: 1, minW: 0, truncate: true }), ...children],
  );

const small = (key, title, onPress, primary) =>
  ui.button({ key, title, compact: true, primary, onPress });

/** What stands above the page: a failed request, or something the page wants. */
function notice(state, live) {
  const { permission, popup } = state.told;
  if (live.error)
    return box({ w: "full", px: 12, py: 8, shrink: false }, [
      ui.feedback("browser-error", live.error, { dismiss: live.clearError }),
    ]);
  if (permission) {
    const wants = permission.kinds.map((kind) => PERMISSIONS[kind] ?? kind).join(" and ");
    const answer = (allow) => () => {
      delete state.told.permission;
      act(state.id, "permission", { id: permission.id, allow });
    };
    return bar("browser-permission", `Let ${site(permission.origin)} use ${wants}?`, [
      small("browser-permission-block", "Block", answer(false)),
      small("browser-permission-allow", "Allow", answer(true), true),
    ]);
  }
  if (popup) {
    const answer = (open) => () => {
      delete state.told.popup;
      act(state.id, "popup", open);
    };
    return bar("browser-popup", "Blocked a pop-up", [
      small("browser-popup-open", "Open", answer(true)),
      small("browser-popup-dismiss", "Dismiss", answer(false)),
    ]);
  }
  return captureNotice(state) ?? live.signIn.render(TOOLBAR);
}

const two = (number) => String(number).padStart(2, "0");

/** What a capture of a page made now is called. */
function captureName(type) {
  const now = new Date();
  const day = [now.getFullYear(), two(now.getMonth() + 1), two(now.getDate())].join("-");
  const time = [now.getHours(), now.getMinutes(), now.getSeconds()].map(two).join(".");
  return `${type === "screenshot" ? "Screenshot" : "Recording"} ${day} at ${time}`;
}

/** Takes a screenshot of the page or starts to record it, for the message or Downloads. */
function capture(state, { attach, preferences }, type, more) {
  state.captured = null;
  act(state.id, type, {
    type,
    name: captureName(type),
    to: attach && preferences["browser.captureTo"] !== "downloads" ? "message" : "downloads",
    ...more,
  });
}

function captured(state, { attach, covers }, event) {
  if (event.file && attach) attach(event.file, event.name);
  else if (event.file) release(event.file.pick);
  state.captured = event.file && attach && !covers ? null : event;
}

const clock = (seconds) => Math.floor(seconds / 60) + ":" + two(seconds % 60);

/** Opens the ways to capture the page, or ends the recording that is being made of it. */
function captureButton(state, input) {
  const { preferences } = input;
  const { recording } = state.told;
  if (recording !== undefined && recording !== null)
    return tooltip({ text: "Stop recording", side: "bottom" }, [
      row(
        {
          key: "browser-stop-recording",
          role: "button",
          label: "Stop recording",
          focusable: true,
          h: ui.toolbarLayout.size,
          px: 8,
          gap: 6,
          align: "center",
          shrink: false,
          radius: radius.md,
          hover: "surface-hover",
          onPress: () => act(state.id, "stopRecording"),
        },
        [
          icon("stop", "status-danger", 16),
          label(clock(recording), "reference", { color: "status-danger" }),
        ],
      ),
    ]);
  const close = () => {
    state.capturing = false;
  };
  const item = (key, title, symbol, run) =>
    ui.menuItem({
      key: "browser-capture-" + key,
      title,
      symbol,
      onPress() {
        close();
        run();
      },
    });
  return row({ shrink: false }, [
    iconButton({
      key: "browser-capture",
      title: "Capture the page",
      symbol: "camera",
      pressed: state.capturing,
      onPress() {
        state.capturing = !state.capturing;
      },
    }),
    state.capturing
      ? ui.anchored(
          {
            anchor: "browser-capture",
            side: "bottom",
            align: "end",
            gap: 4,
            focusReturn: "browser-capture",
            onDismiss: close,
          },
          [
            ui.menu({ key: "browser-capture-menu", width: 232, label: "Capture the page" }, [
              item("screenshot", "Take screenshot", "image", () =>
                capture(state, input, "screenshot"),
              ),
              item("full", "Take full-page screenshot", "file", () =>
                capture(state, input, "screenshot", { whole: true }),
              ),
              item("record", "Start recording", "video", () =>
                capture(state, input, "record", {
                  rate: preferences["browser.recordingRate"] ?? 30,
                  pointer: preferences["browser.recordPresses"] !== false,
                  keys: preferences["browser.recordKeys"] !== false,
                }),
              ),
            ]),
          ],
        )
      : null,
  ]);
}

/** Says where a capture went when that can't be seen, or why there is none. */
function captureNotice(state) {
  const event = state.captured;
  if (!event) return null;
  const dismiss = () => {
    state.captured = null;
  };
  const what = event.type === "screenshot" ? "Screenshot" : "Recording";
  if (event.error)
    return box({ w: "full", px: 12, py: 8, shrink: false }, [
      ui.feedback("browser-capture-error", event.error, { title: what + " failed", dismiss }),
    ]);
  return bar(
    "browser-captured",
    what + (event.folder ? " saved to Downloads" : " added to the message"),
    [
      event.folder
        ? ui.openFolder({ folder: event.folder }, [
            small("browser-captured-folder", "Open folder", () => {}),
          ])
        : null,
      small("browser-captured-dismiss", "Dismiss", dismiss),
    ],
  );
}

const megabytes = (bytes) => Math.round(bytes / 1_000_000);

const empty = (key, title, detail, action) =>
  ui.emptyState({ key, symbol: "globe", title, detail, action });

/** What takes the page's place while there is none to see. */
function stand(state, url) {
  const { told } = state;
  const retry = ui.button({
    key: "browser-retry",
    title: "Try again",
    onPress: () => act(state.id, "retry"),
  });
  if (told.refused) return empty("browser-refused", "Can’t show this page", told.refused, retry);
  if (told.engine === "failed")
    return empty("browser-failed", "The browser didn’t start", told.engineError, retry);
  if (told.elsewhere)
    return empty(
      "browser-elsewhere",
      "Open in another window",
      undefined,
      ui.button({
        key: "browser-take",
        title: "Move here",
        onPress: () => act(state.id, "take"),
      }),
    );
  if (told.engine === "downloading")
    return empty(
      "browser-downloading",
      "Downloading the browser",
      told.total ? `${megabytes(told.done)} of ${megabytes(told.total)} MB` : undefined,
    );
  if (told.engine === "installing") return empty("browser-installing", "Installing the browser");
  if (told.failure && !told.loading) {
    const crashed = told.failure === "page_crashed";
    return empty(
      "browser-unreachable",
      crashed ? "This page crashed" : "Can’t reach " + hostOf(told.url || url),
      crashed ? undefined : told.failure,
      ui.button({
        key: "browser-reload-failed",
        title: "Try again",
        onPress: () => act(state.id, "reload"),
      }),
    );
  }
  return null;
}

const PAGE_KEYS = {
  "preview.focusUrl": (state) => {
    state.editing = true;
  },
  "preview.refresh": ({ id }) => act(id, "reload"),
  "preview.find": startFind,
  "preview.zoomIn": ({ id }) => act(id, "zoom", 1),
  "preview.zoomOut": ({ id }) => act(id, "zoom", -1),
  "preview.resetZoom": ({ id }) => act(id, "zoom", 0),
};

function renderLive(input) {
  const { threadId, live, preferences = {} } = input;
  const zoom = preferences["browser.zoom"] ?? 100;
  const go = (text) => live.go(addressOf(text, preferences["browser.searchEngine"]));
  const current = live.tab;
  const key = threadId + "-" + (current?.tabId ?? input.tab.id);
  if (!tabs.has(key))
    tabs.set(key, {
      id: key,
      editing: false,
      told: {},
      comments: comments(key),
      size: pageSize(key),
    });
  const state = tabs.get(key);
  const { told } = state;
  const url = told.url && told.shown ? told.url : (current?.url ?? null);
  const can = (name) => !!(told.shown ? told[name] : current?.[name]);
  const step = (name, title, symbol, allowed) =>
    iconButton({
      key: "browser-" + name,
      title,
      symbol,
      color: allowed ? "icon-base" : "icon-weaker",
      onPress: allowed ? () => act(state.id, name) : undefined,
    });
  const above = notice(state, live);
  const width = Math.max(1, Math.round(input.width || 520));
  const sized = !!state.size.current(live);
  const bars = TOOLBAR + (sized ? pageSize.BAR : 0) + (above ? TOOLBAR : 0);
  const height = Math.max(1, Math.round((input.height || 480) - bars));
  const at = state.size.place(live, width, height);
  state.at = at;
  if (!sized) state.laid = { width, height };
  const instead = current?.url ? stand(state, url) : null;
  const { composer = null } = input;
  const page = { url, title: told.title || current?.title };

  return col({ key: "browser-view", w: "full", grow: 1, minH: 0 }, [
    ui.toolbar([
      ui.toolbarActions([
        step("back", "Back", "left", can("canGoBack")),
        step("forward", "Forward", "forward", can("canGoForward")),
        ui.shortcuts(
          {
            commands: Object.keys(PAGE_KEYS),
            context: { previewFocus: "browser-view" },
            onPress: ({ command }) => {
              if (url || command === "preview.focusUrl") PAGE_KEYS[command](state);
            },
          },
          [
            told.loading
              ? step("stop", "Stop", "close", true)
              : step("reload", "Reload", "reload", !!url),
          ],
        ),
      ]),
      addressBar(state, url, go),
      told.zoom && told.zoom !== zoom
        ? tooltip({ text: "Reset zoom", side: "bottom" }, [
            small("browser-zoom", told.zoom + "%", () => act(state.id, "zoom", 0)),
          ])
        : null,
      current?.openedBy === "agent" ? agentBadge() : null,
      current?.url ? state.size.button(live) : null,
      state.comments.button(composer, told.shown && !instead),
      told.shown && !instead ? captureButton(state, { ...input, preferences }) : null,
      iconButton({
        key: "browser-terminal",
        title: "New terminal",
        symbol: "terminal",
        onPress: () => input.open("terminal"),
      }),
    ]),
    sized ? state.size.bar(live, at.scale) : null,
    above,
    told.dialog ? pageDialog(state) : null,
    told.auth ? signIn(state) : null,
    col(
      {
        key: "browser-body",
        w: "full",
        h: height,
        shrink: false,
        clip: true,
        ...(sized ? { fill: "bg-weak" } : {}),
      },
      [
        current?.url
          ? col(
              {
                key: "browser-frame",
                pin: { left: at.left, top: at.top },
                w: at.width,
                h: at.height,
                ...(sized ? { radius: radius.md, shadow: "raised" } : {}),
              },
              [
                col({ w: "full", h: "full", ...(sized ? { radius: radius.md } : {}), clip: true }, [
                  ui.browserSurface({
                    id: state.id,
                    machine: live.machine,
                    threadId,
                    tabId: current.tabId,
                    url: current.url,
                    revision: current.revision,
                    holder: current.window ?? undefined,
                    openedBy: current.openedBy,
                    label: current.title || "Browser",
                    width: at.width,
                    height: at.height,
                    size: current.size ? at.size : undefined,
                    scale: at.scale,
                    defaultZoom: zoom,
                    appearance: preferences["browser.appearance"],
                    onCapture: ({ event }) => captured(state, input, event),
                    onState: (next) => {
                      state.told = next;
                    },
                    onMenu: (menu) => {
                      state.menu = menu;
                    },
                    ...state.comments.surface(composer, page),
                  }),
                ]),
                ...(state.menu ? contextMenu(state, input) : []),
                ...state.comments.editor(composer, (told.zoom ?? 100) * at.scale),
              ],
            )
          : ui.emptyState({
              symbol: "globe",
              title: "Open a page",
              action: ui.button({
                key: "browser-open",
                title: "Search or enter address",
                onPress: () => {
                  state.editing = true;
                },
              }),
            }),
        instead
          ? col(
              {
                key: "browser-instead",
                pin: { left: 0, right: 0, top: 0, bottom: 0 },
                fill: "bg-base",
                enter: "none",
                exit: "none",
              },
              [instead],
            )
          : null,
        state.find
          ? col({ key: "browser-find-bar", pin: { right: 12, top: 8 } }, [
              ui.findBar(state.id, findState(state), null, () => endFind(state)),
            ])
          : null,
        ...(instead ? [] : state.size.grips(live, at)),
      ],
    ),
  ]);
}

module.exports = (input) => {
  if (input.live) return renderLive(input);
  const { tab, threadId, width, height } = input;
  const key = threadId + "-" + tab.id;
  if (!tabs.has(key)) tabs.set(key, { history: [tab.url], index: 0, revision: 0, page: {} });
  const state = tabs.get(key);
  const url = state.history[state.index];
  function load(index) {
    state.index = index;
    state.page = {};
    state.revision++;
    state.editing = false;
    const current = state.history[index];
    input.title(current?.split("/")[2] || "Browser");
  }
  function go(text) {
    const typed = addressOf(text, input.preferences?.["browser.searchEngine"]);
    const target = /^[a-z]+:\/\//i.test(typed) ? typed : "http://" + typed;
    if (target === url) return load(state.index);
    state.history.splice(state.index + 1, Infinity, target);
    load(state.index + 1);
  }
  const reload = () => load(state.index);
  const page = url && input.page({ url, state: state.page, go, width, height: height - 44 });
  return col({ key: "browser-view", w: "full", grow: 1, minH: 0 }, [
    ui.toolbar([
      ui.toolbarActions([
        iconButton({
          key: "browser-back",
          title: "Back",
          symbol: "left",
          color: state.index ? "icon-base" : "icon-weaker",
          onPress: state.index ? () => load(state.index - 1) : undefined,
        }),
        iconButton({
          key: "browser-forward",
          title: "Forward",
          symbol: "forward",
          color: state.index + 1 < state.history.length ? "icon-base" : "icon-weaker",
          onPress: state.index + 1 < state.history.length ? () => load(state.index + 1) : undefined,
        }),
        ui.shortcuts(
          {
            commands: ["preview.focusUrl", "preview.refresh"],
            context: { previewFocus: "browser-view" },
            onPress: ({ command }) => {
              if (command === "preview.focusUrl") state.editing = true;
              else if (url) reload();
            },
          },
          [
            iconButton({
              key: "browser-reload",
              title: "Reload",
              symbol: "reload",
              onPress: url ? reload : undefined,
            }),
          ],
        ),
      ]),
      addressBar(state, url, go),
      iconButton({
        key: "browser-terminal",
        title: "New terminal",
        symbol: "terminal",
        onPress: () => input.open("terminal"),
      }),
    ]),
    box(
      {
        key: "browser-page-" + state.revision + "-" + key,
        w: "full",
        minH: 0,
        grow: 1,
        clip: true,
      },
      [
        page ||
          ui.emptyState({
            symbol: "globe",
            title: url ? "Preview unavailable" : "Open a page",
            detail: url,
            action: ui.button({
              key: "browser-open",
              title: url ? "Change address" : "Search or enter address",
              onPress: () => {
                state.editing = true;
              },
            }),
          }),
      ],
    ),
  ]);
};

/** Each tab as the kernel said it last, which a page shown in another place starts from. */
module.exports.known = new Map();

/** The size the page of a tab had when the panel showed it last. */
module.exports.laid = (threadId, tabId) => tabs.get(threadId + "-" + tabId)?.laid ?? null;
