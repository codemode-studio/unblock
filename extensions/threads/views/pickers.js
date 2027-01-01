const {
  agentIcon,
  control,
  selection,
  tabSize,
  tabRadius,
  track,
  anchored,
  box,
  button,
  col,
  divider,
  feedback,
  icon,
  iconButton,
  keymap,
  label,
  layer,
  menu,
  menuLayout,
  menuDivider,
  menuHeading,
  menuItem,
  menuRow,
  onLeave,
  motion,
  popover: sharedPopover,
  radius,
  reveal,
  row,
  searchDivider,
  settingsControlGap,
  shortcuts,
  textField,
  tooltip,
  grip,
} = require("./view");

const access = [
  { mode: "approval-required", symbol: "ask", title: "Ask for approval" },
  { mode: "auto-accept-edits", symbol: "accept-edits", title: "Accept edits" },
  { mode: "auto", symbol: "access", title: "Approve for me" },
  { mode: "full-access", symbol: "full-access", title: "Full access", warning: true },
];

const limit = 9;
const maxPresets = 50;
const pickerWidth = 412;
const footerPad = 12;
const footerGap = 10;
const optionWidth = (pickerWidth - 2 * footerPad - footerGap) / 2;
const catalogRows = 9;
const rowPitch = 31;
const editPitch = 38;

let made = 0;
function preset(provider, slug, options, id, name) {
  if (!id) made += 1;
  return {
    id: id ?? "preset-" + made,
    ...(name ? { name } : {}),
    provider,
    slug,
    options: options ? { ...options } : {},
  };
}

function fromKernelPreset(item) {
  if (!item || typeof item !== "object") return null;
  const provider = item.instanceId ?? item.provider;
  const slug = item.model ?? item.slug;
  if (!provider || !slug || !item.id) return null;
  const options = Array.isArray(item.options)
    ? Object.fromEntries(item.options.map(({ id, value }) => [id, value]))
    : item.options && typeof item.options === "object"
      ? { ...item.options }
      : {};
  return {
    id: item.id,
    ...(item.name ? { name: item.name } : {}),
    provider,
    slug,
    options,
  };
}

function toKernelPreset(item) {
  const options = Object.entries(item.options ?? {})
    .filter(([, value]) => value !== undefined)
    .map(([id, value]) => ({ id, value }));
  return {
    ...(item.id ? { id: item.id } : {}),
    ...(item.name ? { name: item.name } : {}),
    instanceId: item.provider,
    model: item.slug,
    options,
  };
}

function sortModels(models, order) {
  if (!Array.isArray(models) || !Array.isArray(order) || order.length === 0) return models ?? [];
  const rank = new Map(order.map((slug, index) => [slug, index]));
  const original = new Map(models.map((model, index) => [model.slug, index]));
  return models.toSorted((left, right) => {
    const a = rank.get(left.slug) ?? Number.POSITIVE_INFINITY;
    const b = rank.get(right.slug) ?? Number.POSITIVE_INFINITY;
    if (a !== b) return a - b;
    return (original.get(left.slug) ?? 0) - (original.get(right.slug) ?? 0);
  });
}

function orderProviders(providers, modelOrder) {
  if (!Array.isArray(providers) || !modelOrder || typeof modelOrder !== "object")
    return providers ?? [];
  return providers.map((provider) => {
    const order = modelOrder[provider.id];
    if (!Array.isArray(order) || order.length === 0) return provider;
    return { ...provider, models: sortModels(provider.models ?? [], order) };
  });
}

function modelHidden(model, hidden) {
  const entries = Array.isArray(hidden) ? hidden : [];
  return model.isLegacy ? !entries.includes("+" + model.slug) : entries.includes(model.slug);
}

function withModelHidden(model, hidden, hide) {
  const entries = (Array.isArray(hidden) ? hidden : []).filter(
    (entry) => entry !== model.slug && entry !== "+" + model.slug,
  );
  if (model.isLegacy) return hide ? entries : [...entries, "+" + model.slug];
  return hide ? [...entries, model.slug] : entries;
}

