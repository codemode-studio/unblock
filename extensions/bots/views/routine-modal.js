const { modal } = require("@rune/ui");
const rpc = require("./rpc");
const {
  anchored,
  box,
  button,
  col,
  confirmDialog,
  feedback,
  icon,
  iconButton,
  iconTextButton,
  label,
  menu,
  menuItem,
  menuLayout,
  radius,
  row,
  settingsSwitch,
  tabRadius,
  textField,
} = require("./view");

const DAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const TIME_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;

const GRACE_OPTIONS = [
  { minutes: 0, label: "Skip" },
  { minutes: 10, label: "Run once if under 10m" },
  { minutes: 60, label: "Run once if under 1h" },
  { minutes: 360, label: "Run once if under 6h" },
  { minutes: 10080, label: "Always catch up" },
];

function defaultTimezone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

function graceLabel(minutes) {
  const exact = GRACE_OPTIONS.find((o) => o.minutes === minutes);
  if (exact) return exact.label;
  if (minutes === 0) return "Skip";
  if (minutes < 60) return "Run once if under " + minutes + "m";
  if (minutes < 1440) return "Run once if under " + Math.round(minutes / 60) + "h";
  return "Run once if under " + Math.round(minutes / 1440) + "d";
}

function formatMatchObject(match) {
  if (!match || typeof match !== "object") return "";
  return Object.entries(match)
    .filter(([k]) => k && k.trim())
    .map(([k, v]) => k + "=" + String(v))
    .join(", ");
}

function parseMatchText(text) {
  const raw = String(text || "").trim();
  if (!raw) return { match: undefined };
  const out = {};
  for (const part of raw.split(",")) {
    const piece = part.trim();
    if (!piece) continue;
    const eq = piece.indexOf("=");
    if (eq <= 0 || eq === piece.length - 1) {
      return {
        error: "Match must be key=value pairs separated by commas, such as repo=donnes/monodrive.",
      };
    }
    const key = piece.slice(0, eq).trim();
    const valRaw = piece.slice(eq + 1).trim();
    if (!key || !valRaw) {
      return {
        error: "Match must be key=value pairs separated by commas, such as repo=donnes/monodrive.",
      };
    }
    if (valRaw === "true") out[key] = true;
    else if (valRaw === "false") out[key] = false;
    else if (/^-?\d+(\.\d+)?$/.test(valRaw)) out[key] = Number(valRaw);
    else out[key] = valRaw;
  }
  return { match: Object.keys(out).length > 0 ? out : undefined };
}

function summarizeTrigger(t, descriptor) {
  if (!t) return { title: "Trigger", detail: "" };
  if (t.kind === "schedule") {
    if (t.mode === "interval") {
      const m = Number(t.everyMinutes) || 60;
      return {
        title: m === 60 ? "Every hour" : "Every " + m + " minutes",
        detail: t.timezone || "",
      };
    }
    if (t.mode === "cron") {
      return { title: "Cron " + (t.cron || "0 9 * * *"), detail: t.timezone || "" };
    }
    if (t.mode === "once") {
      return { title: "Once", detail: t.once || "Set date & time" };
    }
    const days = Array.isArray(t.weekdays) ? t.weekdays : [];
    let prefix = "Every day";
    if (days.length === 5 && [1, 2, 3, 4, 5].every((d) => days.includes(d))) prefix = "Weekdays";
    else if (days.length > 0 && days.length < 7) prefix = days.map((d) => DAY_LABELS[d]).join(", ");
    return {
      title: prefix + " at " + (t.timeOfDay || "09:00"),
      detail: t.timezone || "",
    };
  }
  if (t.kind === "manual") {
    return {
      title: descriptor?.title || "By hand",
      detail: "Runs when started with Run now or un run",
    };
  }
  const fields = descriptor?.fields ?? [];
  const parts = [];
  for (const field of fields) {
    const val = String(t.fields?.[field.name] ?? "").trim();
    if (!val) continue;
    const opt = field.options?.find((o) => o.value === val);
    parts.push(opt ? opt.label : val);
  }
  return {
    title: descriptor?.title || t.kind || "Trigger",
    detail: parts.length ? parts.join(" · ") : descriptor?.description || "",
  };
}

function fromStoredTrigger(raw, index, descriptor) {
  const id = raw?.id || "tr-" + (index + 1);
  const kind = raw?.kind || "schedule";
  if (kind === "schedule") {
    if (typeof raw.everyMinutes === "number") {
      return {
        id,
        kind: "schedule",
        mode: "interval",
        everyMinutes: String(raw.everyMinutes),
        timeOfDay: "09:00",
        weekdays: [],
        cron: "0 9 * * *",
        once: "",
        timezone: raw.timezone || defaultTimezone(),
      };
    }
    if (typeof raw.cron === "string") {
      return {
        id,
        kind: "schedule",
        mode: "cron",
        everyMinutes: "60",
        timeOfDay: "09:00",
        weekdays: [],
        cron: raw.cron,
        once: "",
        timezone: raw.timezone || defaultTimezone(),
      };
    }
    if (typeof raw.once === "string") {
      return {
        id,
        kind: "schedule",
        mode: "once",
        everyMinutes: "60",
        timeOfDay: "09:00",
        weekdays: [],
        cron: "0 9 * * *",
        once: raw.once,
        timezone: raw.timezone || defaultTimezone(),
      };
    }
    return {
      id,
      kind: "schedule",
      mode: "fixed",
      everyMinutes: "60",
      timeOfDay: typeof raw.timeOfDay === "string" ? raw.timeOfDay : "09:00",
      weekdays: Array.isArray(raw.weekdays) ? [...raw.weekdays] : [],
      cron: "0 9 * * *",
      once: "",
      timezone: raw.timezone || defaultTimezone(),
    };
  }
  const fields = {};
  const extra = {};
  const declaredNames = new Set((descriptor?.fields ?? []).map((f) => f.name));
  for (const field of descriptor?.fields ?? []) {
    const val = raw?.[field.name];
    if (field.kind === "key-value") {
      fields[field.name] = formatMatchObject(val);
    } else if (val !== undefined && val !== null) {
      fields[field.name] = String(val);
    } else {
      fields[field.name] = "";
    }
  }
  for (const [k, v] of Object.entries(raw || {})) {
    if (k === "id" || k === "kind" || declaredNames.has(k)) continue;
    if (v !== undefined) {
      if (typeof v === "object" && v !== null && !Array.isArray(v) && k === "match") {
        fields[k] = formatMatchObject(v);
      } else if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
        fields[k] = String(v);
      } else {
        extra[k] = v;
      }
    }
  }
  return { id, kind, fields, extra };
}

