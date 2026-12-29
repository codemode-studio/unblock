const {
  anchored,
  box,
  button,
  col,
  confirmDialog,
  control,
  dialog,
  divider,
  fieldError,
  icon: glyph,
  iconButton,
  input: textField,
  keymap,
  label,
  menu,
  menuItem,
  radius,
  row,
  segments,
  selectTrigger,
  settingsSwitch,
  shimmer,
  tooltip,
} = require("./view");
const changedCode = require("./code");
const rpc = require("./rpc");
const strings = require("./sync-strings");
const { ago } = require("./time");

const RECENT = 3;
const MORE = 20;
const NARROW = 560;
const KINDS = {
  settings: { symbol: "settings", removed: "value.default" },
  extensions: { symbol: "extensions", removed: "change.removed" },
  projects: { symbol: "folder", removed: "project.forgotten" },
  "project-scripts": { symbol: "terminal", removed: "change.removed" },
  "mcp-servers": { symbol: "link", removed: "change.removed" },
  automations: { symbol: "automations", removed: "change.removed" },
  bots: { symbol: "bot", removed: "change.removed" },
};
const breakable = (names) => names.replaceAll("_", "_\u200b");
const kindOf = ({ key }) => key.slice(0, key.indexOf("/"));
const agentFields = {
  name: ({ name }) => name,
  access: ({ accessMode }) => accessMode,
  model: ({ modelSelection: model }) => model && [model.model, model.instanceId],
  options: ({ modelSelection }) =>
    modelSelection?.options?.map(({ id, value }) => id + " " + value),
};

function fieldsText(value) {
  if (Array.isArray(value)) return value.map(fieldsText).join(", ");
  if (!value || typeof value !== "object") return String(value);
  return Object.entries(value)
    .map(([key, field]) => key + " " + fieldsText(field))
    .join(" · ");
}

const PARTS = {
  bots: {
    ...agentFields,
    avatar: ({ avatar }) =>
      avatar &&
      [avatar.glyph, avatar.face?.character, avatar.face?.style, avatar.color].filter(Boolean),
    instructions: ({ instructions }) => instructions,
  },
  automations: {
    ...agentFields,
    enabled: ({ enabled }) => enabled,
    project: ({ project }) => project,
    triggers: ({ triggers }) => triggers?.map(({ id: _id, ...trigger }) => fieldsText(trigger)),
    prompt: ({ prompt }) => prompt,
    action: ({ action }) => action && fieldsText(action),
    workspace: ({ workspace }) => workspace,
    thread: ({ threadMode }) => threadMode,
    grace: ({ missedGraceMinutes }) => missedGraceMinutes?.toString(),
    limit: ({ eventRunsPerHour }) => eventRunsPerHour?.toString(),
  },
  projects: {
    title: ({ title }) => title,
    icon: ({ icon }) => icon && [icon.emoji ?? icon.text ?? icon.name, icon.color].filter(Boolean),
    image: ({ image }) => image,
    model: ({ model }) => model && [model.model, model.instanceId],
    options: ({ model }) => model?.options?.map(({ id, value }) => id + " " + value),
    mode: ({ mode }) => mode && t("project.mode." + mode),
    pinned: ({ pinned }) => !!pinned,
  },
  "mcp-servers": {
    command: ({ server: { command, args } }) => (command ? [command, ...args].join(" ") : null),
    address: ({ server: { url = null } }) => url,
    variables: ({ server: { variables = null } }) => variables,
    headers: ({ server: { headers = null } }) => headers,
    on: ({ on }) => on,
  },
};
const THEME_PARTS = ["scheme", "light", "dark", "sans", "mono", "sansSize", "monoSize"];

function t(key, values = {}) {
  const text = strings[key] ?? strings[key + (values.count === 1 ? ".one" : ".other")];
  return text.replace(/\{\{(\w+)\}\}/g, (_, name) => values[name]);
}

/** Whether what `read` finds sets `values` apart, or is there at all in the only one that is known. */
function differ(values, read) {
  const found = values.filter((value) => value !== undefined).map((value) => read(value));
  return found.length === 1
    ? !!found[0]?.length
    : new Set(found.map((each) => JSON.stringify(each))).size > 1;
}

const rulesOf = (rules, command) => rules.filter((rule) => rule.command === command);

