const {
  agentIcon,
  anchored,
  box,
  button,
  col,
  confirmDialog,
  control,
  copyText,
  dialogActions,
  feedback,
  icon,
  iconButton,
  iconTextButton,
  label,
  menu,
  menuDivider,
  menuItem,
  radius,
  row,
  segments,
  settingsSwitch,
  textField,
  windowDrag,
} = require("./view");
const { ago } = require("./time");

const glyphs = {
  "agent-acp": "acp",
  "agent-antigravity": "antigravity",
  "agent-claude": "claude",
  "agent-codex": "codex",
  "agent-grok": "grokBuild",
  automations: "automations",
  bots: "agent",
  browser: "globe",
  git: "branch",
  github: "github",
  import: "move",
  inbox: "inbox",
  machines: "machines",
  projects: "folder",
  settings: "settings",
  "source-control": "pull-request",
  spaces: "group",
  terminal: "terminal",
  themes: "theme",
  threads: "comment",
  workflows: "queue",
};
const card = { radius: radius.panel, fill: "surface-1", shadow: "raised", shrink: false };
const errors = {
  list: "Couldn’t list extensions.",
  create: "Couldn’t create the extension. Check that its ID is available.",
  check: "Couldn’t check the extension.",
  commit: "Couldn’t record the change. Check the extension and its edits.",
  setEnabled: "Couldn’t update the extension.",
  remove: "Couldn’t remove the extension.",
  diff: "Couldn’t read the changes.",
  keep: "Couldn’t keep the change.",
  undo: "Couldn’t undo the change. Record any outstanding edits first.",
};

const DIFF_LINES = 300;

function tile(child) {
  return row(
    { w: 26, h: 26, shrink: false, center: true, radius: 7, fill: "bg-weak", shadow: "track" },
    [child],
  );
}

function fact(name, values) {
  return col({ w: "full", shrink: false }, [
    box({ w: "full", h: 1, shrink: false, fill: "border-weak" }),
    row({ w: "full", py: 7, gap: 12 }, [
      row({ w: 64, shrink: false }, [label(name, "meta")]),
      col({ grow: 1, minW: 0, gap: 4 }, values),
    ]),
  ]);
}

function diffLines(diff) {
  const lines = diff.trimEnd().split("\n");
  const shown = lines.slice(0, DIFF_LINES).map((line) =>
    label(line || " ", "reference", {
      lineHeight: 18,
      wrap: true,
      exit: "none",
      color:
        line.startsWith("+") && !line.startsWith("+++")
          ? "status-success"
          : line.startsWith("-") && !line.startsWith("---")
            ? "status-danger"
            : "text-weaker",
    }),
  );
  return lines.length > DIFF_LINES
    ? [...shown, label("… " + (lines.length - DIFF_LINES) + " more lines", "reference")]
    : shown;
}

