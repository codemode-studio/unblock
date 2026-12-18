const {
  box,
  button,
  col,
  copyText,
  feedback,
  icon,
  iconButton,
  iconTextButton,
  label,
  radius,
  row,
  spaceTile,
  textField,
  tile,
} = require("./view");

module.exports = function spaces({ ctx, invoke, open }) {
  let entries = [],
    read,
    write,
    opening,
    editor,
    error;
  let version = 0;

  function refresh() {
    if (ctx.connected && !read) read = invoke("spaces.list", {});
  }

  function edit(space) {
    editor = { space, name: space?.name ?? "", id: space?.id ?? "" };
    error = null;
    version++;
  }

  function start(create = false) {
    if (!write) {
      editor = null;
      error = null;
      if (create) edit();
    }
    refresh();
  }

  function launch(id) {
    if (!ctx.connected || opening) return;
    opening = id;
    read = invoke("spaces.list", {});
  }

  function openFailed() {
    open("spaces");
    error = "Couldn’t open the space. Check that it’s running on this machine.";
  }

  function receive(frame) {
    if (frame.id === read) {
      read = null;
      const id = opening;
      opening = null;
      if (!Array.isArray(frame.result?.spaces)) {
        if (id) openFailed();
        else error = "Couldn’t read spaces. Refresh to try again.";
        return true;
      }
      entries = frame.result.spaces;
      ctx.space = entries.find((s) => s.current);
      if (id) {
        const target = entries.find((s) => s.id === id);
        if (!target || (!target.running && !ctx.persistent) || target.current || !ctx.space)
          openFailed();
        else return { openSpace: { current: ctx.space.id, path: target.path, id } };
      }
      return true;
    }
    if (frame.id !== write) return false;
    write = null;
    if (!frame.result?.space) {
      error = editor?.space
        ? "Couldn’t rename the space. Check your permissions."
        : "Couldn’t create the space. Check the ID and your permissions.";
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
    if (write) error = "Connection lost. Check the space before saving again.";
    write = read = opening = null;
  }

  function valid() {
    return (
      ctx.connected &&
      !write &&
      editor.name.trim().length > 0 &&
      editor.name.trim().length <= 80 &&
      (editor.space
        ? editor.name.trim() !== editor.space.name
        : /^[a-z](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(editor.id) &&
          !entries.some((s) => s.id === editor.id))
    );
  }

  function save() {
    if (!valid()) return;
    if (!opening) read = null;
    error = null;
    write = invoke(editor.space ? "spaces.update" : "spaces.create", {
      id: editor.id,
      name: editor.name.trim(),
    });
  }

  function field(key, title, value, onChange) {
    return col({ gap: 6, grow: 1, minW: 0 }, [
      label(title, "control", { weight: 500 }),
      row(
        {
          w: "full",
          h: 32,
          px: 10,
          align: "center",
          fill: "bg-base",
          radius: radius.lg,
          shadow: "input",
        },
        [
          textField({
            id: key,
            name: title,
            value,
            valueVersion: version,
            maxLines: 1,
            keepText: true,
            transient: true,
            autoFocus: key === "space-name",
            onChange: ({ text }) => onChange(text),
            onSubmit: save,
          }),
        ],
      ),
    ]);
  }

  function form() {
    const target = editor;
    return col({ key: "space-editor", w: "full", gap: 10, py: 8, shrink: false }, [
      row({ w: "full", align: "center", gap: 10 }, [
        field("space-name", "Name", target.name, (text) => {
          target.name = text;
          if (!target.custom && !target.space) {
            target.id = text
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, "-")
              .replace(/^[^a-z]+/, "")
              .slice(0, 64)
              .replace(/-+$/, "");
            version++;
          }
        }),
        target.space
          ? null
          : field("space-id", "Space ID", target.id, (text) => {
              target.id = text;
              target.custom = true;
            }),
      ]),
      target.space
        ? null
        : label(
            entries.some((s) => s.id === target.id)
              ? "This space ID is taken."
              : "Use lowercase letters, numbers and hyphens. The ID can’t change later.",
            "meta",
            { wrap: true },
          ),
      row({ w: "full", align: "center", gap: 4 }, [
        box({ grow: 1 }),
        button({
          key: "space-cancel",
          title: "Cancel",
          compact: true,
          disabled: !!write,
          onPress: () => {
            editor = error = null;
          },
        }),
        button({
          key: "space-save",
          title: target.space ? "Save" : "Create space",
          primary: true,
          compact: true,
          disabled: !valid(),
          onPress: save,
        }),
      ]),
    ]);
  }

  function switcher() {
    return {
      current: ctx.space?.id,
      spaces: entries.map((s) => (s.current && ctx.space ? ctx.space : s)),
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
    const projects = [...ctx.projects.values()].filter((p) => p.workspaceRoot);
    return [
      row({ h: 42, w: "full", align: "center", shrink: false }, [
        label("Your spaces", "control", { color: "text-weak", weight: 500, grow: 1 }),
        iconButton({
          key: "spaces-refresh",
          title: "Refresh spaces",
          symbol: "reload",
          onPress:
            ctx.connected && !write
              ? () => {
                  error = null;
                  refresh();
                }
              : undefined,
        }),
      ]),
      error
        ? feedback("space-error", error, {
            dismiss: () => {
              error = null;
            },
          })
        : null,
      editor && !editor.space ? form() : null,
      ...switcher().spaces.map((s, i) =>
        editor?.space?.id === s.id
          ? form()
          : row(
              {
                key: "space-row-" + i,
                w: "full",
                h: 54,
                px: 12,
                gap: 10,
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
                  (s.running || ctx.persistent
                    ? button({
                        key: "space-launch-" + i,
                        title: "Open in new window",
                        compact: true,
                        disabled: !!opening || !ctx.connected,
                        onPress: () => launch(s.id),
                      })
                    : copyText({ text: "un serve --space " + s.id }, [
                        iconTextButton({
                          key: "space-start-" + i,
                          symbol: "copy",
                          title: "Copy start command",
                          compact: true,
                          onPress: () => {},
                        }),
                      ])),
                iconButton({
                  key: "space-rename-" + i,
                  title: "Rename space",
                  symbol: "rename",
                  onPress: ctx.connected && !editor ? () => edit(s) : undefined,
                }),
                s.current ? icon("check", "text-interactive", 14) : null,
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
    ];
  }
  return { start, refresh, launch, receive, disconnect, openFailed, switcher, header, body };
};