function chordText({ key, when }) {
  if (when === "false") return t("shortcuts.none");
  const held = key.split("+");
  const last = held.pop() || "+";
  return keymap.text({
    key: last === "space" ? " " : last,
    modKey: held.includes("mod"),
    metaKey: held.includes("meta"),
    ctrlKey: held.includes("ctrl"),
    altKey: held.includes("alt"),
    shiftKey: held.includes("shift"),
  });
}

/** A command without rules of its own answers to its default keys. */
const keysText = (rules) => rules.map(chordText).join(", ") || t("value.default");

/** What `draw` gives, or `otherwise` for a value from a newer Unblock that it can't read. */
function safely(draw, otherwise) {
  try {
    return draw();
  } catch {
    return otherwise;
  }
}

function partText(value) {
  if (typeof value === "boolean") return t(value ? "value.on" : "value.off");
  if (value === undefined) return t("value.default");
  return Array.isArray(value) ? value.join(", ") || t("value.none") : value;
}

/** What happened to an extension between two of its values. */
function extensionText(before, after) {
  const isSame = JSON.stringify({ ...before, on: 0 }) === JSON.stringify({ ...after, on: 0 });
  return t(isSame ? (after.on ? "extension.on" : "extension.off") : "change.changed");
}

const scriptsText = (scripts) =>
  scripts.map(({ name, command }) => name + ": " + command).join(" · ");

function runsAs({ git, sends, isOff }) {
  if (isOff) return runsAs({ sends }) + " · " + t("approval.off");
  if (sends) return t("approval.sends");
  if (!git) return t("approval.own");
  return t(git.before ? "approval.moved" : "approval.git", git);
}

