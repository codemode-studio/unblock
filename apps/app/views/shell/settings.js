const ui = require("@rune/ui");
const {
  accessLevels,
  anchored,
  box,
  button,
  col,
  control,
  dialog,
  feedback,
  hold,
  icon,
  iconButton,
  input: textInput,
  label,
  layer,
  menu,
  menuDivider,
  menuItem,
  privateText,
  radius,
  reveal,
  row,
  settingsControlGap,
  selection,
  selectTrigger: settingsSelectTrigger,
  settingsSwitch,
  spaceTile,
  tabRadius,
  tabSize,
  track,
  emptyState,
} = require("./view");
const createSettingsViews = require("./settings-views");

const SLOW_SCOPE_MS = 1000;
const STANDARD_NAV_ORDER = [null, "Workspace", "Code", "Connections"];

function formatSeconds(value, zeroLabel) {
  if (value === 0) return zeroLabel ?? "Off";
  if (value === 60) return "Every minute";
  if (value === 3600) return "Every hour";
  if (value % 3600 === 0) return "Every " + value / 3600 + " hours";
  if (value % 60 === 0) return "Every " + value / 60 + " minutes";
  return "Every " + value + " seconds";
}

function formatDays(value, zeroLabel) {
  if (value === 0) return zeroLabel ?? "Never";
  return value === 1 ? "1 day" : value + " days";
}

function titleCase(text) {
  return String(text ?? "")
    .replace(/[-_]+/g, " ")
    .replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
}

function formatCount(count, uiMeta, fallbackOne, fallbackOther) {
  const template = count === 1 ? uiMeta.countOne : uiMeta.countOther;
  if (template) return template.replace(/\{\{\s*count\s*\}\}/g, String(count));
  return count + " " + (count === 1 ? fallbackOne : fallbackOther);
}

function settingMeta(setting) {
  const declared = setting.ui ?? {};
  return {
    page: declared.page ?? setting.extensionId,
    section: declared.section ?? titleCase(setting.extensionId),
    sectionOrder: declared.sectionOrder ?? 1000,
    order: declared.order ?? 1000,
    title: declared.label ?? setting.title ?? setting.id,
    hint: declared.hint,
    searchTitle: declared.searchTitle,
    placeholder: declared.placeholder,
    emptyLabel: declared.emptyLabel,
    countOne: declared.countOne,
    countOther: declared.countOther,
    control: declared.control ?? "auto",
    beside: declared.beside,
    mono: !!declared.mono,
    options: declared.options,
    allowCustom: declared.allowCustom,
    min: declared.min,
    max: declared.max,
    unit: declared.unit,
    zeroLabel: declared.zeroLabel,
    fields: declared.fields,
    summary: declared.summary,
    sensitive: !!declared.sensitive,
    sensitiveLabel: declared.sensitiveLabel,
    hidden: !!declared.hidden,
  };
}

function isBoolSetting(setting, meta) {
  if (meta.control === "switch") return true;
  if (meta.control !== "auto") return false;
  return (
    setting.schema?.type === "boolean" ||
    typeof setting.value === "boolean" ||
    typeof setting.default === "boolean"
  );
}

function isIntegerSetting(setting, meta) {
  if (meta.control === "integer" || meta.allowCustom === "integer") return true;
  if (meta.control !== "auto") return false;
  const type = setting.schema?.type;
  return (
    type === "integer" ||
    (type !== "number" &&
      type !== "string" &&
      typeof setting.default === "number" &&
      Number.isInteger(setting.default))
  );
}

function isNumberSetting(setting, meta) {
  if (meta.control === "number" || meta.allowCustom === "number") return true;
  if (meta.control !== "auto") return false;
  return setting.schema?.type === "number" || typeof setting.default === "number";
}

function isStringArraySetting(setting, meta) {
  if (meta.control === "string-list") return true;
  if (meta.control !== "auto") return false;
  if (setting.schema?.type === "array" && setting.schema?.items?.type === "string") return true;
  return Array.isArray(setting.default) && setting.default.every((v) => typeof v === "string");
}

function isStringRecordSetting(setting, meta) {
  if (meta.control === "string-record") return true;
  if (meta.control !== "auto") return false;
  return (
    setting.schema?.type === "object" &&
    !setting.schema?.properties &&
    setting.schema?.additionalProperties?.type === "string"
  );
}

function schemaEnumOptions(setting) {
  const list = setting.schema?.enum;
  if (!Array.isArray(list) || list.length < 2) return null;
  if (!list.every((v) => typeof v === "string" || typeof v === "number")) return null;
  return list.map((value) => ({ value, label: titleCase(String(value)) }));
}

function formatSummaryTemplate(template, value) {
  return template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_, key) => {
    const field = value?.[key];
    return field === undefined || field === null ? "" : String(field);
  });
}

function summarizeValue(setting, meta) {
  const value = setting.value;
  if (meta.unit === "seconds" && typeof value === "number") {
    return formatSeconds(value, meta.zeroLabel);
  }
  if (meta.unit === "days" && typeof value === "number") {
    return formatDays(value, meta.zeroLabel);
  }
  if (meta.zeroLabel && value === 0) {
    return meta.zeroLabel;
  }
  if (meta.summary && value && typeof value === "object") {
    if (meta.summary.mode === "pair") {
      const [firstKey, secondKey] = meta.summary.keys;
      const firstRaw = String(value[firstKey] ?? "");
      const secondRaw = String(value[secondKey] ?? "");
      const first = meta.summary.titleCase ? titleCase(firstRaw) : firstRaw;
      const second = meta.summary.titleCase ? titleCase(secondRaw) : secondRaw;
      return firstRaw === secondRaw ? second : first + " / " + second;
    }
    if (meta.summary.mode === "template") {
      return formatSummaryTemplate(meta.summary.template, value);
    }
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return meta.emptyLabel ?? "None";
    if (value.length === 1) {
      const only = value[0];
      if (typeof only === "string") return only;
      if (only && typeof only === "object") {
        return only.name || only.id || formatCount(1, meta, "item", "items");
      }
    }
    return formatCount(value.length, meta, "item", "items");
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value);
    if (entries.length === 0) return meta.emptyLabel ?? "None";
    if (entries.length === 1 && typeof entries[0][1] === "string") {
      return entries[0][0] + ": " + entries[0][1];
    }
    return formatCount(entries.length, meta, "entry", "entries");
  }
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  return "";
}

function hasSensitiveContent(setting, meta) {
  if (!meta.sensitive) return false;
  const value = setting.value;
  if (value === null || value === undefined || value === "") return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") {
    if (meta.fields?.length) {
      return meta.fields.some(
        (field) => !field.toggle && value[field.key] !== undefined && value[field.key] !== "",
      );
    }
    return Object.keys(value).length > 0;
  }
  return true;
}

