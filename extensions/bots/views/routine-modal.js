const { modal } = require("@rune/ui");
const rpc = require("./rpc");
const {
  anchored,
  box,
  button,
  col,
  feedback,
  icon,
  iconButton,
  label,
  menu,
  menuItem,
  radius,
  row,
  settingsSwitch,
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

const INBOX_KINDS = [
  { value: "", label: "Any" },
  { value: "pull_request", label: "Pull request" },
  { value: "issue", label: "Issue" },
];

const INBOX_REASONS = [
  { value: "", label: "Any" },
  { value: "review_requested", label: "Review requested" },
  { value: "assigned", label: "Assigned" },
  { value: "mentioned", label: "Mentioned" },
  { value: "authored", label: "Authored" },
];

const INBOX_STATES = [
  { value: "", label: "Any" },
  { value: "open", label: "Open" },
  { value: "merged", label: "Merged" },
  { value: "closed", label: "Closed" },
  { value: "draft", label: "Draft" },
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

function triggerIcon(kind) {
  if (kind === "events.topic") return "automations";
  if (kind === "inbox.item" || kind === "github") return "github";
  if (kind === "webhook") return "link";
  if (kind === "thread-finished") return "comment";
  if (kind === "manual") return "play";
  return "clock";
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

function summarizeTrigger(t) {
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
  if (t.kind === "events.topic") {
    const matchSummary =
      typeof t.matchText === "string" ? t.matchText.trim() : formatMatchObject(t.match);
    return {
      title: "Event · " + (t.topic || "ci.failed"),
      detail: matchSummary || "Any payload",
    };
  }
  if (t.kind === "inbox.item") {
    const kindText =
      t.itemKind === "pull_request"
        ? "Pull request"
        : t.itemKind === "issue"
          ? "Issue"
          : "GitHub / Inbox item";
    const parts = [t.reason?.replaceAll("_", " "), t.state].filter(Boolean);
    return {
      title: kindText + (parts.length ? " · " + parts.join(" · ") : ""),
      detail: t.repository || "Any repository",
    };
  }
  if (t.kind === "webhook") {
    return {
      title: "Webhook",
      detail: t.idempotencyHeader ? "Header: " + t.idempotencyHeader : "Loopback HTTP trigger",
    };
  }
  if (t.kind === "thread-finished") {
    return {
      title: "When a thread finishes",
      detail: t.projectId ? "Project " + t.projectId : "Any project",
    };
  }
  if (t.kind === "manual") {
    return { title: "By hand", detail: "Runs when started with Run now or un run" };
  }
  return { title: t.kind || "Trigger", detail: "" };
}

function fromStoredTrigger(raw, index) {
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
  if (kind === "events.topic") {
    return {
      id,
      kind: "events.topic",
      topic: raw.topic || "",
      matchText: formatMatchObject(raw.match),
    };
  }
  if (kind === "inbox.item") {
    return {
      id,
      kind: "inbox.item",
      itemKind: raw.itemKind || "",
      reason: raw.reason || "",
      state: raw.state || "",
      repository: raw.repository || "",
      on: raw.on || "arrived",
    };
  }
  if (kind === "webhook") {
    return {
      id,
      kind: "webhook",
      idempotencyHeader: raw.idempotencyHeader || "",
    };
  }
  if (kind === "thread-finished") {
    return {
      id,
      kind: "thread-finished",
      projectId: raw.projectId || "",
    };
  }
  return { id, kind };
}

function toTriggerPayload(draft) {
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
  if (draft.kind === "events.topic") {
    const topic = (draft.topic || "").trim();
    if (!topic) {
      return { error: "Enter an event topic or pattern, such as ci.failed or bot.*." };
    }
    const parsed = parseMatchText(draft.matchText);
    if (parsed.error) return { error: parsed.error };
    const out = {
      ...(draft.id ? { id: draft.id } : {}),
      kind: "events.topic",
      topic,
    };
    if (parsed.match) out.match = parsed.match;
    return { trigger: out };
  }
  if (draft.kind === "inbox.item") {
    const out = {
      ...(draft.id ? { id: draft.id } : {}),
      kind: "inbox.item",
    };
    if (draft.itemKind) out.itemKind = draft.itemKind;
    if (draft.reason) out.reason = draft.reason;
    if (draft.state) out.state = draft.state;
    const repo = (draft.repository || "").trim();
    if (repo) out.repository = repo;
    if (draft.on) out.on = draft.on;
    return { trigger: out };
  }
  if (draft.kind === "webhook") {
    const out = {
      ...(draft.id ? { id: draft.id } : {}),
      kind: "webhook",
    };
    const header = (draft.idempotencyHeader || "").trim();
    if (header) out.idempotencyHeader = header;
    return { trigger: out };
  }
  if (draft.kind === "thread-finished") {
    const out = {
      ...(draft.id ? { id: draft.id } : {}),
      kind: "thread-finished",
    };
    const proj = (draft.projectId || "").trim();
    if (proj) out.projectId = proj;
    return { trigger: out };
  }
  return {
    trigger: {
      ...(draft.id ? { id: draft.id } : {}),
      kind: draft.kind || "manual",
    },
  };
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

function makeDefaultTrigger(kind, index) {
  const id = "tr-" + (Date.now() % 100000) + "-" + index;
  if (kind === "events.topic") {
    return { id, kind: "events.topic", topic: "", matchText: "" };
  }
  if (kind === "inbox.item") {
    return {
      id,
      kind: "inbox.item",
      itemKind: "pull_request",
      reason: "review_requested",
      state: "open",
      repository: "",
      on: "arrived",
    };
  }
  if (kind === "webhook") return { id, kind: "webhook", idempotencyHeader: "" };
  if (kind === "thread-finished") return { id, kind: "thread-finished", projectId: "" };
  if (kind === "manual") return { id, kind: "manual" };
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
      radius: radius.sm,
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

  let runs = [];
  let runsKey = null;
  let saveKey = null;
  let runNowKey = null;
  let deleteKey = null;
  let confirmingDelete = false;
  let statusMessage = null;
  let error = null;

  function showCreate(targetBot) {
    open = true;
    mode = "create";
    bot = targetBot;
    automation = null;
    tab = "settings";
    nameDraft = "";
    enabledDraft = true;
    triggersDraft = [makeDefaultTrigger("schedule", 1)];
    expandedTrigger = 0;
    promptDraft = "";
    graceDraft = 360;
    addTriggerMenu = false;
    graceMenu = false;
    runs = [];
    runsKey = null;
    saveKey = null;
    runNowKey = null;
    deleteKey = null;
    confirmingDelete = false;
    statusMessage = null;
    error = null;
    formVersion++;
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
      ? rawTriggers.map((t, i) => fromStoredTrigger(t, i))
      : [makeDefaultTrigger("schedule", 1)];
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
    runs = [];
    runsKey = null;
    saveKey = null;
    runNowKey = null;
    deleteKey = null;
    confirmingDelete = false;
    statusMessage = null;
    error = null;
    formVersion++;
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
      const built = toTriggerPayload(draft);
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
                radius: radius.md,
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
                    radius: radius.md,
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
                        radius: radius.md,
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
                    radius: radius.md,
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
                      radius: radius.md,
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
                        radius: radius.md,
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
                        radius: radius.md,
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
                        radius: radius.md,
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

    if (trigger.kind === "inbox.item") {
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
            icon("github", "text-strong", 14),
            label("GitHub / Inbox item", "control", { grow: 1, color: "text-strong", weight: 500 }),
            removeBtn,
          ]),
          row({ w: "full", align: "center", gap: 8 }, [
            label("Kind", "meta", { w: 56, color: "text-weaker", shrink: false }),
            row(
              { gap: 4, align: "center" },
              INBOX_KINDS.map((o) =>
                pillButton(
                  "routine-inbox-kind-" + index + "-" + (o.value || "any"),
                  o.label,
                  trigger.itemKind === o.value,
                  () => {
                    trigger.itemKind = o.value;
                  },
                ),
              ),
            ),
          ]),
          row({ w: "full", align: "center", gap: 8 }, [
            label("Reason", "meta", { w: 56, color: "text-weaker", shrink: false }),
            row(
              { gap: 4, align: "center" },
              INBOX_REASONS.map((o) =>
                pillButton(
                  "routine-inbox-reason-" + index + "-" + (o.value || "any"),
                  o.label,
                  trigger.reason === o.value,
                  () => {
                    trigger.reason = o.value;
                  },
                ),
              ),
            ),
          ]),
          row({ w: "full", align: "center", gap: 8 }, [
            label("State", "meta", { w: 56, color: "text-weaker", shrink: false }),
            row(
              { gap: 4, align: "center" },
              INBOX_STATES.map((o) =>
                pillButton(
                  "routine-inbox-state-" + index + "-" + (o.value || "any"),
                  o.label,
                  trigger.state === o.value,
                  () => {
                    trigger.state = o.value;
                  },
                ),
              ),
            ),
            box({ grow: 1 }),
            row(
              {
                w: 170,
                h: 28,
                px: 8,
                align: "center",
                radius: radius.md,
                fill: "surface-1",
                border: "border-weak",
                borderWidth: 1,
                shrink: false,
              },
              [
                textField({
                  id: "routine-inbox-repo-" + index + "-" + formVersion,
                  initial: trigger.repository,
                  transient: true,
                  placeholder: "owner/repo (optional)",
                  maxLines: 1,
                  onChange: ({ text }) => {
                    trigger.repository = text;
                  },
                }),
              ],
            ),
          ]),
        ],
      );
    }

    if (trigger.kind === "webhook") {
      return col(
        {
          key: "routine-trigger-editor-" + index,
          w: "full",
          pad: 12,
          gap: 8,
          fill: "bg-base",
        },
        [
          row({ w: "full", align: "center", gap: 8 }, [
            icon("link", "text-strong", 14),
            label("Webhook", "control", { grow: 1, color: "text-strong", weight: 500 }),
            removeBtn,
          ]),
          row({ w: "full", align: "center", gap: 8 }, [
            label("Idempotency header", "meta", { color: "text-weak", shrink: false }),
            row(
              {
                grow: 1,
                h: 28,
                px: 8,
                align: "center",
                radius: radius.md,
                fill: "surface-1",
                border: "border-weak",
                borderWidth: 1,
              },
              [
                textField({
                  id: "routine-webhook-hdr-" + index + "-" + formVersion,
                  initial: trigger.idempotencyHeader,
                  transient: true,
                  placeholder: "X-Delivery-Id (optional)",
                  maxLines: 1,
                  onChange: ({ text }) => {
                    trigger.idempotencyHeader = text;
                  },
                }),
              ],
            ),
          ]),
        ],
      );
    }

    if (trigger.kind === "events.topic") {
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
            icon("automations", "text-interactive", 14),
            label("Event topic", "control", {
              grow: 1,
              color: "text-strong",
              weight: 500,
            }),
            removeBtn,
          ]),
          row({ w: "full", align: "center", gap: 10 }, [
            row({ grow: 1, minW: 0, align: "center", gap: 8 }, [
              label("Topic", "meta", { color: "text-weak", shrink: false }),
              row(
                {
                  grow: 1,
                  minW: 0,
                  h: 28,
                  px: 8,
                  align: "center",
                  radius: radius.md,
                  fill: "surface-1",
                  border: "border-weak",
                  borderWidth: 1,
                },
                [
                  textField({
                    id: "routine-event-topic-" + index + "-" + formVersion,
                    initial: trigger.topic,
                    transient: true,
                    placeholder: "ci.failed or ci.*",
                    maxLines: 1,
                    onChange: ({ text }) => {
                      trigger.topic = text;
                      error = null;
                    },
                  }),
                ],
              ),
            ]),
            row({ grow: 1, minW: 0, align: "center", gap: 8 }, [
              label("Match", "meta", { color: "text-weak", shrink: false }),
              row(
                {
                  grow: 1,
                  minW: 0,
                  h: 28,
                  px: 8,
                  align: "center",
                  radius: radius.md,
                  fill: "surface-1",
                  border: "border-weak",
                  borderWidth: 1,
                },
                [
                  textField({
                    id: "routine-event-match-" + index + "-" + formVersion,
                    initial: trigger.matchText,
                    transient: true,
                    placeholder: "repo=donnes/monodrive",
                    maxLines: 1,
                    onChange: ({ text }) => {
                      trigger.matchText = text;
                      error = null;
                    },
                  }),
                ],
              ),
            ]),
          ]),
        ],
      );
    }

    if (trigger.kind === "thread-finished") {
      return col(
        {
          key: "routine-trigger-editor-" + index,
          w: "full",
          pad: 12,
          gap: 8,
          fill: "bg-base",
        },
        [
          row({ w: "full", align: "center", gap: 8 }, [
            icon("comment", "text-strong", 14),
            label("When a thread finishes", "control", {
              grow: 1,
              color: "text-strong",
              weight: 500,
            }),
            removeBtn,
          ]),
          row({ w: "full", align: "center", gap: 8 }, [
            label("Project ID", "meta", { color: "text-weak", shrink: false }),
            row(
              {
                grow: 1,
                h: 28,
                px: 8,
                align: "center",
                radius: radius.md,
                fill: "surface-1",
                border: "border-weak",
                borderWidth: 1,
              },
              [
                textField({
                  id: "routine-tf-proj-" + index + "-" + formVersion,
                  initial: trigger.projectId,
                  transient: true,
                  placeholder: "Any project (leave blank)",
                  maxLines: 1,
                  onChange: ({ text }) => {
                    trigger.projectId = text;
                  },
                }),
              ],
            ),
          ]),
        ],
      );
    }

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
        icon("play", "text-strong", 14),
        label("By hand", "control", { grow: 1, color: "text-strong", weight: 500 }),
        label("Run via Run now or un run", "meta", { color: "text-weaker" }),
        removeBtn,
      ],
    );
  }

  function renderTriggerRow(trigger, index) {
    if (index === expandedTrigger) return renderTriggerEditor(trigger, index);
    const info = summarizeTrigger(trigger);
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
          formVersion++;
        },
      },
      [
        icon(triggerIcon(trigger.kind), "text-weak", 14),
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
                radius: radius.sm,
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
              h: 32,
              px: 8,
              align: "center",
              radius: radius.md,
              fill: "bg-base",
              border: "border-weak",
              borderWidth: 1,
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
                  h: 32,
                  align: "center",
                  radius: radius.lg,
                  fill: "bg-weak",
                  border: "border-weak",
                  borderWidth: 1,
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
                      h: 26,
                      px: 10,
                      center: true,
                      radius: radius.md,
                      fill: tab === "settings" ? "surface-2" : undefined,
                      hover: tab === "settings" ? undefined : "surface-hover",
                      onPress: () => {
                        tab = "settings";
                      },
                    },
                    [
                      label("Settings", "meta", {
                        color: tab === "settings" ? "text-strong" : "text-weak",
                        weight: tab === "settings" ? 500 : 400,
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
                      h: 26,
                      px: 10,
                      gap: 5,
                      center: true,
                      radius: radius.md,
                      fill: tab === "runs" ? "surface-2" : undefined,
                      hover: tab === "runs" ? undefined : "surface-hover",
                      onPress: () => {
                        tab = "runs";
                        fetchRuns();
                      },
                    },
                    [
                      label("Runs", "meta", {
                        color: tab === "runs" ? "text-strong" : "text-weak",
                        weight: tab === "runs" ? 500 : 400,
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
        row({ gap: 10, align: "center", shrink: false }, [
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
                  radius: radius.md,
                  fill: "surface-2",
                  hover: "surface-3",
                  shadow: "button",
                  onPress: () => {
                    if (!automation?.id || runNowKey) return;
                    error = null;
                    statusMessage = null;
                    runNowKey = invoke("automations.run", { automationId: automation.id });
                  },
                },
                [
                  icon("play", "text-strong", 11),
                  label("Run now", "meta", { color: "text-strong", weight: 500 }),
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
                radius: radius.md,
                fill: "surface-1",
                border: "border-weak",
                borderWidth: 1,
                align: "center",
              },
              [label(statusMessage, "meta", { color: "text-weak", grow: 1 })],
            )
          : null,
        col({ w: "full", gap: 8, shrink: false }, [
          label("When", "meta", { color: "text-weaker", weight: 500 }),
          col(
            {
              w: "full",
              radius: radius.xl,
              fill: "surface-1",
              border: "border-weak",
              borderWidth: 1,
              clip: true,
            },
            [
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
                  focusable: !busy,
                  disabled: busy,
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
                    "Schedule · Event topic · GitHub · Webhook · Thread finishes · Manual",
                    "meta",
                    {
                      color: "text-weaker",
                      shrink: false,
                    },
                  ),
                ],
              ),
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
                  radius: radius.xl,
                  fill: "surface-1",
                  border: "border-weak",
                  borderWidth: 1,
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
                  radius: radius.xl,
                  fill: "bg-base",
                  border: "border-weak",
                  borderWidth: 1,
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
              radius: radius.xl,
              fill: "surface-1",
              border: "border-weak",
              borderWidth: 1,
              hover: "surface-hover",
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
                radius: radius.md,
                fill: "surface-1",
                border: "border-weak",
                borderWidth: 1,
                align: "center",
              },
              [label(statusMessage, "meta", { color: "text-weak", grow: 1 })],
            )
          : null,
        col({ w: "full", gap: 8, shrink: false }, [
          label("Recent runs", "meta", { color: "text-weaker", weight: 500 }),
          runs.length
            ? col(
                {
                  w: "full",
                  radius: radius.xl,
                  fill: "surface-1",
                  border: "border-weak",
                  borderWidth: 1,
                  clip: true,
                },
                runs.flatMap((r, i) =>
                  i > 0
                    ? [
                        box({ w: "full", h: 1, fill: "border-weak", shrink: false }),
                        renderRunRow(r, i),
                      ]
                    : [renderRunRow(r, i)],
                ),
              )
            : row(
                {
                  w: "full",
                  pad: 16,
                  radius: radius.xl,
                  fill: "surface-1",
                  border: "border-weak",
                  borderWidth: 1,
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
      : confirmingDelete
        ? row({ gap: 8, align: "center" }, [
            label("Delete routine?", "meta", { color: "status-danger" }),
            button({
              key: "routine-delete-cancel",
              title: "Cancel",
              compact: true,
              disabled: busy,
              onPress: () => {
                confirmingDelete = false;
              },
            }),
            button({
              key: "routine-delete-confirm",
              title: "Delete",
              symbol: "delete",
              danger: true,
              compact: true,
              disabled: busy,
              onPress: () => {
                if (!automation?.id) return;
                error = null;
                deleteKey = invoke("bots.removeRoutine", {
                  bot: bot.id,
                  automationId: automation.id,
                });
              },
            }),
          ])
        : row(
            {
              key: "routine-delete",
              role: "button",
              label: "Delete routine",
              focusable: !busy,
              disabled: busy,
              h: 28,
              px: 10,
              gap: 6,
              align: "center",
              radius: radius.md,
              fill: "surface-hover",
              hover: "surface-press",
              onPress: () => {
                confirmingDelete = true;
              },
            },
            [
              icon("delete", "status-danger", 13),
              label("Delete", "meta", { color: "status-danger", weight: 500 }),
            ],
          );

    const footer = row(
      {
        h: 58,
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
          : row({ key: "routine-footer-actions", gap: 8, align: "center" }, [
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
      triggersDraft.push(makeDefaultTrigger(kind, triggersDraft.length + 1));
      expandedTrigger = triggersDraft.length - 1;
      addTriggerMenu = false;
      formVersion++;
    };

    const overlay = addTriggerMenu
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
            menu({ key: "routine-add-trigger-menu", width: 224, label: "Add trigger" }, [
              menuItem({
                key: "routine-add-schedule",
                symbol: "clock",
                title: "Schedule",
                onPress: () => addKind("schedule"),
              }),
              menuItem({
                key: "routine-add-event-topic",
                symbol: "automations",
                title: "Event topic",
                onPress: () => addKind("events.topic"),
              }),
              menuItem({
                key: "routine-add-github",
                symbol: "github",
                title: "GitHub / Inbox item",
                onPress: () => addKind("inbox.item"),
              }),
              menuItem({
                key: "routine-add-webhook",
                symbol: "link",
                title: "Webhook",
                onPress: () => addKind("webhook"),
              }),
              menuItem({
                key: "routine-add-thread-finished",
                symbol: "comment",
                title: "A thread finishes",
                onPress: () => addKind("thread-finished"),
              }),
              menuItem({
                key: "routine-add-manual",
                symbol: "play",
                title: "By hand",
                onPress: () => addKind("manual"),
              }),
            ]),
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
        col(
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
            clip: true,
          },
          [
            header,
            box({ w: "full", h: 1, fill: "border-weak", shrink: false }),
            tab === "runs" ? runsBody : settingsBody,
            box({ w: "full", h: 1, fill: "border-weak", shrink: false }),
            footer,
            overlay,
          ],
        ),
      ],
    );
  }

  function disconnect() {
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
