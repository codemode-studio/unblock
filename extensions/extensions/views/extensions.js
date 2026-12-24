const {
  agentIcon,
  anchored,
  box,
  button,
  card,
  col,
  confirmDialog,
  copyText,
  dialog,
  dialogActions,
  divider,
  feedback,
  icon,
  iconButton,
  iconTextButton,
  input: textInput,
  label,
  menu,
  menuDivider,
  menuItem,
  menuLayout,
  pageHeader,
  pickFolder,
  popover,
  radius,
  row,
  segments,
  settingsControls,
  settingsSwitch,
  windowDrag,
  wrapAnywhere,
} = require("./view");
const rpc = require("./rpc");
const { ago } = require("./time");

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
  update: "Couldn’t update the extension.",
};

const capabilities = {
  secrets: "read its saved secrets",
  settings: "change other extensions’ settings",
  credentials: "issue sign-ins to this machine",
  devices: "pair and remove devices",
  links: "link and call other machines",
  commands: "read what other extensions show",
};

const DIFF_LINES = 300;
const PAGE_WIDTH = 980;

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
    divider(),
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

function repositoryName({ url, ref }) {
  const name = url
    .replace(/^[a-z]+:\/\//, "")
    .replace(/^[^@/]+@/, "")
    .replace(/\.git$/, "");
  return name + " · " + ref.name;
}

function follow(documents, key, frame) {
  for (const { item } of frame.result) {
    if (item._tag === "Snapshot") {
      documents.clear();
      for (const document of item.documents) documents.set(document[key], document);
    } else if (item._tag === "Put") documents.set(item.document[key], item.document);
    else if (item._tag === "Deleted") documents.delete(item.key);
  }
}

function needsApproval({ held } = {}) {
  return !!held && !held.problem && !held.undone;
}

function updateStatus({ held, error, edited, checkedAt }) {
  if (error) return { text: error, color: "status-danger" };
  if (edited) return { text: "Paused by your edits" };
  const version = held?.version ?? "New version";
  if (held?.problem) return { text: version + " failed. " + held.problem, color: "status-danger" };
  if (held?.undone) return { text: "Undone version skipped" };
  if (held) return { text: version + " needs your approval", color: "status-warning" };
  if (checkedAt) return { text: "Up to date · " + ago(Date.parse(checkedAt)) };
  return null;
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

module.exports = function createPage({ invoke, subscribe, ctx }) {
  let installed = [];
  const changes = new Map();
  const origins = new Map();
  let stream = null;
  let originStream = null;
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
    if (!originStream) originStream = subscribe("extensions.sources", {});
  }

  function start(target) {
    dismiss();
    tab = target?.change ? "extensions-changes" : "extensions-installed";
    refresh();
    if (target?.change) reveal(target.change);
  }

  function reveal(change) {
    const target = { id: change };
    review = target;
    run("diff", change ? { change } : {}, ({ diff }) => {
      target.diff = diff;
    });
  }

  function disconnect() {
    dismiss();
    installed = [];
    changes.clear();
    origins.clear();
    list = stream = originStream = pending = null;
    error = null;
  }

  function run(action, input, done, fail) {
    if (pending || !ctx.connected) return;
    error = null;
    pending = { id: invoke("extensions." + action, input), action, done, fail };
  }

  function receive(frame) {
    if (frame.id === stream || frame.id === originStream) {
      if (frame.chunk) {
        if (frame.id === stream) follow(changes, "id", frame);
        else follow(origins, "extension", frame);
        return true;
      }
      if (frame.id === stream) stream = null;
      else originStream = null;
      error = { message: "Couldn’t follow extension changes.", retry: true };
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
    draft = { source, text: "", ref: "", version: 0, error: null };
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
      const ref = form.ref.trim();
      run(
        "import",
        { kind: source.kind, source: text, ...(ref ? { ref } : {}) },
        recorded,
        (issue) => {
          form.error = rpc.reason(issue, errors.import);
        },
      );
    };
    const browse = iconTextButton({
      key: "extension-choose-folder",
      title: "Choose folder",
      symbol: "folder",
      disabled: busy,
    });
    return dialog(
      {
        modalKey: "extension-source",
        key: "extension-source-dialog",
        title: source.title,
        width: 460,
        focusReturn: "extensions-add",
        closeDisabled: !!pending,
        onDismiss: pending ? undefined : cancel,
        onPrimarySubmit: submit,
        footer: [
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
        ],
      },
      [
        row({ w: "full", gap: 8, align: "center" }, [
          textInput({
            id: "extension-source",
            name: source.title,
            symbol: source.symbol,
            placeholder: source.placeholder,
            value: form.text,
            valueVersion: form.version,
            mono: true,
            transient: true,
            autoFocus: true,
            keepText: true,
            grow: 1,
            minW: 0,
            w: undefined,
            onChange: ({ text }) => {
              form.text = text;
              form.error = null;
            },
            onSubmit: submit,
            onEscape: cancel,
          }),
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
        source.kind === "folder"
          ? null
          : textInput({
              id: "extension-ref",
              name: "Branch or tag",
              symbol: "branch",
              placeholder: "Branch or tag (optional)",
              mono: true,
              transient: true,
              keepText: true,
              onChange: ({ text }) => {
                form.ref = text;
                form.error = null;
              },
              onSubmit: submit,
              onEscape: cancel,
            }),
        form.error
          ? feedback("extension-source-error", form.error)
          : label(
              source.kind === "folder"
                ? "Added extensions start disabled. Enabling one runs its code on this machine."
                : "Added extensions start disabled. One from Git can’t reach the network, your files or other programs.",
              "meta",
              { wrap: true },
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

  function update(entry, approve) {
    const target = { id: entry.id };
    options = null;
    detail = target;
    run(
      "update",
      { id: entry.id, ...(approve ? { approve } : {}) },
      ({ change, source }) => {
        origins.set(entry.id, source);
        if (change) changes.set(change.id, change);
      },
      (issue) => {
        if (detail === target) target.failed = rpc.reason(issue, errors.update);
      },
    );
  }

  function updateFact(origin) {
    const { held } = origin;
    const status = detail.failed
      ? { text: detail.failed, color: "status-danger" }
      : pending?.action === "update"
        ? { text: "Checking…" }
        : updateStatus(origin);
    if (!status) return null;
    return fact("Updates", [
      label(status.text, "meta", {
        key: "extension-details-update",
        wrap: true,
        exit: "none",
        color: status.color ?? "text-strong",
      }),
      ...(needsApproval(origin)
        ? [
            held.rewritten
              ? label(
                  origin.ref.kind === "tag"
                    ? "The tag " + origin.ref.name + " moved to another commit"
                    : "The history of " + origin.ref.name + " was rewritten",
                  "meta",
                  { wrap: true },
                )
              : null,
            ...(held.capabilities ?? []).map((each) =>
              label("Wants to " + (capabilities[each] ?? "use " + each), "meta", { wrap: true }),
            ),
          ]
        : []),
    ]);
  }

  function details(entry, anchor, height) {
    const { problems } = detail;
    const origin = origins.get(entry.id);
    const approval = needsApproval(origin) && !origin.error && !origin.edited;
    const local = entry.source === "space";
    const busy = !!pending || !ctx.connected;
    const failed = entry.state === "failed" || !!entry.error;
    const inFolder = (file) =>
      file.startsWith(entry.path + "/") ? file.slice(entry.path.length + 1) : file;
    return popover(
      {
        key: "extension-details",
        anchor,
        side: "bottom",
        align: "start",
        width: 320,
        maxH: height - 96,
        scrollY: true,
        label: "Extension details",
        focusReturn: anchor,
        onDismiss: dismiss,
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
            origin
              ? wrapAnywhere({}, [
                  label(repositoryName(origin), "meta", {
                    key: "extension-details-source",
                    color: "text-strong",
                  }),
                ])
              : label(local ? "Added by you" : "Built in", "meta", { color: "text-strong" }),
          ]),
          origin ? updateFact(origin) : null,
          origin && entry.isolation
            ? fact("Access", [
                label(
                  entry.isolation === "node"
                    ? "No network, programs or other files. Only Node blocks them, which hostile code may get past."
                    : "No network, programs or other files",
                  "meta",
                  { key: "extension-details-access", wrap: true, color: "text-strong" },
                ),
              ])
            : null,
          fact("Folder", [
            wrapAnywhere({}, [
              label(entry.path, "reference", {
                key: "extension-details-path",
                color: "text-weak",
              }),
            ]),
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
              approval
                ? [
                    button({
                      key: "extension-details-approve",
                      title: "Approve update",
                      primary: true,
                      compact: true,
                      disabled: busy,
                      onPress: () => update(entry, origin.held.commit),
                    }),
                  ]
                : [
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
          origins.has(entry.id)
            ? menuItem({
                key: "extension-update",
                title: "Check for updates",
                symbol: "update",
                disabled: busy || !entry.enabled,
                onPress: () => update(entry),
              })
            : null,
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
    const waiting = !failed && needsApproval(origins.get(entry.id));
    const subtitle = failed
      ? "Check failed"
      : waiting
        ? "Update needs approval"
        : entry.description || (entry.version ? "v" + entry.version : entry.state);
    return card({ key, w: cardWidth, minW: 0 }, [
      row({ w: "full", h: 56, px: 12, gap: 10, align: "center" }, [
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
              color: failed ? "status-danger" : waiting ? "status-warning" : "text-weaker",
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
                iconSize: 16,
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
      ]),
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
    return card({ key, padded: true }, [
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
          onPress: () => {
            if (selected) review = null;
            else reveal(change?.id);
          },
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
    const pad = chrome.pageWidth < 640 ? 16 : 32;
    const inner = Math.min(PAGE_WIDTH, Math.max(280, chrome.pageWidth - 2 * pad));
    const columns = inner >= 900 ? 3 : inner >= 560 ? 2 : 1;
    const grid = {
      columns,
      height: chrome.height,
      cardWidth: (inner - 12 * (columns - 1)) / columns,
    };
    const compact = chrome.pageWidth - chrome.headerInset < 560;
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
        w: "full",
        h: "full",
        grow: 1,
        minW: 0,
        minH: 0,
        clip: true,
        radius: radius.panel,
        exit: "none",
      },
      [
        windowDrag([
          pageHeader({ key: "page-extensions-header", inset: chrome.headerInset }, [
            icon("extensions"),
            compact ? null : label("Extensions", "card"),
            segments(tabs, tab, (next) => {
              dismiss();
              tab = next;
            }),
            box({ grow: 1 }),
            button({
              key: "extensions-add",
              title: "Add extension",
              symbol: "plus",
              primary: true,
              showTitle: !compact,
              disabled: !ctx.connected || !!pending,
              onPress: () => {
                const open = !adding;
                dismiss();
                adding = open;
              },
            }),
          ]),
        ]),
        divider(),
        col(
          {
            key: "extensions-scroll-" + tab,
            w: "full",
            grow: 1,
            minH: 0,
            scrollY: true,
            align: "center",
            px: pad,
            py: chrome.pageWidth < 640 ? 24 : 36,
            enter: "none",
            exit: "none",
          },
          [
            col({ w: inner, gap: 28, shrink: false }, [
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
              ...(tab === "extensions-installed"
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
                    col({ w: "full", gap: 12, shrink: false }, [
                      changeCard(null, 0),
                      ...Array.from(changes.values())
                        .toSorted((a, b) => b.at.localeCompare(a.at))
                        .map((change, index) => changeCard(change, index + 1)),
                    ]),
                  ]),
            ]),
          ],
        ),
        adding ? addMenu() : null,
        draft ? sourceDialog(draft) : null,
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