function formatForEditor(setting, meta) {
  const value = setting.value;
  if (isStringArraySetting(setting, meta) && Array.isArray(value)) {
    return value.join(", ");
  }
  if (isStringRecordSetting(setting, meta) && value && typeof value === "object") {
    return Object.entries(value)
      .map(([k, v]) => k + "=" + v)
      .join(", ");
  }
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  if (value === null || value === undefined) return "";
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function parseEditorInput(setting, meta, raw) {
  const min = meta.min ?? setting.schema?.minimum;
  const max = meta.max ?? setting.schema?.maximum;
  if (isIntegerSetting(setting, meta)) {
    const trimmed = raw.trim();
    if (!/^-?\d+$/.test(trimmed)) return { error: "Enter a whole number." };
    const value = Number(trimmed);
    if (!Number.isSafeInteger(value)) return { error: "Enter a whole number." };
    if (typeof min === "number" && value < min) {
      return { error: "Enter a number of at least " + min + "." };
    }
    if (typeof max === "number" && value > max) {
      return { error: "Enter a number up to " + max + "." };
    }
    return { value };
  }
  if (isNumberSetting(setting, meta)) {
    const trimmed = raw.trim();
    if (!trimmed) return { error: "Enter a number." };
    const value = Number(trimmed);
    if (!Number.isFinite(value)) return { error: "Enter a number." };
    return { value };
  }
  if (isStringArraySetting(setting, meta)) {
    const parts = raw
      .split(/[\n,]/)
      .map((entry) => entry.trim())
      .filter(Boolean);
    return { value: parts };
  }
  if (isStringRecordSetting(setting, meta)) {
    const out = {};
    const parts = raw
      .split(/[\n,]/)
      .map((entry) => entry.trim())
      .filter(Boolean);
    for (const part of parts) {
      const idx = part.indexOf("=");
      if (idx <= 0) return { error: "Use key=value entries separated by commas." };
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      if (!k) return { error: "Use key=value entries separated by commas." };
      out[k] = v;
    }
    return { value: out };
  }
  if (
    meta.control === "json" ||
    setting.schema?.type === "object" ||
    setting.schema?.type === "array" ||
    (typeof setting.default === "object" && setting.default !== null)
  ) {
    try {
      return { value: JSON.parse(raw) };
    } catch {
      return { error: "Enter valid JSON." };
    }
  }
  return { value: raw };
}

function settingsTabs({ key, options, value, disabled = false, onChange }) {
  return row(
    {
      ...track,
      key,
      role: "radiogroup",
      h: control.h,
      gap: 2,
      align: "center",
      shrink: false,
    },
    options.map((option) => {
      const selected = option.key === value;
      const tab = row(
        {
          key: key + "-" + option.key,
          role: "radio",
          label: option.title,
          selected,
          ...(disabled
            ? { disabled: true }
            : {
                onPress: () => {
                  if (!selected) onChange(option.key);
                },
                focusable: true,
                hoverTransition: 0.075,
              }),
          h: tabSize,
          px: 10,
          center: true,
          shrink: false,
          radius: tabRadius(),

          hover: selected || disabled ? undefined : "surface-hover",
          press: "surface-press",
        },
        [
          selection(key, selected),
          label(option.title, "control", {
            color: selected ? "text-strong" : disabled ? "text-weaker" : "text-weak",
            weight: 500,
          }),
        ],
      );
      return selected ? layer(-1, tab) : tab;
    }),
  );
}

function settingsNavItem({ key, title, symbol, active, onPress }) {
  return row(
    {
      key,
      role: "button",
      label: title,
      selected: active,
      onPress,
      focusable: true,
      hoverTransition: 0.075,
      w: "full",
      h: 32,
      px: 9,
      gap: 10,
      align: "center",
      shrink: false,
      radius: radius.lg,
      fill: active ? "surface-2" : undefined,
      hover: active ? undefined : "surface-hover",
      press: "surface-press",
    },
    [
      icon(symbol, active ? "text-strong" : "icon-base", 16, "grid", undefined, active),
      label(title, "settingGroup", {
        weight: active ? 500 : 400,
        color: active ? "text-strong" : "text-weak",
        grow: 1,
        minW: 0,
        truncate: true,
      }),
    ],
  );
}

function navGroupOrder(pages) {
  const seen = new Set();
  const extra = [];
  for (const page of pages) {
    const group = page.navGroup ?? null;
    if (seen.has(group)) continue;
    seen.add(group);
    if (!STANDARD_NAV_ORDER.includes(group) && group !== "Extensions") {
      extra.push(group);
    }
  }
  extra.sort();
  return [...STANDARD_NAV_ORDER, ...extra, "Extensions"];
}

function buildPages(items, uiSnapshot, registeredViews, remote = false) {
  const declaredPages = new Map();
  for (const page of uiSnapshot?.pages ?? []) {
    declaredPages.set(page.id, {
      id: page.id,
      title: page.title,
      symbol: page.icon ?? "grid",
      navGroup: page.navGroup ?? null,
      order: page.order ?? 1000,
      view: page.view,
      extensionId: page.extensionId,
      keywords: page.keywords ?? [],
      entries: [],
      sections: [],
    });
  }
  if (!declaredPages.has("general")) {
    declaredPages.set("general", {
      id: "general",
      title: "General",
      symbol: "settings",
      navGroup: null,
      order: 10,
      keywords: [],
      entries: [],
      sections: [],
    });
  }

  function pageFor(id) {
    let page = declaredPages.get(id);
    if (!page) {
      page = {
        id,
        title: titleCase(id),
        symbol: "grid",
        navGroup: "Extensions",
        order: 1000,
        keywords: [],
        entries: [],
        sections: [],
      };
      declaredPages.set(id, page);
    }
    return page;
  }

  const claimedByView = new Set();
  for (const section of uiSnapshot?.sections ?? []) {
    if (remote && registeredViews.get(section.view)?.localOnly) continue;
    const page = pageFor(section.page);
    page.sections.push(section);
    if (registeredViews.has(section.view)) {
      for (const settingId of section.settings ?? []) {
        claimedByView.add(settingId);
      }
    }
  }

  for (const entry of items) {
    const meta = settingMeta(entry);
    const page = pageFor(meta.page);
    if (meta.hidden || claimedByView.has(entry.id)) continue;
    page.entries.push({ setting: entry, meta });
  }

  const pages = [];
  for (const page of declaredPages.values()) {
    for (const entry of page.entries.filter(({ meta }) => meta.beside)) {
      const host = page.entries.find(({ setting }) => setting.id === entry.meta.beside);
      if (!host) continue;
      host.beside = entry;
      page.entries.splice(page.entries.indexOf(entry), 1);
    }
    if (
      page.id !== "general" &&
      !page.view &&
      page.entries.length === 0 &&
      page.sections.length === 0
    ) {
      continue;
    }
    page.entries.sort(
      (a, b) =>
        a.meta.sectionOrder - b.meta.sectionOrder ||
        a.meta.order - b.meta.order ||
        a.meta.title.localeCompare(b.meta.title),
    );
    page.sections.sort(
      (a, b) =>
        (a.sectionOrder ?? 1000) - (b.sectionOrder ?? 1000) ||
        (a.order ?? 1000) - (b.order ?? 1000) ||
        a.title.localeCompare(b.title),
    );
    pages.push(page);
  }
  pages.sort((a, b) => a.order - b.order || a.title.localeCompare(b.title));
  return pages;
}

function effectiveSetting(setting, input) {
  if (!input || input.id !== setting.id) return setting;
  if (Object.hasOwn(input, "value")) return { ...setting, value: input.value, layer: input.layer };
  if (input.layer === "user") return { ...setting, value: setting.default, layer: "default" };
  return setting;
}

function sameValue(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    return a.length === b.length && a.every((item, i) => sameValue(item, b[i]));
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, key) || !sameValue(a[key], b[key])) return false;
  }
  return true;
}

function formatMachineSettingValue(setting, meta, value, revealed) {
  if (meta.sensitive && !revealed && value !== "" && value !== null && value !== undefined) {
    return meta.sensitiveLabel ?? "Hidden";
  }
  if (typeof value === "boolean") return value ? "On" : "Off";
  const opts = meta.options ?? schemaEnumOptions(setting);
  if (opts) {
    const found = opts.find((opt) => sameValue(opt.value, value));
    if (found) return found.label;
  }
  const summary = summarizeValue({ ...setting, value }, meta);
  return summary || meta.placeholder || "Default";
}

