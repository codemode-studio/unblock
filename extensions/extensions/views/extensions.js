const { modal } = require("@rune/ui");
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
  menuLayout,
  pickFolder,
  radius,
  row,
  segments,
  settingsControls,
  settingsSwitch,
  textField,
} = require("./view");
const rpc = require("./rpc");
const { ago } = require("./time");

const card = { radius: radius.panel, fill: "surface-1", shadow: "raised", shrink: false };
const errors = {
  list: "Couldn’t list extensions.",
  import: "Couldn’t add the extension.",
  check: "Couldn’t check the extension.",
  commit: "Couldn’t record the change. Check the extension and its edits.",
  setEnabled: "Couldn’t update the extension.",
  remove: "Couldn’t remove the extension.",
  diff: "Couldn’t read the changes.",
  keep: "Couldn’t keep the change.",
  undo: "Couldn’t undo the change. Record any outstanding edits first.",
};

const DIFF_LINES = 300;

const sources = [
  {
    kind: "folder",
    symbol: "folder",
    title: "Local folder",
    detail: "Browse a folder on disk",
    placeholder: "/path/to/extension",
  },
  {
    kind: "git",
    symbol: "link",
    title: "Git URL",
    detail: "Clone from a remote URL",
    placeholder: "https://example.com/owner/extension.git",
  },
  {
    kind: "github",
    symbol: "github",
    title: "GitHub repository",
    detail: "Clone GitHub owner/repo",
    placeholder: "owner/repo",
  },
];

