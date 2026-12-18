const {
  agentIcon,
  control,
  selection,
  tabSize,
  track,
  anchored,
  box,
  button,
  col,
  dragHandle,
  feedback,
  icon,
  keymap,
  label,
  layer,
  menu,
  menuLayout,
  menuDivider,
  menuItem,
  menuRow,
  motion,
  radius,
  reveal,
  row,
  shortcuts,
  textField,
} = require("./view");

const access = [
  { mode: "approval-required", symbol: "ask", title: "Ask for approval" },
  { mode: "auto-accept-edits", symbol: "accept-edits", title: "Accept edits" },
  { mode: "auto", symbol: "access", title: "Approve for me" },
  { mode: "full-access", symbol: "full-access", title: "Full access", warning: true },
];

const limit = 9;
const pickerWidth = 412;
const footerPad = 12;
const footerGap = 10;
const optionWidth = (pickerWidth - 2 * footerPad - footerGap) / 2;
const catalogRows = 9;
const rowPitch = 31;
const editPitch = 38;

let made = 0;
function preset(provider, slug, options) {
  made += 1;
  return { id: "preset-" + made, provider, slug, options };
}

let initial = [];
let presets = [];

function defaults() {
  return initial.map(({ provider, slug, options }) => preset(provider, slug, { ...options }));
}

function setDefaultPresets(values) {
  initial = values;
  presets = defaults();
}

const picks = new Map();
let open = null;
let sub = null;
let tab = "presets";
let query = "";
let searches = 0;
let dragging = null;
let floating = null;

function short(name) {
  return name.replace(/^Claude /, "");
}

function displayName(model, slug) {
  return short(model?.name ?? slug ?? "Choose model").replace(
    /^gpt-(\d+(?:\.\d+)?)-([a-z])/i,
    (_, version, letter) => "GPT-" + version + " " + letter.toUpperCase(),
  );
}

function entriesOf(providers) {
  return providers.flatMap((provider) => provider.models.map((model) => ({ provider, model })));
}

function entryOf(providers, providerId, slug) {
  const provider = providers.find((p) => p.id === providerId);
  const model = provider?.models.find((m) => m.slug === slug);
  return model ? { provider, model } : null;
}

function modelKeys(providers, prefix = "model-") {
  const counts = new Map();
  for (const provider of providers)
    for (const model of provider.models) counts.set(model.slug, (counts.get(model.slug) ?? 0) + 1);
  const byProvider = new Map();
  const used = new Set();
  for (const provider of providers) {
    const map = new Map();
    for (const model of provider.models) {
      if (model.slug === undefined) {
        map.set(model, "writer-default-" + provider.id);
        continue;
      }
      const base =
        counts.get(model.slug) > 1 ? prefix + provider.id + ":" + model.slug : prefix + model.slug;
      let key = base;
      for (let n = 2; used.has(key); n++) key = base + "#" + n;
      used.add(key);
      map.set(model, key);
    }
    byProvider.set(provider, map);
  }
  return {
    keyOf: (provider, model) => byProvider.get(provider)?.get(model) ?? prefix + model.slug,
    colliding: (slug) => (counts.get(slug) ?? 0) > 1,
  };
}

function descriptorsOf(model) {
  return model?.capabilities?.optionDescriptors ?? [];
}

function effortOf(model, values) {
  const descriptor = descriptorsOf(model).find(
    (d) =>
      d.type === "select" &&
      (d.id === "effort" || d.id === "reasoningEffort" || d.role === "reasoning"),
  );
  if (!descriptor) return { options: [] };
  const { id, currentValue, promptInjectedValues } = descriptor;
  const options = descriptor.options.filter((o) => !promptInjectedValues?.includes(o.id));
  const selected =
    options.find((o) => o.id === values[id]) ??
    options.find((o) => o.id === currentValue) ??
    options.find((o) => o.isDefault);
  return { id, options, selected };
}

function effortLabel(option) {
  if (option?.id === "xhigh") return "Extra High";
  if (option?.id === "persistent") return "Persistent";
  return option?.label;
}

function speedsOf(model) {
  const descriptors = descriptorsOf(model);
  const tier = descriptors.find((d) => d.id === "serviceTier" && d.type === "select");
  if (tier) {
    const inherited =
      tier.currentValue ?? tier.options.find((o) => o.isDefault)?.id ?? tier.options[0]?.id;
    return tier.options.map((option) => ({
      id: option.id,
      title: option.label,
      detail: option.description,
      standard: option.id === "default",
      on: (options) => (options.serviceTier ?? inherited) === option.id,
      set(options) {
        options.serviceTier = option.id;
      },
    }));
  }
  if (!descriptors.some((d) => d.id === "fastMode" && d.type === "boolean")) return [];
  return [
    {
      id: "standard",
      title: "Standard",
      standard: true,
      on: (options) => !options.fastMode,
      set(options) {
        delete options.fastMode;
      },
    },
    {
      id: "fast",
      title: "Fast",
      on: (options) => options.fastMode === true,
      set(options) {
        options.fastMode = true;
      },
    },
  ];
}

