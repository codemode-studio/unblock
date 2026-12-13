const {
  agentIcon,
  chord,
  anchored,
  box,
  button,
  col,
  dragHandle,
  icon,
  iconButton,
  label,
  menu,
  menuDivider,
  menuItem,
  motion,
  radius,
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
const rowPitch = 31;
const editPitch = 38;

let made = 0;
function preset(provider, slug, options) {
  made += 1;
  return { id: "preset-" + made, provider, slug, options };
}

function defaults() {
  return [
    preset("claudeAgent", "claude-opus-5-5", { effort: "high" }),
    preset("claudeAgent", "claude-fable-5-2", { effort: "max", ultracode: true }),
    preset("codex", "gpt-6.3-astra", { effort: "high", serviceTier: "priority" }),
    preset("claudeAgent", "claude-opus-5-5", { effort: "medium", fastMode: true }),
    preset("grokBuild", "grok-4.6", { effort: "low" }),
  ];
}

let presets = defaults();
let history = [];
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

function entriesOf(providers) {
  return providers.flatMap((provider) => provider.models.map((model) => ({ provider, model })));
}

function entryOf(providers, providerId, slug) {
  const provider = providers.find((p) => p.id === providerId);
  const model = provider?.models.find((m) => m.slug === slug);
  return model ? { provider, model } : null;
}

function descriptorsOf(model) {
  return model?.capabilities?.optionDescriptors ?? [];
}

function effortsOf(model) {
  const effort = descriptorsOf(model).find((d) => d.id === "effort");
  const injected = new Set(effort?.promptInjectedValues ?? []);
  return (effort?.options ?? []).filter((option) => !injected.has(option.id));
}

function speedsOf(model) {
  const descriptors = descriptorsOf(model);
  const tier = descriptors.find((d) => d.id === "serviceTier" && d.type === "select");
  if (tier) {
    const standard = tier.options.find((o) => o.isDefault) ?? tier.options[0];
    return tier.options.map((option) => ({
      id: option.id,
      title: option.label,
      detail: option.description,
      standard: option === standard,
      on: (options) => (options.serviceTier ?? standard.id) === option.id,
      set(options) {
        if (option === standard) delete options.serviceTier;
        else options.serviceTier = option.id;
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
  const on = [
    speed && !speed.standard ? { word: speed.title, symbol: speedSymbol(speed) } : null,
    ultracode && options.ultracode ? { word: ultracode.label, symbol: "ultracode" } : null,
  ].filter(Boolean);
  return {
    words: on.map((mode) => mode.word),
    symbols: on.length ? on.map((mode) => mode.symbol) : ["mode"],
    offered: speeds.length > 0 || Boolean(ultracode),
  };
}

function fit(model, options) {
  const efforts = effortsOf(model);
  const ids = new Set(descriptorsOf(model).map((d) => d.id));
  const fitted = {
    effort: efforts.some((o) => o.id === options.effort)
      ? options.effort
      : (efforts.find((o) => o.isDefault) ?? efforts[0])?.id,
  };
  if (options.fastMode === true && ids.has("fastMode")) fitted.fastMode = true;
  if (options.ultracode === true && ids.has("ultracode")) fitted.ultracode = true;
  const speed = speedsOf(model).find((s) => s.id === options.serviceTier);
  if (speed && !speed.standard) fitted.serviceTier = speed.id;
  return fitted;
}

function same(a, b) {
  const keys = ["effort", "fastMode", "ultracode", "serviceTier"];
  return (
    a.provider === b.provider &&
    a.slug === b.slug &&
    keys.every((key) => a.options[key] === b.options[key])
  );
}

function pickOf(thread, providers) {
  let pick = picks.get(thread.threadId);
  if (!pick) {
    const { instanceId, model: slug, options = [] } = thread.modelSelection;
    const entry = entryOf(providers, instanceId, slug) ?? entriesOf(providers)[0];
    const given = Object.fromEntries(options.map((option) => [option.id, option.value]));
    pick = {
      provider: entry.provider.id,
      slug: entry.model.slug,
      options: fit(entry.model, given),
      mode: thread.runtimeMode,
    };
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

function remember(list = presets) {
  history.push(list.map((p) => ({ ...p, options: { ...p.options } })));
}

function traitsOf(model, options) {
  const effort = effortsOf(model).find((o) => o.id === options.effort);
  return [effort?.label, ...modeOf(model, options).words].filter(Boolean).join(" · ");
}

function shortcutLabel(index) {
  return index < limit ? chord(String(index + 1)) : "";
}

function section(title) {
  const props = { w: "full", h: 28, pt: 6, px: 10, align: "center", shrink: false };
  return row({ ...props, key: "section-" + title, enter: "none", exit: "none" }, [
    label(title, "section"),
  ]);
}

function chevron() {
  return row({ w: 10, h: 10, center: true, rotate: 90 }, [icon("right", "text-weaker", 10)]);
}

function choiceRow({ key, title, selected, onPress, leading, trailing }) {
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
      ...leading,
      selected ? icon("check", "text-interactive", 13) : null,
      box({ grow: 1 }),
      ...trailing,
    ],
  );
}

function presetRow(chosen, index, pick, providers) {
  const entry = entryOf(providers, chosen.provider, chosen.slug);
  if (!entry) return null;
  const name = short(entry.model.name);
  const traits = traitsOf(entry.model, chosen.options);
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
      agentIcon(entry.provider.driver, 14),
      label(name, "control", { color: "text-strong", weight: selected ? 500 : 400 }),
      traits ? label(traits, "meta", { truncate: true }) : null,
    ],
    trailing: [label(shortcutLabel(index), "reference", { size: 11, lineHeight: 14 })],
  });
}

function modelRow(entry, pick, choose, withAgent) {
  const { provider, model } = entry;
  const selected = pick.provider === provider.id && pick.slug === model.slug;
  return choiceRow({
    key: "model-" + model.slug,
    title: short(model.name),
    selected,
    onPress: () => choose(entry),
    leading: [
      withAgent ? agentIcon(provider.driver, 14) : null,
      label(short(model.name), "control", {
        color: "text-strong",
        weight: selected ? 500 : 400,
        truncate: true,
      }),
    ],
    trailing: [withAgent ? label(provider.name, "meta") : null],
  });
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
        sub = null;
        if (query) {
          query = "";
          searches++;
        }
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
    options.map((choice) => {
      const selected = pick.options.effort === choice.id;
      return row(
        {
          key: "effort-" + choice.id,
          role: "radio",
          label: choice.label,
          selected,
          focusable: true,
          onPress: () => {
            pick.options.effort = choice.id;
          },
          grow: 1,
          h: 24,
          px: 8,
          center: true,
          radius: radius.md,
          fill: selected ? "surface-2" : undefined,
          shadow: selected ? "raised" : undefined,
          hover: selected ? undefined : "surface-hover",
        },
        [
          label(choice.label, "meta", {
            color: selected ? "text-strong" : "text-weak",
            weight: selected ? 500 : 400,
          }),
        ],
      );
    }),
  );
}

function toggleGlyph(on) {
  return box({ w: 26, h: 16, radius: 8, shrink: false, fill: on ? "accent" : "surface-press" }, [
    box({ pin: { top: 2, left: on ? 12 : 2 }, w: 12, h: 12, radius: 6, fill: "text-strong" }),
  ]);
}

function modeMenu(key, model, options, change) {
  const speeds = speedsOf(model);
  const ultracode = ultracodeOf(model);
  return menu({ key, width: 248, label: "Mode" }, [
    ...speeds.map((speed) =>
      menuItem({
        key: key + "-" + speed.id,
        symbol: speedSymbol(speed),
        title: speed.title,
        detail: speed.detail,
        marked: speed.on(options),
        onPress() {
          change(() => speed.set(options));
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
            change(() => {
              if (options.ultracode) delete options.ultracode;
              else options.ultracode = true;
            });
          },
        })
      : null,
  ]);
}

function dropdown(anchor, side, align, child) {
  const gap = side === "top" ? 6 : 4;
  return anchored({ anchor, side, align, gap, onDismiss: () => (sub = null) }, [child]);
}

function modelMenu(pick, providers) {
  const entries = entriesOf(providers);
  const current = entryOf(providers, pick.provider, pick.slug);
  const mode = modeOf(current?.model, pick.options);
  const choose = ({ provider, model }) => {
    pick.provider = provider.id;
    pick.slug = model.slug;
    pick.options = fit(model, pick.options);
    close();
  };
  const needle = query.trim().toLowerCase();
  const matches = ({ provider, model }) =>
    short(model.name).toLowerCase().includes(needle) ||
    provider.name.toLowerCase().includes(needle);
  let list;
  let first;
  if (needle) {
    const found = presets
      .map((chosen, index) => ({
        chosen,
        index,
        entry: entryOf(providers, chosen.provider, chosen.slug),
      }))
      .filter(({ entry }) => entry && matches(entry));
    const models = entries.filter(matches);
    first = found.length ? found[0].chosen.id : models[0] && "model-" + models[0].model.slug;
    list = [
      found.length ? section("Presets") : null,
      ...found.map(({ chosen, index }) => presetRow(chosen, index, pick, providers)),
      models.length ? section("Models") : null,
      ...models.map((entry) => modelRow(entry, pick, choose, true)),
      found.length || models.length
        ? null
        : row({ w: "full", h: 30, px: 10, align: "center" }, [
            label("No models match", "control", { color: "text-weaker" }),
          ]),
    ];
  } else if (tab === "presets") {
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
          px: 10,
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
    first = shown[0] && "model-" + shown[0].model.slug;
    list = shown.map((entry) => modelRow(entry, pick, choose, false));
  }
  const tallest = Math.max(
    presets.length * rowPitch + 40,
    ...providers.map((provider) => provider.models.length * rowPitch),
  );
  const words = mode.words.join(" · ") || "Standard";
  if (sub === "mode")
    floating = dropdown(
      "mode",
      "top",
      "end",
      modeMenu("mode-menu", current.model, pick.options, (run) => run()),
    );
  return col(
    {
      key: "model-menu",
      role: "dialog",
      label: "Model",
      w: 412,
      fill: "surface-floating",
      radius: radius.panel,
      shadow: "floating",
      clip: true,
    },
    [
      row({ w: "full", minH: 0, shrink: true }, [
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
            railButton("presets", icon("preset", "text-weak", 15), tab === "presets", "Presets"),
            ...providers.map((p) =>
              railButton(p.id, agentIcon(p.driver, 16), tab === p.id, p.name),
            ),
          ],
        ),
        box({ w: 1, fill: "border-weak", shrink: false }),
        col({ grow: 1, minW: 0, minH: 0, shrink: true, pad: 6, gap: 1 }, [
          row({ w: "full", h: 34, px: 10, gap: 8, align: "center", shrink: false }, [
            icon("find", "text-weaker", 14),
            col({ grow: 1, minW: 0 }, [
              textField({
                id: "model-search-" + searches,
                autoFocus: true,
                transient: true,
                downTo: first,
                placeholder: "Search all models",
                onChange: ({ text }) => {
                  query = text;
                },
              }),
            ]),
          ]),
          box({ w: "full", h: 1, fill: "border-weak", shrink: false }),
          col(
            { w: "full", h: tallest + 4, minH: 0, shrink: true, scrollY: true, pt: 4, gap: 1 },
            list,
          ),
        ]),
      ]),
      box({ w: "full", h: 1, fill: "border-weak", shrink: false }),
      row({ w: "full", py: 8, px: 10, gap: 8, align: "center", shrink: false }, [
        effortControl(current?.model, pick),
        mode.offered
          ? row(
              {
                key: "mode",
                role: "button",
                label: "Mode: " + words,
                focusable: true,
                onPress: () => toggleSub("mode"),
                h: 32,
                pl: 10,
                pr: 8,
                gap: 5,
                align: "center",
                shrink: false,
                radius: radius.lg,
                fill: sub === "mode" ? "surface-press" : "surface-hover",
                shadow: "raised",
                hover: "surface-2",
              },
              [
                ...mode.symbols.map((symbol) => icon(symbol, "text-weak", 12)),
                mode.words.length > 1 ? null : label(words, "meta", { color: "text-weak" }),
                chevron(),
              ],
            )
          : null,
      ]),
    ],
  );
}

function select(key, title, props, children) {
  return row(
    {
      key,
      role: "button",
      label: title,
      focusable: true,
      onPress: () => toggleSub(key),
      h: 28,
      px: 8,
      gap: 8,
      align: "center",
      shrink: false,
      radius: radius.md,
      fill: sub === key ? "surface-press" : "surface-hover",
      hover: "surface-2",
      ...props,
    },
    [...children, chevron()],
  );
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
  else if (presets.some((p, i) => p !== order[i])) remember(order);
}

function edit(run) {
  remember();
  run();
}

function editRow(chosen, index, providers) {
  const entry = entryOf(providers, chosen.provider, chosen.slug);
  if (!entry) return null;
  const name = short(entry.model.name);
  const efforts = effortsOf(entry.model);
  const effort = efforts.find((o) => o.id === chosen.options.effort);
  const mode = modeOf(entry.model, chosen.options);
  const keys = {
    model: chosen.id + "-model",
    effort: chosen.id + "-effort",
    mode: chosen.id + "-mode",
  };
  if (sub === keys.model)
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
              key: keys.model + "-" + model.slug,
              title: short(model.name),
              leading: agentIcon(provider.driver, 14),
              marked: chosen.provider === provider.id && chosen.slug === model.slug,
              height: 30,
              onPress() {
                edit(() => {
                  chosen.provider = provider.id;
                  chosen.slug = model.slug;
                  chosen.options = fit(model, chosen.options);
                });
                sub = null;
              },
            }),
          ),
        ]),
      ),
    );
  if (sub === keys.effort)
    floating = dropdown(
      keys.effort,
      "bottom",
      "start",
      menu(
        { key: keys.effort + "-menu", width: 160, label: "Effort" },
        efforts.map((choice) =>
          menuItem({
            key: keys.effort + "-" + choice.id,
            title: choice.label,
            marked: chosen.options.effort === choice.id,
            height: 30,
            onPress() {
              edit(() => {
                chosen.options.effort = choice.id;
              });
              sub = null;
            },
          }),
        ),
      ),
    );
  if (sub === keys.mode)
    floating = dropdown(
      keys.mode,
      "bottom",
      "start",
      modeMenu(keys.mode + "-menu", entry.model, chosen.options, edit),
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
        agentIcon(entry.provider.driver, 13),
        label(name, "control", { color: "text-strong", grow: 1, truncate: true }),
      ]),
      select(keys.effort, "Effort: " + (effort?.label ?? "Default"), { w: 92 }, [
        label(effort?.label ?? "Default", "meta", { color: "text-weak", grow: 1 }),
      ]),
      mode.offered
        ? select(keys.mode, "Mode: " + (mode.words.join(", ") || "Standard"), { w: 132 }, [
            label(mode.words.join(" · ") || "Standard", "meta", {
              color: "text-weak",
              grow: 1,
              truncate: true,
            }),
          ])
        : row({ w: 132, px: 8, shrink: false }, [label("Standard only", "meta")]),
      iconButton({
        key: chosen.id + "-delete",
        title: "Delete " + name,
        symbol: "delete",
        color: "text-weak",
        onPress() {
          remember();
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
      clip: true,
    },
    [
      row({ w: "full", h: 44, pl: 16, pr: 8, gap: 8, align: "center", shrink: false }, [
        label("Edit presets", "card", { grow: 1 }),
        button({
          key: "presets-done",
          title: "Done",
          primary: true,
          compact: true,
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
      row({ w: "full", pad: 8, gap: 6, align: "center", shrink: false }, [
        button({
          key: "presets-add",
          title: "Add preset",
          compact: true,
          onPress:
            presets.length < limit
              ? () => {
                  remember();
                  presets.push(preset(pick.provider, pick.slug, { ...pick.options }));
                }
              : undefined,
        }),
        box({ grow: 1 }),
        button({
          key: "presets-undo",
          title: "Undo",
          quiet: true,
          compact: true,
          onPress: history.length
            ? () => {
                presets = history.pop();
                sub = null;
              }
            : undefined,
        }),
        button({
          key: "presets-reset",
          title: "Reset to defaults",
          quiet: true,
          compact: true,
          onPress() {
            remember();
            presets = defaults();
            sub = null;
          },
        }),
      ]),
    ],
  );
}

function accessMenu(pick) {
  return menu(
    { key: "access-menu", width: 220, label: "Access" },
    access.map((level) =>
      menuItem({
        key: "access-" + level.mode,
        symbol: level.symbol,
        title: level.title,
        warning: level.warning,
        marked: pick.mode === level.mode,
        onPress: () => {
          pick.mode = level.mode;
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

function controls(thread, providers) {
  floating = null;
  const pick = pickOf(thread, providers);
  const entry = entryOf(providers, pick.provider, pick.slug);
  const level = access.find((a) => a.mode === pick.mode) ?? access[2];
  const name = short(entry?.model.name ?? pick.slug);
  const traits = traitsOf(entry?.model, pick.options);
  const picking = open === "model" || open === "presets";
  const field = "composer-" + thread.threadId;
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
    model: shortcuts(
      {
        keys: presets.slice(0, limit).map((_, index) => "mod+" + (index + 1)),
        onPress: ({ index }) => apply(pick, presets[index], providers),
      },
      [
        row(
          {
            key: "model",
            role: "button",
            label: "Model: " + (traits ? name + ", " + traits : name),
            focusable: true,
            onPress: () => (picking ? close() : toggle("model")),
            h: 28,
            px: 8,
            gap: 6,
            radius: radius.md,
            align: "center",
            fill: picking ? "surface-press" : undefined,
            hover: "surface-hover",
          },
          [
            agentIcon(entry?.provider.driver, 15),
            label(name, "control"),
            traits ? label(traits, "control", { color: "text-weaker" }) : null,
          ],
        ),
      ],
    ),
    overlay:
      open === "model"
        ? popover("model", "end", field, modelMenu(pick, providers))
        : open === "presets"
          ? popover("model", "end", field, presetsEditor(pick, providers))
          : open === "access"
            ? popover("access", "start", field, accessMenu(pick))
            : null,
    floating,
    selection: () => ({
      modelSelection: {
        instanceId: pick.provider,
        model: pick.slug,
        options: Object.entries(pick.options)
          .filter(([, value]) => value !== undefined)
          .map(([id, value]) => ({ id, value })),
      },
      runtimeMode: pick.mode,
    }),
  };
}

module.exports = { controls };
