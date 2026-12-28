const {
  anchored,
  box,
  col,
  divider: sharedDivider,
  iconButton,
  label,
  menu,
  menuItem,
  menuLayout,
  radius,
  rich,
  row,
  searchField,
  settingRow,
  tooltip,
  control,
} = require("./view");
const rpc = require("./rpc");
const fontFamilies = require("@unblock/fontFamilies");

function swatches(colors, compact = false) {
  if (compact) {
    const pair = (a, b) =>
      row(
        { gap: 1 },
        [a, b].map((token) => box({ w: 6, h: 6, radius: 1, fill: colors[token] ?? token })),
      );
    return col({ gap: 1, shrink: false }, [
      pair("bg-base", "text-interactive"),
      pair("status-success", "markdown-code"),
    ]);
  }
  return row(
    { gap: 3, shrink: false },
    ["bg-base", "text-interactive", "status-success", "markdown-code"].map((token) =>
      box({ w: 11, h: 11, radius: 3, fill: colors[token] ?? token }),
    ),
  );
}

function preview(appearance, width, colors) {
  const ink = colors["text-strong"];
  const muted = colors["text-weak"];
  const raised = colors["surface-1"];
  const paper = colors["bg-base"];
  const line = (text, color = ink, props = {}) =>
    label(text, "body", { size: 5, lineHeight: 8, color, truncate: true, ...props });
  const dot = (fill) => box({ w: 4, h: 4, radius: 2, fill });
  const panel = { h: "full", fill: paper, radius: 4, minW: 0 };
  const divider = () => box({ h: 1, w: "full", fill: colors["border-weak"] });
  const file = (text, fill, color) =>
    row({ w: "full", px: 4, fill }, [line(text, color, { mono: true })]);
  return row(
    {
      key: "theme-preview-" + appearance,
      w: width,
      h: 136,
      pad: 2,
      gap: 2,
      radius: 6,
      fill: colors["bg-weak"],
      shrink: false,
    },
    [
      col({ w: Math.floor(width * 0.19), h: "full", px: 3, py: 5, gap: 3 }, [
        row({ gap: 2, h: 9 }, [
          dot(colors["status-danger"]),
          dot(colors["status-warning"]),
          dot(colors["status-success"]),
        ]),
        ...["Inbox", "Bots", "Shipwright", "Courier"].map((title) => line(title, muted)),
        line("Active", muted, { weight: 500 }),
        row({ fill: raised, radius: 2, px: 2 }, [line("Fix checkout crash")]),
        line("Name the app", muted),
        line("Polish product page", muted),
        box({ grow: 1 }),
        line("Personal"),
      ]),
      col({ ...panel, grow: 1, gap: 3, py: 5 }, [
        line("unblock   /   Fix checkout crash", ink, { mx: 5, weight: 500 }),
        divider(),
        col({ mx: 5, pad: 5, radius: 4, fill: raised }, [
          line("Checkout crashes when I lock my phone."),
          line("Can you reproduce it and fix it?"),
        ]),
        ...[
          ["Reproduced on iPhone 17", "EXC_BAD_ACCESS"],
          ["Updated checkout.ts", "+4  −1"],
          ["Ran checkout tests", "12 passed"],
        ].map(([title, detail]) =>
          row({ mx: 5, align: "center", gap: 3 }, [
            dot(colors["status-success"]),
            line(title),
            box({ grow: 1 }),
            line(detail, muted),
          ]),
        ),
        box({ grow: 1 }),
        col({ mx: 5, pad: 5, radius: 4, fill: raised, gap: 8 }, [
          line("Ask anything, @ files, $ skills, / commands", muted),
          row({ gap: 4, align: "center" }, [
            line("+", ink),
            box({ grow: 1 }),
            line("Opus 5.5   High", muted),
            dot(ink),
          ]),
        ]),
      ]),
      col({ ...panel, w: Math.floor(width * 0.32), py: 5 }, [
        line("Diff    +4   −1", ink, { mx: 5, weight: 500 }),
        box({ h: 5 }),
        divider(),
        line("checkout.ts", ink, { mx: 5, lineHeight: 15 }),
        file("17   function resume() {", paper, colors["markdown-code"]),
        file("18 −   open(cart.id)", colors["status-danger-bg"], colors["status-danger"]),
        ...[
          "18 +   const cart = current()",
          "19 +   if (!cart) return",
          "20 +   store.retain(cart)",
          "21 +   open(cart.id)",
        ].map((text) => file(text, colors["status-success-bg"], colors["status-success"])),
        file("22   }", paper, muted),
        box({ grow: 1 }),
        divider(),
        line("Terminal", muted, { mx: 5, lineHeight: 14 }),
        line("$ pnpm test checkout", ink, { mx: 5, mono: true }),
        line("✓ 12 passed", colors["status-success"], { mx: 5 }),
      ]),
    ],
  );
}