function ultracodeOf(model) {
  return descriptorsOf(model).find((d) => d.id === "ultracode" && d.type === "boolean");
}

function speedSymbol(speed) {
  return speed.standard ? "mode" : speed.id === "ultrafast" ? "ultrafast" : "fast";
}

function modeOf(model, options) {
  const speeds = speedsOf(model);
  const speed = speeds.find((s) => s.on(options));
  const ultracode = ultracodeOf(model);
  const extra = options.ultracode && ultracode?.label;
  return {
    speed,
    extra,
    words: [speed?.title, extra].filter(Boolean),
    symbols: [speed && speedSymbol(speed), extra && "ultracode"].filter(Boolean),
    offered: speeds.length > 0 || Boolean(ultracode),
  };
}

function fit(model, options, previous) {
  const effort = effortOf(model, options);
  const prior = previous && options[effortOf(previous, options).id];
  const level = effort.options.find((o) => o.id === prior) ?? effort.selected ?? effort.options[0];
  const ids = new Set(descriptorsOf(model).map((d) => d.id));
  const fitted = level ? { [effort.id]: level.id } : {};
  if (options.fastMode === true && ids.has("fastMode")) fitted.fastMode = true;
  if (options.ultracode === true && ids.has("ultracode")) fitted.ultracode = true;
  if (ids.has("serviceTier") && speedsOf(model).some((s) => s.id === options.serviceTier))
    fitted.serviceTier = options.serviceTier;
  return fitted;
}

function same(a, b) {
  const keys = new Set([...Object.keys(a.options), ...Object.keys(b.options)]);
  return (
    a.provider === b.provider &&
    a.slug === b.slug &&
    [...keys].every((key) => a.options[key] === b.options[key])
  );
}

function selectionOf(pick) {
  const options = Object.entries(pick.options)
    .filter(([, value]) => value !== undefined)
    .map(([id, value]) => ({ id, value }));
  return {
    modelSelection: pick.slug
      ? {
          instanceId: pick.provider,
          model: pick.slug,
          ...(options.length ? { options } : {}),
        }
      : null,
    runtimeMode: pick.mode,
  };
}

function pickOf(thread, providers, actions) {
  const saved = !actions && picks.get(thread.threadId);
  if (saved) return saved;
  const { instanceId, model, options } = thread.modelSelection ?? {};
  const pick = {
    provider: instanceId,
    slug: model,
    options: Object.fromEntries((options ?? []).map(({ id, value }) => [id, value])),
    mode: thread.runtimeMode ?? "approval-required",
  };
  if (!actions) {
    const entry = entryOf(providers, instanceId, model) ?? entriesOf(providers)[0];
    if (entry)
      apply(
        pick,
        { provider: entry.provider.id, slug: entry.model.slug, options: pick.options },
        providers,
      );
    picks.set(thread.threadId, pick);
  }
  return pick;
}

function apply(pick, chosen, providers) {
  const entry = entryOf(providers, chosen.provider, chosen.slug);
  if (!entry) return;
  pick.provider = entry.provider.id;
  pick.slug = entry.model.slug;
  pick.options = fit(entry.model, chosen.options);
}

function close() {
  open = null;
  sub = null;
  query = "";
}

function toggle(name) {
  if (open === name) return close();
  close();
  open = name;
}

function toggleSub(kind) {
  sub = sub === kind ? null : kind;
}

function traitsOf(model, options) {
  const saved = !model && (options.reasoningEffort ?? options.effort);
  const effort =
    typeof saved === "string" && saved
      ? effortLabel({ id: saved, label: saved[0].toUpperCase() + saved.slice(1) })
      : effortLabel(effortOf(model, options).selected);
  const { words, symbols } = modeOf(model, options);
  if (!model) {
    const { serviceTier, fastMode } = options;
    const fast = serviceTier === "priority" || (serviceTier == null && fastMode === true);
    if (fast || serviceTier === "default" || (serviceTier == null && fastMode === false)) {
      words.push(fast ? "Fast" : "Standard");
      symbols.push(fast ? "fast" : "mode");
    }
  }
  return { effort, symbols, summary: [effort, ...words].filter(Boolean).join(" · ") };
}

function shortcutLabel(index) {
  return index < limit ? keymap.label("modelPicker.jump." + (index + 1)) : "";
}

function section(title) {
  const props = { w: "full", h: 28, pt: 6, px: menuLayout.rowPad, align: "center", shrink: false };
  return row({ ...props, key: "section-" + title, enter: "none", exit: "none" }, [
    label(title, "section"),
  ]);
}

function chevron() {
  return icon("down", "text-weaker", 12);
}