module.exports = function createPage({ invoke, subscribe, ctx }) {
  let installed = [];
  const changes = new Map();
  let stream = null;
  let list = null;
  let pending = null;
  let error = null;
  let tab = "extensions-installed";
  let detail = null;
  let options = null;
  let removing = null;
  let review = null;
  let draft = null;

  function dismiss() {
    detail = null;
    options = null;
    removing = null;
    review = null;
    draft = null;
  }

  function refresh() {
    if (!ctx.connected) return;
    error = null;
    if (!list) list = invoke("extensions.list", {});
    if (!stream) stream = subscribe("extensions.changes", {});
  }

  function start() {
    dismiss();
    tab = "extensions-installed";
    refresh();
  }

  function disconnect() {
    dismiss();
    installed = [];
    changes.clear();
    list = stream = pending = null;
    error = null;
  }

  function run(action, input, done) {
    if (pending || !ctx.connected) return;
    error = null;
    pending = { id: invoke("extensions." + action, input), action, done };
  }

  function receive(frame) {
    if (frame.id === stream) {
      if (!frame.chunk) {
        stream = null;
        error = { message: "Couldn’t follow extension changes.", retry: true };
        return true;
      }
      for (const { item } of frame.result) {
        if (item._tag === "Snapshot") {
          changes.clear();
          for (const change of item.documents) changes.set(change.id, change);
        } else if (item._tag === "Put") changes.set(item.document.id, item.document);
        else if (item._tag === "Deleted") changes.delete(item.key);
      }
      return true;
    }
    if (frame.id === list) {
      list = null;
      if (frame.error) error = { message: errors.list, retry: true };
      else installed = frame.result;
      return true;
    }
    if (frame.id !== pending?.id) return false;
    const { action, done } = pending;
    pending = null;
    if (frame.error) error = { message: errors[action] };
    else done(frame.result);
    return true;
  }

  function record(id) {
    run("commit", { id }, (change) => {
      changes.set(change.id, change);
      dismiss();
      refresh();
    });
  }

  function createForm() {
    const id = draft.id.trim();
    const valid = /^[a-z][a-z0-9-]*$/.test(id);
    const create = () => {
      if (!valid) return;
      const name = draft.name.trim();
      run("create", { id, ...(name ? { name } : {}) }, (created) => {
        draft = null;
        record(created.id);
      });
    };
    const field = (key, placeholder) =>
      row(
        {
          w: "full",
          h: control.h,
          px: 12,
          radius: radius.lg,
          fill: "bg-base",
          shadow: "input",
          align: "center",
        },
        [
          textField({
            id: "extension-" + key,
            placeholder,
            initial: draft[key],
            transient: true,
            autoFocus: key === "id",
            onChange: ({ text }) => {
              draft[key] = text;
            },
            onSubmit: create,
            onEscape: dismiss,
          }),
        ],
      );
    return col({ ...card, key: "extension-form", w: "full", maxW: 620, pad: 16, gap: 12 }, [
      label("New extension", "title"),
      field("id", "Extension ID"),
      !valid && id
        ? label(
            "Start with a lowercase letter. Use lowercase letters, numbers and hyphens.",
            "meta",
            { wrap: true },
          )
        : null,
      field("name", "Display name (optional)"),
      dialogActions([
        button({ key: "extension-cancel", title: "Cancel", quiet: true, onPress: dismiss }),
        button({
          key: "extension-create",
          title: "Create extension",
          primary: true,
          disabled: !valid || !!pending || !ctx.connected,
          onPress: create,
        }),
      ]),
    ]);
  }

  function check(entry) {
    const target = { id: entry.id };
    options = null;
    detail = target;
    run("check", { id: entry.id }, (result) => {
      target.problems = result.problems;
    });
  }

  function details(entry, anchor, height) {
    const { problems } = detail;
    const local = entry.source === "space";
    const busy = !!pending || !ctx.connected;
    const failed = entry.state === "failed" || !!entry.error;
    const inFolder = (file) =>
      file.startsWith(entry.path + "/") ? file.slice(entry.path.length + 1) : file;
    return anchored(
      { anchor, side: "bottom", align: "start", gap: 6, onDismiss: dismiss, focusReturn: anchor },
      [
        col(
          {
            key: "extension-details",
            role: "dialog",
            label: "Extension details",
            w: 320,
            maxH: height - 96,
            fill: "surface-floating",
            radius: radius.panel,
            shadow: "overlay",
          },
          [
            col(
              {
                w: "full",
                maxH: height - 96,
                scrollY: true,
                pad: 14,
                gap: 10,
                radius: radius.panel,
              },
              [
                row({ w: "full", gap: 8, align: "center", shrink: false }, [
                  label(entry.name ?? entry.id, "card", {
                    key: "extension-details-name",
                    grow: 1,
                    wrap: true,
                  }),
                  failed ? icon("failed", "status-danger", 14) : null,
                ]),
                col({ w: "full", shrink: false }, [
                  entry.version
                    ? fact("Version", [label(entry.version, "meta", { color: "text-strong" })])
                    : null,
                  fact("Source", [
                    label(local ? "Added by you" : "Built in", "meta", { color: "text-strong" }),
                  ]),
                  fact("Folder", [
                    label(entry.path, "reference", {
                      key: "extension-details-path",
                      wrap: true,
                      color: "text-weak",
                    }),
                  ]),
                  entry.error
                    ? fact("Last error", [
                        label(entry.error, "meta", {
                          wrap: true,
                          color: "status-danger",
                          exit: "none",
                        }),
                      ])
                    : null,
                  problems
                    ? fact(
                        "Check",
                        problems.length
                          ? problems.map((p) =>
                              label(
                                inFolder(p.file) + (p.line ? ":" + p.line : "") + " · " + p.message,
                                "reference",
                                { wrap: true, color: "text-weak", exit: "none" },
                              ),
                            )
                          : [label("Passed", "meta", { color: "text-strong" })],
                      )
                    : null,
                ]),
                local
                  ? dialogActions(
                      [
                        button({
                          key: "extension-details-record",
                          title: "Record change",
                          compact: true,
                          disabled: busy,
                          onPress: () => record(entry.id),
                        }),
                        button({
                          key: "extension-details-check",
                          title: "Check extension",
                          compact: true,
                          disabled: busy,
                          onPress: () => check(entry),
                        }),
                      ],
                      { key: "extension-details-actions" },
                    )
                  : null,
              ],
            ),
          ],
        ),
      ],
    );
  }

  function closeOptions() {
    options = null;
  }

  function optionsMenu(entry, anchor) {
    const busy = !!pending || !ctx.connected;
    return anchored(
      {
        anchor,
        side: "bottom",
        align: "end",
        gap: 6,
        onDismiss: closeOptions,
        focusReturn: anchor,
      },
      [
        menu({ key: "extension-menu", width: 196, label: "Extension options" }, [
          menuItem({
            key: "extension-check",
            title: "Check extension",
            symbol: "passed",
            disabled: busy,
            onPress: () => check(entry),
          }),
          menuItem({
            key: "extension-record",
            title: "Record change",
            symbol: "commit",
            disabled: busy,
            onPress: () => {
              closeOptions();
              record(entry.id);
            },
          }),
          copyText({ text: entry.path }, [
            menuItem({
              key: "extension-copy-path",
              title: "Copy path",
              symbol: "copy",
              onPress: closeOptions,
            }),
          ]),
          menuDivider(),
          menuItem({
            key: "extension-remove",
            title: "Remove",
            symbol: "delete",
            danger: true,
            disabled: busy,
            onPress: () => {
              options = null;
              removing = { id: entry.id, name: entry.name ?? entry.id, anchor };
            },
          }),
        ]),
      ],
    );
  }

  function removal() {
    if (!removing) return null;
    const { id, name, anchor } = removing;
    return confirmDialog({
      key: "extension-removal",
      title: "Remove " + name + "?",
      message:
        "This deletes the folder extensions/" +
        id +
        " in this space. Its stored data stays. You can undo the removal in Changes.",
      confirmTitle: "Remove extension",
      disabled: !!pending || !ctx.connected,
      focusReturn: anchor,
      onCancel: () => {
        removing = null;
      },
      onConfirm: () =>
        run("remove", { id }, (change) => {
          changes.set(change.id, change);
          installed = installed.filter((entry) => entry.id !== id);
          dismiss();
        }),
    });
  }

  function extensionCard(entry, index, { cardWidth, height }) {
    const local = entry.source === "space";
    const key = "extension-" + (local ? "local-" + index : entry.id);
    const selected = detail?.id === entry.id;
    const open = options === entry.id;
    const show = () => {
      options = null;
      detail = selected ? null : { id: entry.id };
    };
    const failed = entry.state === "failed" || !!entry.error;
    const subtitle = failed
      ? "Check failed"
      : entry.description || (entry.version ? "v" + entry.version : entry.state);
    return row({ ...card, key, w: cardWidth, minW: 0, h: 56, px: 12, gap: 10, align: "center" }, [
      tile(
        !local && entry.id === "agent-antigravity"
          ? agentIcon("antigravity", 15, "antigravity")
          : icon(local ? "extensions" : (glyphs[entry.id] ?? "extensions"), "icon-strong", 14),
      ),
      col(
        {
          key: key + "-details",
          role: "button",
          label: "Extension details",
          focusable: true,
          onPress: show,
          grow: 1,
          minW: 0,
          gap: 2,
        },
        [
          label(entry.name ?? entry.id, "card", {
            key: local ? key + "-name" : undefined,
            truncate: true,
            exit: "none",
          }),
          label(subtitle, "meta", {
            exit: "none",
            truncate: true,
            color: failed ? "status-danger" : "text-weaker",
          }),
        ],
      ),
      entry.canDisable
        ? settingsSwitch({
            key: key + "-toggle",
            compact: true,
            title: (entry.enabled ? "Disable " : "Enable ") + (entry.name ?? entry.id),
            checked: entry.enabled,
            disabled: !ctx.connected,
            onPress: () =>
              run("setEnabled", { id: entry.id, enabled: !entry.enabled }, (status) => {
                installed = installed.map((current) =>
                  current.id === status.id ? status : current,
                );
              }),
          })
        : null,
      local
        ? iconButton({
            key: key + "-options",
            title: "Extension options",
            size: 22,
            symbol: "more",
            pressed: open,
            onPress: () => {
              detail = null;
              options = open ? null : entry.id;
            },
          })
        : null,
      selected ? details(entry, key + "-details", height) : null,
      open ? optionsMenu(entry, key + "-options") : null,
    ]);
  }

  function group(title, symbol, entries, grid) {
    const { columns } = grid;
    if (!entries.length) return null;
    const rows = [];
    for (let i = 0; i < entries.length; i += columns) {
      const cards = entries
        .slice(i, i + columns)
        .map((item, j) => extensionCard(item, i + j, grid));
      rows.push(row({ w: "full", gap: 12, shrink: false }, cards));
    }
    return col({ w: "full", gap: 12, shrink: false }, [
      row({ w: "full", px: 4, gap: 8, align: "center" }, [
        icon(symbol, "icon-base", 14),
        label(title, "card", { grow: 1 }),
      ]),
      ...rows,
    ]);
  }

  function changeCard(change, index) {
    const key = "extension-change-" + index;
    const selected = review?.id === change?.id && !!review;
    const busy = !!pending || !ctx.connected;
    const reveal = () => {
      if (selected) {
        review = null;
        return;
      }
      const target = { id: change?.id };
      review = target;
      run("diff", change ? { change: change.id } : {}, ({ diff }) => {
        target.diff = diff;
      });
    };
    return col({ ...card, key, w: "full", pad: 12, gap: 12 }, [
      row({ w: "full", align: "center", gap: 10 }, [
        tile(icon("diff", "icon-strong", 14)),
        col({ grow: 1, minW: 0, gap: 2 }, [
          label(change ? change.title : "Unrecorded edits", "card", { truncate: true }),
          change
            ? row({ w: "full", gap: 4, align: "center" }, [
                label("+" + change.added, "meta", { color: "status-success", shrink: false }),
                label("−" + change.removed, "meta", { color: "status-danger", shrink: false }),
                label(
                  "· " +
                    (change.reviewed
                      ? "Kept"
                      : change.extension + " · " + ago(Date.parse(change.at))),
                  "meta",
                  { truncate: true },
                ),
              ])
            : label("Since the last recorded change", "meta", { truncate: true }),
        ]),
        button({
          key: key + "-reveal",
          title: selected ? "Hide changes" : "View changes",
          disabled: !selected && busy,
          onPress: reveal,
        }),
      ]),
      selected && review.diff !== undefined
        ? col(
            {
              key: key + "-diff",
              w: "full",
              shrink: false,
              px: 12,
              py: 10,
              radius: radius.lg,
              fill: "bg-base",
              shadow: "track",
            },
            review.diff.trim() ? diffLines(review.diff) : [label("No edits.", "reference")],
          )
        : null,
      selected && change && review.diff !== undefined
        ? dialogActions(
            review.confirm
              ? [
                  label("Undo may remove the extension.", "meta", { grow: 1, wrap: true }),
                  button({
                    key: "extension-undo-cancel",
                    title: "Cancel",
                    quiet: true,
                    onPress: () => {
                      review.confirm = false;
                    },
                  }),
                  button({
                    key: "extension-undo-confirm",
                    title: "Undo change",
                    danger: true,
                    disabled: busy,
                    onPress: () =>
                      run("undo", { change: change.id }, () => {
                        changes.delete(change.id);
                        review = null;
                        refresh();
                      }),
                  }),
                ]
              : [
                  button({
                    key: "extension-undo",
                    title: "Undo",
                    disabled: busy,
                    onPress: () => {
                      review.confirm = true;
                    },
                  }),
                  !change.reviewed
                    ? button({
                        key: "extension-keep",
                        title: "Keep",
                        primary: true,
                        disabled: busy,
                        onPress: () =>
                          run("keep", { change: change.id }, (kept) => {
                            changes.set(kept.id, kept);
                            review = null;
                          }),
                      })
                    : null,
                ],
          )
        : null,
    ]);
  }

  function render(chrome) {
    const width = chrome.width - (chrome.headerInset > 20 ? 16 : 288);
    const columns = width >= 944 ? 3 : width >= 640 ? 2 : 1;
    const pad = width < 640 ? 14 : 32;
    const grid = {
      columns,
      height: chrome.height,
      cardWidth: (Math.min(980, width - 2 * pad) - 12 * (columns - 1)) / columns,
    };
    const compact = width - chrome.headerInset < 540;
    const tabs = [
      { key: "extensions-installed", title: "Installed", count: compact ? 0 : installed.length },
      {
        key: "extensions-changes",
        title: "Changes",
        count: Array.from(changes.values()).filter((change) => !change.reviewed).length,
      },
    ];
    return col(
      {
        key: "page-extensions",
        grow: 1,
        minW: 0,
        minH: 0,
        w: "full",
        h: "full",
        radius: radius.panel,
        clip: true,
        exit: "none",
      },
      [
        windowDrag([
          row(
            {
              key: "page-extensions-header",
              w: "full",
              h: 48,
              shrink: false,
              pl: chrome.headerInset,
              pr: 12,
              gap: 8,
              align: "center",
            },
            [
              icon("extensions"),
              !compact ? label("Extensions", "card") : null,
              segments(tabs, tab, (next) => {
                dismiss();
                tab = next;
              }),
              box({ grow: 1 }),
              iconTextButton({
                key: "extensions-new",
                title: compact ? "New" : "New extension",
                symbol: "plus",
                primary: true,
                disabled: !ctx.connected || !!pending,
                onPress: () => {
                  dismiss();
                  tab = "extensions-installed";
                  draft = { id: "", name: "" };
                },
              }),
            ],
          ),
        ]),
        box({ w: "full", h: 1, shrink: false, fill: "border-weak" }),
        col(
          {
            key: "extensions-body",
            grow: 1,
            minH: 0,
            w: "full",
            align: "center",
            scrollY: true,
            pt: 36,
            pb: 32,
            px: pad,
          },
          [
            col({ w: "full", maxW: 980, gap: 28, align: "center", shrink: false }, [
              error
                ? feedback("extensions-error", error.message, {
                    action:
                      error.retry && ctx.connected
                        ? button({
                            key: "extensions-retry",
                            title: "Retry",
                            compact: true,
                            onPress: refresh,
                          })
                        : null,
                    dismiss: () => {
                      error = null;
                    },
                  })
                : null,
              draft ? createForm() : null,
              col(
                {
                  key: "extensions-tab-" + tab,
                  w: "full",
                  gap: 28,
                  align: "center",
                  shrink: false,
                  enter: "none",
                  exit: "none",
                },
                tab === "extensions-installed"
                  ? [
                      group(
                        "Always on",
                        "lock",
                        installed.filter((e) => e.source === "builtin" && !e.canDisable),
                        grid,
                      ),
                      group(
                        "Built in",
                        "grid",
                        installed.filter((e) => e.source === "builtin" && e.canDisable),
                        grid,
                      ),
                      group(
                        "Added by you",
                        "extensions",
                        installed.filter((e) => e.source === "space"),
                        grid,
                      ),
                    ]
                  : [
                      changeCard(null, 0),
                      ...Array.from(changes.values())
                        .toSorted((a, b) => b.at.localeCompare(a.at))
                        .map((change, index) => changeCard(change, index + 1)),
                    ],
              ),
            ]),
          ],
        ),
        removal(),
      ],
    );
  }

  function updateStatuses(events) {
    if (!installed.length) return;
    const byId = new Map(installed.map((entry) => [entry.id, entry]));
    for (const event of events) {
      if (event._tag === "Snapshot") {
        byId.clear();
        for (const entry of event.extensions) byId.set(entry.id, entry);
      } else if (event._tag === "Updated") byId.set(event.status.id, event.status);
      else if (event._tag === "Removed") byId.delete(event.id);
    }
    installed = [...byId.values()].toSorted((a, b) => a.id.localeCompare(b.id));
    if (detail && !byId.has(detail.id)) detail = null;
    if (options && !byId.has(options)) options = null;
  }

  return { start, receive, disconnect, render, updateStatuses };
};
