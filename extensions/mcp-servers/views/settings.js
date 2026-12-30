const rpc = require("./rpc");
const { draftOf, serverForm } = require("./mcp-server-form");
const {
  anchored,
  button,
  col,
  confirmDialog,
  control,
  emptyState,
  feedback,
  icon,
  iconButton,
  iconTextButton,
  label,
  menu,
  menuItem,
  openUrl,
  radius,
  row,
  settingsControlGap,
  settingsSwitch,
} = require("./view");

/** Servers asked for their tools at once. Each one may start a program. */
const ASKED_MOST = 4;
const ICON = 20;
const GAP = 10;

const BRANDS = [
  ["github", /(^|\.)(github|githubcopilot)\.com$/],
  ["linear", /(^|\.)linear\.app$/],
  ["sentry", /(^|\.)sentry\.(dev|io)$/],
  ["cloudflare", /(^|\.)cloudflare\.com$/],
];

/** The address of a server over HTTP, of which a secret one keeps only its origin. */
const urlOf = ({ url, origin }) => origin ?? (typeof url === "string" ? url : url?.origin);

function brandOf(server) {
  const host = /^https?:\/\/([^/:?#]+)/i.exec(urlOf(server) ?? "")?.[1] ?? "";
  return BRANDS.find(([, hosts]) => hosts.test(host))?.[0] ?? "mcp";
}

const whereOf = (server) =>
  urlOf(server)?.replace(/^https?:\/\/([^/?#]+).*$/i, "$1") ??
  [server.command, ...(server.args ?? [])].join(" ");

const counted = (count) => count + (count === 1 ? " tool" : " tools");

function status(server, state) {
  if (server.auth === "needed" && state.target?.remote) {
    return ["Sign in on " + state.target.name, "status-warning"];
  }
  if (server.needs?.length) return ["Missing " + server.needs.join(", "), "status-warning"];
  return server.error ? [server.error, "status-danger"] : null;
}

/** The servers of each agent, in the order they were found. */
function byAgent(found) {
  const agents = new Map();
  for (const server of found) {
    agents.set(server.agent, [...(agents.get(server.agent) ?? []), server]);
  }
  return [...agents];
}

function lineOf(key, server, notes, controls) {
  const where = whereOf(server);
  return row(
    {
      key,
      w: "full",
      minH: 60,
      py: 11,
      gap: GAP,
      align: "center",
      shrink: false,
    },
    [
      row({ h: "full", align: "start", shrink: false }, [
        icon(brandOf(server), "icon-strong", ICON),
      ]),
      col({ grow: 1, minW: 0, gap: 2 }, [
        label(server.name, "setting", { weight: 500, truncate: true }),
        where ? label(where, "hint", { lineHeight: 16, truncate: true }) : null,
        ...notes,
      ]),
      row({ gap: settingsControlGap, align: "center", shrink: false }, controls),
    ],
  );
}

const heading = (title, action) =>
  row({ w: "full", h: 44, gap: 8, align: "center", shrink: false }, [
    label(title, "settingGroup", { grow: 1, minW: 0, truncate: true }),
    action,
  ]);

/** Each space has its own servers, so all of them together have none to list. */
const isEverySpace = (state) => state.machineDefaults && !state.target?.remote;

module.exports = function createMcpServersSettingsViews(host) {
  let servers = null;
  let stream = null;
  let followed = null;
  let away = false;
  let error = null;
  let confirming = null;
  /** What each command sent does with its answer, by the request's id. */
  let asked = new Map();
  /** Servers a command is changing. */
  let busy = new Set();
  /** The tools of each server as it was when they were listed. */
  let tools = new Map();
  let listing = new Set();
  let unlisted = new Set();
  let expanded = new Set();
  /** The page each sign-in opens in the browser, once it is known. */
  let pages = new Map();
  let opened = new Set();
  /** The server someone is adding or changing. */
  let form = null;
  /** Whether the servers are another computer's. */
  let isElsewhere = false;
  /** The servers in other agents' own files, and ours when they were looked for. */
  let found = [];
  let foundBeside = null;

  function clear() {
    if (stream) host.unsubscribe(stream);
    servers = stream = followed = error = confirming = form = foundBeside = null;
    found = [];
    away = false;
    asked = new Map();
    busy = new Set();
    tools = new Map();
    listing = new Set();
    unlisted = new Set();
    expanded = new Set();
    pages = new Map();
  }

  function ask(command, input, then) {
    const id = host.invoke("mcp-servers." + command, input);
    if (id) asked.set(id, then);
    return !!id;
  }

  function change(name, command, input, then) {
    error = null;
    const isAsked = ask(command, { name, ...input }, (result, reason) => {
      busy.delete(name);
      if (then) then(result, reason);
      else error = reason;
    });
    if (isAsked) busy.add(name);
  }

  const shownTools = ({ name, version }) =>
    tools.get(name)?.version === version ? tools.get(name).tools : null;

  function listTools({ name, version }) {
    const isAsked = ask("tools", { server: name }, (result) => {
      listing.delete(name);
      const [listed] = result?.servers ?? [];
      if (listed && !listed.error) tools.set(name, { version, tools: listed.tools });
      else unlisted.add(name);
      countTools();
    });
    if (isAsked) listing.add(name);
  }

  const canList = (server) =>
    !unlisted.has(server.name) &&
    !listing.has(server.name) &&
    !server.error &&
    !server.needs?.length &&
    (server.auth === undefined || server.auth === "signed-in");

  /** Asks the servers that are on, a few at a time, for the tools nobody listed yet. */
  function countTools() {
    for (const server of servers ?? []) {
      if (listing.size >= ASKED_MOST) return;
      const isWanted =
        server.toolCount === undefined
          ? server.enabled
          : expanded.has(server.name) && !shownTools(server);
      if (isWanted && canList(server)) listTools(server);
    }
  }

  function toggleTools(server) {
    if (!expanded.delete(server.name)) expanded.add(server.name);
    countTools();
  }

  function signIn({ name }) {
    change(name, "signIn", {}, (result, reason) => {
      error = reason;
      if (result) pages.set(name, result.url);
    });
  }

  function open(server) {
    error = null;
    form = draftOf(server);
  }

  function save(input) {
    const draft = form;
    draft.error = null;
    draft.isSaving = ask("set", input, (_, reason) => {
      draft.isSaving = false;
      draft.error = reason;
      if (form === draft && !reason) form = null;
    });
  }

  /** Looks in the agents' files again once our servers are others than when it last did. */
  function find() {
    const beside = servers.map(({ name, version }) => name + version).join("\n");
    if (isElsewhere || foundBeside === beside) return;
    foundBeside = beside;
    ask("found", {}, (result) => {
      if (foundBeside === beside && result) found = result.servers;
    });
  }

  function importServer({ id }) {
    error = null;
    const isAsked = ask("import", { id }, (_, reason) => {
      busy.delete(id);
      error = reason;
      if (reason) foundBeside = null;
    });
    if (isAsked) busy.add(id);
  }

  function follow(item) {
    servers = item.servers;
    unlisted = new Set();
    for (const { name, auth } of servers) if (auth !== "signing-in") pages.delete(name);
    if (confirming && !servers.some(({ name }) => name === confirming.name)) confirming = null;
    countTools();
    find();
  }

  function signInControls(server, state, disabled) {
    const { name, auth } = server;
    if (state.target?.remote) return [];
    if (auth === "needed") {
      return [
        button({
          key: "mcp-server-sign-in-" + name,
          title: "Sign in",
          disabled,
          onPress: () => signIn(server),
        }),
      ];
    }
    if (auth !== "signing-in") return [];
    const url = pages.get(name);
    const autoOpen = !!url && !opened.has(url);
    if (autoOpen) opened.add(url);
    return [
      url
        ? openUrl({ key: "mcp-server-page-" + name, url, autoOpen }, [
            button({
              key: "mcp-server-open-browser-" + name,
              title: "Open browser",
              primary: true,
              onPress: () => {},
            }),
          ])
        : null,
      button({
        key: "mcp-server-cancel-sign-in-" + name,
        title: "Cancel",
        disabled,
        onPress: () => change(name, "cancelSignIn", {}),
      }),
    ];
  }

  function toolCount(server) {
    const { name, toolCount: count } = server;
    if (count === undefined) return null;
    const isOpen = expanded.has(name);
    const title = counted(count);
    return row(
      {
        key: "mcp-server-tools-" + name,
        role: "button",
        label: name + ": " + title,
        selected: isOpen,
        ...(count ? { onPress: () => toggleTools(server), focusable: true } : { disabled: true }),
        h: control.h,
        gap: 6,
        align: "center",
        shrink: false,
        hoverGroup: true,
      },
      [
        label(title, "hint", { hoverGroupColor: count ? "text-strong" : undefined }),
        count
          ? row({ w: 13, h: 13, center: true, shrink: false, rotate: isOpen ? 90 : 0 }, [
              icon("right", "icon-base", 13, "grid", "text-strong"),
            ])
          : null,
      ],
    );
  }

  function options(server, state, disabled) {
    const { name } = server;
    const key = "mcp-server-options-" + name;
    const isOpen = host.isOpenSelect(key);
    const choose = (then) => () => {
      host.closeSelect();
      then();
    };
    return [
      iconButton({
        key,
        title: name + " options",
        symbol: "more",
        size: control.h,
        pressed: isOpen,
        onPress: disabled ? undefined : () => (isOpen ? host.closeSelect() : host.openSelect(key)),
      }),
      isOpen
        ? anchored(
            {
              anchor: key,
              side: "bottom",
              align: "end",
              gap: 6,
              focusReturn: key,
              onDismiss: host.closeSelect,
            },
            [
              menu({ key: key + "-menu", width: 180, label: name }, [
                menuItem({
                  key: "mcp-server-edit",
                  title: "Edit",
                  symbol: "edit",
                  onPress: choose(() => open(server)),
                }),
                server.auth === "signed-in" && !state.target?.remote
                  ? menuItem({
                      key: "mcp-server-sign-out",
                      title: "Sign out",
                      symbol: "account",
                      onPress: choose(() => change(name, "signOut", {})),
                    })
                  : null,
                menuItem({
                  key: "mcp-server-remove",
                  title: "Remove",
                  symbol: "delete",
                  danger: true,
                  onPress: choose(() => {
                    confirming = { name, error: null };
                  }),
                }),
              ]),
            ],
          )
        : null,
    ];
  }

  function serverRow(server, state) {
    const { name } = server;
    const disabled = state.disabled || away || busy.has(name);
    const note = status(server, state);
    return lineOf(
      "mcp-server-" + name,
      server,
      [
        note
          ? label(note[0], "hint", {
              key: "mcp-server-status-" + name,
              color: note[1],
              wrap: true,
            })
          : null,
      ],
      [
        ...signInControls(server, state, disabled),
        toolCount(server),
        ...options(server, state, disabled),
        settingsSwitch({
          key: "mcp-server-switch-" + name,
          title: name,
          checked: server.enabled,
          disabled,
          onPress: () => change(name, "offer", { on: !server.enabled }),
        }),
      ],
    );
  }

  function foundRow(server, index, state) {
    const key = "mcp-found-" + index;
    const { problem, folder, imported } = server;
    return lineOf(
      key,
      server,
      [
        folder ? label("Only for " + folder, "hint", { truncate: true }) : null,
        problem ? label(problem, "hint", { color: "status-warning", wrap: true }) : null,
      ],
      [
        imported
          ? label("Imported", "hint", { key: key + "-imported", shrink: false })
          : problem
            ? null
            : button({
                key: key + "-import",
                title: "Import",
                disabled: state.disabled || busy.has(server.id),
                onPress: () => importServer(server),
              }),
      ],
    );
  }

  function toolRows(server) {
    const listed = expanded.has(server.name) && server.toolCount ? shownTools(server) : null;
    if (!listed) return null;
    return col(
      {
        key: "mcp-server-tool-list-" + server.name,
        w: "full",
        pl: ICON + GAP,
        pb: 11,
        shrink: false,
      },
      [
        col(
          { w: "full", px: 12, py: 6, fill: "surface-1", radius: radius.panel, shrink: false },
          listed.map((tool) =>
            col({ key: "mcp-tool-" + tool.name, w: "full", py: 6, gap: 2, shrink: false }, [
              label(tool.name, "control", { color: "text-strong", truncate: true }),
              tool.description
                ? label(tool.description.split("\n")[0], "hint", { truncate: true })
                : null,
            ]),
          ),
        ),
      ],
    );
  }

  function removeDialog(state) {
    const draft = confirming;
    return confirmDialog({
      key: "mcp-server-remove-dialog",
      title: "Remove " + draft.name + "?",
      message: draft.error ?? "Its secrets, sign-in and switches in projects and threads go too.",
      confirmTitle: "Remove",
      focusReturn: "mcp-server-options-" + draft.name,
      disabled: busy.has(draft.name),
      confirmDisabled: state.disabled || away,
      onCancel: () => {
        confirming = null;
      },
      onConfirm: () =>
        change(draft.name, "remove", {}, (result, reason) => {
          if (confirming !== draft) error = reason;
          else if (reason) draft.error = reason;
          else confirming = null;
        }),
    });
  }

  return {
    "mcp-servers.page": {
      onShow(state) {
        if (!state.connected || isEverySpace(state) || followed === state.scopeKey) return;
        clear();
        followed = state.scopeKey;
        isElsewhere = !!state.target?.remote;
        stream = host.subscribe(
          "mcp-servers.all",
          {},
          isElsewhere ? state.target.machine : undefined,
        );
      },
      pending: (state) => !isEverySpace(state) && !servers && !error && !!stream,
      onScopeChange: clear,
      onTargetChange: clear,
      onHide: clear,
      disconnect() {
        const wasBusy = busy.size > 0;
        const draft = form;
        stream = null;
        clear();
        if (draft) {
          form = draft;
          if (draft.isSaving)
            draft.error = "Connection lost. Check the server before saving again.";
          draft.isSaving = false;
        }
        if (wasBusy) error = "Connection lost. Check the server before trying again.";
      },
      receive(frame, unwrap) {
        if (stream && frame.id === stream) {
          if (frame.error) {
            stream = null;
            error = rpc.reason(frame.error, "Couldn’t read your MCP servers.");
          }
          if (frame.away !== undefined) away = frame.away !== null;
          for (const { item } of frame.chunk ? frame.result : []) follow(item);
          return true;
        }
        const then = asked.get(frame.id);
        if (!then) return false;
        asked.delete(frame.id);
        const result = unwrap(frame);
        then(result, result ? null : rpc.reason(frame.error, "The server didn’t change."));
        return true;
      },
      render(state) {
        if (isEverySpace(state)) {
          return emptyState({ symbol: "mcp", title: "Choose a space to see its MCP servers" });
        }
        return [
          error
            ? feedback("mcp-servers-error", error, {
                dismiss: () => {
                  error = null;
                },
              })
            : null,
          servers
            ? col({ key: "mcp-servers-configured", w: "full", shrink: false }, [
                heading(
                  "Configured",
                  iconTextButton({
                    key: "mcp-server-add",
                    title: "Add server",
                    symbol: "plus",
                    disabled: state.disabled || away,
                    onPress: () => open(),
                  }),
                ),
                ...servers.flatMap((server) => [serverRow(server, state), toolRows(server)]),
                servers.length ? null : emptyState({ symbol: "mcp", title: "No MCP servers" }),
              ])
            : null,
          ...byAgent(found).map(([agent, theirs]) =>
            col({ key: "mcp-found-in-" + agent, w: "full", shrink: false }, [
              heading("Discovered in " + agent),
              ...theirs.map((server) => foundRow(server, found.indexOf(server), state)),
            ]),
          ),
          confirming ? removeDialog(state) : null,
          form
            ? serverForm(form, {
                names: (servers ?? []).map(({ name }) => name),
                isGone:
                  !!form.of && !!servers && !servers.some(({ name }) => name === form.of.name),
                height: state.height,
                disabled: state.disabled || away || !servers,
                close: () => {
                  form = null;
                },
                save,
              })
            : null,
        ];
      },
    },
  };
};