function choiceRow({ key, title, selected, onPress, leading, trailing, inline }) {
  return row(
    {
      key,
      role: "menuitemradio",
      label: title,
      selected,
      focusable: true,
      onPress,
      enter: "none",
      exit: "none",
      w: "full",
      h: inline ? 32 : 30,
      shrink: false,
      px: menuLayout.rowPad,
      gap: 8,
      align: "center",
      radius: radius.md,
      fill: selected ? "surface-hover" : undefined,
      hover: "surface-hover",
    },
    [
      ...leading,
      selected ? icon("check", "text-interactive", 13) : null,
      inline ? null : box({ grow: 1 }),
      ...trailing,
    ],
  );
}

function presetRow(chosen, index, pick, providers) {
  const entry = entryOf(providers, chosen.provider, chosen.slug);
  if (!entry) return null;
  const name = short(entry.model.name);
  const { summary: traits } = traitsOf(entry.model, chosen.options);
  const selected = same(pick, chosen);
  return choiceRow({
    key: chosen.id,
    title: traits ? name + ", " + traits : name,
    selected,
    onPress() {
      apply(pick, chosen, providers);
      close();
    },
    leading: [
      agentIcon(entry.provider.driver, 14, entry.provider.id, entry.provider.accentColor),
      label(name, "control", { color: "text-strong", weight: selected ? 500 : 400 }),
      traits ? label(traits, "meta", { truncate: true }) : null,
    ],
    trailing: [label(shortcutLabel(index), "reference", { size: 11, lineHeight: 14 })],
  });
}

function modelRow(entry, pick, choose, withAgent, key, inline = false) {
  const { provider, model } = entry;
  const selected = pick.provider === provider.id && pick.slug === model.slug;
  const entryRow = choiceRow({
    key,
    title: short(model.name),
    inline,
    selected,
    onPress: () => choose(entry),
    leading: [
      withAgent || inline
        ? agentIcon(provider.driver, 14, provider.id, provider.accentColor)
        : null,
      label(short(model.name), "control", {
        color: "text-strong",
        weight: selected ? 500 : 400,
        grow: inline ? 1 : undefined,
        truncate: true,
      }),
    ],
    trailing: [withAgent ? label(provider.name, "meta") : null],
  });
  return selected && !withAgent ? reveal({ target: key }, [entryRow]) : entryRow;
}

function railButton(key, child, selected, title) {
  const node = row(
    {
      key: "rail-" + key,
      role: "tab",
      label: title,
      selected,
      focusable: true,
      onPress: () => {
        tab = key;
        sub = null;
        if (query) {
          query = "";
          searches++;
        }
      },
      w: tabSize,
      h: tabSize,
      center: true,
      radius: radius.md,

      hover: selected ? undefined : "surface-hover",
    },
    [selection("model-rail", selected), child],
  );
  return selected ? layer(-1, node) : node;
}

function optionSelect(key, title, value, symbols = [], width = optionWidth) {
  return select(key, title + ": " + value, { w: width, minW: 0, shrink: true, px: 10, gap: 7 }, [
    label(title, "control", { grow: 1, shrink: false }),
    ...symbols.map((symbol) => icon(symbol, "icon-base", 14)),
    label(value, "control", { color: "text-strong", weight: 500, minW: 0, truncate: true }),
  ]);
}

function optionItem(props) {
  return menuItem({ height: 30, active: props.marked, autoFocus: props.marked, ...props });
}

function effortMenu(key, effort, options, width, change) {
  return menu(
    { key: key + "-menu", width, label: "Effort" },
    effort.options.map((choice) =>
      optionItem({
        key: key + "-" + choice.id,
        title: effortLabel(choice),
        marked: effort.selected?.id === choice.id,
        onPress() {
          options[effort.id] = choice.id;
          change?.();
          sub = null;
        },
      }),
    ),
  );
}

function toggleGlyph(on) {
  return box({ w: 26, h: 16, radius: 8, shrink: false, fill: on ? "accent" : "surface-press" }, [
    box({ pin: { top: 2, left: on ? 12 : 2 }, w: 12, h: 12, radius: 6, fill: "text-strong" }),
  ]);
}

function modeMenu(key, model, options, width, change) {
  const speeds = speedsOf(model);
  const ultracode = ultracodeOf(model);
  return menu({ key, width, label: speeds.length ? "Speed" : "Mode" }, [
    ...speeds.map((speed) =>
      optionItem({
        key: key + "-" + speed.id,
        symbol: speedSymbol(speed),
        title: speed.title,
        detail: speed.detail,
        wrapDetail: true,
        marked: speed.on(options),
        onPress() {
          speed.set(options);
          change?.();
          sub = null;
        },
      }),
    ),
    speeds.length && ultracode ? menuDivider() : null,
    ultracode
      ? menuItem({
          key: key + "-ultracode",
          symbol: "ultracode",
          title: ultracode.label,
          trailing: [toggleGlyph(options.ultracode === true)],
          onPress() {
            if (options.ultracode) delete options.ultracode;
            else options.ultracode = true;
            change?.();
          },
        })
      : null,
  ]);
}

function dismissDropdown() {
  sub = null;
}