module.exports = function createView({
  spaceManager,
  open,
  settings,
  ctx,
  invoke,
  invokeOnMachine,
  writeAllMachinesSetting,
  kernelStatus,
  subscribe,
  unsubscribe,
  updates,
  unwrap,
  close,
  selectMachine,
  selectSettingsSpace,
  switchSettingsPage,
  applyMachineDefault,
  applyLocalSetting,
}) {
  let openSelect = null;
  let filterVersion = 0;
  let structured = null;
  let sessionEpoch = 0;
  let shownView = null;
  const revealedIds = new Set();
  const inputs = new Map();
  let inputVersion = 0;
  let navHistory = [];
  let lastValidItems = [];
  let drawn = null;
  let drawnVersion = 0;
  let holding = false;
  let slow = false;
  let slowTimer = null;

  function release() {
    holding = slow = false;
    clearTimeout(slowTimer);
  }

  function clearPrivacy() {
    inputs.clear();
    revealedIds.clear();
  }

  function dismiss() {
    openSelect = null;
    structured = null;
    navHistory = [];
    settings.editingId = null;
    settings.error = null;
    clearPrivacy();
    notifyHide();
    close();
  }

  function clearFilter() {
    settings.filter = "";
    filterVersion++;
  }

  function selectedSpace() {
    if (settings.target?.remote) return null;
    return settings.scope ? settings.scope.space : ctx.space;
  }

  function isOnlySpace() {
    return !!spaceManager?.switcher().isOnly;
  }

  function isInSpace(setting) {
    return !!selectedSpace()?.id && !!setting.ui?.scopes?.includes("space");
  }

  function settingLayer(setting) {
    return isInSpace(setting) && !isOnlySpace() ? "space" : "user";
  }

  function scopeUnavailable() {
    if (settings.remoteKey || settings.requested) return true;
    if (settings.target?.remote) return !settings.remote;
    if (!settings.scope) return false;
    if (settings.scope.space === null)
      return !settings.userLocal && (!!settings.userRead || !!settings.scope.failed);
    return !settings.scope.items || !settings.scope.stream;
  }

  function writeSetting(setting, value, keepOpen = false) {
    if (!ctx.connected || settings.writeKey || scopeUnavailable()) return;
    if (typeof setting.onWrite === "function") return setting.onWrite(value);
    if (!keepOpen) openSelect = null;
    settings.error = null;
    settings.remoteWriteFailed = false;
    const page = settings.localUi.pages.find((p) => p.id === setting.ui?.page);
    const isAppOnly = !!registeredViews.get(page?.view)?.appOnly;
    settings.writeTarget = isAppOnly ? { app: true } : settings.target;
    settings.writeScope = isAppOnly ? null : settings.scope;
    const writeLayer = settingLayer(setting);
    const reset =
      value === undefined ||
      (writeLayer === "user" &&
        !setting.ui?.defaultChanges &&
        JSON.stringify(value) === JSON.stringify(setting.default));
    const input = { id: setting.id, layer: writeLayer };
    if (!reset) input.value = value;
    const key = invoke(reset ? "settings.reset" : "settings.set", input, settings.writeTarget);
    if (!key) {
      settings.writeTarget = settings.writeScope = null;
      return;
    }
    settings.writeKey = key;
    settings.writeInput = input;
    if (!isAppOnly && settings.target === null && !isInSpace(setting)) {
      writeAllMachinesSetting?.(reset, input);
    }
  }

  function resetSetting(setting) {
    writeSetting(setting, undefined);
  }

  function renderMachineDiffControl(setting, meta, disabled) {
    if (!setting.mixed || !setting.machineValues?.length) return { button: null, popover: null };
    const key = "setting-mixed-" + setting.id;
    const isOpen = openSelect === key;
    const revealed = !meta.sensitive || revealedIds.has(setting.id);
    const btn = iconButton({
      key,
      title: "Values differ across machines",
      symbol: "machines",
      size: control.h,
      iconSize: 14,
      color: "icon-base",
      pressed: isOpen,
      onPress: disabled
        ? undefined
        : () => {
            openSelect = isOpen ? null : key;
          },
    });
    const overlay = isOpen
      ? anchored(
          {
            anchor: key,
            side: "bottom",
            align: "end",
            gap: 4,
            onDismiss: () => {
              openSelect = null;
            },
            focusReturn: key,
          },
          [
            menu({ key: key + "-menu", width: 260, label: "Values across machines" }, [
              row({ w: "full", px: 6, py: 4, shrink: false }, [
                label("Differs across machines", "meta", {
                  color: "text-weak",
                  weight: 500,
                }),
              ]),
              ...setting.machineValues.map((entry, idx) =>
                row(
                  {
                    key: key + "-row-" + idx,
                    w: "full",
                    minH: 30,
                    px: 6,
                    py: 4,
                    gap: 8,
                    align: "center",
                    shrink: false,
                  },
                  [
                    icon(ctx.machineIcons.of(entry.machine), "icon-base", 14),
                    label(entry.name, "control", {
                      color: "text-strong",
                      grow: 1,
                      minW: 0,
                      truncate: true,
                    }),
                    label(formatMachineSettingValue(setting, meta, entry.value, revealed), "meta", {
                      color: "text-weak",
                      maxW: 110,
                      truncate: true,
                      shrink: false,
                    }),
                  ],
                ),
              ),
            ]),
          ],
        )
      : null;
    return { button: btn, popover: overlay };
  }

  function renderResetControl(setting, disabled) {
    const canReset =
      setting.layer === settingLayer(setting) ||
      (setting.mixed &&
        setting.machineValues?.some((entry) => entry.layer === settingLayer(setting)));
    return canReset
      ? iconButton({
          key: "setting-reset-" + setting.id,
          title: setting.layer === "space" ? "Inherit from All spaces" : "Reset to default",
          symbol: "revert",
          size: control.h,
          iconSize: 14,
          color: "icon-base",
          onPress: disabled ? undefined : () => resetSetting(setting),
        })
      : null;
  }

  function renderRowChrome({
    setting,
    meta,
    title,
    hint,
    issue,
    disabled,
    leadingControls = [],
    rightControl,
    extra = [],
  }) {
    const diff = renderMachineDiffControl(setting, meta ?? settingMeta(setting), disabled);
    const titleCol = col({ grow: 1, minW: 0, gap: 2 }, [
      label(title, "setting", {
        truncate: true,
        minW: 0,
      }),
      hint && !issue ? label(hint, "hint", { wrap: true }) : null,
      issue
        ? label(issue, "hint", {
            color: "status-warning",
            wrap: true,
          })
        : null,
    ]);

    return row(
      {
        key: "setting-row-" + setting.id,
        w: "full",
        ...(issue || hint ? { minH: 54, py: 7 } : { h: 43 }),
        align: "center",
        gap: 10,
        shrink: false,
      },
      [
        titleCol,
        row(
          {
            key: "setting-controls-" + setting.id,
            align: "center",
            gap: settingsControlGap,
            shrink: false,
          },
          [...leadingControls, diff.button, renderResetControl(setting, disabled), rightControl],
        ),
        ...(diff.popover ? [diff.popover] : []),
        ...extra,
      ],
    );
  }

  const pendingInvokeTargets = new Map();
  const trackInvoke = (key, target) => {
    if (key) pendingInvokeTargets.set(key, target ?? null);
    return key;
  };

  const host = {
    clearPrivacy,
    addProject: () => {
      settings.error = null;
      ctx.addProject?.();
    },
    projectsChanged: () => ctx.projectsChanged?.(),
    kernelStatus,
    updates,
    open: (page, target) => {
      notifyHide();
      open(page, target);
    },
    renderSections: renderPageSections,
    settingRow: (setting, options) =>
      renderSettingRow({ setting, meta: { ...settingMeta(setting), hint: undefined, ...options } }),
    invoke: (command, input) => trackInvoke(invoke(command, input), settings.target),
    machineIcon: ctx.machineIcons.of,
    invokeOnMachine: (target, command, input) =>
      trackInvoke(invokeOnMachine(target, command, input), target),
    unwrapForMachine: (frame, target) => unwrap(frame, target ?? null),
    applyMachineDefault,
    applyLocalSetting,
    invokeLocal: (command, input) => trackInvoke(invoke(command, input, { app: true }), null),
    subscribe: (id, input, machine) => subscribe?.(id, input, machine),
    unsubscribe: (requestId) => unsubscribe?.(requestId),
    writeSetting,
    writing: () => !!settings.writeKey,
    resetSetting,
    settingLayer,
    spaceChoices: () => {
      const available = spaceManager?.switcher().spaces ?? [];
      return available.length ? available : ctx.space ? [ctx.space] : [];
    },
    editInSpace: (space) => selectSettingsSpace(space),
    canOpenSpace: (space) => space.current || space.running || !!ctx.canStartSpaces,
    navigate: (pageId, options) => navigateById(pageId, options),
    /** The look the window gives `project`, unless its own icon can be drawn as it is. */
    lookOf: (project, target) => {
      if (project.projectIcon || (project.faviconPath && !target?.remote)) return undefined;
      if (!target?.remote) return ctx.projects.get(project.id)?.look;
      return ctx.projectById.values().find(({ id }) => id?.endsWith("/" + project.id))?.look;
    },
    consumeInitialProject: () => {
      const id = settings.initialProjectId;
      settings.initialProjectId = settings.initialProjectTab = null;
      return id;
    },
    isOpenSelect: (id) => openSelect === id,
    openSelect: (id) => {
      openSelect = id;
    },
    closeSelect: () => {
      openSelect = null;
    },
    shared: {
      settingsSwitch,
      settingsSelectTrigger,
      settingsTabs,
      settingRow: renderRowChrome,
    },
  };

  const registeredViews = createSettingsViews(host);

  function notifyHide() {
    shownView = null;
    settings.revealed = null;
    for (const view of registeredViews.values()) {
      view.onHide?.();
    }
  }

  function currentScope() {
    const machine = settings.target === null ? "all" : (settings.target?.machine ?? "local");
    const space = settings.target?.remote ? "remote" : (selectedSpace()?.id ?? "all");
    return machine + ":" + space;
  }

  function currentScopeKey(pageId) {
    return currentScope() + ":" + (pageId ?? "") + ":" + sessionEpoch;
  }

  function beginEdit(setting, meta) {
    openSelect = null;
    settings.error = null;
    settings.editingId = setting.id;
    if (meta.control === "fields" && meta.fields?.length) {
      const val = setting.value && typeof setting.value === "object" ? setting.value : {};
      structured = {};
      for (const field of meta.fields) {
        if (field.type === "boolean") {
          structured[field.key] = !!val[field.key];
        } else {
          const fallback =
            setting.default && typeof setting.default === "object"
              ? setting.default[field.key]
              : "";
          structured[field.key] = String(val[field.key] ?? fallback ?? "");
        }
      }
      return;
    }
    structured = null;
    revealedIds.delete(setting.id);
  }

  function cancelEdit() {
    settings.editingId = null;
    settings.error = null;
    structured = null;
  }

  function saveFields(setting, meta) {
    if (!ctx.connected || settings.writeKey || scopeUnavailable()) return;
    if (!structured) return;
    const current = setting.value && typeof setting.value === "object" ? setting.value : {};
    const next = { ...current };
    for (const field of meta.fields) {
      if (field.toggle && field.type === "boolean") {
        next[field.key] = !!current[field.key];
        continue;
      }
      if (field.type === "boolean") {
        next[field.key] = !!structured[field.key];
        continue;
      }
      const raw = String(structured[field.key] ?? "").trim();
      if (field.type === "integer") {
        if (!/^-?\d+$/.test(raw)) {
          settings.error = "Enter a whole " + field.label.toLowerCase() + " number.";
          return;
        }
        const num = Number(raw);
        if (!Number.isSafeInteger(num)) {
          settings.error = "Enter a whole " + field.label.toLowerCase() + " number.";
          return;
        }
        if (typeof field.min === "number" && num < field.min) {
          settings.error =
            "Enter a " +
            field.label.toLowerCase() +
            " from " +
            field.min +
            " to " +
            (field.max ?? "∞") +
            ".";
          return;
        }
        if (typeof field.max === "number" && num > field.max) {
          settings.error =
            "Enter a " +
            field.label.toLowerCase() +
            " from " +
            (field.min ?? 0) +
            " to " +
            field.max +
            ".";
          return;
        }
        next[field.key] = num;
      } else {
        if (field.required && !raw) {
          settings.error = "Enter a value for " + field.label.toLowerCase() + ".";
          return;
        }
        next[field.key] = raw;
      }
    }
    writeSetting(setting, next);
  }

  function settingInput(setting, meta, editing, disabled) {
    const id = setting.id;
    const saved = setting.mixed ? "" : formatForEditor(setting, meta);
    let input = inputs.get(id);
    if (!input || (input.saved !== saved && input.text === input.saved)) {
      input = { saved, text: saved, version: ++inputVersion };
      inputs.set(id, input);
    }
    input.saved = saved;
    const dirty = input.text !== saved;
    function cancel() {
      inputs.delete(id);
      settings.error = null;
      if (editing) cancelEdit();
    }
    function save() {
      if (!ctx.connected || scopeUnavailable() || settings.writeKey) return;
      if (input.text === saved && !setting.mixed) return cancel();
      const parsed = parseEditorInput(setting, meta, input.text);
      if (parsed.error) {
        settings.error = parsed.error;
        return;
      }
      input.submitted = input.text;
      writeSetting(setting, parsed.value);
    }
    return textInput({
      key: "setting-edit-" + id,
      id: "setting-input-" + id,
      name: meta.title,
      placeholder: setting.mixed ? "Mixed" : (meta.placeholder ?? meta.emptyLabel ?? ""),
      value: input.text,
      valueVersion: input.version,
      focusRequest: 0,
      autoFocus: editing,
      mono: !!meta.mono || isIntegerSetting(setting, meta),
      transient: true,
      keepText: true,
      w: meta.inputWidth ?? (isIntegerSetting(setting, meta) ? 136 : 220),
      trailing: [
        dirty || editing
          ? iconButton({
              key: "setting-cancel-" + id,
              title: "Discard changes",
              symbol: "close",
              size: 24,
              onPress: cancel,
            })
          : null,
        dirty
          ? iconButton({
              key: "setting-save-" + id,
              title: "Save " + meta.title,
              symbol: "check",
              size: 24,
              color: disabled ? "icon-weaker" : "text-interactive",
              onPress: disabled ? undefined : save,
            })
          : null,
      ],
      onChange: ({ text }) => {
        input.text = text;
      },
      onSubmit: save,
      onSubmitBlank: save,
      onEscape: dirty || editing ? cancel : undefined,
    });
  }

  function renderStructuredEditor(setting, meta, busy) {
    const editableFields = (meta.fields ?? []).filter((field) => !field.toggle);
    const fieldNodes = [];
    for (const field of editableFields) {
      fieldNodes.push(label(field.label, "meta", { color: "text-weak", shrink: false }));
      fieldNodes.push(
        textInput({
          id: "setting-input-" + setting.id + "-" + field.key,
          placeholder: field.placeholder ?? "",
          initial: String(structured?.[field.key] ?? ""),
          mono: field.mono ?? field.type === "integer",
          transient: true,
          keepText: true,
          w: undefined,
          grow: 1,
          minW: 0,
          onChange: ({ text }) => {
            if (structured) structured[field.key] = text;
          },
          onSubmit: () => saveFields(setting, meta),
          onEscape: cancelEdit,
        }),
      );
    }

    return row({ w: "full", align: "center", gap: settingsControlGap, pb: 6, shrink: false }, [
      ...fieldNodes,
      button({
        key: "setting-cancel-" + setting.id,
        title: "Cancel",
        onPress: cancelEdit,
      }),
      button({
        key: "setting-save-" + setting.id,
        title: "Save",
        primary: true,
        disabled: !ctx.connected || busy,
        onPress: () => saveFields(setting, meta),
      }),
    ]);
  }

  /** Picks one of `selectOpts`: the button in the row, and its menu while that is open. */
  function renderSelect({ setting, meta }, selectOpts, disabled) {
    const triggerKey = "setting-select-" + setting.id;
    const isOpen = openSelect === setting.id;
    const matched = setting.mixed ? null : selectOpts.find((opt) => opt.value === setting.value);
    const isAccessSelect = selectOpts.every(
      (opt) => typeof opt.value === "string" && Object.hasOwn(accessLevels, opt.value),
    );
    const optionMeta = (opt) => {
      const known = isAccessSelect && opt ? accessLevels[opt.value] : null;
      return {
        symbol: opt?.icon ?? known?.symbol,
        warning: opt?.warning ?? known?.warning,
      };
    };
    const matchedMeta = optionMeta(matched);
    const valueText = setting.mixed
      ? "Mixed"
      : matched
        ? matched.label
        : summarizeValue(setting, meta) || String(setting.value ?? "");
    const trigger = settingsSelectTrigger({
      key: triggerKey,
      symbol: matchedMeta.symbol,
      symbolColor: matchedMeta.warning ? "status-warning" : "icon-base",
      valueColor: matchedMeta.warning ? "status-warning" : undefined,
      title: meta.title,
      valueText,
      open: isOpen,
      disabled,
      onPress: () => {
        openSelect = isOpen ? null : setting.id;
      },
    });
    if (!isOpen) return [trigger, null];
    const isSound = meta.control === "sound";
    const items = selectOpts.map((opt) => {
      const optMeta = optionMeta(opt);
      return menuItem({
        key: triggerKey + "-option-" + String(opt.value),
        symbol: optMeta.symbol,
        title: opt.label,
        warning: optMeta.warning,
        marked: !setting.mixed && opt.value === setting.value,
        onPress: () => {
          if (!isSound) return writeSetting(setting, opt.value);
          if (settings.writeKey) return;
          if (setting.mixed || opt.value !== setting.value) writeSetting(setting, opt.value, true);
          if (opt.value !== "none") ctx.playSound(opt.value);
        },
      });
    });
    if (isSound && selectOpts[0].value === "none") items.splice(1, 0, menuDivider());
    if (meta.allowCustom) {
      items.push(menuDivider());
      items.push(
        menuItem({
          key: triggerKey + "-option-custom",
          title: "Custom",
          onPress: () => beginEdit(setting, meta),
        }),
      );
    }
    const dropdown = anchored(
      {
        anchor: triggerKey,
        side: "bottom",
        align: "end",
        gap: 4,
        onDismiss: () => {
          openSelect = null;
        },
        focusReturn: triggerKey,
      },
      [menu({ key: triggerKey + "-menu", width: 220, label: meta.title }, items)],
    );
    return [trigger, dropdown];
  }

  /** A setting that sits in another's row: its controls, and what they have open. */
  function renderBeside({ setting, meta }, disabled) {
    const diff = renderMachineDiffControl(setting, meta, disabled);
    const [trigger, dropdown] = renderSelect(
      { setting, meta },
      meta.options ?? schemaEnumOptions(setting) ?? [],
      disabled,
    );
    return {
      controls: [diff.button, renderResetControl(setting, disabled), trigger],
      open: [diff.popover, dropdown].filter(Boolean),
    };
  }

  function renderSettingRow({ setting, meta, beside }) {
    const switchingRemote = scopeUnavailable();
    const disabled = !ctx.connected || switchingRemote;
    const editing = settings.editingId === setting.id;
    const isBool = isBoolSetting(setting, meta);
    const selectOpts = !isBool ? (meta.options ?? schemaEnumOptions(setting)) : null;
    const useTabs =
      meta.control === "segmented" ||
      (meta.control === "auto" &&
        !meta.options &&
        selectOpts &&
        selectOpts.length <= 3 &&
        selectOpts.every((opt) => opt.label.length <= 14));
    const isFields = meta.control === "fields" && !!meta.fields?.length;
    const toggleField = isFields
      ? meta.fields.find((field) => field.toggle && field.type === "boolean")
      : null;
    const isStructuredEdit = editing && isFields;
    const sensitive = hasSensitiveContent(setting, meta);
    const revealed = !sensitive || revealedIds.has(setting.id);
    const toggleReveal = () => {
      if (revealedIds.has(setting.id)) revealedIds.delete(setting.id);
      else revealedIds.add(setting.id);
    };

    let rightControl = null;
    let dropdown = null;

    if (editing && !isStructuredEdit) {
      rightControl = settingInput(setting, meta, true, disabled);
    } else if (isBool) {
      const toggleControl = settingsSwitch({
        key: "setting-toggle-" + setting.id,
        title: meta.title,
        checked: setting.mixed ? false : !!setting.value,
        disabled,
        onPress: () => writeSetting(setting, setting.mixed ? true : !setting.value),
      });
      rightControl = setting.mixed
        ? row({ align: "center", gap: settingsControlGap, shrink: false }, [
            label("Mixed", "meta", { color: "text-weak", shrink: false }),
            toggleControl,
          ])
        : toggleControl;
    } else if (
      isFields ||
      meta.control === "json" ||
      (typeof setting.value === "object" &&
        setting.value !== null &&
        !isStringArraySetting(setting, meta) &&
        !isStringRecordSetting(setting, meta))
    ) {
      const val = setting.value && typeof setting.value === "object" ? setting.value : {};
      const summary = setting.mixed ? "Mixed" : summarizeValue(setting, meta);
      rightControl = row({ align: "center", gap: settingsControlGap, shrink: false }, [
        sensitive && !setting.mixed
          ? privateText({
              key: "setting-reveal-" + setting.id,
              title: meta.title,
              text: summary,
              revealed,
              style: "reference",
              onPress: toggleReveal,
            })
          : null,
        button({
          key: "setting-edit-" + setting.id,
          title: setting.mixed ? "Mixed" : sensitive ? "Edit" : summary || "Configure",
          disabled: disabled || isStructuredEdit,
          onPress: () => beginEdit(setting, meta),
        }),
        toggleField &&
          settingsSwitch({
            key: "setting-toggle-" + setting.id,
            title: meta.title,
            checked: !!val[toggleField.key],
            disabled,
            onPress: () =>
              writeSetting(setting, { ...val, [toggleField.key]: !val[toggleField.key] }),
          }),
      ]);
    } else if (useTabs && selectOpts) {
      const tabsControl = settingsTabs({
        key: "setting-choice-" + setting.id,
        options: selectOpts.map((opt) => ({ key: String(opt.value), title: opt.label })),
        value: setting.mixed ? null : String(setting.value),
        disabled,
        onChange: (next) => {
          const found = selectOpts.find((opt) => String(opt.value) === next);
          if (found !== undefined) writeSetting(setting, found.value);
        },
      });
      rightControl = setting.mixed
        ? row({ align: "center", gap: settingsControlGap, shrink: false }, [
            label("Mixed", "meta", { color: "text-weak", shrink: false }),
            tabsControl,
          ])
        : tabsControl;
    } else if (selectOpts) {
      [rightControl, dropdown] = renderSelect({ setting, meta }, selectOpts, disabled);
    } else {
      const input = inputs.get(setting.id);
      if (sensitive && (!input || input.text === input.saved)) {
        rightControl = row({ align: "center", gap: settingsControlGap, shrink: false }, [
          privateText({
            key: "setting-reveal-" + setting.id,
            title: meta.title,
            text: summarizeValue(setting, meta),
            revealed,
            style: meta.mono ? "reference" : "control",
            onPress: toggleReveal,
          }),
          button({
            key: "setting-edit-" + setting.id,
            title: "Edit",
            disabled,
            onPress: () => beginEdit(setting, meta),
          }),
        ]);
      } else {
        rightControl = settingInput(setting, meta, false, disabled);
      }
    }

    const besideParts =
      beside && (setting.mixed || setting.value) ? renderBeside(beside, disabled) : null;

    const displayIssue =
      setting.issue && sensitive && !revealed ? "Saved value was ignored." : setting.issue;

    const mainRow = renderRowChrome({
      setting,
      meta,
      title: meta.title,
      hint: meta.hint,
      issue: displayIssue,
      disabled,
      leadingControls: besideParts?.controls,
      rightControl,
      extra: [...(dropdown ? [dropdown] : []), ...(besideParts?.open ?? [])],
    });

    if (!isStructuredEdit) return mainRow;
    return col({ w: "full", shrink: false }, [
      mainRow,
      renderStructuredEditor(setting, meta, switchingRemote),
    ]);
  }

  function navigateById(pageId, { pushHistory = false, returnProjectId = null } = {}) {
    if (pushHistory && settings.group && settings.group !== pageId) {
      navHistory.push({ group: settings.group, projectId: returnProjectId });
    } else if (!pushHistory) {
      navHistory = [];
    }
    openSelect = null;
    settings.editingId = null;
    settings.error = null;
    clearPrivacy();
    notifyHide();
    settings.initialProjectId = null;
    settings.group = pageId;
    switchSettingsPage?.(pageId);
    if (pageId === "spaces") spaceManager?.start();
    if (settings.filter) clearFilter();
  }

  function goBack() {
    const previous = navHistory.pop();
    if (!previous) return;
    openSelect = null;
    settings.editingId = null;
    settings.error = null;
    clearPrivacy();
    notifyHide();
    settings.initialProjectId = previous.projectId ?? null;
    settings.group = previous.group;
    switchSettingsPage?.(previous.group);
    if (previous.group === "spaces") spaceManager?.start();
    if (settings.filter) clearFilter();
  }

  const MACHINE_LOCAL_SETTINGS = new Set([
    "machines.name",
    "machines.listen",
    "machines.startup",
    "tailscale.expose",
    "threads.linkFolders",
    "threads.cloneFolder",
  ]);

  function decorateMultiMachine(rawItems) {
    if (settings.target !== null) return rawItems;
    const remotes = [];
    for (const link of settings.links) {
      const items = settings.remoteCache.get(link.machine)?.items;
      if (link.disabled || !items) continue;
      const byId = new Map(items.map((item) => [item.id, item]));
      for (const { target, input } of settings.remoteWrites.values()) {
        if (target.machine === link.machine && byId.has(input.id))
          byId.set(input.id, effectiveSetting(byId.get(input.id), input));
      }
      remotes.push({ link, byId });
    }
    if (!remotes.length) return rawItems;
    const localName = ctx.localMachine?.name ?? "This machine";
    const localId = ctx.localMachine?.machine ?? "local";
    return rawItems.map((entry) => {
      if (MACHINE_LOCAL_SETTINGS.has(entry.id)) return entry;
      if (isInSpace(entry)) return entry;
      const machineValues = [
        { machine: localId, name: localName, value: entry.value, layer: entry.layer, local: true },
      ];
      const remoteEntries = [];
      for (const { link, byId } of remotes) {
        const remoteItem = byId.get(entry.id);
        if (remoteItem) {
          remoteEntries.push(remoteItem);
          machineValues.push({
            machine: link.machine,
            name: link.name,
            value: remoteItem.value,
            layer: remoteItem.layer,
            local: false,
          });
        }
      }
      if (machineValues.length <= 1) return entry;
      const mixed = machineValues.some((mv) => !sameValue(mv.value, machineValues[0].value));
      if (entry.id === "terminal.shell" && Array.isArray(entry.ui?.options)) {
        const sharedOptions = entry.ui.options.filter(
          (opt) =>
            opt.value === "" ||
            remoteEntries.every(
              (re) =>
                Array.isArray(re.ui?.options) && re.ui.options.some((ro) => ro.value === opt.value),
            ),
        );
        return {
          ...entry,
          ui: { ...entry.ui, options: sharedOptions, allowCustom: undefined },
          mixed,
          machineValues,
        };
      }
      return { ...entry, mixed, machineValues };
    });
  }

  function navigate(page) {
    navigateById(page.id);
  }

  function renderSearchPage(pages, needle, byId) {
    const matches = [];
    const seen = new Set();
    for (const page of pages) {
      if (
        page.view &&
        [page.title, ...page.keywords].some((term) => term.toLowerCase().includes(needle))
      ) {
        matches.push({ key: "page-" + page.id, title: page.title, page });
      }
      for (const item of page.entries.flatMap((entry) =>
        entry.beside ? [entry, entry.beside] : [entry],
      )) {
        const hay = [
          item.meta.searchTitle ?? "",
          item.meta.title,
          item.meta.hint ?? "",
          item.setting.title,
          item.setting.id,
          item.setting.description ?? "",
          item.setting.extensionId,
          page.title,
          item.meta.section,
        ]
          .join(" ")
          .toLowerCase();
        if (hay.includes(needle)) {
          seen.add("setting:" + item.setting.id);
          matches.push({
            key: item.setting.id,
            title: item.meta.searchTitle ?? item.meta.title,
            page,
          });
        }
      }
      for (const section of page.sections) {
        const terms = section.searchTerms?.length
          ? section.searchTerms
          : [{ title: section.title, keywords: [] }];
        for (const settingId of section.settings ?? []) {
          const backing = byId.get(settingId);
          if (!backing) continue;
          const meta = settingMeta(backing);
          const hay = [
            meta.searchTitle ?? "",
            meta.title,
            meta.hint ?? "",
            backing.title,
            backing.id,
            backing.description ?? "",
            backing.extensionId,
            page.title,
            section.title,
          ]
            .join(" ")
            .toLowerCase();
          if (hay.includes(needle) && !seen.has("setting:" + backing.id)) {
            seen.add("setting:" + backing.id);
            matches.push({
              key: backing.id,
              title: meta.searchTitle ?? meta.title,
              page,
            });
          }
        }
        for (let i = 0; i < terms.length; i++) {
          const term = terms[i];
          const matchKey = "section:" + section.id + ":" + i;
          if (seen.has(matchKey)) continue;
          const hay = [
            term.title,
            ...(term.keywords ?? []),
            section.title,
            section.description ?? "",
            section.extensionId,
            page.title,
          ]
            .join(" ")
            .toLowerCase();
          if (
            hay.includes(needle) &&
            !matches.some((m) => m.title === term.title && m.page.id === page.id)
          ) {
            seen.add(matchKey);
            matches.push({
              key: section.id + "-" + i,
              title: term.title,
              page,
            });
          }
        }
      }
    }

    if (matches.length === 0) {
      return [
        emptyState({
          key: "settings-empty",
          symbol: "find",
          title: "No matching settings",
          grow: 0,
        }),
      ];
    }

    return [
      col({ key: "settings-group-search", w: "full", shrink: false }, [
        row({ h: 35, w: "full", align: "center", gap: 10, shrink: false }, [
          label("In settings", "settingGroup"),
        ]),
        ...matches.map(({ key, title, page }) =>
          row(
            {
              key: "settings-search-result-" + key,
              role: "button",
              label: title === page.title ? title : title + " in " + page.title,
              focusable: true,
              hoverTransition: 0.075,
              w: "full",
              h: 43,
              px: 6,
              gap: 10,
              align: "center",
              radius: radius.lg,
              hover: "surface-hover",
              press: "surface-press",
              shrink: false,
              onPress: () => navigate(page),
            },
            [
              icon(page.symbol, "icon-base", 16),
              label(title, "setting", {
                grow: 1,
                minW: 0,
                truncate: true,
              }),
              row({ align: "center", gap: 6, shrink: false }, [
                title === page.title ? null : label(page.title, "settingGroup", { weight: 400 }),
                icon("right", "icon-base", 12),
              ]),
            ],
          ),
        ),
      ]),
    ];
  }

  function contributedView(descriptor, fallback) {
    if (settings.target?.remote || settings.scope?.space || !descriptor?.view) return fallback;
    const asset = ctx.views?.find(
      (view) => view.id === descriptor.view && view.extensionId === descriptor.extensionId,
    );
    if (!asset) return fallback;
    return ui.extensionView(
      {
        id: asset.id,
        source: asset.source,
        revision: asset.revision,
        file: asset.entry,
        input: {
          id: descriptor.id,
          title: descriptor.title,
          description: descriptor.description ?? "",
        },
      },
      fallback ? [fallback] : [],
    );
  }

  function renderPageSections(page, viewStateBase) {
    const groups = new Map();

    function groupFor(title, sectionOrder) {
      let group = groups.get(title);
      if (!group) {
        group = { label: title, sectionOrder, items: [] };
        groups.set(title, group);
      } else if (sectionOrder < group.sectionOrder) {
        group.sectionOrder = sectionOrder;
      }
      return group;
    }

    for (const item of page.entries) {
      groupFor(item.meta.section, item.meta.sectionOrder).items.push({
        kind: "setting",
        order: item.meta.order,
        item,
      });
    }

    for (const section of page.sections) {
      groupFor(section.title, section.sectionOrder ?? 1000).items.push({
        kind: "section",
        order: section.order ?? 1000,
        section,
      });
    }

    const orderedGroups = [...groups.values()].toSorted(
      (a, b) => a.sectionOrder - b.sectionOrder || a.label.localeCompare(b.label),
    );

    const rendered = [];
    for (const group of orderedGroups) {
      group.items.sort((a, b) => a.order - b.order);
      const children = [];
      const actions = [];
      for (const entry of group.items) {
        if (entry.kind === "setting") {
          children.push(renderSettingRow(entry.item));
          continue;
        }
        const customView = registeredViews.get(entry.section.view);
        if (customView) {
          const content = customView.render({ ...viewStateBase, section: entry.section });
          if (customView.headingAction) actions.push(customView.headingAction(viewStateBase));
          const target = "settings-section-" + entry.section.id;
          const node =
            settings.revealed === entry.section.id && content
              ? reveal({ target }, [
                  col({ key: target, w: "full", shrink: false }, [content].flat()),
                ])
              : content;
          if (Array.isArray(node)) children.push(...node);
          else if (node) children.push(node);
        } else {
          const fallback = entry.section.description
            ? row(
                {
                  key: "settings-section-fallback-" + entry.section.id,
                  w: "full",
                  py: 7,
                  shrink: false,
                },
                [label(entry.section.description, "hint", { wrap: true })],
              )
            : null;
          const node = contributedView(entry.section, fallback);
          if (node) children.push(node);
        }
      }
      if (children.length === 0) continue;
      rendered.push(
        col(
          {
            key: "settings-group-" + page.id + "-" + group.label,
            w: "full",
            pt: rendered.length ? 12 : 0,
            shrink: false,
          },
          [
            group === orderedGroups[0] && group.label === page.title
              ? null
              : row(
                  {
                    key: "settings-group-heading-" + page.id + "-" + group.label,
                    h: 35,
                    w: "full",
                    align: "center",
                    gap: 10,
                    shrink: false,
                  },
                  [label(group.label, "settingGroup", { grow: 1, minW: 0 }), ...actions],
                ),
            ...children,
          ],
        ),
      );
    }
    return rendered;
  }

  function renderSettings(chrome) {
    if (!settings.editingId && structured) structured = null;
    const remote = settings.target?.remote;
    const scope = settings.scope;
    const awaitingSpace = !remote && !!scope && !scope.items;
    const rawItems =
      scope?.items ?? settings.remote ?? (awaitingSpace ? lastValidItems : settings.local);
    if (rawItems.length || !awaitingSpace) lastValidItems = rawItems;
    const pending = settings.writeInput;
    const items = decorateMultiMachine(
      pending && settings.writeTarget === settings.target && settings.writeScope === settings.scope
        ? rawItems.map((entry) => effectiveSetting(entry, pending))
        : rawItems,
    );
    const uiSnapshot = scope?.ui ?? (remote ? settings.remoteUi : settings.localUi);
    const byId = new Map(items.map((entry) => [entry.id, entry]));
    let pages = buildPages(items, uiSnapshot, registeredViews, remote);
    if (remote || scope) {
      const localItems =
        pending && settings.writeTarget?.app
          ? settings.local.map((entry) => effectiveSetting(entry, pending))
          : settings.local;
      const localPages = buildPages(localItems, settings.localUi, registeredViews).filter(
        (page) => registeredViews.get(page.view)?.appOnly,
      );
      pages = pages
        .filter((page) => !remote || !registeredViews.get(page.view)?.localOnly)
        .filter((page) => !localPages.some((local) => local.id === page.id))
        .concat(localPages);
    }
    if (!remote && spaceManager) {
      pages.unshift({
        id: "spaces",
        title: "Spaces",
        symbol: "grid",
        navGroup: "Workspace",
        order: 0,
        entries: [],
        sections: [],
      });
    }
    const machines = [...(ctx.localMachine?.name ? [ctx.localMachine] : []), ...settings.links];
    const locked = !ctx.connected;
    const pickMachine = (target) => {
      openSelect = null;
      if (locked) return;
      selectMachine(target);
    };
    const machineMenu = openSelect === "machine";
    const machineRow = (target, index) =>
      menuItem({
        key: "settings-machine-" + (!target ? "all" : !target.remote ? "local" : index),
        symbol: target ? ctx.machineIcons.of(target.machine) : "machines",
        title: target?.name ?? "All machines",
        detail: target?.disabled
          ? "Requires full access"
          : target && !target.remote
            ? "This machine"
            : undefined,
        marked: !target
          ? settings.target === null
          : !!currentMachine && target.machine === currentMachine.machine,
        disabled: locked || target?.disabled,
        onPress: () => pickMachine(target),
      });
    const currentMachine = settings.target === undefined ? null : settings.target;
    const selectedMachineLabel =
      currentMachine === null
        ? "All machines"
        : (currentMachine?.name ?? ctx.localMachine?.name ?? "This machine");
    const needle = settings.filter.trim().toLowerCase();
    const searching = needle.length > 0;

    const activePage =
      pages.find((page) => page.id === settings.group) ??
      pages.find((page) => page.id !== "spaces") ??
      pages[0];
    const spaces = !searching && activePage?.id === "spaces" && settings.group === "spaces";

    const appOnly = !searching && registeredViews.get(activePage?.view)?.appOnly;
    const disconnectedOtherSpace = !remote && !!scope?.space && !scope.stream;
    const awaitingOtherSpace = !appOnly && !spaces && (awaitingSpace || disconnectedOtherSpace);
    const busy = (!appOnly && !spaces && scopeUnavailable()) || awaitingOtherSpace;
    const dialogW = Math.min(1016, Math.max(320, chrome.width - 48));
    const dialogH = Math.min(704, Math.max(240, chrome.height - 48));
    const activeView = !searching && registeredViews.get(activePage?.view);
    const space = selectedSpace();
    const spaceMenu = openSelect === "space";
    const canPickSpace = !!ctx.space?.id && !isOnlySpace() && !remote && !spaces && !appOnly;
    const spaceName = space?.name ?? "All spaces";
    const nameWidth = Math.min(152, (dialogW - 630) / 2);
    const headerName = (name) =>
      nameWidth >= 52 &&
      label(name, "control", {
        color: locked ? "text-weaker" : "text-strong",
        maxW: nameWidth,
        minW: 0,
        truncate: true,
      });
    const pickSpace = (target) => {
      openSelect = null;
      if (locked || (target?.id === space?.id && !awaitingOtherSpace)) return;
      selectSettingsSpace(target);
    };
    const available = spaceManager?.switcher().spaces ?? [];
    const choices = available.length ? available : ctx.space ? [ctx.space] : [];
    shownView = activeView;
    const viewStateBase = {
      initialProjectId: settings.initialProjectId,
      initialProjectTab: settings.initialProjectTab,
      spaceId: space?.id ?? null,
      spaceName: space?.name ?? null,
      activeSpaceName: ctx.space?.name ?? null,
      activeSpace: ctx.space ?? null,
      spaceLayer: space?.id && !isOnlySpace() ? "space" : "user",
      otherSpace: !!scope?.space,
      machineDefaults: !!remote || scope?.space === null,
      allMachines: currentMachine === null,
      machines,
      localMachine: ctx.localMachine ?? null,
      machineName: currentMachine?.name ?? ctx.localMachine?.name,
      width: dialogW - 222 - 72,
      height: dialogH,
      protocol: chrome.protocol,
      kernelVersion: chrome.kernelVersion,
      extensionStates: ctx.extensionStates,
      appearance: ctx.appearance ?? "dark",
      themeEdits: ctx.themeEdits ?? 0,
      settings: items,
      byId,
      connected: ctx.connected,
      busy,
      disabled: !ctx.connected || busy,
      target: currentMachine,
      hasLinks: settings.links.length > 0,
      scope: currentScope(),
      scopeKey: currentScopeKey(activePage?.id),
    };

    if (!searching && !spaces && !awaitingOtherSpace && activePage) {
      for (const section of activePage.sections) {
        const customView = registeredViews.get(section.view);
        customView?.onShow?.({ ...viewStateBase, section });
      }
      if (activePage.view) {
        registeredViews.get(activePage.view)?.onShow?.({ ...viewStateBase, page: activePage });
      }
    }

    const navChildren = [];
    const appNav = [];
    for (const groupName of navGroupOrder(pages)) {
      const groupPages = pages.filter((page) => (page.navGroup ?? null) === groupName);
      if (!groupPages.length) continue;
      if (groupName) {
        navChildren.push(
          row(
            {
              key: "settings-nav-group-" + groupName,
              h: 30,
              pl: 9,
              align: "center",
              shrink: false,
            },
            [label(groupName, "hint", { weight: 500 })],
          ),
        );
      }
      for (const page of groupPages) {
        const dest = registeredViews.get(page.view)?.appOnly ? appNav : navChildren;
        dest.push(
          settingsNavItem({
            key: "settings-nav-" + page.id,
            title: page.title,
            symbol: page.symbol,
            active: !searching && activePage?.id === page.id,
            onPress: () => navigate(page),
          }),
        );
      }
    }

    const pageTitle = searching ? "Search" : (activePage?.title ?? "Settings");

    const navRail = col(
      {
        key: "settings-nav",
        w: 222,
        h: "full",
        px: 12,
        fill: "bg-base",
        shrink: false,
      },
      [
        row({ w: "full", h: 62, align: "center", shrink: false }, [
          textInput({
            key: "settings-filter-search",
            id: "settings-filter",
            symbol: "find",
            placeholder: "Search settings",
            value: settings.filter,
            valueVersion: filterVersion,
            keepText: true,
            transient: true,
            trailing: settings.filter
              ? iconButton({
                  key: "settings-filter-clear",
                  title: "Clear search",
                  symbol: "close",
                  size: 20,
                  iconSize: 12,
                  color: "icon-weak",
                  onPress: clearFilter,
                })
              : row({ w: 20, h: 20, center: true, shrink: false }, [
                  label("/", "hint", {
                    key: "settings-filter-hint",
                    shrink: false,
                  }),
                ]),
            onChange: ({ text }) => {
              openSelect = null;
              if (text && !settings.filter) {
                clearPrivacy();
                notifyHide();
              }
              settings.filter = text;
            },
            onEscape: () => {
              if (settings.filter) clearFilter();
              else dismiss();
            },
          }),
        ]),
        col(
          {
            key: "settings-navigation",
            gap: 2,
            w: "full",
            grow: 1,
            minH: 0,
            pb: 12,
            scrollY: true,
          },
          navChildren,
        ),
        appNav.length ? col({ w: "full", pt: 4, pb: 12, shrink: false }, appNav) : null,
      ],
    );

    const customTitle = activeView?.title?.(viewStateBase);
    const header = row(
      {
        key: "page-settings-header",
        mx: 6,
        h: 68,
        gap: settingsControlGap,
        align: "center",
        shrink: false,
      },
      [
        !customTitle && navHistory.length > 0
          ? iconButton({
              key: "settings-nav-back",
              title: "Back",
              symbol: "left",
              size: 28,
              iconSize: 14,
              corner: radius.lg,
              onPress: goBack,
            })
          : null,
        customTitle ??
          label(pageTitle, "title", {
            key: "page-settings-title",
            truncate: true,
            minW: 0,
          }),
        box({ key: "page-settings-spacer", grow: 1, minW: 0 }),
        activeView?.header?.(viewStateBase),
        spaces
          ? spaceManager.header()
          : appOnly
            ? null
            : row(
                {
                  key: "settings-machine-controls",
                  align: "center",
                  gap: settingsControlGap,
                  shrink: false,
                },
                [
                  canPickSpace
                    ? settingsSelectTrigger({
                        key: "settings-space",
                        title: "Space",
                        valueText: spaceName,
                        valueNode: row({ gap: 6, align: "center" }, [
                          space ? spaceTile(space, 18) : icon("settings", "icon-base", 16),
                          headerName(spaceName),
                        ]),
                        open: spaceMenu,
                        disabled: locked || !!settings.writeKey || !!settings.editingId,
                        onPress: () => {
                          openSelect = spaceMenu ? null : "space";
                          if (!spaceMenu) spaceManager.refresh();
                        },
                      })
                    : null,
                  settingsSelectTrigger({
                    key: "settings-machine",
                    symbol: currentMachine
                      ? ctx.machineIcons.of(currentMachine.machine)
                      : "machines",
                    title: "Machine",
                    valueText: selectedMachineLabel,
                    valueNode: headerName(selectedMachineLabel),
                    open: machineMenu,
                    disabled: locked,
                    onPress: () => {
                      openSelect = machineMenu ? null : "machine";
                    },
                  }),
                ],
              ),
        spaceMenu && canPickSpace
          ? anchored(
              {
                anchor: "settings-space",
                side: "bottom",
                align: "end",
                gap: 4,
                onDismiss: () => {
                  openSelect = null;
                },
                focusReturn: "settings-space",
              },
              [
                menu({ key: "settings-space-menu", width: 240, label: "Space" }, [
                  menuItem({
                    key: "settings-machine-defaults",
                    lead: 18,
                    symbol: "settings",
                    title: "All spaces",
                    marked: !space,
                    onPress: () => pickSpace(null),
                  }),
                  menuDivider(),
                  ...choices.map((choice) => {
                    const stopped =
                      !choice.current && choice.id !== ctx.space?.id && !choice.running;
                    return menuItem({
                      key: "settings-space-" + choice.id,
                      title: choice.name,
                      lead: 18,
                      leading: spaceTile(choice, 18),
                      marked: choice.id === space?.id,
                      disabled: stopped && !ctx.canStartSpaces,
                      detail: stopped
                        ? ctx.canStartSpaces
                          ? "Starts this space"
                          : "Stopped"
                        : undefined,
                      onPress: () => pickSpace(choice),
                    });
                  }),
                ]),
              ],
            )
          : null,
        machineMenu && !appOnly
          ? anchored(
              {
                anchor: "settings-machine",
                side: "bottom",
                align: "end",
                gap: 4,
                onDismiss: () => {
                  openSelect = null;
                },
                focusReturn: "settings-machine",
              },
              [
                menu({ key: "settings-machine-menu", width: 240, label: "Machine" }, [
                  ...(machines.length && activePage?.id !== "machines"
                    ? [machineRow(null, 0), menuDivider()]
                    : []),
                  ...machines.map(machineRow),
                ]),
              ],
            )
          : null,
        iconButton({
          key: "workspace-page-close",
          title: "Close",
          symbol: "close",
          size: 32,
          iconSize: 14,
          corner: radius.lg,
          onPress: dismiss,
        }),
      ],
    );

    const pageKey = searching ? "search" : spaces ? "spaces" : (activePage?.id ?? "general");
    const waiting =
      ctx.connected &&
      !settings.error &&
      !searching &&
      !spaces &&
      (busy ||
        !!registeredViews.get(activePage?.view)?.pending?.(viewStateBase) ||
        !!activePage?.sections.some((section) =>
          registeredViews.get(section.view)?.pending?.({ ...viewStateBase, section }),
        ));
    if (holding && !(waiting && drawn.page === pageKey)) release();

    if (!holding) drawn = { page: pageKey, scope: currentScope(), version: ++drawnVersion };

    function pageBody() {
      if (searching) return renderSearchPage(pages, needle, byId);
      if (spaces) return spaceManager.body();
      if (activePage?.view && registeredViews.has(activePage.view)) {
        const pageNode = registeredViews.get(activePage.view).render({
          ...viewStateBase,
          page: activePage,
        });
        return Array.isArray(pageNode) ? pageNode : pageNode ? [pageNode] : [];
      }
      const sections = renderPageSections(activePage, viewStateBase);
      const intro = contributedView(activePage, null);
      return intro ? [intro, ...sections] : sections;
    }

    const mainPane = col(
      {
        key: "settings-main",
        grow: 1,
        minW: 0,
        h: "full",
        px: 30,
      },
      [
        header,
        settings.error
          ? box({ w: "full", pb: 8, shrink: false }, [
              feedback("settings-error", settings.error, {
                dismiss: () => {
                  settings.error = null;
                },
              }),
            ])
          : null,
        col(
          {
            key: "settings-list",
            w: "full",
            grow: 1,
            minH: 0,
            mt: -6,
            px: 6,
            pt: 6,
            pb: 36,
            scrollY: true,
          },
          [
            hold(
              {
                key: "settings-page-" + pageKey,
                w: "full",
                shrink: false,
                active: holding,
                dim: slow,
              },
              [
                chrome.memo("settings-scope-" + drawn.scope, [drawn.version], () =>
                  col({ w: "full", shrink: false, enter: "none", exit: "none" }, pageBody()),
                ),
              ],
            ),
          ],
        ),
      ],
    );

    return dialog(
      {
        key: "page-settings",
        label: "Settings",
        width: dialogW,
        height: dialogH,
        focusReturn: "spaces",
        onDismiss: dismiss,
        rail: navRail,
        railDivider: false,
        header: null,
        flush: true,
      },
      [mainPane],
    );
  }

  return {
    render: renderSettings,
    effectiveSetting,
    projectAdded(id) {
      shownView?.projectsChanged?.(id);
    },
    saved(id) {
      const input = inputs.get(id);
      if (input?.submitted !== undefined && input.text !== input.submitted) return;
      inputs.delete(id);
      if (settings.editingId === id) settings.editingId = null;
    },
    receive(frame) {
      const hasOrigin = !!frame.id && pendingInvokeTargets.has(frame.id);
      const originTarget = hasOrigin ? pendingInvokeTargets.get(frame.id) : undefined;
      if (hasOrigin) pendingInvokeTargets.delete(frame.id);
      const unwrapFrame = hasOrigin ? (f) => unwrap(f, originTarget) : unwrap;
      for (const view of registeredViews.values()) {
        if (view.receive?.(frame, unwrapFrame)) return true;
      }
      return false;
    },
    disconnect() {
      sessionEpoch++;
      pendingInvokeTargets.clear();
      openSelect = null;
      structured = null;
      clearPrivacy();
      shownView = null;
      for (const view of registeredViews.values()) {
        view.disconnect?.();
      }
    },
    onScopeChange() {
      sessionEpoch++;
      release();
      if (drawn) {
        holding = true;
        slowTimer = setTimeout(() => {
          slow = true;
        }, SLOW_SCOPE_MS);
      }
      openSelect = null;
      structured = null;
      clearPrivacy();
      for (const view of registeredViews.values()) {
        view.onScopeChange?.();
      }
    },
    onTargetChange() {
      sessionEpoch++;
      drawn = null;
      release();
      openSelect = null;
      structured = null;
      navHistory = [];
      clearPrivacy();
      shownView = null;
      for (const view of registeredViews.values()) {
        view.onTargetChange?.();
      }
    },
    onOpen() {
      sessionEpoch++;
      drawn = null;
      release();
      openSelect = null;
      structured = null;
      navHistory = [];
      clearPrivacy();
      shownView = null;
      notifyHide();
    },
  };
};

/** `value` as the row of `setting` shows it, or null when it has no short form. */
module.exports.valueText = (setting, value) => {
  const meta = settingMeta(setting);
  const plain = !value || typeof value !== "object";
  if (!plain && !meta.options && !meta.summary && !meta.sensitive) return null;
  return formatMachineSettingValue(setting, meta, value, false);
};