function visibleProviders(list, hiddenModels, currentSelection) {
  if (!Array.isArray(list)) return list;
  return list
    .map((provider) => {
      const hidden = hiddenModels?.[provider.id];
      if (!provider.models?.some((m) => modelHidden(m, hidden))) return provider;
      const models = provider.models.filter(
        (m) =>
          !modelHidden(m, hidden) ||
          (currentSelection?.instanceId === provider.id && currentSelection?.model === m.slug),
      );
      return { ...provider, models };
    })
    .filter((provider) => (provider.models?.length ?? 0) > 0);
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
const seenNames = new Map();

function short(name) {
  return name.replace(/^Claude /, "");
}

function displayName(model, slug) {
  return short(model?.name ?? seenNames.get(slug) ?? slug ?? "Choose model").replace(
    /^gpt-(\d+(?:\.\d+)?)-([a-z])/i,
    (_, version, letter) => "GPT-" + version + " " + letter.toUpperCase(),
  );
}

function entriesOf(providers) {
  return providers.flatMap((provider) => provider.models.map((model) => ({ provider, model })));
}

function entryOf(providers, providerId, slug) {
  const provider = providers.find((p) => p.id === providerId);
  const model = provider?.models?.find((m) => m.slug === slug);
  if (!model) return null;
  seenNames.set(slug, model.name);
  return { provider, model };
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

const speedOf = (model, options) => speedsOf(model).find((speed) => speed.on(options));

function modeOf(model, options) {
  const speeds = speedsOf(model);
  const speed = speedOf(model, options);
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

function chosenValue(descriptor, options) {
  const value = options[descriptor.id];
  if (descriptor.type === "boolean") return value === true;
  if (descriptor.options?.some((option) => option.id === value)) return value;
  return (
    descriptor.currentValue ??
    descriptor.options?.find((option) => option.isDefault)?.id ??
    descriptor.options?.[0]?.id
  );
}

function same(a, b, model) {
  if (a.provider !== b.provider || a.slug !== b.slug) return false;
  const descriptors = descriptorsOf(model);
  if (descriptors.length)
    return descriptors.every((d) => chosenValue(d, a.options) === chosenValue(d, b.options));
  const keys = new Set([...Object.keys(a.options), ...Object.keys(b.options)]);
  return [...keys].every((key) => a.options[key] === b.options[key]);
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

function openModel() {
  close();
  open = "model";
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
      radius: menuLayout.rowRadius,
      fill: selected ? "surface-hover" : undefined,
      hover: "surface-hover",
      hoverTransition: 0.075,
    },
    [
      ...leading,
      selected ? icon("check", "text-interactive", 14) : null,
      inline ? null : box({ grow: 1 }),
      ...trailing,
    ],
  );
}

function presetRow(chosen, index, pick, providers, change, dismiss = close) {
  const entry = entryOf(providers, chosen.provider, chosen.slug);
  if (!entry) return null;
  const modelName = displayName(entry.model);
  const { summary: traits } = traitsOf(entry.model, chosen.options);
  const title = chosen.name ?? modelName;
  const meta = chosen.name ? [modelName, traits].filter(Boolean).join(" · ") : traits;
  const selected = same(pick, chosen, entry.model);
  return choiceRow({
    key: chosen.id,
    title: meta ? title + ", " + meta : title,
    selected,
    onPress() {
      apply(pick, chosen, providers);
      change?.();
      dismiss();
    },
    leading: [
      agentIcon(entry.provider.driver, 14, entry.provider.id, entry.provider.accentColor),
      label(title, "control", { color: "text-strong", weight: selected ? 500 : 400 }),
      meta ? label(meta, "meta", { truncate: true }) : null,
    ],
    trailing: [label(shortcutLabel(index), "shortcut")],
  });
}

function modelRow(entry, pick, choose, withAgent, key, inline = false) {
  const { provider, model } = entry;
  const selected = pick.provider === provider.id && pick.slug === model.slug;
  const entryRow = choiceRow({
    key,
    title: displayName(model),
    inline,
    selected,
    onPress: () => choose(entry),
    leading: [
      withAgent || inline
        ? agentIcon(provider.driver, 14, provider.id, provider.accentColor)
        : null,
      label(displayName(model), "control", {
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
      radius: tabRadius(),

      hover: selected ? undefined : "surface-hover",
      hoverTransition: 0.075,
    },
    [selection("model-rail", selected), child],
  );
  const wrapped = tooltip({ text: title, side: "right" }, [node]);
  return selected ? layer(-1, wrapped) : wrapped;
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

function effortMenu(key, effort, options, width, change, onClose = dismissDropdown) {
  return menu(
    { key: key + "-menu", width, label: "Effort" },
    effort.options.map((choice) =>
      optionItem({
        key: key + "-" + choice.id,
        title: effortLabel(choice),
        marked: effort.selected?.id === choice.id,
        trailing:
          choice.isDefault && choice.id !== "default"
            ? [label("Default", "meta", { color: "text-weaker", shrink: false })]
            : null,
        onPress() {
          options[effort.id] = choice.id;
          change?.();
          onClose();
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

function modeMenu(key, model, options, width, change, onClose = dismissDropdown) {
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
          onClose();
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

function dropdown(anchor, side, align, child, onDismiss = dismissDropdown) {
  const gap = side === "top" ? 6 : 4;
  return anchored(
    {
      anchor,
      side,
      align,
      gap,
      focusReturn: anchor,
      onDismiss,
      onTab: onDismiss,
    },
    [child],
  );
}

function modelSearch(first, inline) {
  return row(
    {
      key: "model-query",
      role: "textbox",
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
          maxLines: 1,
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

function editPresetsRow() {
  return row(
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
      radius: menuLayout.rowRadius,
      hover: "surface-hover",
      hoverTransition: 0.075,
    },
    [icon("rename", "text-weak", 14), label("Edit presets", "control")],
  );
}

function modelMenu(pick, providers, change, actions, dismiss = close, presetStore = null) {
  const ready = providers.length > 0;
  if (!ready && !actions?.catalogPending && !actions?.catalogError)
    return menu({ key: "empty-models", width: 220, label: "Model" }, [
      row({ pad: 8 }, [label("No models available", "control")]),
    ]);
  const availablePresets = actions?.hidePresets ? [] : (presetStore?.list ?? presets);
  const editable = !actions?.hidePresets && presetStore?.editable !== false;
  const showPresets = editable || availablePresets.length > 0;
  if (ready && (!showPresets || tab !== "presets") && !providers.some((p) => p.id === tab))
    tab = providers.find((p) => p.id === pick.provider)?.id ?? providers[0]?.id;
  const entries = entriesOf(providers);
  const keys = modelKeys(providers);
  const presetProviders = presetStore?.providers ?? providers;
  const offeredPresets = availablePresets.filter((chosen) =>
    entryOf(presetProviders, chosen.provider, chosen.slug),
  );
  const current =
    entryOf(presetProviders, pick.provider, pick.slug) ??
    entryOf(providers, pick.provider, pick.slug);
  const preview =
    actions?.inline || query || tab === "presets" || current?.provider.id === tab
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
  const inline = actions?.inline;
  const needle = (inline?.query ?? query).trim().toLowerCase();
  const words = needle.split(/\s+/);
  const matches = ({ provider, model }) => {
    const text = [displayName(model), model.name, model.slug, provider.name]
      .join(" ")
      .toLowerCase();
    return words.every((word) => text.includes(word));
  };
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
        entry: entryOf(presetProviders, chosen.provider, chosen.slug),
      }))
      .filter(
        ({ chosen, entry }) =>
          entry && (matches(entry) || chosen.name?.toLowerCase().includes(needle)),
      );
    const models = entries.filter(matches);
    resultsHeight =
      (found.length ? found.length * rowPitch + 28 : 0) +
      (models.length ? models.length * rowPitch + 28 : 0);
    first = found.length
      ? found[0].chosen.id
      : models[0] && keys.keyOf(models[0].provider, models[0].model);
    list = [
      found.length ? menuHeading("Presets") : null,
      ...found.map(({ chosen, index }) =>
        presetRow(chosen, index, pick, presetProviders, change, dismiss),
      ),
      models.length ? menuHeading("Models") : null,
      ...models.map((entry) =>
        modelRow(entry, pick, choose, true, keys.keyOf(entry.provider, entry.model)),
      ),
      found.length || models.length
        ? null
        : row({ w: "full", h: 30, px: menuLayout.rowPad, align: "center" }, [
            label("No models match", "control", { color: "text-weaker" }),
          ]),
    ];
  } else if (showPresets && tab === "presets") {
    const visiblePresets = availablePresets
      .map((chosen, index) => ({
        chosen,
        index,
        node: presetRow(chosen, index, pick, presetProviders, change, dismiss),
      }))
      .filter(({ node }) => node !== null);
    const currentModel = entryOf(presetProviders, pick.provider, pick.slug)?.model;
    const canSaveCurrent =
      editable &&
      !!presetStore?.live &&
      !!currentModel &&
      availablePresets.length < maxPresets &&
      !availablePresets.some((chosen) => same(pick, chosen, currentModel));
    first =
      visiblePresets[0]?.chosen.id ??
      (canSaveCurrent ? "presets-save-current" : editable ? "presets-edit" : undefined);
    list = [
      ...visiblePresets.map(({ node }) => node),
      canSaveCurrent
        ? row(
            {
              key: "presets-save-current",
              enter: "none",
              exit: "none",
              role: "menuitem",
              label: "Save current as preset",
              focusable: true,
              onPress() {
                presetStore.add({
                  provider: pick.provider,
                  slug: pick.slug,
                  options: { ...pick.options },
                });
              },
              w: "full",
              h: 30,
              shrink: false,
              px: menuLayout.rowPad,
              gap: 8,
              align: "center",
              radius: menuLayout.rowRadius,
              hover: "surface-hover",
              hoverTransition: 0.075,
            },
            [icon("preset", "text-weak", 14), label("Save current as preset", "control")],
          )
        : null,
      editable && (visiblePresets.length || canSaveCurrent) ? menuDivider() : null,
      editable ? editPresetsRow() : null,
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
    showPresets
      ? offeredPresets.length * rowPitch + (!editable ? 0 : presetStore?.live ? 72 : 40)
      : 0,
    ...providers.map((provider) => provider.models.length * rowPitch),
  );
  return sharedPopover(
    {
      key: "model-menu",
      role: "dialog",
      label: "Model",
      width: pickerWidth,
      flush: true,
    },
    [
      row({ key: "model-catalog", w: "full", minH: 0, shrink: true }, [
        ready
          ? col({ w: 48, py: 10, align: "center", shrink: false }, [
              col({ ...track, key: "model-rail", role: "tablist", gap: 2, w: control.h }, [
                showPresets
                  ? railButton(
                      "presets",
                      icon("preset", "text-weak", 16),
                      tab === "presets",
                      "Presets",
                    )
                  : null,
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
        ready ? divider({ vertical: true }) : null,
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
            ready || (actions?.onClear && !needle) ? searchDivider() : null,
            actions?.onClear && !needle
              ? menuItem({
                  key: "model-none",
                  title: "None",
                  marked: !pick.slug,
                  onPress: actions.onClear,
                })
              : null,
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
      footer ? divider({ key: "model-divider" }) : null,
      footer,
    ],
  );
}

function select(key, title, props, children, state = null) {
  const activeKey = state ? state.activeKey : sub;
  const disabled = !!state?.disabled;
  const onPress = disabled ? undefined : state ? () => state.onToggle(key) : () => toggleSub(key);
  const onOpen = disabled ? undefined : state ? () => state.onOpen(key) : () => (sub = key);
  const trigger = row(
    {
      key,
      role: "button",
      label: title,
      focusable: !disabled,
      disabled,
      onPress,
      ...control,
      shrink: false,
      fill: activeKey === key ? "surface-press" : "surface-hover",
      hover: disabled ? undefined : "surface-2",
      ...props,
    },
    [...children, chevron()],
  );
  return menuRow({ id: key, onOpen }, [tooltip({ text: title }, [trigger])]);
}

function makePresetStore(actions, presetProviders) {
  const live = !!actions?.presetActions;
  const source = live ? (actions.presets ?? []).map(fromKernelPreset).filter(Boolean) : presets;
  const list = dragging ? dragging.current : source;
  return {
    live,
    providers: presetProviders,
    list,
    canReset: !live || actions.presetActions.canReset,
    canAdd: live ? list.length < maxPresets : list.length < limit,
    add(item) {
      if (live) {
        actions.presetActions.save(toKernelPreset(item));
      } else {
        presets.push(preset(item.provider, item.slug, { ...item.options }));
      }
    },
    update(updated) {
      if (live) {
        actions.presetActions.save(toKernelPreset(updated));
      } else {
        const target = presets.find((p) => p.id === updated.id);
        if (target) {
          target.provider = updated.provider;
          target.slug = updated.slug;
          target.options = { ...updated.options };
        }
      }
    },
    remove(chosen, index) {
      if (live) {
        actions.presetActions.remove(chosen.id);
      } else {
        presets.splice(index, 1);
      }
    },
    reset() {
      if (live) {
        actions.presetActions.reset();
      } else {
        presets = defaults();
      }
    },
    reorder(id, { phase, steps, keyboard }) {
      if (keyboard && dragging) return;
      if (!dragging) {
        const from = source.findIndex((p) => p.id === id);
        if (from < 0) return;
        dragging = { from, order: source, current: source };
      }
      const { from, order } = dragging;
      if (phase === "move") {
        const to = Math.min(order.length - 1, Math.max(0, from + steps));
        const next = order.toSpliced(from, 1).toSpliced(to, 0, order[from]);
        dragging.current = next;
        if (!live) presets = next;
        return;
      }
      const finalOrder = dragging.current;
      dragging = null;
      if (phase === "cancel") {
        if (!live) presets = order;
        return;
      }
      const changed =
        finalOrder.length === order.length &&
        finalOrder.some((item, index) => item.id !== order[index]?.id);
      if (live && changed) {
        actions.presetActions.reorder(finalOrder.map((item) => item.id));
      }
    },
  };
}

function editPresetRow({
  chosen,
  index,
  providers,
  selectableProviders = providers,
  keyPrefix = "",
  activeSub,
  onToggleSub,
  onOpenSub,
  onCloseSub,
  onFloating,
  onMove,
  onUpdate,
  onDelete,
  disabled = false,
  inset = 4,
}) {
  const entry = entryOf(providers, chosen.provider, chosen.slug);
  const name = displayName(entry?.model, chosen.slug);
  const level = entry ? effortOf(entry.model, chosen.options) : { options: [] };
  const effort = entry ? (effortLabel(level.selected) ?? "Default") : "Default";
  const mode = entry ? modeOf(entry.model, chosen.options) : { words: [], offered: false };
  const base = keyPrefix + chosen.id;
  const keys = {
    model: base + "-model",
    effort: base + "-effort",
    mode: base + "-mode",
  };
  const selectState = {
    activeKey: activeSub,
    onToggle: onToggleSub,
    onOpen: onOpenSub,
    disabled,
  };
  const menuProviders = (selectableProviders ?? providers).filter(
    (provider) => provider.models?.length,
  );
  if (!disabled && activeSub === keys.model && menuProviders.length) {
    const dropdownKeys = modelKeys(menuProviders, keys.model + "-");
    onFloating(
      dropdown(
        keys.model,
        "bottom",
        "start",
        menu(
          { key: keys.model + "-menu", width: 240, label: "Model" },
          menuProviders.flatMap((provider, i) => [
            i ? menuDivider() : null,
            ...provider.models.map((model) =>
              menuItem({
                key: dropdownKeys.keyOf(provider, model),
                title: displayName(model),
                leading: agentIcon(provider.driver, 14, provider.id, provider.accentColor),
                trailing: dropdownKeys.colliding(model.slug)
                  ? [label(provider.name, "meta")]
                  : undefined,
                marked: chosen.provider === provider.id && chosen.slug === model.slug,
                height: 30,
                onPress() {
                  const next = {
                    ...chosen,
                    provider: provider.id,
                    slug: model.slug,
                    options: fit(model, chosen.options, entry?.model),
                  };
                  onUpdate(next);
                  onCloseSub();
                },
              }),
            ),
          ]),
        ),
        onCloseSub,
      ),
    );
  }
  if (!disabled && activeSub === keys.effort && level.options.length) {
    const draftOptions = { ...chosen.options };
    onFloating(
      dropdown(
        keys.effort,
        "bottom",
        "start",
        effortMenu(
          keys.effort,
          level,
          draftOptions,
          160,
          () => onUpdate({ ...chosen, options: draftOptions }),
          onCloseSub,
        ),
        onCloseSub,
      ),
    );
  }
  if (!disabled && activeSub === keys.mode && entry && mode.offered) {
    const draftOptions = { ...chosen.options };
    onFloating(
      dropdown(
        keys.mode,
        "bottom",
        "start",
        modeMenu(
          keys.mode + "-menu",
          entry.model,
          draftOptions,
          248,
          () => onUpdate({ ...chosen, options: draftOptions }),
          onCloseSub,
        ),
        onCloseSub,
      ),
    );
  }
  return row(
    {
      key: (keyPrefix || "edit-") + chosen.id,
      w: "full",
      h: editPitch,
      py: 1,
      pl: inset,
      pr: 2,
      gap: settingsControlGap,
      align: "center",
    },
    [
      grip({
        key: base + "-grip",
        title: "Reorder " + name,
        pitch: editPitch,
        onMove: disabled ? undefined : (gesture) => onMove(chosen.id, gesture),
      }),
      row({ w: 44, shrink: false }, [label(shortcutLabel(index), "shortcut")]),
      select(
        keys.model,
        "Model: " + name,
        { grow: 1, minW: 0 },
        [
          entry
            ? agentIcon(entry.provider.driver, 14, entry.provider.id, entry.provider.accentColor)
            : agentIcon(chosen.provider, 14, chosen.provider),
          label(name, "control", {
            color: entry ? "text-strong" : "text-weaker",
            grow: 1,
            truncate: true,
          }),
        ],
        selectState,
      ),
      level.options.length
        ? select(
            keys.effort,
            "Effort: " + effort,
            { w: 106 },
            [label(effort, "control", { color: "text-strong", grow: 1 })],
            selectState,
          )
        : row({ w: 106, px: 8, shrink: false }, [label("Default", "meta")]),
      mode.offered
        ? select(
            keys.mode,
            "Mode: " + (mode.words.join(", ") || "Standard"),
            { w: 132 },
            [
              ...(mode.symbols.length ? mode.symbols : ["mode"]).map((symbol) =>
                icon(symbol, "icon-base", 14),
              ),
              label(mode.words.join(" · ") || "Standard", "control", {
                color: "text-strong",
                grow: 1,
                truncate: true,
              }),
            ],
            selectState,
          )
        : row({ w: 132, px: 8, shrink: false }, [label("Standard only", "meta")]),
      button({
        key: base + "-delete",
        title: "Delete " + name,
        symbol: "delete",
        danger: true,
        disabled,
        onPress: disabled
          ? undefined
          : () => {
              onDelete(chosen, index);
              onCloseSub();
            },
      }),
    ],
  );
}

function presetsEditor(pick, providers, presetStore, selectable = providers) {
  const defaultEntry =
    entryOf(selectable, pick.provider, pick.slug) ??
    entriesOf(selectable)[0] ??
    entryOf(providers, pick.provider, pick.slug) ??
    entriesOf(providers)[0] ??
    null;
  const canAdd = presetStore.canAdd && !!defaultEntry;
  return sharedPopover(
    {
      key: "presets-editor",
      role: "dialog",
      label: "Edit presets",
      width: 560,
      flush: true,
    },
    [
      row({ w: "full", h: 48, pl: 8, pr: 16, gap: 4, align: "center", shrink: false }, [
        iconButton({
          key: "presets-back",
          symbol: "left",
          title: "Back to models",
          onPress() {
            open = "model";
            sub = null;
          },
        }),
        label("Edit presets", "card", { grow: 1 }),
      ]),
      divider(),
      col({ w: "full", px: 6, py: 5, maxH: 340, minH: 0, shrink: true, scrollY: true }, [
        presetStore.list.length
          ? motion(
              { moveFrame: true },
              presetStore.list.map((chosen, index) =>
                editPresetRow({
                  chosen,
                  index,
                  providers,
                  selectableProviders: selectable,
                  activeSub: sub,
                  onToggleSub: toggleSub,
                  onOpenSub: (key) => {
                    sub = key;
                  },
                  onCloseSub: dismissDropdown,
                  onFloating: (node) => {
                    floating = node;
                  },
                  onMove: presetStore.reorder,
                  onUpdate: presetStore.update,
                  onDelete: presetStore.remove,
                }),
              ),
            )
          : row({ w: "full", h: 36, px: 8, align: "center" }, [
              label("No presets saved", "meta", { color: "text-weaker" }),
            ]),
      ]),
      divider(),
      row({ w: "full", pad: 8, gap: 4, align: "center", shrink: false }, [
        button({
          key: "presets-add",
          compact: true,
          title: "Add preset",
          onPress: canAdd
            ? () => {
                const adding = entryOf(selectable, pick.provider, pick.slug)
                  ? { provider: pick.provider, slug: pick.slug, options: { ...pick.options } }
                  : {
                      provider: defaultEntry.provider.id,
                      slug: defaultEntry.model.slug,
                      options: fit(defaultEntry.model, {}),
                    };
                presetStore.add(adding);
              }
            : undefined,
        }),
        box({ grow: 1 }),
        presetStore.canReset
          ? button({
              key: "presets-reset",
              compact: true,
              title: presetStore.live ? "Use shared presets" : "Reset to defaults",
              quiet: true,
              onPress() {
                presetStore.reset();
                sub = null;
              },
            })
          : null,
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

function presetJumps(list) {
  return list.slice(0, limit).map((_, index) => "modelPicker.jump." + (index + 1));
}

let owner;
function controls(thread, providers, actions) {
  if (thread.threadId !== owner) {
    close();
    owner = thread.threadId;
  }
  floating = null;
  const pick = pickOf(thread, providers, actions);
  const allCatalog = actions?.allProviders ?? providers;
  const provider = allCatalog.find((p) => p.id === pick.provider);
  const runner = allCatalog.find((p) => p.id === actions?.running?.providerInstanceId) ?? provider;
  const available = actions
    ? providers.filter((p) => p.available !== false && p.models.length)
    : providers;
  const presetProviders = actions?.allProviders
    ? actions.allProviders.filter((p) => p.available !== false && p.models.length)
    : available;
  const presetStore = makePresetStore(actions, presetProviders);
  const most = access.findIndex((a) => a.mode === actions?.mostAccess);
  const allowed = most < 0 ? access : access.slice(0, most + 1);
  const levels =
    actions && provider?.supportedRuntimeModes
      ? allowed.filter((a) => provider.supportedRuntimeModes.includes(a.mode))
      : allowed;
  const change = actions ? () => actions.model(selectionOf(pick).modelSelection) : undefined;
  const locked = actions?.choicesLocked ?? actions?.busy;
  const canPick = !locked || actions.savingModel;
  const canSetAccess =
    levels.length > 0 &&
    !locked &&
    !(
      actions?.running &&
      runner?.capabilities?.sessions?.supportsRuntimeModeSwitchInSession === false
    );
  if (
    ((open === "model" || open === "presets") && !canPick) ||
    (open === "access" && !canSetAccess)
  )
    close();
  const entry =
    entryOf(presetProviders, pick.provider, pick.slug) ??
    entryOf(providers, pick.provider, pick.slug);
  const level = access.find((a) => a.mode === pick.mode) ?? access[2];
  const name = displayName(entry?.model, pick.slug);
  const { effort, symbols, summary } = traitsOf(entry?.model, pick.options);
  const picking = open === "model" || open === "presets";
  const field = "composer-" + thread.threadId;
  const hasUsablePreset = presetStore.list.some(
    (chosen) => !!entryOf(presetProviders, chosen.provider, chosen.slug),
  );
  function togglePicker() {
    if (picking) return close();
    if (actions) {
      tab = hasUsablePreset ? "presets" : (pick.provider ?? available[0]?.id ?? "presets");
      actions.refreshModels();
    }
    toggle("model");
  }
  const modelButton = shortcuts(
    {
      commands: [
        ...(picking ? presetJumps(presetStore.list) : []),
        ...(canPick ? ["modelPicker.toggle"] : []),
      ],
      context: picking ? { modelPickerOpen: true } : {},
      onPress: ({ command, index }) => {
        if (command === "modelPicker.toggle") return togglePicker();
        if (!canPick) return;
        const chosen = presetStore.list[index];
        if (!chosen || !entryOf(presetProviders, chosen.provider, chosen.slug)) return;
        apply(pick, chosen, presetProviders);
        change?.();
      },
    },
    [
      tooltip({ text: "Model: " + (summary ? name + ", " + summary : name) }, [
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
            radius: radius.lg,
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
      ]),
    ],
  );

  return {
    access: tooltip({ text: "Access: " + level.title }, [
      row(
        {
          key: "access",
          role: "button",
          label: "Access: " + level.title,
          focusable: canSetAccess,
          onPress: canSetAccess ? () => toggle("access") : undefined,
          w: 28,
          h: 28,
          center: true,
          radius: radius.lg,
          fill: open === "access" ? "surface-press" : undefined,
          hover: canSetAccess ? "surface-hover" : undefined,
        },
        [icon(level.symbol, level.warning ? "status-warning" : "text-weak", 16)],
      ),
    ]),
    model: open ? onLeave({ onLeave: close }, [modelButton]) : modelButton,
    overlay:
      open === "model"
        ? popover(
            "model",
            "end",
            field,
            modelMenu(pick, available, change, actions, close, presetStore),
          )
        : open === "presets"
          ? popover(
              "model",
              "end",
              field,
              presetsEditor(pick, presetProviders, presetStore, available),
            )
          : open === "access"
            ? popover("access", "start", field, accessMenu(pick, levels, actions?.access))
            : null,
    floating,
    selection: () => selectionOf(pick),
  };
}

/** Whether automations and bots may use this agent: its terms can rule them out. */
const worksUnattended = (provider) => provider?.unattended?.allowed !== false;

/** `unattended` is for a model automations or bots run on. */
function settingsModelPicker({
  key: customKey,
  writer,
  unattended = false,
  inline,
  value,
  mixed = false,
  inherited,
  placeholder,
  labelPrefix,
  providers,
  hiddenModels,
  modelOrder,
  presets: saved,
  disabled,
  onChange,
  onClear,
  refresh,
  open: isOpen,
  onOpen,
  onDismiss,
  error,
}) {
  const ordered = orderProviders(providers, modelOrder);
  const usable = unattended ? ordered?.filter(worksUnattended) : ordered;
  const allOffered = (usable ?? []).filter((p) => p.available !== false && p.models?.length);
  const visibleOrdered = visibleProviders(usable, hiddenModels);
  const offered = (visibleOrdered ?? []).filter((p) => p.available !== false && p.models?.length);
  const key = customKey ?? (writer ? "setting-writer" : "setting-model");
  const agentId = writer ? value.agent : value?.instanceId;
  const provider = ordered?.find((p) => p.id === agentId);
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
    : pickOf({ modelSelection: value }, ordered, true);
  const presetList =
    writer || !Array.isArray(saved) ? [] : saved.map(fromKernelPreset).filter(Boolean);
  const usablePresets = presetList.filter((chosen) =>
    entryOf(allOffered, chosen.provider, chosen.slug),
  );
  const choosePreset = (chosen) => {
    apply(pick, chosen, allOffered);
    onChange(selectionOf(pick).modelSelection);
    onDismiss();
  };
  if (inline) {
    floating = null;
    const content = modelMenu(
      pick,
      visibleOrdered,
      () => onChange(selectionOf(pick).modelSelection),
      { inline, hidePresets: true },
      dismissDropdown,
    );
    return { content, options: floating };
  }
  const traits = writer ? { effort: "", symbols: [], summary: "" } : traitsOf(model, pick.options);
  const detail = traits.summary;
  const triggerLabel =
    (labelPrefix ?? (writer ? "Text generation model: " : "Default model: ")) +
    (mixed
      ? "Mixed"
      : (value?.model ? agent + ", " : "") + display + (detail ? ", " + detail : ""));
  const onPress = () => {
    if (isOpen) return onDismiss();
    close();
    tab = usablePresets.length ? "presets" : agentId;
    onOpen();
    refresh();
  };
  const trigger = tooltip({ text: triggerLabel }, [
    row(
      {
        key,
        ...control,
        role: "button",
        label: triggerLabel,
        selected: isOpen,
        disabled,
        focusable: !disabled,
        onPress: disabled ? undefined : onPress,
        hoverTransition: 0.1,
        fill: isOpen ? "surface-press" : "surface-hover",
        hover: disabled ? undefined : "surface-2",
        press: "surface-press",
      },
      [
        !mixed && agentId
          ? agentIcon(
              provider?.driver === "acpRegistry" ? agentId : (provider?.driver ?? agentId),
              16,
              null,
              provider?.accentColor,
            )
          : null,
        label(mixed ? "Mixed" : display, "control", {
          color: disabled ? "text-weaker" : "text-strong",
          maxW: detail && !mixed ? 160 : 240,
          truncate: true,
        }),
        !mixed && traits.effort
          ? label(traits.effort, "control", {
              key: key + "-effort",
              color: "text-weak",
              shrink: false,
            })
          : null,
        ...(mixed
          ? []
          : traits.symbols.map((symbol) =>
              box(
                {
                  key: key + "-mode-" + (symbol === "mode" ? "standard" : symbol),
                  shrink: false,
                  center: true,
                },
                [icon(symbol, disabled ? "icon-weaker" : "icon-base", 14)],
              ),
            )),
        icon("down", disabled ? "icon-weaker" : "icon-base", 12),
      ],
    ),
  ]);
  const terms = unattended && !mixed ? provider?.unattended : undefined;
  const notice = terms
    ? label(terms.notice, "meta", {
        key: key + "-notice",
        color: terms.allowed ? "text-weak" : "status-danger",
        wrap: true,
      })
    : null;
  const shown = { name: display, detail, label: triggerLabel, notice, onPress };
  if (!isOpen) return { trigger, shown, overlay: null };

  const available = writer
    ? (visibleOrdered ?? [])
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
    : offered;
  const change = () =>
    onChange(
      writer
        ? { agent: pick.provider, ...(pick.slug ? { model: pick.slug } : {}) }
        : selectionOf(pick).modelSelection,
    );
  const actions = {
    keepOpen: !writer,
    onClear,
    hidePresets: writer,
    inherited,
    catalogPending: providers === null,
    catalogError: error,
    refreshModels: refresh,
  };
  floating = null;
  const pickerMenu = modelMenu(pick, available, change, actions, onDismiss, {
    editable: false,
    providers: writer ? available : allOffered,
    list: presetList,
  });
  const overlay = anchored(
    { anchor: key, side: "bottom", align: "end", gap: 4, onDismiss, focusReturn: key },
    [
      usablePresets.length
        ? shortcuts(
            {
              key: key + "-presets",
              commands: presetJumps(presetList),
              context: { modelPickerOpen: true },
              onPress: ({ index }) => {
                const chosen = presetList[index];
                if (chosen && entryOf(allOffered, chosen.provider, chosen.slug))
                  choosePreset(chosen);
              },
            },
            [pickerMenu],
          )
        : pickerMenu,
    ],
  );
  return { trigger, shown, overlay, options: floating };
}

const machineTitle = (name, labels) =>
  name === "auto" ? "Auto" : name === "here" ? "This machine" : (labels[name] ?? name);
const machineSymbol = (name, icons) => icons[name] ?? "machines";

/**
 * The branches of a checkout, and the one the search names when there is none yet and `create` can
 * make it.
 */
function branchMenu({
  key = "details-branch-menu",
  width = 260,
  placeholder = "Find or create a branch",
  header,
  refs,
  loading,
  error,
  query: asked,
  marked = (ref) => ref.current,
  search,
  choose,
  create,
  dismiss,
}) {
  const run = (action) => () => {
    action();
    dismiss();
  };
  const typed = asked.trim();
  const shown = refs.filter(({ name }) => name.toLowerCase().includes(typed.toLowerCase()));
  const makes = create && typed && !loading && !refs.some(({ name }) => name === typed);
  const first = shown.length ? "branch-" + shown[0].name : makes ? "branch-create" : undefined;
  return menu(
    {
      key,
      width,
      maxH: 340,
      label: "Branches",
      header,
      search: {
        id: "branch-search",
        name: placeholder,
        placeholder,
        autoFocus: true,
        downTo: first,
        onChange: ({ text }) => search(text),
        onSubmit: () => {
          if (shown.length) run(() => choose(shown[0]))();
          else if (makes) run(() => create(typed))();
        },
      },
      footer: makes
        ? menuItem({
            key: "branch-create",
            symbol: "plus",
            title: "Create “" + typed + "”",
            onPress: run(() => create(typed)),
          })
        : null,
    },
    error
      ? [label(error, "control", { color: "status-danger", wrap: true, pad: 6 })]
      : shown.length
        ? shown.map((ref) =>
            menuItem({
              key: "branch-" + ref.name,
              title: ref.name,
              titleStyle: "reference",
              marked: marked(ref),
              onPress: run(() => choose(ref)),
            }),
          )
        : [
            row({ h: 32, px: menuLayout.rowPad, align: "center" }, [
              label(loading ? "Loading branches…" : "No branch matches", "meta"),
            ]),
          ],
  );
}

/**
 * Where new work runs: Auto, this machine or the linked machine `names`. `found` is what
 * threads.placeOptions answered; `linkedBlocked` says why a linked machine can't be picked.
 */
function machineMenu({
  key,
  names,
  labels,
  icons,
  found,
  value,
  autoStays,
  linkedBlocked,
  onSelect,
}) {
  const candidates = new Map(found?.candidates?.map((each) => [each.machine, each]));
  const auto = autoStays ? "here" : found?.auto;
  const option = (name, detail, disabled) =>
    menuItem({
      key: key + "-" + name,
      symbol: machineSymbol(name, icons),
      title: machineTitle(name, labels),
      height: 48,
      detail,
      marked: name === value,
      disabled,
      onPress: () => onSelect(name),
    });
  const machine = (name, blocked) => {
    const candidate = candidates.get(name);
    return option(name, blocked || candidate?.reason, !!blocked || candidate?.eligible === false);
  };
  return menu({ key: key + "-menu", width: 240, label: "Runs on" }, [
    option(
      "auto",
      auto === null ? "No machine can take it" : auto && machineTitle(auto, labels),
      auto === null,
    ),
    machine("here"),
    menuDivider(),
    ...names.map((name) => machine(name, linkedBlocked)),
    found?.error ? label(found.error, "meta", { color: "status-danger", wrap: true }) : null,
  ]);
}

module.exports = {
  access,
  controls,
  displayName,
  editPresetRow,
  effortLabel,
  effortOf,
  entryOf,
  fit,
  openModel,
  fromKernelPreset,
  machineMenu,
  branchMenu,
  machineSymbol,
  machineTitle,
  orderProviders,
  setDefaultPresets,
  settingsModelPicker,
  worksUnattended,
  sortModels,
  speedOf,
  toKernelPreset,
  modelHidden,
  visibleProviders,
  withModelHidden,
};