function dropdown(anchor, side, align, child) {
  const gap = side === "top" ? 6 : 4;
  return anchored(
    {
      anchor,
      side,
      align,
      gap,
      focusReturn: anchor,
      onDismiss: dismissDropdown,
      onTab: dismissDropdown,
    },
    [child],
  );
}

function modelSearch(first, inline) {
  return row(
    {
      key: "model-query",
      ...(inline ? { fill: "bg-base", shadow: "input", radius: radius.lg } : {}),
      w: "full",
      h: 34,
      px: inline ? 10 : menuLayout.rowPad,
      gap: 8,
      align: "center",
      shrink: false,
    },
    [
      icon("find", "text-weaker", 14),
      col({ grow: 1, minW: 0 }, [
        textField({
          id: inline ? "setup-model-search" : "model-search-" + searches,
          autoFocus: true,
          transient: true,
          downTo: first,
          placeholder: inline ? "Search models" : "Search all models",
          onChange: ({ text }) => {
            if (inline) inline.query = text;
            else query = text;
          },
        }),
      ]),
    ],
  );
}

function modelOptions(current, pick, change, inline) {
  const mode = modeOf(current?.model, pick.options);
  const effort = effortOf(current?.model, pick.options);
  if (!mode.offered && !effort.options.length) return null;
  const width = inline ? (inline.width - footerGap) / 2 : optionWidth;
  if (sub === "effort" && effort.options.length)
    floating = dropdown(
      "effort",
      "top",
      "start",
      effortMenu("effort", effort, pick.options, width, change),
    );
  if (sub === "speed" && mode.offered)
    floating = dropdown(
      "speed",
      "top",
      "end",
      modeMenu("speed-menu", current.model, pick.options, width, change),
    );
  return row(
    {
      key: "model-options",
      w: "full",
      pad: inline ? 0 : footerPad,
      gap: footerGap,
      align: "center",
      shrink: false,
    },
    [
      effort.options.length
        ? optionSelect("effort", "Effort", effortLabel(effort.selected) ?? "Default", [], width)
        : null,
      mode.speed
        ? optionSelect("speed", "Speed", mode.speed.title, mode.symbols, width)
        : mode.offered
          ? optionSelect("speed", "Mode", mode.extra || "Standard", [], width)
          : null,
    ],
  );
}

