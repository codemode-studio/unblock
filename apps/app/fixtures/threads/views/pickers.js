const {
  agentIcon,
  anchored,
  box,
  col,
  icon,
  label,
  menu,
  menuItem,
  radius,
  row,
  textField,
} = require("./view");

const access = [
  { mode: "approval-required", symbol: "ask", title: "Ask for approval" },
  { mode: "auto-accept-edits", symbol: "accept-edits", title: "Accept edits" },
  { mode: "auto", symbol: "access", title: "Approve for me" },
  { mode: "full-access", symbol: "full-access", title: "Full access", warning: true },
];

const picks = new Map();
let open = null;
let tab = "favorites";
let query = "";
const favorites = ["claude-opus-5-5", "claude-sonnet-5-5", "gpt-6.3-astra", "grok-4.6"];

function short(name) {
  return name.replace(/^Claude /, "");
}

function effortsOf(model) {
  const effort = model?.capabilities?.optionDescriptors?.find((d) => d.id === "effort");
  const injected = new Set(effort?.promptInjectedValues ?? []);
  return (effort?.options ?? []).filter(
    (option) => !injected.has(option.id) && option.id !== "xhigh",
  );
}

function pickOf(thread, providers) {
  let pick = picks.get(thread.threadId);
  if (!pick) {
    const { instanceId, model: slug } = thread.modelSelection;
    const provider = providers.find((p) => p.id === instanceId) ?? providers[0];
    const model = provider.models.find((m) => m.slug === slug) ?? provider.models[0];
    const effort = effortsOf(model).find((option) => option.isDefault) ?? effortsOf(model)[0];
    pick = {
      provider: provider.id,
      slug: model.slug,
      effort: effort?.id,
      mode: thread.runtimeMode,
    };
    picks.set(thread.threadId, pick);
  }
  return pick;
}

function close() {
  open = null;
  query = "";
}

function toggle(name) {
  if (open === name) return close();
  open = name;
  query = "";
}

function modelRow(entry, pick, shortcut, showIcon, onPick) {
  const { provider, model } = entry;
  const selected = pick.slug === model.slug;
  return row(
    {
      key: "model-" + model.slug,
      role: "menuitemradio",
      label: short(model.name),
      selected,
      focusable: true,
      onPress: () => onPick(entry),
      w: "full",
      h: 30,
      shrink: false,
      px: 10,
      gap: 8,
      align: "center",
      radius: radius.md,
      fill: selected ? "surface-hover" : undefined,
      hover: "surface-hover",
    },
    [
      showIcon ? agentIcon(provider.driver, 13) : null,
      label(short(model.name), "control", {
        color: "text-strong",
        weight: selected ? 500 : 400,
        truncate: true,
      }),
      selected ? icon("check", "text-interactive", 13) : null,
      box({ grow: 1 }),
      favorites.includes(model.slug) && !showIcon ? icon("starred", "status-warning", 12) : null,
      shortcut ? label(shortcut, "reference", { size: 11, lineHeight: 14 }) : null,
    ],
  );
}

function railButton(key, child, selected, title) {
  return row(
    {
      key: "rail-" + key,
      role: "tab",
      label: title,
      selected,
      focusable: true,
      onPress: () => {
        tab = key;
      },
      w: 32,
      h: 32,
      center: true,
      radius: radius.lg,
      fill: selected ? "surface-press" : undefined,
      hover: "surface-hover",
    },
    [child],
  );
}

function effortControl(model, pick) {
  const options = effortsOf(model);
  if (!options.length) return box({ grow: 1 });
  return row(
    { key: "effort", grow: 1, pad: 4, fill: "bg-weak", radius: radius.lg, role: "radiogroup" },
    options.map((option) => {
      const selected = pick.effort === option.id;
      return row(
        {
          key: "effort-" + option.id,
          role: "radio",
          label: option.label,
          selected,
          focusable: true,
          onPress: () => {
            pick.effort = option.id;
          },
          grow: 1,
          h: 24,
          center: true,
          radius: radius.md,
          fill: selected ? "surface-2" : undefined,
          shadow: selected ? "raised" : undefined,
          hover: selected ? undefined : "surface-hover",
        },
        [
          label(option.label, "meta", {
            color: selected ? "text-strong" : "text-weak",
            weight: selected ? 500 : 400,
          }),
        ],
      );
    }),
  );
}