function tile(child) {
  return row(
    {
      w: 26,
      h: 26,
      shrink: false,
      center: true,
      radius: radius.md,
      fill: "bg-weak",
      shadow: "track",
    },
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

function extensionIcon(entry) {
  return icon(entry.icon ?? "extensions", "icon-strong", 14, "extensions");
}

function sourceItem(source, onPress) {
  const key = "extensions-add-" + source.kind;
  return row(
    {
      key,
      role: "menuitem",
      label: source.title,
      onPress,
      focusable: true,
      w: "full",
      h: 32,
      shrink: false,
      px: menuLayout.rowPad,
      gap: 10,
      align: "center",
      radius: menuLayout.rowRadius,
      hover: "surface-hover",
      hoverTransition: 0.075,
    },
    [
      icon(source.symbol, "text-weak", 15),
      label(source.title, "control", { key: key + "-title", shrink: false, color: "text-strong" }),
      label(source.detail, "meta", { key: key + "-detail", minW: 0, truncate: true }),
    ],
  );
}

module.exports = function createPage({ invoke, subscribe, ctx, close }) {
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
  let adding = false;
  let draft = null;

  function dismiss() {
    detail = null;
    options = null;
    removing = null;
    review = null;
    adding = false;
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

  function run(action, input, done, fail) {
    if (pending || !ctx.connected) return;
    error = null;
    pending = { id: invoke("extensions." + action, input), action, done, fail };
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
    const { action, done, fail } = pending;
    pending = null;
    if (!frame.error) done(frame.result);
    else if (fail) fail(frame.error);
    else error = { message: errors[action] };
    return true;
  }

  function recorded(change) {
    changes.set(change.id, change);
    dismiss();
    list = null;
    refresh();
  }

  function addFrom(source) {
    dismiss();
    tab = "extensions-installed";
    error = null;
    draft = { source, text: "", version: 0, error: null };
  }

  function closeAdd() {
    adding = false;
  }

  function addMenu() {
    return anchored(
      {
        anchor: "extensions-add",
        side: "bottom",
        align: "end",
        gap: 6,
        onDismiss: closeAdd,
        focusReturn: "extensions-add",
      },
      [
        menu(
          {
            key: "extensions-add-menu",
            width: 340,
            label: "Sources",
            header: row(
              { w: "full", h: 24, px: menuLayout.pad + menuLayout.rowPad, pt: 4, align: "end" },
              [label("Sources", "section")],
            ),
          },
          sources.map((source) => sourceItem(source, () => addFrom(source))),
        ),
      ],
    );
  }

  function sourceDialog(form) {
    const { source } = form;
    const busy = !!pending || !ctx.connected;
    const cancel = () => {
      if (!pending) draft = null;
    };
    const submit = () => {
      const text = form.text.trim();
      if (!text || draft !== form) return;
      form.error = null;
      run("import", { kind: source.kind, source: text }, recorded, (issue) => {
        form.error = rpc.reason(issue, errors.import);
      });
    };
    const browse = iconTextButton({
      key: "extension-choose-folder",
      title: "Choose folder",
      symbol: "folder",
      disabled: busy,
    });
    return modal(
      {
        key: "extension-source",
        focusReturn: "extensions-add",
        onDismiss: pending ? undefined : cancel,
        onPrimarySubmit: submit,
      },
      [
        col(
          {
            key: "extension-source-dialog",
            role: "dialog",
            label: source.title,
            w: 460,
            pad: 20,
            gap: 12,
            fill: "surface-floating",
            radius: radius.panel,
            shadow: "overlay",
          },
          [
            label(source.title, "card"),
            row({ w: "full", gap: 8, align: "center" }, [
              row(
                {
                  ...control,
                  grow: 1,
                  minW: 0,
                  px: 10,
                  fill: "bg-base",
                  shadow: "input",
                  clip: true,
                },
                [
                  icon(source.symbol, "icon-weak", 14),
                  col({ grow: 1, minW: 0 }, [
                    textField({
                      id: "extension-source",
                      name: source.title,
                      placeholder: source.placeholder,
                      value: form.text,
                      valueVersion: form.version,
                      mono: true,
                      transient: true,
                      autoFocus: true,
                      maxLines: 1,
                      keepText: true,
                      onChange: ({ text }) => {
                        form.text = text;
                        form.error = null;
                      },
                      onSubmit: submit,
                      onEscape: cancel,
                    }),
                  ]),
                ],
              ),
              source.kind !== "folder"
                ? null
                : busy
                  ? browse
                  : pickFolder(
                      {
                        onPick({ folder, error: issue }) {
                          if (draft !== form || pending) return;
                          if (issue) form.error = issue;
                          else if (folder) {
                            form.error = null;
                            form.text = folder;
                            form.version++;
                          }
                        },
                      },
                      [browse],
                    ),
            ]),
            form.error
              ? feedback("extension-source-error", form.error)
              : label(
                  "Added extensions start disabled. Enabling one runs its code on this machine.",
                  "meta",
                  { wrap: true },
                ),
            dialogActions([
              button({
                key: "extension-source-cancel",
                title: "Cancel",
                compact: true,
                disabled: !!pending,
                onPress: cancel,
              }),
              button({
                key: "extension-source-submit",
                title: pending?.action === "import" ? "Adding…" : "Add extension",
                primary: true,
                compact: true,
                disabled: !form.text.trim() || busy,
                onPress: submit,
              }),
            ]),
          ],
        ),
      ],
    );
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
                          onPress: () => run("commit", { id: entry.id }, recorded),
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
              run("commit", { id: entry.id }, recorded);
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
          : extensionIcon(entry),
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
      settingsControls([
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
      ]),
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
    const dialogW = Math.min(1016, Math.max(320, chrome.width - 48));
    const dialogH = Math.min(880, Math.max(240, chrome.height - 48));
    const pad = dialogW < 640 ? 14 : 24;
    const inner = dialogW - 2 * pad;
    const columns = inner >= 900 ? 3 : inner >= 560 ? 2 : 1;
    const grid = {
      columns,
      height: dialogH,
      cardWidth: (inner - 12 * (columns - 1)) / columns,
    };
    const compact = dialogW < 560;
    const tabs = [
      { key: "extensions-installed", title: "Installed", count: compact ? 0 : installed.length },
      {
        key: "extensions-changes",
        title: "Changes",
        count: Array.from(changes.values()).filter((change) => !change.reviewed).length,
      },
    ];
    return modal({ key: "extensions", focusReturn: "spaces", onDismiss: close }, [
      col(
        {
          key: "page-extensions",
          role: "dialog",
          label: "Extensions",
          w: dialogW,
          h: dialogH,
          fill: "surface-floating",
          radius: radius.panel,
          shadow: "overlay",
        },
        [
          col({ w: "full", h: "full", radius: radius.panel, clip: true }, [
            row(
              {
                key: "page-extensions-header",
                w: "full",
                h: 48,
                shrink: false,
                pl: pad,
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
                  key: "extensions-add",
                  title: compact ? "Add" : "Add extension",
                  symbol: "plus",
                  primary: true,
                  compact: true,
                  disabled: !ctx.connected || !!pending,
                  onPress: () => {
                    const open = !adding;
                    dismiss();
                    adding = open;
                  },
                }),
                iconButton({
                  key: "extensions-close",
                  title: "Close",
                  symbol: "close",
                  size: 28,
                  iconSize: 14,
                  corner: radius.lg,
                  onPress: close,
                }),
              ],
            ),
            box({ w: "full", h: 1, shrink: false, fill: "border-weak" }),
            col(
              {
                key: "extensions-body",
                grow: 1,
                minH: 0,
                w: "full",
                scrollY: true,
                pt: 20,
                pb: 24,
                px: pad,
              },
              [
                col({ w: "full", gap: 24, shrink: false }, [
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
                  col(
                    {
                      key: "extensions-tab-" + tab,
                      w: "full",
                      gap: 24,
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
          ]),
          adding ? addMenu() : null,
          draft ? sourceDialog(draft) : null,
          removal(),
        ],
      ),
    ]);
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