function modelMenu(pick, providers, change, actions, dismiss = close) {
  const ready = providers.length > 0;
  if (!ready && !actions?.catalogPending && !actions?.catalogError)
    return menu({ key: "empty-models", width: 220, label: "Model" }, [
      row({ pad: 8 }, [label("No models available", "control")]),
    ]);
  if (ready && change && !providers.some((p) => p.id === tab))
    tab = providers.find((p) => p.id === pick.provider)?.id ?? providers[0]?.id;
  const entries = entriesOf(providers);
  const keys = modelKeys(providers);
  const current = entryOf(providers, pick.provider, pick.slug);
  const preview =
    actions?.inline || query || current?.provider.id === tab
      ? null
      : providers.find((p) => p.id === tab);
  const firstModel = preview?.models[0];
  const previewPick = firstModel?.slug
    ? { provider: tab, slug: firstModel.slug, options: {} }
    : pick;
  const footer = modelOptions(
    previewPick === pick ? current : { model: firstModel },
    previewPick,
    previewPick === pick
      ? change
      : () => {
          Object.assign(pick, previewPick);
          change?.();
        },
    actions?.inline,
  );
  const choose = ({ provider, model }) => {
    const stay = actions?.keepOpen;
    if (change && pick.provider === provider.id && pick.slug === model.slug) {
      if (actions?.inherited) change();
      return stay ? undefined : dismiss();
    }
    pick.provider = provider.id;
    pick.slug = model.slug;
    pick.options = fit(model, pick.options, current?.model);
    change?.();
    if (!stay) dismiss();
  };
  const availablePresets = change ? [] : presets;
  const inline = actions?.inline;
  const needle = (inline?.query ?? query).trim().toLowerCase();
  const matches = ({ provider, model }) =>
    short(model.name).toLowerCase().includes(needle) ||
    provider.name.toLowerCase().includes(needle);
  if (inline) {
    const models = entries.filter(matches);
    const first = models[0] && keys.keyOf(models[0].provider, models[0].model);
    return col({ key: "setup-model", w: "full", gap: 6, shrink: false }, [
      modelSearch(first, inline),
      col({ key: "setup-models", w: "full", maxH: 236, scrollY: true, gap: 2 }, [
        ...models.map((entry) =>
          modelRow(entry, pick, choose, false, keys.keyOf(entry.provider, entry.model), true),
        ),
        models.length ? null : label("No models match", "control"),
      ]),
      footer,
    ]);
  }
  let list;
  let first;
  let resultsHeight = 0;
  if (!ready) list = null;
  else if (needle) {
    const found = availablePresets
      .map((chosen, index) => ({
        chosen,
        index,
        entry: entryOf(providers, chosen.provider, chosen.slug),
      }))
      .filter(({ entry }) => entry && matches(entry));
    const models = entries.filter(matches);
    resultsHeight =
      (found.length ? found.length * rowPitch + 28 : 0) +
      (models.length ? models.length * rowPitch + 28 : 0);
    first = found.length
      ? found[0].chosen.id
      : models[0] && keys.keyOf(models[0].provider, models[0].model);
    list = [
      found.length ? section("Presets") : null,
      ...found.map(({ chosen, index }) => presetRow(chosen, index, pick, providers)),
      models.length ? section("Models") : null,
      ...models.map((entry) =>
        modelRow(entry, pick, choose, true, keys.keyOf(entry.provider, entry.model)),
      ),
      found.length || models.length
        ? null
        : row({ w: "full", h: 30, px: menuLayout.rowPad, align: "center" }, [
            label("No models match", "control", { color: "text-weaker" }),
          ]),
    ];
  } else if (!change && tab === "presets") {
    first = presets[0]?.id ?? "presets-edit";
    list = [
      ...presets.map((chosen, index) => presetRow(chosen, index, pick, providers)),
      presets.length ? menuDivider() : null,
      row(
        {
          key: "presets-edit",
          enter: "none",
          exit: "none",
          role: "menuitem",
          label: "Edit presets",
          focusable: true,
          onPress() {
            open = "presets";
            sub = null;
          },
          w: "full",
          h: 30,
          shrink: false,
          px: menuLayout.rowPad,
          gap: 8,
          align: "center",
          radius: radius.md,
          hover: "surface-hover",
        },
        [icon("rename", "text-weak", 14), label("Edit presets", "control")],
      ),
    ];
  } else {
    const shown = entries.filter((entry) => entry.provider.id === tab);
    first = shown[0] && keys.keyOf(shown[0].provider, shown[0].model);
    list = shown.map((entry) =>
      modelRow(entry, pick, choose, false, keys.keyOf(entry.provider, entry.model)),
    );
  }
  const tallest = Math.max(
    resultsHeight,
    availablePresets.length * rowPitch + 40,
    ...providers.map((provider) => provider.models.length * rowPitch),
  );
  return col(
    {
      key: "model-menu",
      role: "dialog",
      label: "Model",
      w: pickerWidth,
      fill: "surface-floating",
      radius: radius.panel,
      shadow: "floating",
    },
    [
      row({ key: "model-catalog", w: "full", minH: 0, shrink: true }, [
        ready
          ? col({ w: 48, py: 10, align: "center", shrink: false }, [
              col({ ...track, key: "model-rail", role: "tablist", gap: 2, w: control.h }, [
                change
                  ? null
                  : railButton(
                      "presets",
                      icon("preset", "text-weak", 15),
                      tab === "presets",
                      "Presets",
                    ),
                ...providers.map((p) =>
                  railButton(
                    p.id,
                    agentIcon(p.driver, 16, p.id, p.accentColor),
                    tab === p.id,
                    p.name,
                  ),
                ),
              ]),
            ])
          : null,
        ready ? box({ w: 1, fill: "border-weak", shrink: false }) : null,
        col(
          {
            key: "model-column",
            grow: 1,
            minW: 0,
            minH: 0,
            shrink: true,
            pad: menuLayout.pad,
            gap: 1,
          },
          [
            modelSearch(first),
            actions?.catalogError
              ? feedback("catalog-error", actions.catalogError, {
                  action: button({
                    key: "model-retry",
                    title: "Retry",
                    compact: true,
                    onPress: actions.refreshModels,
                  }),
                })
              : null,
            ready ? box({ w: "full", h: 1, fill: "border-weak", shrink: false }) : null,
            ready
              ? col(
                  {
                    key: needle ? "model-results" : "model-list-" + tab,
                    w: "full",
                    h: Math.min(tallest, catalogRows * rowPitch) + 4,
                    minH: 0,
                    shrink: true,
                    scrollY: true,
                    pt: 4,
                    gap: 1,
                  },
                  list,
                )
              : null,
          ],
        ),
      ]),
      footer
        ? box({ key: "model-divider", w: "full", h: 1, fill: "border-weak", shrink: false })
        : null,
      footer,
    ],
  );
}

function select(key, title, props, children) {
  const trigger = row(
    {
      key,
      role: "button",
      label: title,
      focusable: true,
      onPress: () => toggleSub(key),
      ...control,
      shrink: false,
      fill: sub === key ? "surface-press" : "surface-hover",
      hover: "surface-2",
      ...props,
    },
    [...children, chevron()],
  );
  return menuRow({ id: key, onOpen: () => (sub = key) }, [trigger]);
}

function reorder(id, { phase, steps, keyboard }) {
  if (keyboard && dragging) return;
  dragging ??= { from: presets.findIndex((p) => p.id === id), order: presets };
  const { from, order } = dragging;
  if (phase === "move") {
    const to = Math.min(order.length - 1, Math.max(0, from + steps));
    presets = order.toSpliced(from, 1).toSpliced(to, 0, order[from]);
    return;
  }
  dragging = null;
  if (phase === "cancel") presets = order;
}