function toTriggerPayload(draft, descriptor) {
  if (draft.kind === "schedule") {
    const tz = (draft.timezone || "").trim() || defaultTimezone();
    if (draft.mode === "interval") {
      const n = Number.parseInt(String(draft.everyMinutes || "").trim(), 10);
      if (!Number.isFinite(n) || n < 1) {
        return { error: "Interval must be a whole number of minutes (1 or more)." };
      }
      return {
        trigger: {
          ...(draft.id ? { id: draft.id } : {}),
          kind: "schedule",
          everyMinutes: n,
          timezone: tz,
        },
      };
    }
    if (draft.mode === "cron") {
      const cron = (draft.cron || "").trim();
      if (!cron) return { error: "Enter a 5-field cron expression, like 0 9 * * 1-5." };
      return {
        trigger: {
          ...(draft.id ? { id: draft.id } : {}),
          kind: "schedule",
          cron,
          timezone: tz,
        },
      };
    }
    if (draft.mode === "once") {
      const once = (draft.once || "").trim();
      if (!once) return { error: "Enter an ISO date with offset, like 2026-12-24T09:00:00Z." };
      return {
        trigger: {
          ...(draft.id ? { id: draft.id } : {}),
          kind: "schedule",
          once,
        },
      };
    }
    const time = (draft.timeOfDay || "").trim();
    if (!TIME_RE.test(time)) {
      return { error: "Time must be HH:MM on a 24-hour clock, such as 08:00." };
    }
    const days = Array.isArray(draft.weekdays) ? draft.weekdays.toSorted((a, b) => a - b) : [];
    return {
      trigger: {
        ...(draft.id ? { id: draft.id } : {}),
        kind: "schedule",
        timeOfDay: time,
        ...(days.length > 0 && days.length < 7 ? { weekdays: days } : {}),
        timezone: tz,
      },
    };
  }

  const out = {
    ...draft.extra,
    ...(draft.id ? { id: draft.id } : {}),
    kind: draft.kind || "manual",
  };
  const declared = descriptor?.fields ?? [];
  const handled = new Set();
  for (const field of declared) {
    handled.add(field.name);
    const raw = String(draft.fields?.[field.name] ?? "").trim();
    if (field.kind === "key-value") {
      const parsed = parseMatchText(raw);
      if (parsed.error) return { error: parsed.error };
      if (parsed.match) out[field.name] = parsed.match;
      else if (field.required) return { error: "Enter a value for " + field.label + "." };
    } else if (raw) {
      out[field.name] = raw;
    } else if (field.required) {
      return { error: "Enter a value for " + field.label + "." };
    }
  }
  for (const [k, v] of Object.entries(draft.fields || {})) {
    if (handled.has(k)) continue;
    const raw = String(v ?? "").trim();
    if (raw) out[k] = raw;
  }
  return { trigger: out };
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function formatRunTime(ms) {
  if (!ms) return "—";
  try {
    const d = new Date(ms);
    const months = [
      "Jan",
      "Feb",
      "Mar",
      "Apr",
      "May",
      "Jun",
      "Jul",
      "Aug",
      "Sep",
      "Oct",
      "Nov",
      "Dec",
    ];
    return (
      months[d.getMonth()] +
      " " +
      d.getDate() +
      ", " +
      pad2(d.getHours()) +
      ":" +
      pad2(d.getMinutes())
    );
  } catch {
    return "—";
  }
}

function makeDefaultTrigger(kind, index, descriptor) {
  const id = "tr-" + (Date.now() % 100000) + "-" + index;
  if (kind === "schedule") {
    return {
      id,
      kind: "schedule",
      mode: "fixed",
      timeOfDay: "09:00",
      weekdays: [1, 2, 3, 4, 5],
      everyMinutes: "60",
      cron: "0 9 * * 1-5",
      once: "",
      timezone: defaultTimezone(),
    };
  }
  const fields = {};
  for (const field of descriptor?.fields ?? []) {
    fields[field.name] = field.defaultValue ?? "";
  }
  return { id, kind, fields, extra: {} };
}

function pillButton(key, title, active, onPress) {
  return row(
    {
      key,
      role: "button",
      label: title,
      focusable: true,
      h: 24,
      px: 8,
      center: true,
      radius: tabRadius,
      fill: active ? "surface-2" : undefined,
      hover: active ? undefined : "surface-hover",
      onPress,
    },
    [
      label(title, "meta", {
        color: active ? "text-strong" : "text-weak",
        weight: active ? 500 : 400,
      }),
    ],
  );
}

function formatDuration(start, end) {
  if (!start || !end || end < start) return "—";
  const sec = Math.max(0, Math.round((end - start) / 1000));
  if (sec < 60) return sec + "s";
  const m = Math.floor(sec / 60);
  if (m < 60) return m + "m " + String(sec % 60).padStart(2, "0") + "s";
  return Math.floor(m / 60) + "h " + (m % 60) + "m";
}

module.exports = function createRoutineModal({ invoke, onSaved, onDeleted, onOpenThread }) {
  let open = false;
  let mode = "create";
  let bot = null;
  let automation = null;
  let tab = "settings";
  let formVersion = 0;

  let nameDraft = "";
  let enabledDraft = true;
  let triggersDraft = [];
  let expandedTrigger = 0;
  let promptDraft = "";
  let graceDraft = 360;
  let addTriggerMenu = false;
  let graceMenu = false;
  let fieldMenu = null; // { index, kind, field, anchor, query, version }

  let triggerKinds = [];
  let triggersKey = null;
  let optionsCache = Object.create(null); // `${kind}\0${field}` -> { options, note, loaded }
  let optionsReq = null; // { key, cacheKey }

  let runs = [];
  let runsKey = null;
  let saveKey = null;
  let runNowKey = null;
  let deleteKey = null;
  let confirmingDelete = false;
  let statusMessage = null;
  let error = null;

  function descriptorFor(kind) {
    return triggerKinds.find((d) => d.kind === kind);
  }

  function fetchTriggers() {
    triggerKinds = [];
    optionsReq = null;
    optionsCache = Object.create(null);
    triggersKey = invoke("automations.triggers", {});
  }

  function fetchFieldOptions(kind, fieldName, query, values) {
    const cacheKey = kind + "\0" + fieldName;
    const reqKey = invoke("automations.triggerOptions", {
      kind,
      field: fieldName,
      ...(query ? { query } : {}),
      ...(values && Object.keys(values).length ? { values } : {}),
    });
    optionsReq = { key: reqKey, cacheKey };
  }

  function showCreate(targetBot) {
    open = true;
    mode = "create";
    bot = targetBot;
    automation = null;
    tab = "settings";
    nameDraft = "";
    enabledDraft = true;
    triggersDraft = [makeDefaultTrigger("schedule", 1, descriptorFor("schedule"))];
    expandedTrigger = 0;
    promptDraft = "";
    graceDraft = 360;
    addTriggerMenu = false;
    graceMenu = false;
    fieldMenu = null;
    runs = [];
    runsKey = null;
    saveKey = null;
    runNowKey = null;
    deleteKey = null;
    confirmingDelete = false;
    statusMessage = null;
    error = null;
    formVersion++;
    fetchTriggers();
  }

  function showEdit(targetBot, existingAutomation, initialTab = "settings") {
    open = true;
    mode = "edit";
    bot = targetBot;
    automation = existingAutomation;
    tab = initialTab;
    nameDraft = existingAutomation?.name ?? "";
    enabledDraft = existingAutomation?.enabled !== false;
    const rawTriggers = existingAutomation?.triggers ?? [];
    triggersDraft = rawTriggers.length
      ? rawTriggers.map((t, i) => fromStoredTrigger(t, i, descriptorFor(t?.kind)))
      : [makeDefaultTrigger("schedule", 1, descriptorFor("schedule"))];
    expandedTrigger = 0;
    const cmdInput = existingAutomation?.action?.input;
    promptDraft =
      typeof cmdInput?.text === "string"
        ? cmdInput.text
        : typeof existingAutomation?.prompt === "string"
          ? existingAutomation.prompt
          : "";
    graceDraft =
      typeof existingAutomation?.missedGraceMinutes === "number"
        ? existingAutomation.missedGraceMinutes
        : 10;
    addTriggerMenu = false;
    graceMenu = false;
    fieldMenu = null;
    runs = [];
    runsKey = null;
    saveKey = null;
    runNowKey = null;
    deleteKey = null;
    confirmingDelete = false;
    statusMessage = null;
    error = null;
    formVersion++;
    fetchTriggers();
    if (existingAutomation?.id && initialTab === "runs") {
      fetchRuns();
    }
  }

  function fetchRuns() {
    if (!automation?.id) return;
    runsKey = invoke("automations.runs", { automationId: automation.id, limit: 25 });
  }

  function hide() {
    if (saveKey || deleteKey) return;
    open = false;
    addTriggerMenu = false;
    graceMenu = false;
    fieldMenu = null;
    confirmingDelete = false;
    error = null;
    statusMessage = null;
  }

  function isConsolidateRoutine() {
    return mode === "edit" && automation?.action?.command === "bots.consolidate";
  }

  function submit() {
    if (!bot || saveKey || deleteKey) return;
    const trimmedName = nameDraft.trim();
    if (!trimmedName) {
      error = "Give this routine a name.";
      return;
    }
    const isConsolidate = isConsolidateRoutine();
    const trimmedPrompt = promptDraft.trim();
    if (!isConsolidate && !trimmedPrompt) {
      error = "Write what the bot should do when this routine runs.";
      return;
    }
    if (!triggersDraft.length) {
      error = "Add at least one trigger.";
      return;
    }
    const builtTriggers = [];
    for (const draft of triggersDraft) {
      const built = toTriggerPayload(draft, descriptorFor(draft.kind));
      if (built.error) {
        error = built.error;
        return;
      }
      builtTriggers.push(built.trigger);
    }
    error = null;
    statusMessage = null;
    if (mode === "edit" && automation?.id) {
      const payload = {
        automationId: automation.id,
        name: trimmedName,
        enabled: enabledDraft,
        triggers: builtTriggers,
        missedGraceMinutes: graceDraft,
      };
      if (!isConsolidate) {
        payload.action = {
          kind: "command",
          command: "bots.send",
          input: { bot: bot.id, text: trimmedPrompt },
          dataField: "data",
        };
      }
      saveKey = invoke("automations.update", payload);
    } else {
      saveKey = invoke("bots.addRoutine", {
        bot: bot.id,
        name: trimmedName,
        triggers: builtTriggers,
        prompt: trimmedPrompt,
        enabled: enabledDraft,
        missedGraceMinutes: graceDraft,
      });
    }
  }

  function handle(key, frame) {
    if (key === triggersKey) {
      triggersKey = null;
      if (frame.error) error = rpc.message(frame.error, "Couldn’t load triggers.");
      else if (Array.isArray(frame.result?.kinds)) {
        triggerKinds = frame.result.kinds;
        for (const draft of triggersDraft) {
          for (const field of descriptorFor(draft.kind)?.fields ?? []) {
            if (field.kind === "key-value" && draft.extra?.[field.name] != null) {
              draft.fields[field.name] = formatMatchObject(draft.extra[field.name]);
              delete draft.extra[field.name];
            }
          }
        }
      }
      return true;
    }
    if (optionsReq && key === optionsReq.key) {
      const cacheKey = optionsReq.cacheKey;
      optionsReq = null;
      if (frame.error) {
        optionsCache[cacheKey] = {
          options: [],
          note: rpc.message(frame.error, "Could not load options."),
          loaded: true,
        };
      } else {
        optionsCache[cacheKey] = {
          options: Array.isArray(frame.result?.options) ? frame.result.options : [],
          note: frame.result?.note || null,
          loaded: true,
        };
      }
      return true;
    }
    if (key === runsKey) {
      runsKey = null;
      if (frame.error) {
        error = rpc.message(frame.error, "Could not load routine runs.");
      } else {
        runs = frame.result?.runs ?? [];
      }
      return true;
    }
    if (key === runNowKey) {
      runNowKey = null;
      if (frame.error) {
        error = rpc.message(frame.error, "Could not start routine.");
      } else {
        statusMessage = "Routine run started.";
        if (tab === "runs") fetchRuns();
      }
      return true;
    }
    if (key === saveKey) {
      saveKey = null;
      if (frame.error) {
        error = rpc.message(
          frame.error,
          mode === "edit" ? "Could not save routine." : "Could not add routine.",
        );
      } else {
        const botId = bot?.id;
        open = false;
        onSaved?.(botId, frame.result?.automation ?? null);
      }
      return true;
    }
    if (key === deleteKey) {
      deleteKey = null;
      confirmingDelete = false;
      if (frame.error) {
        error = rpc.message(frame.error, "Could not delete routine.");
      } else {
        const botId = bot?.id;
        const removedId = automation?.id;
        open = false;
        onDeleted?.(botId, removedId);
      }
      return true;
    }
    return false;
  }

  function renderTriggerEditor(trigger, index) {
    const canRemove = triggersDraft.length > 1;
    const removeBtn = canRemove
      ? iconButton({
          key: "routine-trigger-remove-" + index,
          title: "Remove trigger",
          symbol: "close",
          size: 22,
          onPress: () => {
            triggersDraft.splice(index, 1);
            if (expandedTrigger >= triggersDraft.length) expandedTrigger = triggersDraft.length - 1;
            formVersion++;
          },
        })
      : null;

    if (trigger.kind === "schedule") {
      return col(
        {
          key: "routine-trigger-editor-" + index,
          w: "full",
          pad: 12,
          gap: 10,
          fill: "bg-base",
        },
        [
          row({ w: "full", align: "center", gap: 8 }, [
            icon("clock", "text-strong", 14),
            label("Schedule", "control", { grow: 1, color: "text-strong", weight: 500 }),
            row(
              {
                pad: 2,
                gap: 2,
                radius: radius.lg,
                fill: "bg-weak",
                border: "border-weak",
                borderWidth: 1,
                shrink: false,
              },
              [
                pillButton(
                  "routine-sched-fixed-" + index,
                  "Fixed time",
                  trigger.mode === "fixed",
                  () => {
                    trigger.mode = "fixed";
                    formVersion++;
                  },
                ),
                pillButton(
                  "routine-sched-interval-" + index,
                  "Interval",
                  trigger.mode === "interval",
                  () => {
                    trigger.mode = "interval";
                    formVersion++;
                  },
                ),
                pillButton("routine-sched-cron-" + index, "Cron", trigger.mode === "cron", () => {
                  trigger.mode = "cron";
                  formVersion++;
                }),
                pillButton("routine-sched-once-" + index, "Once", trigger.mode === "once", () => {
                  trigger.mode = "once";
                  formVersion++;
                }),
              ],
            ),
            removeBtn,
          ]),
          trigger.mode === "fixed"
            ? row({ w: "full", align: "center", gap: 8 }, [
                row(
                  {
                    w: 68,
                    h: 28,
                    px: 8,
                    align: "center",
                    radius: radius.lg,
                    fill: "surface-1",
                    border: "border-base",
                    borderWidth: 1,
                    shrink: false,
                  },
                  [
                    textField({
                      id: "routine-time-" + index + "-" + formVersion,
                      initial: trigger.timeOfDay,
                      transient: true,
                      placeholder: "08:00",
                      maxLines: 1,
                      mono: true,
                      onChange: ({ text }) => {
                        trigger.timeOfDay = text;
                      },
                    }),
                  ],
                ),
                row(
                  { gap: 4, align: "center", shrink: false },
                  DAY_LABELS.map((dayName, dayIndex) => {
                    const selected = trigger.weekdays.includes(dayIndex);
                    return row(
                      {
                        key: "routine-day-" + index + "-" + dayIndex,
                        role: "button",
                        label: dayName,
                        focusable: true,
                        w: 32,
                        h: 26,
                        center: true,
                        radius: radius.lg,
                        fill: selected ? "accent" : "surface-hover",
                        hover: selected ? undefined : "surface-press",
                        onPress: () => {
                          if (selected) {
                            trigger.weekdays = trigger.weekdays.filter((d) => d !== dayIndex);
                          } else {
                            trigger.weekdays = [...trigger.weekdays, dayIndex].toSorted(
                              (a, b) => a - b,
                            );
                          }
                        },
                      },
                      [
                        label(dayName, "meta", {
                          color: selected ? "text-on-accent" : "text-weaker",
                          weight: selected ? 500 : 400,
                        }),
                      ],
                    );
                  }),
                ),
                box({ grow: 1 }),
                row(
                  {
                    w: 156,
                    h: 28,
                    px: 8,
                    align: "center",
                    radius: radius.lg,
                    fill: "surface-1",
                    border: "border-weak",
                    borderWidth: 1,
                    shrink: false,
                  },
                  [
                    textField({
                      id: "routine-tz-" + index + "-" + formVersion,
                      initial: trigger.timezone,
                      transient: true,
                      placeholder: "UTC",
                      maxLines: 1,
                      onChange: ({ text }) => {
                        trigger.timezone = text;
                      },
                    }),
                  ],
                ),
              ])
            : trigger.mode === "interval"
              ? row({ w: "full", align: "center", gap: 8 }, [
                  label("Every", "meta", { color: "text-weak" }),
                  row(
                    {
                      w: 76,
                      h: 28,
                      px: 8,
                      align: "center",
                      radius: radius.lg,
                      fill: "surface-1",
                      border: "border-base",
                      borderWidth: 1,
                    },
                    [
                      textField({
                        id: "routine-every-" + index + "-" + formVersion,
                        initial: trigger.everyMinutes,
                        transient: true,
                        placeholder: "60",
                        maxLines: 1,
                        mono: true,
                        onChange: ({ text }) => {
                          trigger.everyMinutes = text;
                        },
                      }),
                    ],
                  ),
                  label("minutes", "meta", { color: "text-weak" }),
                ])
              : trigger.mode === "cron"
                ? row({ w: "full", align: "center", gap: 8 }, [
                    row(
                      {
                        grow: 1,
                        h: 28,
                        px: 8,
                        align: "center",
                        radius: radius.lg,
                        fill: "surface-1",
                        border: "border-base",
                        borderWidth: 1,
                      },
                      [
                        textField({
                          id: "routine-cron-" + index + "-" + formVersion,
                          initial: trigger.cron,
                          transient: true,
                          placeholder: "0 9 * * 1-5",
                          maxLines: 1,
                          mono: true,
                          onChange: ({ text }) => {
                            trigger.cron = text;
                          },
                        }),
                      ],
                    ),
                    row(
                      {
                        w: 164,
                        h: 28,
                        px: 8,
                        align: "center",
                        radius: radius.lg,
                        fill: "surface-1",
                        border: "border-weak",
                        borderWidth: 1,
                        shrink: false,
                      },
                      [
                        textField({
                          id: "routine-cron-tz-" + index + "-" + formVersion,
                          initial: trigger.timezone,
                          transient: true,
                          placeholder: "UTC",
                          maxLines: 1,
                          onChange: ({ text }) => {
                            trigger.timezone = text;
                          },
                        }),
                      ],
                    ),
                  ])
                : row({ w: "full", align: "center", gap: 8 }, [
                    label("Run at (ISO)", "meta", { color: "text-weak", shrink: false }),
                    row(
                      {
                        grow: 1,
                        h: 28,
                        px: 8,
                        align: "center",
                        radius: radius.lg,
                        fill: "surface-1",
                        border: "border-base",
                        borderWidth: 1,
                      },
                      [
                        textField({
                          id: "routine-once-" + index + "-" + formVersion,
                          initial: trigger.once,
                          transient: true,
                          placeholder: "2026-12-24T09:00:00Z",
                          maxLines: 1,
                          mono: true,
                          onChange: ({ text }) => {
                            trigger.once = text;
                          },
                        }),
                      ],
                    ),
                  ]),
        ],
      );
    }

    const descriptor = descriptorFor(trigger.kind);
    const title = descriptor?.title || trigger.kind || "Trigger";
    const fields = descriptor?.fields ?? [];
    const symbol = descriptor?.icon ?? "automations";

    if (!fields.length) {
      return row(
        {
          key: "routine-trigger-editor-" + index,
          w: "full",
          pad: 12,
          gap: 8,
          align: "center",
          fill: "bg-base",
        },
        [
          icon(symbol, "text-strong", 14),
          label(title, "control", { grow: 1, color: "text-strong", weight: 500 }),
          descriptor?.description
            ? label(descriptor.description, "meta", {
                color: "text-weaker",
                truncate: true,
                maxW: 340,
              })
            : null,
          removeBtn,
        ],
      );
    }

    const renderField = (field) => {
      const val = String(trigger.fields?.[field.name] ?? "");
      const anchorKey = "routine-field-select-" + index + "-" + field.name;

      if (field.kind === "select" && field.dynamicOptions) {
        const cacheKey = trigger.kind + "\0" + field.name;
        const cached = optionsCache[cacheKey];
        const matched = (cached?.options || []).find((o) => o.value === val);
        const display = val ? matched?.label || val : field.emptyLabel || "Any";
        const isOpen =
          fieldMenu && fieldMenu.index === index && fieldMenu.field.name === field.name;
        return row(
          {
            key: "routine-field-row-" + index + "-" + field.name,
            w: "full",
            align: "center",
            gap: 8,
          },
          [
            label(field.label, "meta", { w: 88, color: "text-weak", shrink: false }),
            row(
              {
                key: anchorKey,
                role: "button",
                label: field.label + ": " + display,
                focusable: true,
                grow: 1,
                minW: 0,
                h: 28,
                px: 8,
                gap: 6,
                align: "center",
                radius: radius.lg,
                fill: "bg-base",
                shadow: "input",
                hover: "surface-hover",
                onPress: () => {
                  addTriggerMenu = false;
                  graceMenu = false;
                  if (isOpen) {
                    fieldMenu = null;
                  } else {
                    fieldMenu = {
                      index,
                      kind: trigger.kind,
                      field,
                      anchor: anchorKey,
                      query: "",
                      version: formVersion + 1,
                    };
                    formVersion++;
                    fetchFieldOptions(trigger.kind, field.name, "", trigger.fields);
                  }
                },
              },
              [
                label(display, "control", {
                  grow: 1,
                  minW: 0,
                  truncate: true,
                  color: val ? "text-strong" : "text-weaker",
                }),
                icon("down", "text-weaker", 11),
              ],
            ),
          ],
        );
      }

      if (field.kind === "select" && Array.isArray(field.options) && field.options.length > 0) {
        const choices = field.required
          ? field.options
          : [{ value: "", label: field.emptyLabel || "Any" }, ...field.options];
        if (choices.length <= 5) {
          return row(
            {
              key: "routine-field-row-" + index + "-" + field.name,
              w: "full",
              align: "center",
              gap: 8,
            },
            [
              label(field.label, "meta", { w: 88, color: "text-weak", shrink: false }),
              row(
                { gap: 4, align: "center", wrap: true, grow: 1, minW: 0 },
                choices.map((opt) =>
                  pillButton(
                    "routine-field-" + index + "-" + field.name + "-" + (opt.value || "any"),
                    opt.label,
                    val === opt.value,
                    () => {
                      trigger.fields[field.name] = opt.value;
                      error = null;
                    },
                  ),
                ),
              ),
            ],
          );
        }
        const matched = choices.find((o) => o.value === val);
        const display = matched?.label || val || field.emptyLabel || "Select";
        const isOpen =
          fieldMenu && fieldMenu.index === index && fieldMenu.field.name === field.name;
        return row(
          {
            key: "routine-field-row-" + index + "-" + field.name,
            w: "full",
            align: "center",
            gap: 8,
          },
          [
            label(field.label, "meta", { w: 88, color: "text-weak", shrink: false }),
            row(
              {
                key: anchorKey,
                role: "button",
                label: field.label + ": " + display,
                focusable: true,
                grow: 1,
                minW: 0,
                h: 28,
                px: 8,
                gap: 6,
                align: "center",
                radius: radius.lg,
                fill: "bg-base",
                shadow: "input",
                hover: "surface-hover",
                onPress: () => {
                  addTriggerMenu = false;
                  graceMenu = false;
                  fieldMenu = isOpen
                    ? null
                    : {
                        index,
                        kind: trigger.kind,
                        field,
                        anchor: anchorKey,
                        query: "",
                        version: formVersion,
                      };
                },
              },
              [
                label(display, "control", {
                  grow: 1,
                  minW: 0,
                  truncate: true,
                  color: val ? "text-strong" : "text-weaker",
                }),
                icon("down", "text-weaker", 11),
              ],
            ),
          ],
        );
      }

      return row(
        {
          key: "routine-field-row-" + index + "-" + field.name,
          w: "full",
          align: "center",
          gap: 8,
        },
        [
          label(field.label, "meta", { w: 88, color: "text-weak", shrink: false }),
          row(
            {
              grow: 1,
              minW: 0,
              h: 28,
              px: 8,
              align: "center",
              radius: radius.lg,
              fill: "bg-base",
              shadow: "input",
            },
            [
              textField({
                id: "routine-field-" + index + "-" + field.name + "-" + formVersion,
                label: field.label,
                initial: val,
                transient: true,
                placeholder: field.placeholder || "",
                maxLines: 1,
                onChange: ({ text }) => {
                  trigger.fields[field.name] = text;
                  error = null;
                },
              }),
            ],
          ),
        ],
      );
    };

    return col(
      {
        key: "routine-trigger-editor-" + index,
        w: "full",
        pad: 12,
        gap: 10,
        fill: "bg-base",
      },
      [
        row({ w: "full", align: "center", gap: 8 }, [
          icon(symbol, "text-strong", 14),
          label(title, "control", { grow: 1, color: "text-strong", weight: 500 }),
          removeBtn,
        ]),
        ...fields.map(renderField),
      ],
    );
  }

  function renderTriggerRow(trigger, index) {
    if (index === expandedTrigger) return renderTriggerEditor(trigger, index);
    const descriptor = descriptorFor(trigger.kind);
    const info = summarizeTrigger(trigger, descriptor);
    const canRemove = triggersDraft.length > 1;
    return row(
      {
        key: "routine-trigger-row-" + index,
        role: "button",
        label: info.title,
        focusable: true,
        w: "full",
        h: 44,
        px: 12,
        gap: 10,
        align: "center",
        hover: "surface-hover",
        onPress: () => {
          expandedTrigger = index;
          fieldMenu = null;
          formVersion++;
        },
      },
      [
        icon(descriptor?.icon ?? "automations", "text-weak", 14),
        col({ grow: 1, minW: 0, gap: 1 }, [
          label(info.title, "control", { color: "text-strong", truncate: true }),
          info.detail ? label(info.detail, "meta", { color: "text-weaker", truncate: true }) : null,
        ]),
        canRemove
          ? iconButton({
              key: "routine-trigger-remove-" + index,
              title: "Remove trigger",
              symbol: "close",
              size: 22,
              onPress: () => {
                triggersDraft.splice(index, 1);
                if (expandedTrigger >= triggersDraft.length)
                  expandedTrigger = triggersDraft.length - 1;
                formVersion++;
              },
            })
          : null,
      ],
    );
  }

  function renderRunRow(run) {
    const failed = run.status === "failed";
    const passed = run.status === "succeeded";
    const running = run.status === "running" || run.status === "pending";
    const statusSymbol = failed ? "failed" : passed ? "passed" : running ? "working" : "clock";
    const statusColor = failed
      ? "status-danger"
      : passed
        ? "status-success"
        : running
          ? "text-interactive"
          : "text-weaker";
    const summary = failed
      ? "Failed" + (run.error ? " · " + run.error : "")
      : passed
        ? "Passed · " + (run.triggerKind || "schedule")
        : run.status.charAt(0).toUpperCase() + run.status.slice(1);
    return row(
      {
        key: "routine-run-" + run.id,
        w: "full",
        h: 40,
        px: 12,
        gap: 10,
        align: "center",
      },
      [
        icon(statusSymbol, statusColor, 14),
        label(formatRunTime(run.startedAt ?? run.createdAt), "control", {
          color: "text-strong",
          shrink: false,
        }),
        label(summary, "meta", { grow: 1, minW: 0, truncate: true, color: "text-weaker" }),
        run.threadId
          ? row(
              {
                key: "routine-run-thread-" + run.id,
                role: "button",
                label: "Open thread",
                focusable: true,
                gap: 4,
                align: "center",
                px: 6,
                h: 24,
                radius: radius.lg,
                hover: "surface-hover",
                onPress: () => {
                  open = false;
                  onOpenThread?.(run.threadId);
                },
              },
              [
                label("Open thread", "meta", { color: "text-interactive" }),
                icon("right", "text-interactive", 10),
              ],
            )
          : label(formatDuration(run.startedAt, run.finishedAt), "meta", {
              mono: true,
              color: "text-weaker",
              shrink: false,
            }),
      ],
    );
  }

  function render(connected) {
    if (!open || !bot) return null;
    const busy = !connected || !!saveKey || !!deleteKey;
    const editing = mode === "edit";
    const lastFailed = automation?.lastRun?.status === "failed";
    const isConsolidate = isConsolidateRoutine();

    const header = row(
      {
        h: 60,
        px: 24,
        gap: 12,
        align: "center",
        shrink: false,
      },
      [
        row({ grow: 1, minW: 0, gap: 12, align: "center" }, [
          row(
            {
              w: editing ? 220 : 280,
              h: 28,
              px: 8,
              align: "center",
              radius: radius.lg,
              fill: "bg-base",
              shadow: "input",
            },
            [
              textField({
                id: "routine-name-" + formVersion,
                initial: nameDraft,
                transient: true,
                autoFocus: !editing,
                placeholder: "Routine name",
                maxLines: 1,
                onChange: ({ text }) => {
                  nameDraft = text;
                  error = null;
                },
                onEscape: hide,
              }),
            ],
          ),
          editing
            ? row(
                {
                  pad: 2,
                  gap: 2,
                  h: 28,
                  align: "center",
                  radius: radius.lg,
                  fill: "bg-weak",
                  shadow: "track",
                  shrink: false,
                },
                [
                  row(
                    {
                      key: "routine-tab-settings",
                      role: "tab",
                      label: "Settings",
                      selected: tab === "settings",
                      focusable: true,
                      h: 24,
                      px: 10,
                      center: true,
                      radius: tabRadius,
                      fill: tab === "settings" ? "surface-2" : undefined,
                      shadow: tab === "settings" ? "raised" : undefined,
                      hover: tab === "settings" ? undefined : "surface-hover",
                      onPress: () => {
                        tab = "settings";
                      },
                    },
                    [
                      label("Settings", "meta", {
                        color: tab === "settings" ? "text-strong" : "text-weak",
                        weight: 500,
                      }),
                    ],
                  ),
                  row(
                    {
                      key: "routine-tab-runs",
                      role: "tab",
                      label: "Runs",
                      selected: tab === "runs",
                      focusable: true,
                      h: 24,
                      px: 10,
                      gap: 5,
                      center: true,
                      radius: tabRadius,
                      fill: tab === "runs" ? "surface-2" : undefined,
                      shadow: tab === "runs" ? "raised" : undefined,
                      hover: tab === "runs" ? undefined : "surface-hover",
                      onPress: () => {
                        tab = "runs";
                        fetchRuns();
                      },
                    },
                    [
                      label("Runs", "meta", {
                        color: tab === "runs" ? "text-strong" : "text-weak",
                        weight: 500,
                      }),
                      lastFailed
                        ? box({ w: 6, h: 6, radius: 3, fill: "status-danger", shrink: false })
                        : null,
                    ],
                  ),
                ],
              )
            : null,
        ]),
        row({ gap: 8, align: "center", shrink: false }, [
          row({ gap: 6, align: "center" }, [
            settingsSwitch({
              key: "routine-enabled",
              title: "Enabled",
              compact: true,
              checked: enabledDraft,
              disabled: busy,
              onPress: () => {
                enabledDraft = !enabledDraft;
              },
            }),
            label("Enabled", "meta", { color: "text-weak" }),
          ]),
          editing
            ? row(
                {
                  key: "routine-run-now",
                  role: "button",
                  label: "Run now",
                  focusable: !busy && !runNowKey,
                  disabled: busy || !!runNowKey,
                  h: 28,
                  px: 10,
                  gap: 6,
                  align: "center",
                  radius: radius.lg,
                  fill: "surface-hover",
                  hover: "surface-2",
                  press: "surface-press",
                  shadow: "button",
                  onPress: () => {
                    if (!automation?.id || runNowKey) return;
                    error = null;
                    statusMessage = null;
                    runNowKey = invoke("automations.run", { automationId: automation.id });
                  },
                },
                [
                  icon("play", "text-strong", 12),
                  label("Run now", "control", { color: "text-strong", weight: 500 }),
                ],
              )
            : null,
          iconButton({
            key: "routine-close",
            title: "Close",
            symbol: "close",
            size: 28,
            onPress: hide,
          }),
        ]),
      ],
    );

    const settingsBody = col(
      { key: "routine-settings-body", grow: 1, minH: 0, scrollY: true, px: 24, py: 20, gap: 18 },
      [
        feedback("routine-error", error, {
          dismiss: () => {
            error = null;
          },
        }),
        statusMessage
          ? row(
              {
                w: "full",
                px: 12,
                py: 8,
                radius: radius.lg,
                fill: "surface-1",
                shadow: "raised",
                align: "center",
              },
              [label(statusMessage, "meta", { color: "text-weak", grow: 1 })],
            )
          : null,
        col({ w: "full", gap: 8, shrink: false }, [
          label("When", "meta", { color: "text-weaker", weight: 500 }),
          box(
            {
              w: "full",
              radius: radius.panel,
              fill: "surface-1",
              shadow: "raised",
              shrink: false,
            },
            [
              col({ w: "full", radius: radius.panel, clip: true }, [
                ...triggersDraft.flatMap((t, i) =>
                  i > 0
                    ? [
                        box({ w: "full", h: 1, fill: "border-weak", shrink: false }),
                        renderTriggerRow(t, i),
                      ]
                    : [renderTriggerRow(t, i)],
                ),
                box({ w: "full", h: 1, fill: "border-weak", shrink: false }),
                row(
                  {
                    key: "routine-add-trigger",
                    role: "button",
                    label: "Add trigger",
                    focusable: !busy && triggerKinds.length > 0,
                    disabled: busy || !triggerKinds.length,
                    w: "full",
                    h: 36,
                    px: 12,
                    gap: 8,
                    align: "center",
                    hover: "surface-hover",
                    onPress: () => {
                      addTriggerMenu = !addTriggerMenu;
                      graceMenu = false;
                    },
                  },
                  [
                    icon("plus", "text-weaker", 13),
                    label("Add trigger", "control", { color: "text-weak", grow: 1 }),
                    label(
                      triggerKinds
                        .slice(0, 5)
                        .map((k) => k.title)
                        .join(" · "),
                      "meta",
                      {
                        color: "text-weaker",
                        truncate: true,
                        maxW: 360,
                      },
                    ),
                  ],
                ),
              ]),
            ],
          ),
        ]),
        col({ w: "full", gap: 8, shrink: false }, [
          label(isConsolidate ? "Action" : "Then message " + bot.name, "meta", {
            color: "text-weaker",
            weight: 500,
          }),
          isConsolidate
            ? row(
                {
                  w: "full",
                  pad: 12,
                  gap: 8,
                  align: "center",
                  radius: radius.panel,
                  fill: "surface-1",
                  shadow: "raised",
                },
                [
                  icon("regenerate", "text-interactive", 14),
                  label("Consolidate recent chat messages into durable memory notes.", "control", {
                    color: "text-weak",
                    wrap: true,
                    grow: 1,
                  }),
                ],
              )
            : box(
                {
                  w: "full",
                  minH: 88,
                  pad: 12,
                  radius: radius.lg,
                  fill: "bg-base",
                  shadow: "input",
                },
                [
                  textField({
                    id: "routine-prompt-" + formVersion,
                    initial: promptDraft,
                    transient: true,
                    placeholder: "What should " + bot.name + " do when this routine runs?",
                    maxLines: 6,
                    onChange: ({ text }) => {
                      promptDraft = text;
                      error = null;
                    },
                    onEscape: hide,
                  }),
                ],
              ),
        ]),
        col({ w: "full", gap: 8, shrink: false }, [
          label("Each run", "meta", { color: "text-weaker", weight: 500 }),
          row(
            {
              key: "routine-grace",
              role: "button",
              label: "Missed while off",
              focusable: !busy,
              disabled: busy,
              w: "full",
              h: 42,
              px: 12,
              gap: 10,
              align: "center",
              radius: radius.panel,
              fill: "surface-1",
              shadow: "raised",
              hover: "surface-2",
              onPress: () => {
                graceMenu = !graceMenu;
                addTriggerMenu = false;
              },
            },
            [
              icon("revert", "text-weak", 14),
              label("Missed while off", "control", { grow: 1, color: "text-strong" }),
              label(graceLabel(graceDraft), "meta", { color: "text-weak" }),
              icon("down", "text-weaker", 11),
            ],
          ),
        ]),
      ],
    );

    const runsBody = col(
      { key: "routine-runs-body", grow: 1, minH: 0, scrollY: true, px: 24, py: 20, gap: 14 },
      [
        feedback("routine-runs-error", error, {
          dismiss: () => {
            error = null;
          },
        }),
        statusMessage
          ? row(
              {
                w: "full",
                px: 12,
                py: 8,
                radius: radius.lg,
                fill: "surface-1",
                shadow: "raised",
                align: "center",
              },
              [label(statusMessage, "meta", { color: "text-weak", grow: 1 })],
            )
          : null,
        col({ w: "full", gap: 8, shrink: false }, [
          label("Recent runs", "meta", { color: "text-weaker", weight: 500 }),
          runs.length
            ? box(
                {
                  w: "full",
                  radius: radius.panel,
                  fill: "surface-1",
                  shadow: "raised",
                  shrink: false,
                },
                [
                  col(
                    { w: "full", radius: radius.panel, clip: true },
                    runs.flatMap((r, i) =>
                      i > 0
                        ? [
                            box({ w: "full", h: 1, fill: "border-weak", shrink: false }),
                            renderRunRow(r, i),
                          ]
                        : [renderRunRow(r, i)],
                    ),
                  ),
                ],
              )
            : row(
                {
                  w: "full",
                  pad: 16,
                  radius: radius.panel,
                  fill: "surface-1",
                  shadow: "raised",
                },
                [
                  label("No runs recorded yet. Click Run now to test this routine.", "meta", {
                    color: "text-weaker",
                  }),
                ],
              ),
        ]),
      ],
    );

    const deleteControl = !editing
      ? null
      : iconTextButton({
          key: "routine-delete",
          title: "Delete",
          symbol: "delete",
          danger: true,
          compact: true,
          disabled: busy,
          onPress: () => {
            confirmingDelete = true;
          },
        });

    const deleteConfirmModal =
      editing && confirmingDelete
        ? confirmDialog({
            key: "routine-delete-dialog",
            title: "Delete “" + (nameDraft.trim() || automation?.name || "routine") + "”?",
            message: "This permanently deletes the routine and its run history.",
            cancelKey: "routine-delete-cancel",
            confirmKey: "routine-delete-confirm",
            confirmTitle: "Delete",
            confirmSymbol: "delete",
            disabled: busy,
            focusReturn: "routine-delete",
            onCancel: () => {
              confirmingDelete = false;
            },
            onConfirm: () => {
              if (!automation?.id) return;
              error = null;
              deleteKey = invoke("bots.removeRoutine", {
                bot: bot.id,
                automationId: automation.id,
              });
            },
          })
        : null;

    const footer = row(
      {
        h: 64,
        px: 24,
        gap: 10,
        align: "center",
        shrink: false,
      },
      [
        row({ key: "routine-footer-left", grow: 1, minW: 0, align: "center" }, [deleteControl]),
        tab === "runs"
          ? button({
              key: "routine-done",
              title: "Done",
              compact: true,
              onPress: hide,
            })
          : row({ key: "routine-footer-actions", gap: 4, align: "center" }, [
              button({
                key: "routine-cancel",
                title: "Cancel",
                compact: true,
                disabled: busy,
                onPress: hide,
              }),
              button({
                key: "routine-submit",
                title: editing ? "Save routine" : "Add routine",
                primary: true,
                compact: true,
                disabled: busy || !nameDraft.trim() || (!isConsolidate && !promptDraft.trim()),
                onPress: submit,
              }),
            ]),
      ],
    );

    const addKind = (kind) => {
      triggersDraft.push(makeDefaultTrigger(kind, triggersDraft.length + 1, descriptorFor(kind)));
      expandedTrigger = triggersDraft.length - 1;
      addTriggerMenu = false;
      fieldMenu = null;
      formVersion++;
    };

    const renderFieldMenuOverlay = () => {
      if (!fieldMenu) return null;
      const activeTrigger = triggersDraft[fieldMenu.index];
      if (!activeTrigger) return null;
      const field = fieldMenu.field;
      const currentVal = String(activeTrigger.fields?.[field.name] ?? "");
      const needle = String(fieldMenu.query || "")
        .trim()
        .toLowerCase();
      const cacheKey = fieldMenu.kind + "\0" + field.name;
      const cached = field.dynamicOptions ? optionsCache[cacheKey] : null;
      const sourceOptions = field.dynamicOptions ? (cached?.options ?? []) : (field.options ?? []);
      const filtered = sourceOptions.filter(
        (opt) =>
          !needle ||
          String(opt.label || "")
            .toLowerCase()
            .includes(needle) ||
          String(opt.value || "")
            .toLowerCase()
            .includes(needle) ||
          String(opt.description || "")
            .toLowerCase()
            .includes(needle),
      );
      const exactMatch = sourceOptions.some(
        (opt) => String(opt.value || "").toLowerCase() === needle,
      );
      const choose = (nextVal) => {
        activeTrigger.fields[field.name] = nextVal;
        fieldMenu = null;
        error = null;
      };
      const items = [];
      if (!field.required && !needle) {
        items.push(
          menuItem({
            key: "routine-field-opt-any",
            title: field.emptyLabel || "Any",
            marked: currentVal === "",
            onPress: () => choose(""),
          }),
        );
      }
      for (let i = 0; i < filtered.length; i++) {
        const opt = filtered[i];
        items.push(
          row(
            {
              key: "routine-field-opt-" + i,
              role: "menuitem",
              label: opt.label,
              focusable: true,
              w: "full",
              px: 8,
              py: 6,
              gap: 8,
              align: "center",
              radius: menuLayout.rowRadius,
              fill: currentVal === opt.value ? "surface-hover" : undefined,
              hover: "surface-hover",
              onPress: () => choose(opt.value),
            },
            [
              col({ grow: 1, minW: 0, gap: 1 }, [
                label(opt.label, "control", { color: "text-strong", truncate: true }),
                opt.description
                  ? label(opt.description, "meta", { color: "text-weaker", truncate: true })
                  : null,
              ]),
              currentVal === opt.value ? icon("check", "text-strong", 12) : null,
            ],
          ),
        );
      }
      if (field.allowCustom && needle && !exactMatch) {
        const customValue = fieldMenu.query.trim();
        items.push(
          menuItem({
            key: "routine-field-opt-custom",
            symbol: "plus",
            title: "Use “" + customValue + "”",
            onPress: () => choose(customValue),
          }),
        );
      }
      const note =
        cached?.note ||
        (!items.length && (!field.dynamicOptions || cached?.loaded)
          ? needle
            ? "No matching options."
            : "No options available."
          : null);
      return anchored(
        {
          anchor: fieldMenu.anchor,
          side: "bottom",
          align: "start",
          gap: 6,
          onDismiss: () => {
            fieldMenu = null;
          },
        },
        [
          box(
            {
              key: "routine-field-menu",
              role: "menu",
              label: field.label,
              w: 320,
              radius: radius.panel,
              fill: "surface-floating",
              shadow: "floating",
            },
            [
              col({ w: "full", radius: radius.panel, clip: true, pad: menuLayout.pad, gap: 6 }, [
                row(
                  {
                    w: "full",
                    h: 28,
                    px: 8,
                    gap: 6,
                    align: "center",
                    radius: radius.lg,
                    fill: "bg-base",
                    shadow: "input",
                  },
                  [
                    icon("search", "text-weaker", 12),
                    textField({
                      id: "routine-field-search-" + fieldMenu.version,
                      initial: fieldMenu.query,
                      transient: true,
                      autoFocus: true,
                      placeholder: field.placeholder || "Search " + field.label.toLowerCase(),
                      maxLines: 1,
                      onChange: ({ text }) => {
                        if (!fieldMenu) return;
                        fieldMenu.query = text;
                      },
                      onEscape: () => {
                        fieldMenu = null;
                      },
                    }),
                  ],
                ),
                col({ w: "full", maxH: 220, scrollY: true, gap: 2 }, [
                  ...items,
                  note
                    ? row({ w: "full", px: 8, py: 8 }, [
                        label(note, "meta", { color: "text-weaker", wrap: true }),
                      ])
                    : null,
                ]),
              ]),
            ],
          ),
        ],
      );
    };

    const overlay = fieldMenu
      ? renderFieldMenuOverlay()
      : addTriggerMenu
        ? anchored(
            {
              anchor: "routine-add-trigger",
              side: "bottom",
              align: "start",
              gap: 6,
              onDismiss: () => {
                addTriggerMenu = false;
              },
            },
            [
              menu(
                { key: "routine-add-trigger-menu", width: 244, label: "Add trigger" },
                triggerKinds.map((desc) =>
                  menuItem({
                    key: "routine-add-" + desc.kind,
                    symbol: desc.icon ?? "automations",
                    title: desc.title,
                    onPress: () => addKind(desc.kind),
                  }),
                ),
              ),
            ],
          )
        : graceMenu
          ? anchored(
              {
                anchor: "routine-grace",
                side: "top",
                align: "end",
                gap: 6,
                onDismiss: () => {
                  graceMenu = false;
                },
              },
              [
                menu(
                  { key: "routine-grace-menu", width: 220, label: "Missed while off" },
                  GRACE_OPTIONS.map((opt) =>
                    menuItem({
                      key: "routine-grace-" + opt.minutes,
                      title: opt.label,
                      marked: graceDraft === opt.minutes,
                      onPress: () => {
                        graceDraft = opt.minutes;
                        graceMenu = false;
                      },
                    }),
                  ),
                ),
              ],
            )
          : null;

    return modal(
      {
        focusReturn: "bot-routine-add",
        onDismiss: hide,
      },
      [
        box(
          {
            key: "modal-bot-routine",
            role: "dialog",
            label: editing ? "Routine settings" : "New routine",
            w: 740,
            h: 640,
            maxW: 740,
            maxH: 640,
            fill: "surface-floating",
            radius: radius.panel,
            shadow: "overlay",
          },
          [
            col({ w: "full", h: "full", radius: radius.panel, clip: true }, [
              header,
              box({ w: "full", h: 1, fill: "border-weak", shrink: false }),
              tab === "runs" ? runsBody : settingsBody,
              box({ w: "full", h: 1, fill: "border-weak", shrink: false }),
              footer,
              overlay,
              deleteConfirmModal,
            ]),
          ],
        ),
      ],
    );
  }

  function disconnect() {
    triggersKey = null;
    triggerKinds = [];
    optionsCache = Object.create(null);
    optionsReq = null;
    fieldMenu = null;
    runsKey = null;
    saveKey = null;
    runNowKey = null;
    deleteKey = null;
  }

  return {
    showCreate,
    showEdit,
    hide,
    isOpen: () => open,
    receive: (frame) => handle(frame?.id, frame),
    disconnect,
    render,
  };
};