function typographySamples() {
  const surface = { w: "full", radius: radius.lg, fill: "bg-base", shrink: false };
  const mono = { mono: true, size: 13, lineHeight: 21, color: "text-strong" };
  const edit = (text, kind) =>
    row({ w: "full", px: 12, fill: "status-" + kind + "-bg" }, [
      label(text, "body", { ...mono, color: "status-" + kind, truncate: true }),
    ]);
  return [
    col({ ...surface, key: "theme-sans-preview", px: 12, py: 10 }, [
      rich(
        [
          "Fix the crash in ",
          { text: "checkout.ts", color: "text-interactive", weight: 500 },
          " and run the checkout tests.",
        ],
        { size: 14, lineHeight: 22, color: "text-strong", wrap: true },
      ),
    ]),
    col({ ...surface, key: "theme-mono-preview", py: 8 }, [
      edit("−  open(cart.id)", "danger"),
      edit("+  if (cart) open(cart.id)", "success"),
      row({ w: "full", px: 12, pt: 6, gap: 12, align: "center" }, [
        label("$ pnpm test checkout", "body", { ...mono, truncate: true }),
        label("12 passed", "body", { ...mono, color: "status-success", shrink: false }),
      ]),
    ]),
  ];
}

module.exports = function createThemesSettings(host) {
  let catalog = null;
  let request = null;
  let error = null;
  let listedEdits = 0;
  let query = "";

  function reset() {
    catalog = null;
    request = null;
    error = null;
  }

  function render(state) {
    const setting = state.byId.get("themes.selected");
    if (error) return label(error, "body", { color: "status-danger", wrap: true });
    if (!setting || !catalog) return null;
    const { value } = setting;
    const scheme = value.scheme ?? "system";
    const system = scheme === "system";
    const active = system ? state.appearance : scheme;
    const width = (state.width - 22) / 2;
    const valueWidth = Math.max(72, Math.min(172, state.width - 295));
    const fallback = catalog.find((t) => t.id === "themes.unblock");
    const selected = (mode) => catalog.find((t) => t.id === value[mode]) ?? fallback;
    const light = selected("light");
    const dark = selected("dark");
    const current = system && light !== dark ? null : selected(active);
    const palette = (theme, mode) => ({
      ...fallback?.[mode]?.colors,
      ...(theme?.[mode] ?? theme?.dark ?? theme?.light)?.colors,
    });
    function write(changes) {
      host.closeSelect();
      if (Object.keys(changes).some((key) => value[key] !== changes[key]))
        host.writeSetting(setting, { ...value, ...changes });
    }

    function selector(key, title, name, dropdown, leading) {
      const open = host.isOpenSelect(key);
      return [
        host.shared.settingsSelectTrigger({
          key,
          title,
          valueText: name,
          valueNode: row({ w: valueWidth, gap: 8, align: "center" }, [
            leading,
            label(name, "control", { color: "text-strong", truncate: true, minW: 0 }),
          ]),
          disabled: state.disabled,
          open,
          onPress: () => {
            query = "";
            if (open) host.closeSelect();
            else host.openSelect(key);
          },
        }),
        open
          ? anchored(
              {
                anchor: key,
                side: "bottom",
                align: "end",
                gap: 4,
                onDismiss: host.closeSelect,
                focusReturn: key,
              },
              [dropdown({ key: key + "-menu", width: 266, label: title })],
            )
          : null,
      ];
    }

    function revert(key, title, changes) {
      if (!Object.keys(changes).some((k) => value[k] !== changes[k])) return null;
      return iconButton({
        key,
        title: "Reset " + title,
        symbol: "revert",
        size: control.h,
        iconSize: 14,
        onPress: state.disabled ? undefined : () => write(changes),
      });
    }

    function fontRow(slot, title, base, defaultFont) {
      const key = "theme-" + slot;
      const sizeKey = slot + "Size";
      const size = value[sizeKey] ?? base;
      const font = value[slot] ?? defaultFont;
      function step(delta) {
        const next = size + delta;
        const disabled = state.disabled || Math.abs(base - next) > 2;
        const action = delta < 0 ? "decrease" : "increase";
        const tip = (delta < 0 ? "Decrease " : "Increase ") + title.toLowerCase() + " size";
        return tooltip({ text: tip }, [
          row(
            {
              key: key + "-" + action,
              role: "button",
              label: tip,
              center: true,
              w: control.h,
              h: control.h,
              radius: radius.lg,
              disabled,
              focusable: !disabled,
              hover: disabled ? undefined : "surface-hover",
              press: "surface-press",
              onPress: disabled
                ? undefined
                : () => write({ [sizeKey]: next === base ? undefined : next }),
            },
            [
              label(delta < 0 ? "−" : "+", "body", {
                color: disabled ? "text-weaker" : "text-strong",
              }),
            ],
          ),
        ]);
      }
      return settingRow({ title }, [
        revert(key + "-reset", title.toLowerCase(), { [slot]: undefined, [sizeKey]: undefined }),
        ...selector(key, title, font, (props) => {
          const names = new Set([defaultFont, ...fontFamilies(slot === "mono")]);
          const matches = (text) => {
            const term = text.trim().toLowerCase();
            return Array.from(names).filter((name) => name.toLowerCase().includes(term));
          };
          const results = matches(query);
          const choose = (name) => write({ [slot]: name === defaultFont ? undefined : name });
          const searchHeight = 38;
          const header = row(
            { w: "full", h: searchHeight, align: "center", px: 10, shrink: false },
            [
              searchField(
                {
                  id: key + "-search",
                  placeholder: "Search fonts",
                  autoFocus: true,
                  downTo: results.length ? key + "-0" : undefined,
                  onChange: ({ text }) => {
                    query = text;
                  },
                  onSubmit: results.length
                    ? ({ text }) => {
                        const first = matches(text)[0];
                        if (first) choose(first);
                      }
                    : undefined,
                },
                null,
                true,
              ),
            ],
          );
          return menu(
            {
              ...props,
              header,
              height: searchHeight + menuLayout.pad * 2 + Math.min(names.size, 6) * 32,
            },
            results.length
              ? results.map((name, i) =>
                  menuItem({
                    key: key + "-" + i,
                    title: name,
                    marked: name === font,
                    onPress: () => choose(name),
                  }),
                )
              : [label("No matching fonts", "control", { pad: 8 })],
          );
        }),
        row(
          {
            key: key + "-size",
            h: 32,
            px: 2,
            radius: radius.lg,
            align: "center",
            fill: "surface-hover",
            shadow: "button",
          },
          [
            step(-1),
            row({ w: 48, center: true }, [
              label(size + " px", "control", { color: "text-strong" }),
            ]),
            step(1),
          ],
        ),
      ]);
    }

    function sample(mode, name, theme) {
      return col({ w: width, gap: 8, shrink: false }, [
        row({ w: "full", align: "center", gap: 6 }, [
          label(name, "control", { weight: 500, color: "text-strong" }),
          label(theme?.name ?? value[mode], "control", { minW: 0, truncate: true }),
        ]),
        preview(mode, width, palette(theme, mode)),
      ]);
    }
    const fonts = (current ?? selected(state.appearance))?.fonts;
    const [sansPreview, monoPreview] = typographySamples();
    const modes = system ? ["light", "dark"] : [scheme];
    const assignments = (get) => Object.fromEntries(modes.map((mode) => [mode, get(mode)]));
    return [
      settingRow({ title: "Color scheme" }, [
        host.shared.settingsTabs({
          key: "theme-scheme",
          options: [
            { key: "system", title: "System" },
            { key: "light", title: "Light" },
            { key: "dark", title: "Dark" },
          ],
          value: scheme,
          disabled: state.disabled,
          onChange: (key) => write({ scheme: key }),
        }),
      ]),
      settingRow({ title: "Theme" }, [
        revert(
          "theme-reset",
          "theme",
          assignments((mode) => setting.default[mode]),
        ),
        ...selector(
          "theme-select",
          "Theme",
          current?.name ?? "Mixed",
          (props) =>
            menu(
              props,
              catalog
                .filter((theme) => modes.every((mode) => theme[mode]))
                .map((theme) =>
                  menuItem({
                    key: "theme-select-" + theme.id,
                    title: theme.name,
                    leading: swatches(palette(theme, active)),
                    marked: theme === current,
                    onPress: () => write(assignments(() => theme.id)),
                  }),
                ),
            ),
          current ? swatches(palette(current, active), true) : null,
        ),
      ]),
      row({ w: "full", gap: 22, pt: 18, pb: 28, shrink: false }, [
        sample("light", "Light", light),
        sample("dark", "Dark", dark),
      ]),
      sharedDivider(),
      row({ h: 46, align: "end", pb: 8, shrink: false }, [
        label("Typography", "control", { weight: 500 }),
      ]),
      fontRow("sans", "Interface font", 14, fonts?.sans ?? "Geist"),
      sansPreview,
      box({ h: 8, shrink: false }),
      fontRow("mono", "Monospace font", 13, fonts?.mono ?? "Geist Mono"),
      monoPreview,
    ];
  }

  return {
    "themes.settings": {
      onShow(state) {
        if (state.disabled || request || error || !state.byId.has("themes.selected")) return;
        if (catalog && listedEdits === state.themeEdits) return;
        listedEdits = state.themeEdits;
        request = host.invoke("themes.list", {});
      },
      receive(frame, unwrap) {
        if (!request || frame.id !== request) return false;
        request = null;
        const result = unwrap(frame);
        if (Array.isArray(result)) catalog = result;
        else error = rpc.reason(frame.error, "Unable to read themes.");
        return true;
      },
      pending: () => !catalog && !!request,
      onScopeChange: reset,
      onHide: reset,
      onTargetChange: reset,
      disconnect: reset,
      render,
    },
  };
};