function editRow(chosen, index, providers) {
  const entry = entryOf(providers, chosen.provider, chosen.slug);
  if (!entry) return null;
  const name = short(entry.model.name);
  const level = effortOf(entry.model, chosen.options);
  const effort = effortLabel(level.selected) ?? "Default";
  const mode = modeOf(entry.model, chosen.options);
  const keys = {
    model: chosen.id + "-model",
    effort: chosen.id + "-effort",
    mode: chosen.id + "-mode",
  };
  if (sub === keys.model) {
    const dropdownKeys = modelKeys(providers, keys.model + "-");
    floating = dropdown(
      keys.model,
      "bottom",
      "start",
      menu(
        { key: keys.model + "-menu", width: 240, label: "Model" },
        providers.flatMap((provider, i) => [
          i ? menuDivider() : null,
          ...provider.models.map((model) =>
            menuItem({
              key: dropdownKeys.keyOf(provider, model),
              title: short(model.name),
              leading: agentIcon(provider.driver, 14, provider.id, provider.accentColor),
              trailing: dropdownKeys.colliding(model.slug)
                ? [label(provider.name, "meta")]
                : undefined,
              marked: chosen.provider === provider.id && chosen.slug === model.slug,
              height: 30,
              onPress() {
                chosen.provider = provider.id;
                chosen.slug = model.slug;
                chosen.options = fit(model, chosen.options, entry.model);
                sub = null;
              },
            }),
          ),
        ]),
      ),
    );
  }
  if (sub === keys.effort)
    floating = dropdown(
      keys.effort,
      "bottom",
      "start",
      effortMenu(keys.effort, level, chosen.options, 160),
    );
  if (sub === keys.mode)
    floating = dropdown(
      keys.mode,
      "bottom",
      "start",
      modeMenu(keys.mode + "-menu", entry.model, chosen.options, 248),
    );
  return row(
    {
      key: "edit-" + chosen.id,
      w: "full",
      h: editPitch,
      py: 1,
      pl: 4,
      pr: 2,
      gap: 6,
      align: "center",
    },
    [
      dragHandle({ pitch: editPitch, onMove: (gesture) => reorder(chosen.id, gesture) }, [
        row(
          {
            key: chosen.id + "-grip",
            role: "button",
            label: "Reorder " + name,
            focusable: true,
            w: 20,
            h: 28,
            center: true,
            shrink: false,
            radius: radius.md,
            hover: "surface-hover",
          },
          [icon("grip", "text-weaker", 15)],
        ),
      ]),
      row({ w: 44, shrink: false }, [
        label(shortcutLabel(index), "reference", { size: 11, lineHeight: 14 }),
      ]),
      select(keys.model, "Model: " + name, { grow: 1, minW: 0 }, [
        agentIcon(entry.provider.driver, 13, entry.provider.id, entry.provider.accentColor),
        label(name, "control", { color: "text-strong", grow: 1, truncate: true }),
      ]),
      select(keys.effort, "Effort: " + effort, { w: 106 }, [
        label(effort, "control", { color: "text-strong", grow: 1 }),
      ]),
      mode.offered
        ? select(keys.mode, "Mode: " + (mode.words.join(", ") || "Standard"), { w: 132 }, [
            label(mode.words.join(" · ") || "Standard", "control", {
              color: "text-strong",
              grow: 1,
              truncate: true,
            }),
          ])
        : row({ w: 132, px: 8, shrink: false }, [label("Standard only", "meta")]),
      button({
        key: chosen.id + "-delete",
        title: "Delete " + name,
        symbol: "delete",
        danger: true,
        onPress() {
          presets.splice(index, 1);
          sub = null;
        },
      }),
    ],
  );
}

function presetsEditor(pick, providers) {
  return col(
    {
      key: "presets-editor",
      role: "dialog",
      label: "Edit presets",
      w: 560,
      fill: "surface-floating",
      radius: radius.panel,
      shadow: "floating",
    },
    [
      row({ w: "full", h: 48, pl: 16, pr: 8, gap: 8, align: "center", shrink: false }, [
        label("Edit presets", "card", { grow: 1 }),
        button({
          key: "presets-done",
          compact: true,
          title: "Done",
          primary: true,
          onPress() {
            open = "model";
            sub = null;
          },
        }),
      ]),
      box({ w: "full", h: 1, fill: "border-weak", shrink: false }),
      col({ w: "full", px: 6, py: 5, minH: 0, shrink: true, scrollY: true }, [
        motion(
          { moveFrame: true },
          presets.map((chosen, index) => editRow(chosen, index, providers)),
        ),
      ]),
      box({ w: "full", h: 1, fill: "border-weak", shrink: false }),
      row({ w: "full", pad: 8, gap: 4, align: "center", shrink: false }, [
        button({
          key: "presets-add",
          compact: true,
          title: "Add preset",
          onPress:
            presets.length < limit
              ? () => {
                  presets.push(preset(pick.provider, pick.slug, { ...pick.options }));
                }
              : undefined,
        }),
        box({ grow: 1 }),
        button({
          key: "presets-reset",
          compact: true,
          title: "Reset to defaults",
          quiet: true,
          onPress() {
            presets = defaults();
            sub = null;
          },
        }),
      ]),
    ],
  );
}

