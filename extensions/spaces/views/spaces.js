const {
  button,
  col,
  control,
  confirmDialog,
  copyText,
  dialog,
  feedback,
  icon,
  iconButton,
  iconTextButton,
  input,
  label,
  radius,
  row,
  settingsControlGap,
  spaceTile,
  tile,
  settingsControls,
  tooltip,
} = require("./view");
const rpc = require("./rpc");

module.exports = function spaces({ ctx, invoke, open }) {
  let entries = [],
    read,
    write,
    opening,
    editor,
    removing,
    error;
  let version = 0;

  function refresh() {
    if (ctx.connected && !read) read = invoke("spaces.list", {});
  }

  function edit(space) {
    editor = { space, name: space?.name ?? "" };
    error = null;
    version++;
  }

  function start(create = false) {
    if (!write) {
      editor = removing = null;
      error = null;
      if (create) edit();
    }
    refresh();
  }

  function requestOpen(id, mode) {
    if (!ctx.connected || opening) return;
    opening = { id, mode };
    read = invoke("spaces.list", {});
  }

  function launch(id) {
    requestOpen(id, "window");
  }

  function switchTo(id) {
    requestOpen(id, "switch");
  }

  function openFailed() {
    open("spaces");
    error = "Couldn’t open the space. Check that it’s running on this machine.";
  }

  function receive(frame) {
    if (frame.id === read) {
      read = null;
      const action = opening;
      opening = null;
      if (!Array.isArray(frame.result?.spaces)) {
        if (action) openFailed();
        else error = "Couldn’t read spaces. Refresh to try again.";
        return true;
      }
      entries = frame.result.spaces;
      ctx.space = entries.find((s) => s.current);
      if (action) {
        const target = entries.find((s) => s.id === action.id);
        if (!target || (!target.running && !ctx.canStartSpaces) || target.current || !ctx.space)
          openFailed();
        else {
          const payload = { current: ctx.space.id, path: target.path, id: action.id };
          return action.mode === "switch" ? { switchSpace: payload } : { openSpace: payload };
        }
      }
      return true;
    }
    if (frame.id !== write) return false;
    write = null;
    if (removing) {
      const { id } = removing.space;
      if (frame.result?.removed) {
        removing = null;
        entries = entries.filter((s) => s.id !== id);
      } else {
        error = rpc.reason(frame.error, "Couldn’t delete the space. Refresh to check it.");
      }
      refresh();
      return true;
    }
    if (!frame.result?.space) {
      error = rpc.reason(
        frame.error,
        editor?.space
          ? "Couldn’t save the space. Check your permissions."
          : "Couldn’t create the space. Check your permissions.",
      );
      return true;
    }
    const space = frame.result.space;
    if (space.current) ctx.space = space;
    const index = entries.findIndex((s) => s.id === space.id);
    if (index < 0) entries.push(space);
    else entries[index] = space;
    editor = error = null;
    refresh();
    return true;
  }

  function disconnect() {
    if (write)
      error = removing
        ? "Connection lost. Refresh to check whether the space was removed."
        : "Connection lost. Check the space before saving again.";
    write = read = opening = removing = null;
  }

  function valid() {
    const name = editor.name.trim();
    return (
      ctx.connected && !write && name.length > 0 && name.length <= 80 && name !== editor.space?.name
    );
  }

  function save() {
    if (!valid()) return;
    if (!opening) read = null;
    error = null;
    const name = editor.name.trim();
    write = editor.space
      ? invoke("spaces.update", { id: editor.space.id, name })
      : invoke("spaces.create", { name });
  }

  function remove() {
    if (!ctx.connected || write) return;
    if (!opening) read = null;
    error = null;
    write = invoke("spaces.remove", { id: removing.space.id });
  }

  function removal() {
    if (!removing) return null;
    const { space, anchor } = removing;
    return confirmDialog({
      key: "space-removal",
      title: "Delete “" + space.name + "”?",
      message:
        error ??
        "This permanently deletes the space’s folder on this machine, including its threads, settings, secrets and extensions. This can’t be undone.",
      confirmTitle: "Delete space",
      disabled: !!write,
      confirmDisabled: !ctx.connected || !!error,
      focusReturn: anchor,
      onCancel: () => {
        removing = error = null;
      },
      onConfirm: remove,
    });
  }

  function form() {
    const target = editor;
    const cancel = () => {
      editor = error = null;
    };
    const field = input({
      id: "space-name",
      name: "Space name",
      placeholder: "Space name",
      w: target.space ? 240 : "full",
      minW: 0,
      shrink: true,
      value: target.name,
      valueVersion: version,
      keepText: true,
      transient: true,
      autoFocus: true,
      onChange: ({ text }) => {
        target.name = text;
      },
      onSubmit: save,
    });
    if (!target.space) {
      return dialog(
        {
          key: "space-editor",
          title: "New space",
          focusReturn: "space-create",
          pending: !!write,
          onDismiss: cancel,
          cancelKey: "space-cancel",
          submit: {
            key: "space-save",
            title: "Create space",
            disabled: !valid(),
            onPress: save,
          },
        },
        [field, error ? feedback("space-error", error) : null],
      );
    }
    return row(
      {
        key: "space-editor",
        w: "full",
        h: 54,
        px: 12,
        gap: settingsControlGap,
        align: "center",
        shrink: false,
      },
      [
        spaceTile(target.space, 20),
        field,
        settingsControls([
          button({
            key: "space-cancel",
            title: "Cancel",
            disabled: !!write,
            onPress: cancel,
          }),
          button({
            key: "space-save",
            title: "Save",
            primary: true,
            disabled: !valid(),
            onPress: save,
          }),
        ]),
      ],
    );
  }

  function switcher() {
    return {
      current: ctx.space?.id,
      isOnly: entries.length === 1,
      spaces:
        entries.length === 0 && ctx.space
          ? [ctx.space]
          : entries.map((s) => (s.current && ctx.space ? ctx.space : s)),
    };
  }

  function header() {
    return iconTextButton({
      key: "space-create",
      title: "New space",
      symbol: "plus",
      disabled: !!editor || !ctx.connected,
      onPress: () => edit(),
    });
  }

  function body() {
    const creating = editor && !editor.space;
    const projects = [...ctx.projects.values()].filter((p) => p.workspaceRoot);
    return [
      row({ h: 42, w: "full", align: "center", shrink: false }, [
        label("Your spaces", "control", { color: "text-weak", weight: 500, grow: 1 }),
        iconButton({
          key: "spaces-refresh",
          title: "Refresh spaces",
          symbol: "reload",
          size: control.h,
          onPress:
            ctx.connected && !write
              ? () => {
                  error = null;
                  refresh();
                }
              : undefined,
        }),
      ]),
      error && !creating && !removing
        ? feedback("space-error", error, {
            dismiss: () => {
              error = null;
            },
          })
        : null,
      creating ? form() : null,
      ...switcher().spaces.map((s, i) =>
        editor?.space && editor.space.id === s.id
          ? form()
          : row(
              {
                key: "space-row-" + i,
                w: "full",
                h: 54,
                px: 12,
                gap: settingsControlGap,
                align: "center",
                shrink: false,
                fill: s.current ? "surface-2" : undefined,
                radius: radius.lg,
              },
              [
                spaceTile(s, 20),
                col({ grow: 1, minW: 0, gap: 2 }, [
                  label(s.name, "body", { color: "text-strong", truncate: true }),
                  label(s.current ? "Current space" : s.running ? "Running" : "Stopped", "meta"),
                ]),
                !s.current &&
                  (s.running || ctx.canStartSpaces
                    ? button({
                        key: "space-launch-" + i,
                        title: "Open in new window",
                        disabled: !!opening || !ctx.connected,
                        onPress: () => launch(s.id),
                      })
                    : copyText({ text: "un serve --space " + s.id }, [
                        iconTextButton({
                          key: "space-start-" + i,
                          symbol: "copy",
                          title: "Copy start command",
                          onPress: () => {},
                        }),
                      ])),
                iconButton({
                  key: "space-edit-" + s.id,
                  title: "Edit space",
                  symbol: "rename",
                  size: control.h,
                  onPress: ctx.connected && !editor && !write ? () => edit(s) : undefined,
                }),
                s.id !== "default" && !s.current && !s.running
                  ? iconButton({
                      key: "space-remove-" + s.id,
                      title: "Delete space",
                      symbol: "delete",
                      size: control.h,
                      color: "status-danger",
                      onPress:
                        ctx.connected && !editor && !write
                          ? () => {
                              error = null;
                              removing = { space: s, anchor: "space-remove-" + s.id };
                            }
                          : undefined,
                    })
                  : null,
                s.current
                  ? tooltip({ text: "Current space" }, [icon("check", "text-interactive", 14)])
                  : null,
              ],
            ),
      ),
      projects.length
        ? row({ w: "full", h: 44, align: "center", shrink: false }, [
            label("Projects in this space", "control", { color: "text-weak", weight: 500 }),
          ])
        : null,
      ...projects.map((p, i) =>
        row(
          { key: "space-project-" + i, w: "full", h: 44, align: "center", gap: 10, shrink: false },
          [tile(p, 20), label(p.title, "body", { color: "text-strong", truncate: true })],
        ),
      ),
      removal(),
    ];
  }
  return {
    remember: () => entries,
    recall(known) {
      entries = [...known];
    },
    start,
    refresh,
    launch,
    canStart: () => !!ctx.canStartSpaces,
    switchTo,
    receive,
    disconnect,
    openFailed,
    switcher,
    header,
    body,
  };
};
