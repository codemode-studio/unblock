const {
  anchored,
  button,
  col,
  dialog,
  divider,
  fieldError,
  iconButton,
  keymap,
  label,
  menu,
  menuItem,
  row,
  segments,
  settingsSwitch,
  shimmer,
} = require("./view");
const rpc = require("./rpc");
const strings = require("./sync-strings");
const { ago } = require("./time");

const RECENT = 3;
const MORE = 20;
const NARROW = 560;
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

/** What a linked computer's card shows about syncing setup with it, from `ctx.sync`. */
module.exports = function createSync({ invoke, ctx, tile, thisComputer, fail }) {
  let themes = null;
  let themesKey = null;
  let pending = null;
  let offer = null;
  let open = null;
  let openDrawn = false;
  let recent = {};

  const here = () => thisComputer() || t("computer.this");

  function close() {
    offer = open = null;
    recent = {};
  }

  function disconnect() {
    close();
    pending = themes = themesKey = null;
  }

  function run(action, input, name) {
    if (pending || !ctx.connected) return;
    open = null;
    pending = { id: invoke("sync." + action, input), action, name, offer };
  }

  function receive(frame) {
    if (frame.id === themesKey) {
      themesKey = null;
      themes = Array.isArray(frame.result) ? frame.result : [];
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
    const { action, name, offer: asked } = pending;
    pending = null;
    if (frame.error) {
      const reason = rpc.reason(frame.error, t("failed." + action));
      if (!asked || asked !== offer) fail(reason);
      else if (asked.preview.differing.length) offer.error = reason;
      else reread(reason);
    } else if (action === "enable") offer = null;
    else if (frame.result.there === "unreachable") fail(t("off.unreachable", { name }));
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
    const id = /^settings\/(?:user|space)\/(.+)$/.exec(entry.key)?.[1];
    const setting = id && ctx.describeSetting(id);
    const shown = { title: entry.title, symbol: setting?.symbol ?? "settings", texts: [] };
    const words = (write) => values.map((value) => (value === undefined ? null : write(value)));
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
          label(title, "control", { color: "text-strong", truncate: true }),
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

  function choiceRow(entry, width) {
    const { choices } = entry;
    const shown = describe(
      entry,
      choices.map(({ value }) => value),
    );
    const text = (at) => ("value" in choices[at] ? shown.texts[at] : t("value.default"));
    const computers = new Set(choices.map(({ of }) => of)).size;
    const named = new Set(choices.map(({ from }) => from)).size === choices.length;
    const narrow = width < NARROW;
    const maxW = Math.floor((narrow ? width - 42 : width * 0.6) / choices.length) - 2;
    const picker = segments(
      choices.map(({ id, from, at: time }, at) => ({
        key: id,
        title: text(at) ?? from,
        detail: text(at) ? from : named ? "" : ago(time),
        maxW,
      })),
      choices.find(({ inForce }) => inForce)?.id,
      (choice) =>
        run("choose", {
          key: entry.key,
          choice,
          over: choices.map(({ id }) => id).filter((id) => id !== choice),
        }),
      "sync-choice-" + entry.key,
      true,
    );
    const lines = (shown.lines ?? []).map(({ title, texts }) => {
      const sides = choices.flatMap(({ from }, at) => (texts[at] ? [from + " " + texts[at]] : []));
      return label(title + ": " + sides.join(" · "), "meta", { wrap: true });
    });
    return entryRow("sync-conflict-" + entry.key, entry, shown, {
      detail: label(
        computers > 2 ? t("choice.several", { count: computers }) : t("choice.both"),
        "meta",
        { color: "status-warning", truncate: true },
      ),
      trailing: narrow ? null : picker,
      below: narrow ? [picker, ...lines] : lines,
      separate: true,
    });
  }

  function heldRow(entry) {
    return entryRow("sync-held-" + entry.key, entry, describe(entry, []), {
      detail: label(entry.reason, "meta", { color: "status-warning", wrap: true }),
      separate: true,
    });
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
    const text = after
      ? before
        ? before + " → " + after
        : t("change.to", { value: after })
      : !("after" in change)
        ? t("change.to", { value: t("value.default") })
        : shown.lines?.map(({ title }) => title).join(", ") || t("change.changed");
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

  /** The card a choice or change goes on: the computer it names, or the first. */
  function cardOf({ choices = [], from }) {
    const { machines } = ctx.sync;
    const names = [from, ...choices.map((choice) => choice.from)];
    return (machines.find(({ name }) => names.includes(name)) ?? machines[0]).machine;
  }

  function entries(machine, width) {
    const { choices, held, separate, changes } = ctx.sync;
    const mine = (all) => all.filter((entry) => cardOf(entry) === machine);
    const history = mine(changes);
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
      ...mine(held).map(heldRow),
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

  function section({ key, machine, name, linked }, width) {
    const peer = peerOf(machine);
    if (!ctx.sync || (!peer && !linked)) return [];
    const listed = peer ? entries(machine, width) : [];
    const state =
      peer?.state === "away"
        ? t("state.away")
        : peer?.state === "on" && !listed.length
          ? t("state.quiet")
          : null;
    return [
      divider(),
      row({ key: key + "-sync", w: "full", h: 43, gap: 10, align: "center" }, [
        label(t("sync.title"), "control", { color: "text-strong", grow: 1, minW: 0 }),
        state ? label(state, "meta", { key: key + "-sync-state", shrink: false }) : null,
        settingsSwitch({
          key: key + "-sync-switch",
          title: t("sync.title"),
          checked: !!peer,
          disabled: !!pending || !ctx.connected,
          onPress: () =>
            peer ? run("disable", { machine }, name) : compare(machine, name, key + "-sync-switch"),
        }),
      ]),
      peer?.state === "stopped"
        ? row({ key: key + "-sync-reason", w: "full", pb: 12 }, [
            label(peer.reason, "meta", { color: "status-warning", wrap: true, grow: 1, minW: 0 }),
          ])
        : null,
      ...listed,
    ];
  }

  /** Drawn after every card, so a menu whose row is gone closes here. */
  function render(chrome) {
    if (!openDrawn) open = null;
    openDrawn = false;
    if (!offer) return null;
    const { machine, name, anchor, preview, prefer, error } = offer;
    const differs = !!preview?.differing.length;
    const busy = !!pending || !ctx.connected;
    const width = Math.min(420, chrome.width - 40);
    const half = (width - 48) / 2;
    const title = thisComputer() || t("computer.title");
    const computer = (key, called, counts, reading) =>
      row({ key, w: "full", h: 32, gap: 12, align: "center" }, [
        label(called, "control", { color: "text-strong", grow: 1, minW: 0, truncate: true }),
        reading
          ? shimmer({ shrink: false }, [label(t("offer.reading"), "control")])
          : counts
            ? label(t("offer.settings", { count: counts.settings ?? 0 }), "control", {
                shrink: false,
              })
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
        footer: [
          button({ key: "sync-cancel", title: t("offer.cancel"), compact: true, onPress: close }),
          error
            ? button({
                key: "sync-retry",
                title: t("offer.retry"),
                primary: true,
                compact: true,
                disabled: busy,
                onPress: () => compare(machine, name, anchor),
              })
            : button({
                key: "sync-enable",
                title: t("offer.sync"),
                primary: true,
                compact: true,
                disabled: busy || !preview,
                onPress: () => run("enable", { machine, ...(differs ? { prefer } : {}) }),
              }),
        ],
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
                        offer.prefer = side;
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

  return { receive, close, disconnect, section, on: (machine) => !!peerOf(machine), render };
};