function accessMenu(pick, levels, change) {
  return menu(
    { key: "access-menu", width: 220, label: "Access" },
    levels.map((level) =>
      menuItem({
        key: "access-" + level.mode,
        symbol: level.symbol,
        title: level.title,
        warning: level.warning,
        marked: pick.mode === level.mode,
        onPress: () => {
          pick.mode = level.mode;
          change?.(level.mode);
          close();
        },
      }),
    ),
  );
}

function popover(anchor, align, field, child) {
  return anchored({ anchor, side: "top", align, gap: 6, onDismiss: close, focusReturn: field }, [
    child,
  ]);
}

let owner;
function controls(thread, providers, actions) {
  if (thread.threadId !== owner) {
    close();
    owner = thread.threadId;
  }
  floating = null;
  const pick = pickOf(thread, providers, actions);
  const provider = providers.find((p) => p.id === pick.provider);
  const available = actions
    ? providers.filter(
        (p) =>
          p.available !== false && p.models.length && (!actions.running || p.id === pick.provider),
      )
    : providers;
  const levels =
    actions && provider?.supportedRuntimeModes
      ? access.filter((a) => provider.supportedRuntimeModes.includes(a.mode))
      : access;
  const change = actions ? () => actions.model(selectionOf(pick).modelSelection) : undefined;
  const canPick = !actions?.busy || actions.savingModel;
  const canSetAccess =
    levels.length > 0 &&
    !actions?.busy &&
    !(
      actions?.running &&
      provider?.capabilities?.sessions?.supportsRuntimeModeSwitchInSession === false
    );
  if ((open === "model" && !canPick) || (open === "access" && !canSetAccess)) close();
  const entry = entryOf(providers, pick.provider, pick.slug);
  const level = access.find((a) => a.mode === pick.mode) ?? access[2];
  const name = displayName(entry?.model, pick.slug);
  const { effort, symbols, summary } = traitsOf(entry?.model, pick.options);
  const picking = open === "model" || open === "presets";
  const field = "composer-" + thread.threadId;
  function togglePicker() {
    if (picking) return close();
    if (actions) {
      tab = pick.provider;
      actions.refreshModels();
    }
    toggle("model");
  }
  return {
    access: row(
      {
        key: "access",
        role: "button",
        label: "Access: " + level.title,
        focusable: canSetAccess,
        onPress: canSetAccess ? () => toggle("access") : undefined,
        w: 28,
        h: 28,
        center: true,
        radius: radius.md,
        fill: open === "access" ? "surface-press" : undefined,
        hover: canSetAccess ? "surface-hover" : undefined,
      },
      [icon(level.symbol, level.warning ? "status-warning" : "text-weak", 16)],
    ),
    model: shortcuts(
      {
        commands: [
          ...presets.slice(0, limit).map((_, index) => "modelPicker.jump." + (index + 1)),
          ...(canPick ? ["modelPicker.toggle"] : []),
        ],
        context: picking ? { modelPickerOpen: true } : {},
        onPress: ({ command, index }) =>
          command === "modelPicker.toggle"
            ? togglePicker()
            : apply(pick, presets[index], providers),
      },
      [
        row(
          {
            key: "model",
            role: "button",
            label: "Model: " + (summary ? name + ", " + summary : name),
            focusable: canPick,
            onPress: canPick ? togglePicker : undefined,
            minW: 0,
            h: 28,
            px: 8,
            gap: 6,
            radius: radius.md,
            align: "center",
            fill: picking ? "surface-press" : undefined,
            hover: canPick ? "surface-hover" : undefined,
          },
          [
            agentIcon(
              provider?.driver === "acpRegistry"
                ? pick.provider
                : (provider?.driver ?? pick.provider),
              16,
              null,
              provider?.accentColor,
            ),
            label(name, "control", { truncate: true, minW: 0 }),
            effort
              ? label(effort, "control", {
                  key: "model-effort",
                  color: "text-weaker",
                  shrink: false,
                })
              : null,
            ...symbols.map((symbol) =>
              box(
                {
                  key: "model-mode-" + (symbol === "mode" ? "standard" : symbol),
                  shrink: false,
                  center: true,
                },
                [icon(symbol, "icon-base", 14)],
              ),
            ),
          ],
        ),
      ],
    ),
    overlay:
      open === "model"
        ? popover("model", "end", field, modelMenu(pick, available, change, actions))
        : open === "presets"
          ? popover("model", "end", field, presetsEditor(pick, providers))
          : open === "access"
            ? popover("access", "start", field, accessMenu(pick, levels, actions?.access))
            : null,
    floating,
    selection: () => selectionOf(pick),
  };
}