function modelMenu(thread, providers, pick) {
  const entries = providers.flatMap((provider) =>
    provider.models.map((model) => ({ provider, model })),
  );
  const shown = (
    tab === "favorites"
      ? favorites.map((slug) => entries.find((e) => e.model.slug === slug)).filter(Boolean)
      : entries.filter((e) => e.provider.id === tab)
  ).filter((e) => !query || e.model.name.toLowerCase().includes(query.toLowerCase()));
  const provider = providers.find((p) => p.id === tab);
  const current = entries.find((e) => e.model.slug === pick.slug);
  const choose = ({ provider: chosen, model }) => {
    pick.provider = chosen.id;
    pick.slug = model.slug;
    const options = effortsOf(model);
    if (!options.some((option) => option.id === pick.effort))
      pick.effort = (options.find((option) => option.isDefault) ?? options[0])?.id;
    close();
  };
  return col(
    {
      key: "model-menu",
      role: "dialog",
      label: "Model",
      w: 380,
      fill: "surface-floating",
      radius: radius.panel,
      shadow: "floating",
      clip: true,
    },
    [
      row({ w: "full" }, [
        col(
          {
            key: "model-rail",
            role: "tablist",
            w: 48,
            py: 10,
            gap: 6,
            align: "center",
            shrink: false,
          },
          [
            railButton(
              "favorites",
              icon("star", "text-weak", 15),
              tab === "favorites",
              "Favorites",
            ),
            ...providers.map((p) =>
              railButton(p.id, agentIcon(p.driver, 16), tab === p.id, p.name),
            ),
          ],
        ),
        box({ w: 1, fill: "border-weak", shrink: false }),
        col({ grow: 1, minW: 0, pad: 6, gap: 1 }, [
          row({ w: "full", h: 34, px: 10, gap: 8, align: "center", shrink: false }, [
            icon("find", "text-weaker", 14),
            col({ grow: 1, minW: 0 }, [
              textField({
                id: "model-search",
                placeholder: provider ? "Search " + provider.name + " models" : "Search favorites",
                onChange: ({ text }) => {
                  query = text;
                },
              }),
            ]),
          ]),
          box({ w: "full", h: 1, fill: "border-weak", shrink: false }),
          box({ h: 4, shrink: false }),
          ...shown.map((entry, i) =>
            modelRow(entry, pick, i < 4 ? "Ctrl " + (i + 1) : null, tab === "favorites", choose),
          ),
          shown.length
            ? null
            : row({ w: "full", h: 30, px: 10, align: "center" }, [
                label("No models match", "control", { color: "text-weaker" }),
              ]),
        ]),
      ]),
      box({ w: "full", h: 1, fill: "border-weak", shrink: false }),
      row({ w: "full", py: 8, px: 10, gap: 8, align: "center" }, [
        effortControl(current?.model, pick),
        row(
          {
            key: "mode",
            role: "button",
            label: "Mode",
            focusable: true,
            h: 32,
            pl: 10,
            pr: 8,
            gap: 5,
            align: "center",
            radius: radius.lg,
            fill: "surface-hover",
            shadow: "raised",
            hover: "surface-2",
          },
          [
            icon("mode", "text-weak", 12),
            label("Standard", "meta", { color: "text-weak" }),
            row({ w: 10, h: 10, center: true, rotate: 90 }, [icon("right", "text-weaker", 10)]),
          ],
        ),
      ]),
    ],
  );
}

function accessMenu(pick) {
  return menu(
    { key: "access-menu", width: 220, label: "Access" },
    access.map((level) => {
      const current = pick.mode === level.mode;
      return menuItem({
        key: "access-" + level.mode,
        symbol: level.symbol,
        title: level.title,
        warning: level.warning,
        marked: current,
        onPress: () => {
          pick.mode = level.mode;
          close();
        },
      });
    }),
  );
}

function popover(anchor, align, child) {
  return anchored({ anchor, side: "top", align, gap: 6, onDismiss: close }, [child]);
}

function controls(thread, providers) {
  const pick = pickOf(thread, providers);
  const entry = providers
    .flatMap((provider) => provider.models.map((model) => ({ provider, model })))
    .find((e) => e.model.slug === pick.slug);
  const level = access.find((a) => a.mode === pick.mode) ?? access[2];
  const effort = effortsOf(entry?.model).find((option) => option.id === pick.effort);
  return {
    access: row(
      {
        key: "access",
        role: "button",
        label: "Access: " + level.title,
        focusable: true,
        onPress: () => toggle("access"),
        w: 28,
        h: 28,
        center: true,
        radius: radius.md,
        fill: open === "access" ? "surface-press" : undefined,
        hover: "surface-hover",
      },
      [icon(level.symbol, level.warning ? "status-warning" : "text-weak", 15)],
    ),
    model: row(
      {
        key: "model",
        role: "button",
        label: "Model: " + short(entry?.model.name ?? pick.slug),
        focusable: true,
        onPress: () => toggle("model"),
        h: 28,
        px: 8,
        gap: 6,
        radius: radius.md,
        align: "center",
        fill: open === "model" ? "surface-press" : undefined,
        hover: "surface-hover",
      },
      [
        agentIcon(entry?.provider.driver, 15),
        label(short(entry?.model.name ?? pick.slug), "control"),
        effort ? label(effort.label, "control", { color: "text-weaker" }) : null,
      ],
    ),
    overlay:
      open === "model"
        ? popover("model", "end", modelMenu(thread, providers, pick))
        : open === "access"
          ? popover("access", "start", accessMenu(pick))
          : null,
  };
}

module.exports = { controls };