/** What a linked computer's card shows about syncing setup with it, from `ctx.sync`. */
module.exports = function createSync({ invoke, ctx, tile, thisComputer, fail, dismiss }) {
  let themes = null;
  let themesKey = null;
  let pending = null;
  let offer = null;
  let review = null;
  let open = null;
  let openDrawn = false;
  let recent = {};
  /** The code someone looks at, by the exact versions their row showed: one patch for each. */
  let code = null;
  /** The server someone gives values to, which are here only until they are saved. */
  let giving = null;

  const here = () => thisComputer() || t("computer.this");

  function close() {
    review = offer = open = code = giving = null;
    recent = {};
  }

  function disconnect() {
    close();
    pending = themes = themesKey = null;
  }

  function run(action, input, name) {
    if (pending || !ctx.connected) return;
    open = null;
    if (review) review.error = null;
    pending = { id: invoke("sync." + action, input), action, name, offer, review };
  }

  function receive(frame) {
    if (frame.id === themesKey) {
      themesKey = null;
      themes = Array.isArray(frame.result) ? frame.result : [];
      return true;
    }
    const part = code?.parts.find(({ id }) => id === frame.id);
    if (part) {
      part.id = null;
      if (frame.error) part.error = rpc.reason(frame.error, t("failed.code"));
      else part.diff = frame.result.diff;
      return true;
    }
    if (giving?.id && frame.id === giving.id) {
      giving.id = null;
      if (frame.error) giving.error = rpc.reason(frame.error, t("failed.values"));
      else giving = null;
      return true;
    }
    if (offer && frame.id === offer.key) {
      const { failed } = offer;
      offer.key = offer.failed = null;
      if (frame.error) offer.error = failed ?? rpc.reason(frame.error, t("failed.preview", offer));
      else if (failed && !frame.result.differing.length) offer.error = failed;
      else offer.preview = frame.result;
      return true;
    }
    if (frame.id !== pending?.id) return false;
    const { action, name, offer: asked, review: shown } = pending;
    pending = null;
    if (frame.error) {
      const reason = rpc.reason(frame.error, t("failed." + action));
      if (shown && shown === review) review.error = reason;
      else if (!asked || asked !== offer) fail(reason);
      else if (asked.preview.differing.length) offer.error = reason;
      else reread(reason);
    } else if (action === "enable") offer = null;
    else if (action === "disable") {
      if (review === shown) close();
      if (frame.result.there === "unreachable") fail(t("off.unreachable", { name }));
    }
    return true;
  }

  function compare(machine, name, anchor) {
    if (!ctx.connected) return;
    offer = { machine, name, anchor, prefer: "here", key: invoke("sync.preview", { machine }) };
  }

  /** Compares again after a failure nobody was asked about, as when the two differ by now. */
  function reread(failed) {
    const { machine } = offer;
    Object.assign(offer, { failed, preview: null, key: invoke("sync.preview", { machine }) });
  }

  function themeText(theme, parts) {
    const words = parts
      .filter((part) => theme[part] !== undefined)
      .map((part) => {
        const value = theme[part];
        if (part === "scheme") return t("value.scheme." + value);
        if (typeof value === "number") return t("value.size", { size: value });
        if (part === "sans" || part === "mono") return value;
        if (!themes && !themesKey) themesKey = invoke("themes.list", {});
        return themes?.find(({ id }) => id === value)?.name;
      });
    if (!words.every(Boolean)) return null;
    return (
      [...new Set(words)].join(", ") ||
      t(parts[0] === "scheme" ? "value.scheme.system" : "value.default")
    );
  }

  /**
   * What `entry` is and the words for each of `values`, null for one that is missing or has no
   * short form. `lines` are the shortcuts that differ, when there are several.
   */
  function describe(entry, values) {
    const symbol = KINDS[kindOf(entry)]?.symbol ?? "settings";
    return safely(() => described(entry, values), { title: entry.title, symbol, texts: [] });
  }

  function described(entry, values) {
    const id = /^settings\/(?:user|space)\/(.+)$/.exec(entry.key)?.[1];
    const setting = id && ctx.describeSetting(id);
    const kind = kindOf(entry);
    const symbol = setting?.symbol ?? KINDS[kind].symbol;
    const shown = { title: entry.title, symbol, texts: [] };
    if (kind === "extensions") {
      const isOne = new Set(values.map((value) => JSON.stringify({ ...value, on: 0 }))).size === 1;
      const texts = values.map((value) => (value ? t(value.on ? "value.on" : "value.off") : null));
      return { ...shown, texts: isOne ? texts : [] };
    }
    const words = (write) => values.map((value) => (value === undefined ? null : write(value)));
    if (PARTS[kind]) {
      const parts = Object.entries(PARTS[kind]).filter(([, read]) => differ(values, read));
      const lines = parts.map(([part, read]) => ({
        title: t((kind === "bots" || kind === "automations" ? "agent" : kind) + "." + part),
        texts: words((value) => partText(read(value))),
      }));
      return { ...shown, lines };
    }
    if (kind === "project-scripts") return { ...shown, calls: words(scriptsText) };
    if (id === "shortcuts.rules") {
      const lines = keymap
        .snapshot()
        .commands.filter((command) => differ(values, (rules) => rulesOf(rules, command.id)))
        .map((command) => ({
          title: command.title,
          texts: words((rules) => keysText(rulesOf(rules, command.id))),
        }));
      if (lines.length !== 1) return { ...shown, title: t("shortcuts.title"), lines };
      const [{ title, texts }] = lines;
      return { ...shown, title: t("shortcuts.one", { command: title }), texts };
    }
    if (!setting) return shown;
    const parts = THEME_PARTS.filter((part) => differ(values, (theme) => theme?.[part]));
    const texts = words(
      id === "themes.selected" ? (theme) => themeText(theme, parts) : setting.text,
    );
    const told = texts.filter(Boolean);
    return new Set(told).size === told.length ? { ...shown, texts } : shown;
  }

  function entryRow(key, entry, { title, symbol }, { detail, trailing, below, undo, separate }) {
    const options = key + "-options";
    const synced = ctx.sync.machines.filter(({ state }) => state !== "stopped").length;
    const items = [
      undo &&
        menuItem({
          key: "sync-undo",
          title: synced ? t("entry.undo", { count: synced }) : t("entry.undoHere"),
          symbol: "revert",
          onPress: () => run("undo", { change: undo }),
        }),
      separate &&
        menuItem({
          key: "sync-separate",
          title: t("entry.separate", { name: here() }),
          symbol: "machines",
          onPress: () => run("separate", { key: entry.key, separate: true }),
        }),
    ].filter(Boolean);
    const isOpen = !!items.length && open === options;
    openDrawn ||= isOpen;
    return col({ key, w: "full", shrink: false }, [
      divider(),
      row({ w: "full", minH: 50, py: 8, gap: 10, align: "center" }, [
        tile(symbol),
        col({ grow: 1, minW: 0, gap: 2 }, [
          label(title, "control", {
            color: "text-strong",
            ...(entry.approval ? { wrap: true, weight: 500 } : { truncate: true }),
          }),
          detail,
        ]),
        trailing,
        items.length
          ? iconButton({
              key: options,
              title: t("entry.options", { title }),
              symbol: "more",
              pressed: isOpen,
              onPress:
                pending || !ctx.connected
                  ? undefined
                  : () => {
                      open = isOpen ? null : options;
                    },
            })
          : null,
        isOpen
          ? anchored(
              {
                anchor: options,
                side: "bottom",
                align: "end",
                gap: 6,
                focusReturn: options,
                onDismiss: () => {
                  open = null;
                },
              },
              [menu({ key: "sync-menu", width: 250, label: title }, items)],
            )
          : null,
      ]),
      below?.length ? col({ w: "full", pl: 36, pb: 10, gap: 6, align: "start" }, below) : null,
    ]);
  }

  /** A button for the code of `versions`, each `{ asked, title }`, and what it shows when open. */
  function codeOf(key, versions) {
    const of = JSON.stringify(versions);
    const isOpen = code?.of === of;
    return {
      toggle: button({
        key: key + "-code",
        title: isOpen ? t("code.hide") : t("code.view"),
        compact: true,
        disabled: !ctx.connected,
        onPress: () => {
          if (isOpen) code = null;
          else {
            code = { of, parts: [] };
            for (const { asked, title } of versions)
              code.parts.push({ title, id: invoke("sync.code", asked) });
          }
        },
      }),
      panels: (isOpen ? code.parts : []).flatMap((part, at) => [
        part.title && (part.diff ?? part.error) !== undefined ? label(part.title, "meta") : null,
        part.error ? label(part.error, "meta", { color: "status-warning", wrap: true }) : null,
        part.diff !== undefined
          ? changedCode({
              key: key + "-diff" + (at || ""),
              diff: part.diff,
              shown: part.shown,
              more: (shown) => {
                part.shown = shown;
              },
            })
          : null,
      ]),
    };
  }

  function choiceRow(entry, width) {
    const { choices } = entry;
    const shown = describe(
      entry,
      choices.map(({ value }) => value),
    );
    const key = "sync-conflict-" + entry.key;
    const picking = key + "-choices";
    const busy = !!pending || !ctx.connected;
    const isOpen = !busy && open === picking;
    openDrawn ||= isOpen;
    const picker = selectTrigger({
      key: picking,
      title: shown.title,
      valueText: t("choice.pick"),
      tooltip: false,
      compact: true,
      open: isOpen,
      disabled: busy,
      onPress: () => {
        open = isOpen ? null : picking;
      },
    });
    const versions = () =>
      choices.map(({ id, from, at: time, inForce, ...choice }, at) => {
        const value =
          "value" in choice
            ? shown.texts[at]
            : t(KINDS[kindOf(entry)]?.removed ?? "change.removed");
        return menuItem({
          key: "sync-choice-" + entry.key + "-" + id,
          title: value ?? from,
          detail: [value && from, ago(time)].filter(Boolean).join(" · "),
          trailing: inForce ? [label(t("choice.inUse"), "meta", { shrink: false })] : [],
          onPress: () =>
            run("choose", {
              key: entry.key,
              choice: id,
              over: choices.map((other) => other.id).filter((other) => other !== id),
            }),
        });
      });
    const computers = new Set(choices.map(({ of }) => of)).size;
    const narrow = width < NARROW;
    const lines = (shown.lines ?? []).map(({ title, texts }) => {
      const sides = choices.flatMap(({ from }, at) => (texts[at] ? [from + " " + texts[at]] : []));
      return label(breakable(title + ": " + sides.join(" · ")), "meta", { wrap: true });
    });
    for (const [at, { from }] of choices.entries()) {
      const calls = shown.calls?.[at];
      if (calls) lines.push(label(from + ": " + calls, "meta", { wrap: true }));
    }
    const others = choices.filter(({ inForce }) => !inForce);
    const files =
      kindOf(entry) === "extensions" && !shown.texts.length
        ? codeOf(
            key,
            others.map(({ id, from }) => ({
              asked: { key: entry.key, choice: id },
              title: others.length > 1 && from,
            })),
          )
        : null;
    return entryRow(key, entry, shown, {
      detail: label(
        computers > 2 ? t("choice.several", { count: computers }) : t("choice.both"),
        "meta",
        { color: "status-warning", truncate: true },
      ),
      trailing: row({ gap: 6, align: "center", shrink: false }, [
        narrow ? null : files?.toggle,
        picker,
        isOpen
          ? anchored(
              {
                anchor: picking,
                side: "bottom",
                align: "end",
                gap: 6,
                focusReturn: picking,
                onDismiss: () => {
                  open = null;
                },
              },
              [menu({ key: "sync-versions", width: 280, label: shown.title }, versions())],
            )
          : null,
      ]),
      below: [narrow && files?.toggle, ...lines, ...(files?.panels ?? [])].filter(Boolean),
      separate: true,
    });
  }

  function approvalRow(entry, width) {
    const { approval, title } = entry;
    const key = "sync-approval-" + entry.key;
    const calls = approval.runs ?? (approval.sends && [approval.sends]);
    const files = calls
      ? {
          panels: [
            changedCode({
              key: key + "-calls",
              diff: breakable([...calls, ...(approval.takes ?? [])].join("\n")),
              shown: Infinity,
            }),
          ],
        }
      : codeOf(key, [{ asked: { key: entry.key, hash: approval.hash } }]);
    const busy = !!pending || !ctx.connected;
    const narrow = width < NARROW;
    const needed = label(t("approval.needed"), "meta", { color: "status-warning", shrink: false });
    const inline = { w: "full", minW: 0, gap: 4 };
    const from = (name) => [
      label(name, "meta", { truncate: true, minW: 0 }),
      label("· " + ago(approval.at), "meta", { shrink: false }),
    ];
    const actions = row({ gap: 6, shrink: false }, [
      files.toggle,
      button({
        key: key + "-approve",
        title: t("approval.approve"),
        tooltip: t("approval.from", { title, name: approval.from }),
        primary: true,
        compact: true,
        disabled: busy,
        onPress: () => approve([entry]),
      }),
    ]);
    return entryRow(key, entry, describe(entry, []), {
      detail: col({ w: "full", gap: 2 }, [
        ...(narrow
          ? [needed, row(inline, from(approval.from))]
          : [row(inline, [needed, ...from("· " + approval.from)])]),
        label(runsAs(approval), "meta", { key: key + "-as", wrap: true }),
      ]),
      trailing: narrow ? null : actions,
      below: (calls
        ? [...files.panels, narrow && actions]
        : [narrow && actions, ...files.panels]
      ).filter(Boolean),
      separate: true,
    });
  }

  function approve(shown) {
    const approvals = shown.map(({ key, approval: { hash } }) => ({ key, hash }));
    run("approve", { approvals });
  }

  function heldRow(entry, width) {
    const key = "sync-held-" + entry.key;
    const add =
      entry.needs &&
      button({
        key: key + "-values",
        title: t("values.add"),
        compact: true,
        disabled: !ctx.connected,
        onPress: () => {
          giving = { entry, anchor: key + "-values", values: {} };
        },
      });
    const narrow = width < NARROW;
    return entryRow(key, entry, describe(entry, []), {
      detail: label(breakable(entry.reason), "meta", { color: "status-warning", wrap: true }),
      trailing: narrow ? null : add,
      below: narrow && add ? [add] : [],
      separate: true,
    });
  }

  function giveValues() {
    const { entry, values, id } = giving;
    if (id || !ctx.connected || !Object.keys(values).length) return;
    const name = entry.key.slice(entry.key.indexOf("/") + 1);
    giving.id = invoke("mcp-servers.giveValues", { name, version: entry.needs.hash, values });
  }

  function valuesDialog(chrome) {
    const { entry, anchor, values, id, error } = giving;
    const cancel = () => {
      giving = null;
    };
    return dialog(
      {
        modalKey: "sync-values",
        key: "sync-values-dialog",
        title: t("values.title", entry),
        width: Math.min(420, chrome.width - 40),
        maxH: chrome.height - 40,
        scrollY: true,
        focusReturn: anchor,
        onDismiss: cancel,
        pending: !!id,
        cancelKey: "sync-values-cancel",
        cancelTitle: t("offer.cancel"),
        submit: {
          key: "sync-values-save",
          title: t("values.save"),
          disabled: !ctx.connected || !Object.keys(values).length,
          onPress: giveValues,
        },
      },
      [
        label(breakable(entry.needs.sends ?? entry.needs.runs.join("\n")), "reference", {
          key: "sync-values-for",
          wrap: true,
        }),
        ...entry.needs.values.map((name, at) =>
          col({ key: "sync-value-of-" + name, w: "full", gap: 6, shrink: false }, [
            label(breakable(name), "section", { wrap: true }),
            textField({
              id: "sync-value-" + name,
              name,
              placeholder: "",
              secure: true,
              keepText: true,
              autoFocus: at === 0,
              onChange: ({ text }) => {
                if (text) values[name] = text;
                else delete values[name];
              },
            }),
          ]),
        ),
        error ? fieldError("sync-values-error", error) : null,
      ],
    );
  }

  function separateRow(entry) {
    const key = "sync-separate-" + entry.key;
    return entryRow(key, entry, describe(entry, []), {
      detail: label(t("entry.isSeparate", { name: here() }), "meta", { truncate: true }),
      trailing: button({
        key: key + "-share",
        title: t("entry.share"),
        compact: true,
        disabled: !!pending || !ctx.connected,
        onPress: () => run("separate", { key: entry.key, separate: false }),
      }),
    });
  }

  function changeRow(change, narrow) {
    const shown = describe(change, [change.before, change.after]);
    const [before, after] = shown.texts;
    const kind = kindOf(change);
    const changed = () => {
      if (kind !== "settings") {
        if (!("after" in change)) return t(KINDS[kind].removed);
        if (!("before" in change)) return t("change.added");
        if (kind === "extensions") return extensionText(change.before, change.after);
        if (shown.calls) return t("change.to", { value: shown.calls[1] });
        if (shown.lines?.length === 1) {
          const [{ title, texts }] = shown.lines;
          return title + (texts[0] === texts[1] ? "" : ": " + texts.join(" → "));
        }
      }
      if (after) return before ? before + " → " + after : t("change.to", { value: after });
      if (!("after" in change)) return t("change.to", { value: t("value.default") });
      return shown.lines?.map(({ title }) => title).join(", ") || t("change.changed");
    };
    const text = safely(changed, t("change.changed"));
    const when =
      "· " + [ago(change.at), change.undone && t("change.undone")].filter(Boolean).join(" · ");
    const what = label(text, "meta", { truncate: true, minW: 0 });
    const from = (name) => [
      label(name, "meta", { truncate: true, minW: 0, maxW: 240 }),
      label(when, "meta", { shrink: false }),
    ];
    const inline = { w: "full", minW: 0, gap: 4 };
    return entryRow("sync-change-" + change.id, change, shown, {
      detail: narrow
        ? col({ w: "full", gap: 2 }, [what, row(inline, from(change.from))])
        : row(inline, [what, ...from("· " + change.from)]),
      undo: change.undoable && change.id,
      separate: !ctx.sync.separate.some(({ key }) => key === change.key),
    });
  }

  function machineOf({ choices = [], approval, from = approval?.from }) {
    const { machines } = ctx.sync;
    const names = [from, ...choices.map((choice) => choice.from)];
    return (machines.find(({ name }) => names.includes(name)) ?? machines[0]).machine;
  }

  function entries(machine, width) {
    const { choices, held, separate, changes } = ctx.sync;
    const mine = (all) => all.filter((entry) => machineOf(entry) === machine);
    const approvals = mine(held).filter(({ approval }) => approval);
    const history = approvals.length ? [] : mine(changes);
    const most = recent[machine] ?? RECENT;
    const more = (key, title, count) =>
      button({
        key: key + "-" + machine,
        title,
        quiet: true,
        compact: true,
        onPress: () => {
          recent[machine] = count;
        },
      });
    return [
      ...mine(choices).map((entry) => choiceRow(entry, width)),
      ...approvals.map((entry) => approvalRow(entry, width)),
      approvals.length > 1
        ? row({ key: "sync-approve-all-" + machine, w: "full", pb: 10, justify: "end" }, [
            button({
              key: "sync-approve-all-of-" + machine,
              title: t("approval.all"),
              compact: true,
              disabled: !!pending || !ctx.connected,
              onPress: () => approve(approvals),
            }),
          ])
        : null,
      ...mine(held)
        .filter(({ approval }) => !approval)
        .map((entry) => heldRow(entry, width)),
      ...mine(separate).map(separateRow),
      ...history.slice(0, most).map((change) => changeRow(change, width < NARROW)),
      ...(history.length > RECENT
        ? [
            row({ key: "sync-more-" + machine, w: "full", pl: 26, pb: 10, gap: 4 }, [
              history.length > most ? more("sync-show-more", t("changes.more"), most + MORE) : null,
              most > RECENT ? more("sync-show-fewer", t("changes.fewer"), RECENT) : null,
            ]),
          ]
        : []),
    ];
  }

  const peerOf = (machine) =>
    machine && ctx.sync?.machines.find((peer) => peer.machine === machine);

  function waiting(machine) {
    const mine = (item) => machineOf(item) === machine;
    return [...ctx.sync.choices.filter(mine), ...ctx.sync.held.filter(mine)];
  }

  function indicator({ key, machine }) {
    if (!peerOf(machine)) return null;
    const count = waiting(machine).length;
    return count
      ? tooltip({ text: t("review.count", { count }) }, [
          box({
            key: key + "-sync-dot",
            w: 8,
            h: 8,
            radius: 4,
            fill: "status-warning",
            shrink: false,
          }),
        ])
      : null;
  }

  function controls({ key, machine, name: called, linked }, { anchor, narrow } = {}) {
    const peer = peerOf(machine);
    if (!ctx.sync || (!peer && !linked)) return [];
    const count = peer ? waiting(machine).length : 0;
    const title = count ? t("review.count", { count }) : t("review.history");
    const openKey = key + "-sync-open";
    const busy = !!pending || !ctx.connected;
    const ink = count ? "status-warning" : "text-weak";
    const away = peer?.state === "away";
    const inPopover = anchor !== undefined;
    const activity =
      peer &&
      row(
        {
          key: openKey,
          role: "button",
          label: title,
          focusable: true,
          ml: -8,
          minW: 0,
          h: 28,
          px: 8,
          gap: 5,
          align: "center",
          radius: radius.md,
          hover: "surface-hover",
          press: "surface-press",
          onPress: () => {
            dismiss();
            review = { machine, anchor: anchor ?? openKey };
          },
        },
        [
          count
            ? box({ w: 6, h: 6, radius: 3, fill: ink, shrink: false })
            : glyph("clock", ink, 14),
          label(title, "meta", { weight: 500, color: ink, truncate: true, minW: 0 }),
          glyph("right", ink, 12),
        ],
      );
    const beside = !narrow && activity;
    const state = away
      ? label(t("state.away"), "meta", { key: key + "-sync-state", shrink: false })
      : null;
    const name = label(t("sync.title"), "control", {
      color: "text-weak",
      shrink: false,
      grow: beside ? 0 : 1,
    });
    return [
      divider(),
      row(
        { key: key + "-sync", w: "full", h: inPopover ? control.h : 43, gap: 8, align: "center" },
        [
          beside || null,
          beside ? box({ grow: 1 }) : null,
          ...(beside ? [state, name] : [name, state]),
          settingsSwitch({
            key: key + "-sync-switch",
            title: t("sync.title"),
            checked: !!peer,
            disabled: busy,
            onPress: () => {
              dismiss();
              const target = anchor ?? key + "-sync-switch";
              if (peer) review = { machine, anchor: target, stop: true };
              else compare(machine, called, target);
            },
          }),
        ],
      ),
      narrow && activity ? row({ w: "full", pb: 8 }, [activity]) : null,
      peer?.state === "stopped"
        ? row({ key: key + "-sync-reason", w: "full", pb: inPopover ? 0 : 12 }, [
            label(peer.reason, "meta", { color: "status-warning", wrap: true, grow: 1, minW: 0 }),
          ])
        : null,
    ];
  }

  function activityDialog(chrome, peer) {
    const { machine, anchor, error } = review;
    if (review.stop)
      return confirmDialog({
        key: "sync-stop",
        title: t("review.stop", { name: peer.name }),
        message: error ?? t("review.stays"),
        focusReturn: anchor,
        confirmTitle: t("review.turnOff"),
        confirmSymbol: null,
        danger: false,
        disabled: !!pending,
        confirmDisabled: !ctx.connected,
        onCancel: close,
        onConfirm: () => run("disable", { machine }, peer.name),
      });
    const width = Math.min(680, chrome.width - 40);
    const listed = entries(machine, width - 40);
    return dialog(
      {
        modalKey: "sync-activity",
        key: "sync-activity",
        title: t("sync.activity", { name: peer.name }),
        focusReturn: anchor,
        onDismiss: close,
        width,
        maxH: chrome.height - 40,
        scrollY: true,
      },
      [
        error ? fieldError("sync-review-error", error) : null,
        listed.length
          ? col({ w: "full", shrink: false }, listed)
          : label(t("state.quiet"), "control"),
      ],
    );
  }

  function render(chrome) {
    if (review && !peerOf(review.machine)) close();
    const needed = giving && ctx.sync?.held.find(({ key }) => key === giving.entry.key)?.needs;
    if (JSON.stringify(needed) !== JSON.stringify(giving?.entry.needs)) giving = null;
    if (giving) return valuesDialog(chrome);
    if (review) {
      openDrawn = false;
      const result = activityDialog(chrome, peerOf(review.machine));
      if (!openDrawn) open = null;
      return result;
    }
    if (!offer) return null;
    const { machine, name, anchor, preview, prefer, error } = offer;
    const differs = !!preview?.differing.length;
    const busy = !!pending || !ctx.connected;
    const width = Math.min(420, chrome.width - 40);
    const half = (width - 48) / 2;
    const title = thisComputer() || t("computer.title");
    const countText = (counts) =>
      ["settings", "extensions", "projects", "mcp-servers", "automations", "bots"]
        .filter((kind) => counts[kind])
        .map((kind) => t("offer." + kind, { count: counts[kind] }))
        .join(", ") || t("offer.settings", { count: 0 });
    const computer = (key, called, counts, reading) =>
      col({ key, w: "full", py: 8, gap: 2 }, [
        label(called, "control", { color: "text-strong", truncate: true }),
        reading
          ? shimmer({ shrink: false }, [label(t("offer.reading"), "meta")])
          : counts
            ? label(countText(counts), "meta", { wrap: true })
            : null,
      ]);
    return dialog(
      {
        modalKey: "sync-offer",
        key: "sync-dialog",
        title: t("offer.title", { name }),
        width,
        maxH: chrome.height - 40,
        scrollY: true,
        focusReturn: anchor,
        onDismiss: close,
        pending: !!pending,
        cancelKey: "sync-cancel",
        cancelTitle: t("offer.cancel"),
        submit: error
          ? {
              key: "sync-retry",
              title: t("offer.retry"),
              disabled: busy,
              onPress: () => compare(machine, name, anchor),
            }
          : {
              key: "sync-enable",
              title: t("offer.sync"),
              disabled: busy || !preview,
              onPress: () => run("enable", { machine, ...(differs ? { prefer } : {}) }),
            },
      },
      error
        ? [fieldError("sync-offer-error", error)]
        : [
            col({ w: "full", shrink: false }, [
              computer("sync-offer-here", title, preview?.here),
              divider(),
              computer("sync-offer-there", name, preview?.there, !preview),
            ]),
            differs
              ? col({ key: "sync-offer-prefer", w: "full", gap: 6, shrink: false }, [
                  label(t("offer.prefer"), "meta"),
                  row({ w: "full" }, [
                    segments(
                      [
                        { key: "here", title, maxW: half },
                        { key: "there", title: name, maxW: half },
                      ],
                      prefer,
                      (side) => {
                        if (!pending) offer.prefer = side;
                      },
                      "sync-prefer",
                    ),
                  ]),
                ])
              : null,
            label(t("offer.stays"), "hint", { key: "sync-offer-stays", wrap: true }),
          ],
    );
  }

  return { receive, close, disconnect, controls, indicator, render };
};