function settingsModelPicker({
  key: customKey,
  writer,
  inline,
  value,
  inherited,
  placeholder,
  labelPrefix,
  providers,
  disabled,
  onChange,
  refresh,
  open: isOpen,
  onOpen,
  onDismiss,
  error,
}) {
  const key = customKey ?? (writer ? "setting-writer" : "setting-model");
  const agentId = writer ? value.agent : value?.instanceId;
  const provider = providers?.find((p) => p.id === agentId);
  const model = provider?.models?.find((m) => m.slug === value?.model);
  const agent =
    provider?.name ??
    {
      claudeAgent: "Claude Code",
      codex: "Codex",
      antigravity: "Antigravity",
      grok: "Grok Build",
      grokBuild: "Grok Build",
    }[agentId] ??
    "Provider";
  const defaultWriterModel =
    writer && !value?.model
      ? (provider?.models?.find((m) => m.isDefault && m.supportsTextGeneration !== false) ??
        provider?.models?.find((m) => m.supportsTextGeneration !== false))
      : null;
  const resolvedSlug = value?.model ?? defaultWriterModel?.slug;
  const display = value?.model
    ? displayName(model, value.model)
    : writer
      ? defaultWriterModel
        ? displayName(defaultWriterModel, defaultWriterModel.slug)
        : agent
      : (placeholder ?? "Choose model");
  const pick = writer
    ? { provider: agentId, slug: resolvedSlug, options: {} }
    : pickOf({ modelSelection: value }, providers, true);
  if (inline) {
    floating = null;
    const content = modelMenu(
      pick,
      providers,
      () => onChange(selectionOf(pick).modelSelection),
      { inline },
      dismissDropdown,
    );
    return { content, options: floating };
  }
  const traits = writer ? { effort: "", symbols: [], summary: "" } : traitsOf(model, pick.options);
  const detail = traits.summary;
  const trigger = row(
    {
      key,
      ...control,
      role: "button",
      label:
        (labelPrefix ?? (writer ? "Text generation model: " : "Default model: ")) +
        (value?.model ? agent + ", " : "") +
        display +
        (detail ? ", " + detail : ""),
      selected: isOpen,
      disabled,
      focusable: !disabled,
      onPress: disabled
        ? undefined
        : () => {
            if (isOpen) return onDismiss();
            close();
            tab = agentId;
            onOpen();
            refresh();
          },
      hoverTransition: 0.1,
      fill: isOpen ? "surface-press" : "surface-hover",
      hover: disabled ? undefined : "surface-2",
      press: "surface-press",
    },
    [
      agentId
        ? agentIcon(
            provider?.driver === "acpRegistry" ? agentId : (provider?.driver ?? agentId),
            16,
            null,
            provider?.accentColor,
          )
        : null,
      label(display, "control", {
        color: disabled ? "text-weaker" : "text-strong",
        maxW: detail ? 160 : 240,
        truncate: true,
      }),
      traits.effort
        ? label(traits.effort, "control", {
            key: key + "-effort",
            color: "text-weak",
            shrink: false,
          })
        : null,
      ...traits.symbols.map((symbol) =>
        box(
          {
            key: key + "-mode-" + (symbol === "mode" ? "standard" : symbol),
            shrink: false,
            center: true,
          },
          [icon(symbol, disabled ? "icon-weaker" : "icon-base", 14)],
        ),
      ),
      icon("down", disabled ? "icon-weaker" : "icon-base", 12),
    ],
  );
  if (!isOpen) return { trigger, overlay: null };

  const available = writer
    ? (providers ?? [])
        .filter(
          (p) =>
            p.available &&
            p.textGeneration === true &&
            p.textFromCode === true &&
            p.installed !== false &&
            p.auth?.status !== "unauthenticated",
        )
        .map(({ id, name, driver, models }) => ({
          id,
          name,
          driver,
          models: (models ?? [])
            .filter((m) => m.supportsTextGeneration !== false)
            .map((m) => ({ slug: m.slug, name: m.name })),
        }))
        .filter((p) => p.models.length > 0)
    : (providers ?? []).filter((p) => p.available !== false && p.models?.length);
  const change = () =>
    onChange(
      writer
        ? { agent: pick.provider, ...(pick.slug ? { model: pick.slug } : {}) }
        : selectionOf(pick).modelSelection,
    );
  const actions = {
    keepOpen: !writer,
    inherited,
    catalogPending: providers === null,
    catalogError: error,
    refreshModels: refresh,
  };
  floating = null;
  const overlay = anchored(
    { anchor: key, side: "bottom", align: "end", gap: 4, onDismiss, focusReturn: key },
    [modelMenu(pick, available, change, actions, onDismiss)],
  );
  return { trigger, overlay, options: floating };
}

module.exports = { access, controls, setDefaultPresets, settingsModelPicker };
