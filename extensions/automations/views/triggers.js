const rpc = require("./rpc");
const {
  anchored,
  box,
  button,
  col,
  copyText,
  divider,
  icon,
  iconButton,
  input,
  label,
  menu,
  menuDivider,
  menuItem,
  menuItems,
  menuLayout,
  popover,
  privateText,
  radius,
  row,
  tabRadius,
} = require("./view");

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const WORKDAYS = [1, 2, 3, 4, 5];
const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
const TIME = /^([01]?\d|2[0-3]):([0-5]\d)$/;
const LOCAL_TIME = /^(\d{4})-(\d{2})-(\d{2})[ T]([01]?\d|2[0-3]):([0-5]\d)$/;
const PROJECT_FIELDS = new Set(["projectId", "project"]);

const GRACE = [
  { minutes: 0, title: "Skip" },
  { minutes: 10, title: "Run once if under 10m" },
  { minutes: 60, title: "Run once if under 1h" },
  { minutes: 360, title: "Run once if under 6h" },
  { minutes: 10080, title: "Run once if under 7d" },
];

const EVENT_RUNS = 10;
const LIMITS = [1, 5, 10, 25, 50, 100];

const MODES = [
  { key: "fixed", title: "Fixed time" },
  { key: "interval", title: "Interval" },
  { key: "cron", title: "Cron" },
  { key: "once", title: "Once" },
];

const pad2 = (n) => String(n).padStart(2, "0");
const clock = (date) => date.getHours() + ":" + pad2(date.getMinutes());

function duration(minutes) {
  if (minutes < 60) return minutes + "m";
  if (minutes < 1440) return Math.round(minutes / 60) + "h";
  return Math.round(minutes / 1440) + "d";
}

function graceTitle(minutes) {
  return (
    GRACE.find((each) => each.minutes === minutes)?.title ??
    "Run once if under " + duration(minutes)
  );
}

const limitTitle = (runs = EVENT_RUNS) => (runs === 1 ? "1 run an hour" : runs + " runs an hour");

/** Why the automation's events are not starting, or nothing while they are. */
const waitingTitle = ({ waiting, eventRunsPerHour: runs = EVENT_RUNS }) =>
  waiting && "Waiting: " + runs + (runs === 1 ? " run" : " runs") + " this hour";

function until(time, now) {
  const minutes = Math.ceil((time - now) / 60000);
  return minutes < 1 ? "now" : "in " + duration(minutes);
}

const midnight = (each) => new Date(each.getFullYear(), each.getMonth(), each.getDate()).getTime();

function dayAndTime(time, now) {
  const date = new Date(time);
  const today = new Date(now);
  const days = Math.round((midnight(date) - midnight(today)) / 86400000);
  if (days === 0) return "Today, " + clock(date);
  if (days === -1) return "Yesterday, " + clock(date);
  if (days === 1) return "Tomorrow, " + clock(date);
  const year = date.getFullYear() === today.getFullYear() ? "" : " " + date.getFullYear();
  return MONTHS[date.getMonth()] + " " + date.getDate() + year + ", " + clock(date);
}

function daysTitle(days) {
  if (!days?.length || days.length === 7) return "Every day";
  if (days.length === 5 && WORKDAYS.every((day) => days.includes(day))) return "Weekdays";
  if (days.length === 1) return DAYS[days[0]] + "s";
  return days.map((day) => DAYS[day].slice(0, 3)).join(", ");
}

function everyTitle(minutes) {
  if (minutes === 1) return "Every minute";
  if (minutes === 60) return "Every hour";
  return minutes % 60 === 0 ? "Every " + minutes / 60 + " hours" : "Every " + minutes + " minutes";
}

function scheduleTitle(trigger, now) {
  if (trigger.everyMinutes !== undefined) return everyTitle(trigger.everyMinutes);
  if (trigger.cron !== undefined) return "Cron " + trigger.cron;
  if (trigger.once !== undefined) {
    const time = Date.parse(trigger.once);
    return Number.isNaN(time) ? "Once" : "Once, " + dayAndTime(time, now).replace(/^T/, "t");
  }
  return daysTitle(trigger.weekdays) + " at " + String(trigger.timeOfDay).replace(/^0(?=\d:)/, "");
}

const zoneCity = (zone) => zone?.split("/").at(-1).replaceAll("_", " ") ?? "";

function matchText(match) {
  if (!match || typeof match !== "object") return "";
  return Object.entries(match)
    .map(([key, value]) => key + "=" + value)
    .join(", ");
}

const MATCH_FORMAT =
  "Match must be key=value pairs separated by commas, such as repo=donnes/monodrive.";

function parseMatch(text) {
  const match = {};
  for (const part of text.split(",")) {
    if (!part.trim()) continue;
    const [, key, value] = /^\s*([^=]+?)\s*=\s*(.+?)\s*$/.exec(part) ?? [];
    if (!key) return { error: MATCH_FORMAT };
    match[key] =
      value === "true"
        ? true
        : value === "false"
          ? false
          : /^-?\d+(\.\d+)?$/.test(value)
            ? Number(value)
            : value;
  }
  return { match: Object.keys(match).length ? match : undefined };
}

function fieldText(trigger, field) {
  const value = trigger[field.name];
  if (value === undefined || value === null) return "";
  return field.kind === "key-value" ? matchText(value) : String(value);
}

/** What `trigger` waits for: a title, the value that completes it, and the rest of what narrows it. */
function describe(trigger, descriptor, { now = Date.now(), name } = {}) {
  if (trigger.kind === "schedule") {
    return { title: scheduleTitle(trigger, now), detail: zoneCity(trigger.timezone) };
  }
  const [, opening, completing] = /^(.*) \{(\w+)\}$/.exec(descriptor?.named ?? "") ?? [];
  const subject = trigger[completing];
  const parts = [];
  for (const field of descriptor?.fields ?? []) {
    const value = fieldText(trigger, field);
    if (!value || (subject && field.name === completing)) continue;
    parts.push(
      field.options?.find((option) => option.value === value)?.label ??
        name?.(field, value) ??
        value,
    );
  }
  return {
    title: subject ? opening : (descriptor?.title ?? trigger.kind),
    subject: subject ?? descriptor?.typed,
    detail: parts.join(" · "),
  };
}

const PLACES = ["repository", "projectId"];
const lastPart = (text) => text.split("/").at(-1).toLowerCase();

/** What starts `automation`, in one line, naming its repository or project unless it is `place`. */
function startsWhen(automation, kinds, { place, ...options } = {}) {
  const [first, ...others] = automation.triggers;
  if (!first) return "";
  const descriptor = kinds.of(first.kind);
  const more = others.length ? " and " + others.length + " more" : "";
  if (descriptor?.when) {
    const phrase = descriptor.when.replace(/\{(\w+)\}/g, (_, field) => first[field] ?? "");
    const field = descriptor.fields?.find((each) => PLACES.includes(each.name));
    const value = field && first[field.name];
    const there = value && (options.name?.(field, value) ?? value);
    return (
      phrase + (there && lastPart(there) !== place?.toLowerCase() ? " in " + there : "") + more
    );
  }
  const { title, subject, detail } = describe(first, descriptor, options);
  return (
    [title, subject].filter(Boolean).join(" ") +
    (first.kind !== "schedule" && detail ? ", " + detail.replaceAll(" · ", ", ") : "") +
    more
  );
}

const triggerSymbol = (trigger, descriptor) =>
  descriptor?.icon ?? (trigger?.kind === "schedule" ? "clock" : "automations");

const sourceSymbol = (trigger, descriptor) =>
  descriptor?.source?.icon ?? triggerSymbol(trigger, descriptor);

/** What Add trigger offers: the schedule, then each source with its events, then the rest. */
function offered(kinds) {
  const sources = new Map();
  const rest = [];
  for (const kind of kinds) {
    if (kind.source) {
      const known = sources.get(kind.source.id);
      if (known) known.kinds.push(kind);
      else sources.set(kind.source.id, { ...kind.source, kinds: [kind] });
    } else rest.push(kind);
  }
  return {
    schedule: rest.filter((kind) => kind.kind === "schedule"),
    sources: [...sources.values()],
    rest: rest.filter((kind) => kind.kind !== "schedule"),
  };
}

/** Names a project field's project, and says when that project is gone. */
function projectNames(ctx) {
  return (field, value) => {
    if (!PROJECT_FIELDS.has(field.name)) return undefined;
    return ctx.projects.get(value)?.title ?? (ctx.projectsReady ? "Deleted project" : undefined);
  };
}

function scheduleOf({ stored, edits }) {
  const once = Date.parse(stored.once ?? "");
  const date = new Date(once);
  return {
    mode:
      stored.everyMinutes !== undefined
        ? "interval"
        : stored.cron !== undefined
          ? "cron"
          : stored.once !== undefined
            ? "once"
            : "fixed",
    timeOfDay: stored.timeOfDay ?? "09:00",
    weekdays: stored.weekdays ?? [],
    everyMinutes: String(stored.everyMinutes ?? 60),
    cron: stored.cron ?? "0 9 * * 1-5",
    once: Number.isNaN(once)
      ? ""
      : [date.getFullYear(), pad2(date.getMonth() + 1), pad2(date.getDate())].join("-") +
        " " +
        pad2(date.getHours()) +
        ":" +
        pad2(date.getMinutes()),
    timezone: stored.timezone ?? "",
    ...edits,
  };
}

function scheduleFields(schedule) {
  const zone = schedule.timezone.trim();
  const zoned = (fields) => ({ fields: { ...fields, ...(zone ? { timezone: zone } : {}) } });
  if (schedule.mode === "interval") {
    const every = Number(schedule.everyMinutes.trim());
    if (!Number.isInteger(every) || every < 1) {
      return { error: "Enter a whole number of minutes, 1 or more." };
    }
    return zoned({ everyMinutes: every });
  }
  if (schedule.mode === "cron") {
    const cron = schedule.cron.trim();
    return cron ? zoned({ cron }) : { error: "Enter a cron expression, such as 0 9 * * 1-5." };
  }
  if (schedule.mode === "once") {
    const text = schedule.once.trim();
    const [, year, month, day, hour, minute] = LOCAL_TIME.exec(text) ?? [];
    const time = year
      ? new Date(+year, +month - 1, +day, +hour, +minute).getTime()
      : Date.parse(text);
    return Number.isNaN(time)
      ? { error: "Enter a date and time, such as 2027-01-15 09:00." }
      : { fields: { once: new Date(time).toISOString() } };
  }
  const timeOfDay = schedule.timeOfDay.trim();
  if (!TIME.test(timeOfDay)) {
    return { error: "Enter a time on a 24-hour clock, such as 08:00." };
  }
  const { weekdays } = schedule;
  return zoned({
    timeOfDay,
    ...(weekdays.length && weekdays.length < 7 ? { weekdays } : {}),
  });
}

/** The trigger a draft saves as: what was stored, untouched, until the user edits it. */
function built(draft, descriptor) {
  const { stored, edits } = draft;
  const edited = Object.keys(edits).length > 0;
  if (stored.kind === "schedule") {
    if (!edited && !draft.added) return { trigger: stored };
    const { fields, error } = scheduleFields(scheduleOf(draft));
    if (error) return { error };
    return {
      trigger: { ...(stored.id ? { id: stored.id } : {}), kind: "schedule", ...fields },
    };
  }
  const trigger = { ...stored };
  for (const field of descriptor?.fields ?? []) {
    const text = (edits[field.name] ?? fieldText(stored, field)).trim();
    if (!text && field.required) {
      const verb = field.kind === "select" ? "Choose" : "Enter";
      return { error: verb + " a value for " + field.label + "." };
    }
    if (edits[field.name] === undefined) continue;
    if (field.kind === "key-value") {
      const { match, error } = parseMatch(text);
      if (error) return { error };
      trigger[field.name] = match;
    } else trigger[field.name] = text || undefined;
    if (trigger[field.name] === undefined) delete trigger[field.name];
  }
  return { trigger };
}

function pill(key, title, active, onPress, disabled) {
  return row(
    {
      key,
      role: "radio",
      label: title,
      selected: active,
      ...(disabled ? { disabled: true } : { focusable: true, onPress }),
      h: 24,
      px: 8,
      center: true,
      shrink: false,
      radius: tabRadius(),
      fill: active ? "surface-2" : undefined,
      hover: active || disabled ? undefined : "surface-hover",
    },
    [
      label(title, "meta", {
        color: active ? "text-strong" : "text-weak",
        weight: active ? 500 : 400,
      }),
    ],
  );
}

/** A card of rows with a rule between them. */
function group(title, rows, { key } = {}) {
  return col({ ...(key ? { key } : {}), w: "full", gap: 8, shrink: false }, [
    title ? label(title, "section") : null,
    box({ w: "full", radius: radius.panel, fill: "surface-1", shadow: "raised", shrink: false }, [
      col(
        { w: "full", radius: radius.panel, clip: true },
        rows.filter(Boolean).flatMap((each, index) => (index ? [divider(), each] : [each])),
      ),
    ]),
  ]);
}

/** A setting whose row opens a menu of its choices. */
function choiceRow({ key, symbol, title, value, disabled, onPress }) {
  return row(
    {
      key,
      role: "button",
      label: title + ": " + value,
      ...(disabled ? { disabled: true } : { focusable: true, onPress }),
      w: "full",
      h: 40,
      px: 12,
      gap: 10,
      align: "center",
      shrink: false,
      hover: disabled ? undefined : "surface-hover",
    },
    [
      icon(symbol, "icon-base", 14),
      label(title, "control", { grow: 1, minW: 0, truncate: true, color: "text-strong" }),
      label(value, "meta", { color: "text-weak", shrink: false }),
      icon("down", "icon-weak", 11),
    ],
  );
}

function choiceMenu({ key, anchor, title, options, value, width = 220, onSelect, onDismiss }) {
  return anchored(
    { anchor, side: "bottom", align: "end", gap: 4, focusReturn: anchor, onDismiss },
    [
      menu(
        { key, width, label: title },
        options.map((option) =>
          menuItem({
            key: key + "-" + option.value,
            title: option.title,
            marked: option.value === value,
            onPress: () => onSelect(option.value),
          }),
        ),
      ),
    ],
  );
}

const graceMenu = ({ key, anchor, minutes, onSelect, onDismiss }) =>
  choiceMenu({
    key,
    anchor,
    title: "Missed while off",
    options: GRACE.map((each) => ({ value: each.minutes, title: each.title })),
    value: minutes,
    onSelect,
    onDismiss,
  });

const limitMenu = ({ key, anchor, runs = EVENT_RUNS, onSelect, onDismiss }) =>
  choiceMenu({
    key,
    anchor,
    title: "Limit for events",
    options: [...new Set([...LIMITS, runs])]
      .toSorted((a, b) => a - b)
      .map((value) => ({ value, title: limitTitle(value) })),
    value: runs,
    onSelect,
    onDismiss,
  });

/** The trigger kinds the running extensions declare. */
function createTriggerKinds(invoke) {
  let key = null;
  let list = [];
  let loaded = false;
  let version = 0;
  const load = () => {
    key = invoke("automations.triggers", {});
  };
  return {
    load,
    /** Asks again while a source has no account, in case it was connected since. */
    recheck: () => {
      if (!key && list.some((kind) => kind.connected === false)) load();
    },
    receive: (frame) => {
      if (frame.id !== key) return false;
      key = null;
      if (!frame.error) {
        const next = frame.result?.kinds ?? [];
        if (!loaded || JSON.stringify(next) !== JSON.stringify(list)) {
          list = next;
          version++;
        }
        loaded = true;
      }
      return true;
    },
    disconnect: () => {
      key = null;
    },
    of: (kind) => list.find((each) => each.kind === kind),
    list: () => list,
    loaded: () => loaded,
    version: () => version,
  };
}

const choicesKey = (draft, field) =>
  [
    draft.stored.kind,
    field.name,
    field.name !== "repository" && (draft.edits.repository ?? draft.stored.repository),
  ].join("\0");

/**
 * Edits the triggers of one automation, whose id `automationId` returns once it is saved.
 * `prefix` starts every key, `name` names a field's value, `repositoryOn` is its project's
 * repository on a code host, `connect` opens the Settings page that connects a source, `changed`
 * runs after each edit and `hovered` after a submenu opens.
 */
function createTriggerEditor({
  prefix,
  invoke,
  kinds,
  name,
  automationId,
  repositoryOn = () => undefined,
  connect,
  changed = () => {},
  hovered = () => {},
}) {
  let drafts = [];
  let removed = false;
  let expanded = null;
  let adding = false;
  let source = null;
  let choosing = null;
  let options = new Map();
  let optionsKey = null;
  let version = 0;
  let endpoint = null;

  const descriptorOf = kinds.of;
  const inputs = (index, field) => prefix + "-field-" + index + "-" + field + "-" + version;

  function edit(draft, fields, redraw) {
    draft.edits = { ...draft.edits, ...fields };
    if (redraw) version++;
    changed();
  }

  function open(index) {
    expanded = index;
    adding = false;
    source = null;
    choosing = null;
    endpoint = null;
    version++;
    const id = automationId?.();
    const { stored } = drafts[index] ?? {};
    if (id && stored?.kind === "webhook" && stored.id) {
      endpoint = {
        revealed: false,
        key: invoke("automations.webhook", { automationId: id, triggerId: stored.id }),
      };
    }
  }

  function set(triggers, expand = null) {
    drafts = triggers.map((stored) => ({ stored, edits: {} }));
    removed = false;
    open(expand);
  }

  function withDefaults(trigger) {
    const defaults = {};
    for (const field of descriptorOf(trigger.kind)?.fields ?? []) {
      const value =
        field.defaultValue ??
        (field.projectRepositoryOn && repositoryOn(field.projectRepositoryOn));
      if (value) defaults[field.name] = value;
    }
    return { ...defaults, ...trigger };
  }

  const added = (kind) => ({
    stored: withDefaults(kind === "schedule" ? { kind, weekdays: WORKDAYS } : { kind }),
    edits: {},
    added: true,
  });

  /** Starts with a template's trigger, open when it still needs a choice. */
  function startFrom(trigger) {
    const stored = withDefaults(trigger);
    set([stored], built({ stored, edits: {} }, descriptorOf(stored.kind)).error ? 0 : null);
  }

  /** Follows a change of project: what named the last one's repository names the new one's. */
  function movedFrom(repositoryBefore) {
    for (const draft of drafts) {
      for (const field of descriptorOf(draft.stored.kind)?.fields ?? []) {
        const host = field.projectRepositoryOn;
        const value = draft.edits[field.name] ?? fieldText(draft.stored, field);
        if (host && value === (repositoryBefore(host) ?? "")) {
          edit(draft, { [field.name]: repositoryOn(host) ?? "" }, true);
        }
      }
    }
  }

  function add(kind) {
    drafts.push(added(kind));
    open(drafts.length - 1);
    changed();
  }

  function remove(index) {
    removed ||= !drafts[index].added;
    drafts.splice(index, 1);
    if (expanded === index) expanded = null;
    else if (expanded > index) expanded--;
    choosing = null;
    version++;
    changed();
  }

  const toggle = (index) => open(expanded === index ? null : index);

  function fetchOptions(kind, field, values, cache) {
    optionsKey = {
      id: invoke("automations.triggerOptions", {
        kind,
        field,
        ...(Object.keys(values).length ? { values } : {}),
      }),
      cache,
    };
  }

  function receive(frame) {
    if (optionsKey && frame.id === optionsKey.id) {
      options.set(
        optionsKey.cache,
        frame.error
          ? { options: [], note: rpc.reason(frame.error, "Couldn’t load the choices.") }
          : { options: frame.result?.options ?? [], note: frame.result?.note },
      );
      optionsKey = null;
      return true;
    }
    if (endpoint && frame.id === endpoint.key) {
      endpoint.key = null;
      if (frame.error) endpoint.error = rpc.reason(frame.error, "Couldn’t read the webhook.");
      else endpoint.info = frame.result;
      return true;
    }
    return false;
  }

  function result() {
    const triggers = [];
    for (const [index, draft] of drafts.entries()) {
      const { trigger, error } = built(draft, descriptorOf(draft.stored.kind));
      if (error) {
        if (expanded !== index) open(index);
        return { error };
      }
      triggers.push(trigger);
    }
    return triggers.length ? { triggers } : { error: "Add a trigger." };
  }

  const titleRow = (index, symbol, title, children, disabled) =>
    row({ w: "full", minH: 28, align: "center", gap: 8 }, [
      row(
        {
          key: prefix + "-trigger-collapse-" + index,
          role: "button",
          label: "Collapse " + title,
          focusable: true,
          onPress: () => toggle(index),
          grow: 1,
          minW: 0,
          h: 28,
          gap: 8,
          align: "center",
        },
        [
          icon(symbol, "icon-strong", 14),
          label(title, "control", {
            minW: 0,
            truncate: true,
            color: "text-strong",
            weight: 500,
          }),
        ],
      ),
      ...children,
      removeButton(index, disabled),
    ]);

  const removeButton = (index, disabled) =>
    iconButton({
      key: prefix + "-trigger-remove-" + index,
      title: "Remove trigger",
      symbol: "close",
      size: 22,
      color: disabled ? "icon-weaker" : "icon-weak",
      onPress: disabled ? undefined : () => remove(index),
    });

  const editorCard = (index, children) =>
    col(
      {
        key: prefix + "-trigger-editor-" + index,
        w: "full",
        px: 12,
        pt: 8,
        pb: 12,
        gap: 8,
        fill: "bg-base",
        shrink: false,
      },
      children,
    );

  function scheduleEditor(draft, index, disabled) {
    const schedule = scheduleOf(draft);
    const text = (field, title, placeholder, props) =>
      input({
        id: prefix + "-" + field + "-" + index + "-" + version,
        name: title,
        initial: schedule[field],
        transient: true,
        placeholder,
        compact: true,
        onChange: ({ text: value }) => edit(draft, { [field]: value }),
        ...props,
      });
    const zone = () => text("timezone", "Time zone", "This machine’s time zone", { w: 180 });
    const every = schedule.weekdays.length === 0;
    const day = (title, at) => {
      const on = every || schedule.weekdays.includes(at);
      return row(
        {
          key: prefix + "-day-" + index + "-" + at,
          role: "button",
          label: title,
          selected: on,
          ...(disabled
            ? { disabled: true }
            : {
                focusable: true,
                onPress: () => {
                  const days = every ? DAYS.map((_, each) => each) : schedule.weekdays;
                  const next = on ? days.filter((each) => each !== at) : [...days, at];
                  if (next.length) edit(draft, { weekdays: next.toSorted((a, b) => a - b) });
                },
              }),
          w: 32,
          h: 28,
          center: true,
          radius: radius.lg,
          fill: on ? "accent" : "surface-hover",
          hover: on || disabled ? undefined : "surface-press",
        },
        [
          label(title.slice(0, 3), "meta", {
            color: on ? "text-on-accent" : "text-weaker",
            weight: on ? 500 : 400,
          }),
        ],
      );
    };
    const fields = {
      fixed: () => [
        text("timeOfDay", "Time", "08:00", { w: 68, mono: true }),
        row({ gap: 4, shrink: false }, DAYS.map(day)),
        box({ grow: 1 }),
        zone(),
      ],
      interval: () => [
        label("Every", "meta", { color: "text-weak" }),
        text("everyMinutes", "Minutes", "60", { w: 76, mono: true }),
        label("minutes", "meta", { color: "text-weak" }),
      ],
      cron: () => [
        text("cron", "Cron expression", "0 9 * * 1-5", { w: 180, grow: 1, minW: 0, mono: true }),
        zone(),
      ],
      once: () => [text("once", "Date and time", "2027-01-15 09:00", { w: 180, mono: true })],
    }[schedule.mode]();
    const titles = descriptorOf("schedule")?.title ?? "Schedule";
    return editorCard(index, [
      titleRow(
        index,
        "clock",
        titles,
        [
          row(
            {
              role: "radiogroup",
              pad: 2,
              gap: 2,
              radius: radius.lg,
              fill: "bg-weak",
              shadow: "track",
              shrink: false,
            },
            MODES.map((mode) =>
              pill(
                prefix + "-sched-" + mode.key + "-" + index,
                mode.title,
                schedule.mode === mode.key,
                () => edit(draft, { mode: mode.key }, true),
                disabled,
              ),
            ),
          ),
        ],
        disabled,
      ),
      row({ w: "full", align: "center", gap: 8, wrap: true }, fields),
    ]);
  }

  function selectField(draft, index, field, value, disabled) {
    const anchor = prefix + "-field-select-" + index + "-" + field.name;
    const shownMenu = choosing?.index === index && choosing.field.name === field.name;
    const shown = value
      ? ((field.options ?? options.get(choicesKey(draft, field))?.options)?.find(
          (option) => option.value === value,
        )?.label ??
        name?.(field, value) ??
        value)
      : (field.emptyLabel ?? "Any");
    return row(
      {
        key: anchor,
        role: "button",
        label: field.label + ": " + shown,
        ...(disabled
          ? { disabled: true }
          : {
              focusable: true,
              onPress: () => {
                adding = false;
                choosing = shownMenu ? null : { index, field, anchor, query: "" };
                version++;
                if (!shownMenu && field.dynamicOptions) {
                  const optional = descriptorOf(draft.stored.kind).fields.map((each) => ({
                    ...each,
                    required: false,
                  }));
                  const {
                    id: _id,
                    kind,
                    ...values
                  } = built(draft, { fields: optional }).trigger ?? draft.stored;
                  fetchOptions(kind, field.name, values, choicesKey(draft, field));
                }
              },
            }),
        grow: 1,
        minW: 0,
        h: 28,
        px: 10,
        gap: 6,
        align: "center",
        radius: radius.lg,
        shadow: "button",
        fill: shownMenu ? "surface-press" : "surface-hover",
        hover: disabled ? undefined : "surface-2",
      },
      [
        label(shown, "control", {
          grow: 1,
          minW: 0,
          truncate: true,
          color: value ? "text-strong" : "text-weaker",
        }),
        icon("down", "icon-weak", 11),
      ],
    );
  }

  function fieldControl(draft, index, field, disabled) {
    const value = draft.edits[field.name] ?? fieldText(draft.stored, field);
    if (field.kind !== "select") {
      return input({
        id: inputs(index, field.name),
        name: field.label,
        initial: value,
        transient: true,
        placeholder: field.placeholder ?? "",
        mono: true,
        compact: true,
        w: undefined,
        grow: 1,
        minW: 0,
        onChange: ({ text }) => edit(draft, { [field.name]: text }),
      });
    }
    const given = (field.options ?? []).filter(
      (option) => option.value === value || !descriptorOf(option.replacedBy),
    );
    const choices = field.required
      ? given
      : [{ value: "", label: field.emptyLabel ?? "Any" }, ...given];
    if (field.dynamicOptions || choices.length > 5) {
      return selectField(draft, index, field, value, disabled);
    }
    return row(
      { role: "radiogroup", label: field.label, gap: 4, wrap: true, grow: 1, minW: 0 },
      choices.map((option) =>
        pill(
          prefix + "-field-" + index + "-" + field.name + "-" + (option.value || "any"),
          option.label,
          value === option.value,
          () => edit(draft, { [field.name]: option.value }),
          disabled,
        ),
      ),
    );
  }

  function webhookRows(labelWidth) {
    if (!endpoint) {
      return [label("Save to get its address and token.", "meta", { color: "text-weak" })];
    }
    const problem = endpoint.error ?? endpoint.info?.error;
    if (problem) {
      return [label(problem, "meta", { color: "status-danger", wrap: true })];
    }
    const { info } = endpoint;
    if (!info) return [];
    const line = (title, shown, text) =>
      row({ w: "full", align: "center", gap: 8 }, [
        label(title, "meta", { w: labelWidth, color: "text-weak", shrink: false }),
        shown,
        copyText({ text }, [
          button({
            key: prefix + "-webhook-copy-" + title.toLowerCase(),
            title: "Copy " + title.toLowerCase(),
            compact: true,
          }),
        ]),
      ]);
    return [
      line(
        "Address",
        label(info.url ?? info.path, "reference", {
          grow: 1,
          minW: 0,
          truncate: true,
          color: "text-strong",
        }),
        info.url ?? info.path,
      ),
      line(
        "Token",
        row({ grow: 1, minW: 0 }, [
          privateText({
            key: prefix + "-webhook-token",
            title: "webhook token",
            text: info.token,
            revealed: endpoint.revealed,
            style: "reference",
            onPress: () => {
              endpoint.revealed = !endpoint.revealed;
            },
          }),
        ]),
        info.token,
      ),
      info.listening
        ? null
        : label("It isn’t listening while the automation is off.", "meta", {
            color: "text-weak",
            wrap: true,
          }),
    ];
  }

  function editor(draft, index, { disabled }) {
    const { stored } = draft;
    if (stored.kind === "schedule") return scheduleEditor(draft, index, disabled);
    const descriptor = descriptorOf(stored.kind);
    const fields = descriptor?.fields ?? [];
    const labelWidth = fields.some((field) => field.label.length > 12) ? 116 : 88;
    const named = (field, grow) =>
      row({ ...(grow ? { grow: 1, minW: 0 } : { w: "full" }), align: "center", gap: 8 }, [
        label(field.label, "meta", {
          ...(grow ? {} : { w: labelWidth }),
          color: "text-weak",
          shrink: false,
        }),
        fieldControl(draft, index, field, disabled),
      ]);
    const oneLine = fields.length === 2 && fields.every((field) => field.kind !== "select");
    return editorCard(index, [
      titleRow(
        index,
        sourceSymbol(stored, descriptor),
        [descriptor?.title ?? stored.kind, descriptor?.typed].filter(Boolean).join(" "),
        [],
        disabled,
      ),
      fields.length || !descriptor?.description
        ? null
        : label(descriptor.description, "meta", { color: "text-weak", wrap: true }),
      ...(oneLine
        ? [
            row(
              { w: "full", gap: 12 },
              fields.map((field) => named(field, true)),
            ),
          ]
        : fields.map((field) => named(field))),
      ...(stored.kind === "webhook" ? webhookRows(labelWidth) : []),
    ]);
  }

  function summary(draft, index, { disabled, nextRuns, now }) {
    const { stored } = draft;
    const descriptor = descriptorOf(stored.kind);
    const gone = kinds.loaded() && !descriptor;
    const { title, subject, detail } = describe(
      built(draft, descriptor).trigger ?? stored,
      descriptor,
      { now, name },
    );
    const next = Object.keys(draft.edits).length ? undefined : nextRuns?.[stored.id];
    const second = gone
      ? "The extension that adds this trigger is off or was removed."
      : [detail, next && "next " + until(next, now)].filter(Boolean).join(" · ");
    return row(
      {
        key: prefix + "-trigger-row-" + index,
        role: "button",
        label: [title, subject].filter(Boolean).join(" "),
        ...(gone ? {} : { focusable: true, onPress: () => toggle(index), hover: "surface-hover" }),
        w: "full",
        minH: 44,
        px: 12,
        py: 6,
        gap: 10,
        align: "center",
        shrink: false,
      },
      [
        icon(
          sourceSymbol(stored, descriptor),
          descriptor?.source ? "icon-strong" : "icon-base",
          14,
        ),
        col({ grow: 1, minW: 0 }, [
          row({ w: "full", gap: 8, align: "center" }, [
            label(title, "control", {
              color: "text-strong",
              truncate: true,
              ...(subject ? { shrink: false } : { minW: 0 }),
            }),
            subject
              ? label(subject, descriptor?.typed ? "reference" : "control", {
                  minW: 0,
                  truncate: true,
                })
              : null,
          ]),
          second
            ? label(second, "count", {
                color: gone ? "status-warning" : "text-weaker",
                truncate: true,
              })
            : null,
        ]),
        removeButton(index, disabled),
      ],
    );
  }

  /** The rows of the When card. `kindsShown` lists the kinds beside Add trigger. */
  function rows(state) {
    const { schedule, sources, rest } = offered(kinds.list());
    return [
      ...drafts.map((draft, index) =>
        index === expanded ? editor(draft, index, state) : summary(draft, index, state),
      ),
      row(
        {
          key: prefix + "-add-trigger",
          role: "button",
          label: "Add trigger",
          ...(state.disabled || !kinds.list().length
            ? { disabled: true }
            : {
                focusable: true,
                hover: "surface-hover",
                onPress: () => {
                  adding = !adding;
                  source = null;
                  choosing = null;
                  if (adding) kinds.recheck();
                },
              }),
          w: "full",
          h: 36,
          px: 12,
          gap: 10,
          align: "center",
          shrink: false,
        },
        [
          icon("plus", "icon-weak", 14),
          label("Add trigger", "control", { grow: 1, shrink: false }),
          state.kindsShown
            ? label(
                [...schedule, ...sources, ...rest]
                  .map((each) => [each.title, each.typed].filter(Boolean).join(" "))
                  .join(" · "),
                "meta",
                {
                  minW: 0,
                  truncate: true,
                },
              )
            : null,
        ],
      ),
    ];
  }

  function fieldMenu() {
    const { index, field, anchor, query } = choosing;
    const draft = drafts[index];
    const value = draft.edits[field.name] ?? fieldText(draft.stored, field);
    const cached = field.dynamicOptions
      ? options.get(choicesKey(draft, field))
      : { options: field.options ?? [] };
    const needle = query.trim().toLowerCase();
    const has = (text) => text?.toLowerCase().includes(needle);
    const found = (cached?.options ?? []).filter(
      (option) => has(option.label) || has(option.value) || has(option.description),
    );
    const choose = (next) => {
      edit(draft, { [field.name]: next }, true);
      choosing = null;
    };
    const items = [
      field.required || needle
        ? null
        : menuItem({
            key: prefix + "-field-opt-any",
            title: field.emptyLabel ?? "Any",
            marked: !value,
            onPress: () => choose(""),
          }),
      ...found.map((option, at) =>
        menuItem({
          key: prefix + "-field-opt-" + at,
          title: option.label,
          detail: option.description,
          marked: value === option.value,
          onPress: () => choose(option.value),
        }),
      ),
      field.allowCustom &&
      needle &&
      !PROJECT_FIELDS.has(field.name) &&
      !found.some((option) => option.value.toLowerCase() === needle)
        ? menuItem({
            key: prefix + "-field-opt-custom",
            symbol: "plus",
            title: "Use “" + query.trim() + "”",
            onPress: () => choose(query.trim()),
          })
        : null,
    ].filter(Boolean);
    const note =
      cached?.note ?? (cached && !items.length ? (needle ? "No matches" : "No choices") : null);
    return popover(
      {
        key: prefix + "-field-menu",
        anchor,
        focusReturn: anchor,
        side: "bottom",
        align: "start",
        width: 320,
        flush: true,
        role: "menu",
        label: field.label,
        onDismiss: () => {
          choosing = null;
        },
      },
      [
        box({ w: "full", pad: menuLayout.pad, shrink: false }, [
          input({
            id: prefix + "-field-search-" + version,
            name: "Search " + field.label.toLowerCase(),
            symbol: "search",
            compact: true,
            transient: true,
            autoFocus: true,
            placeholder: field.placeholder ?? "Search " + field.label.toLowerCase(),
            onChange: ({ text }) => {
              if (choosing) choosing.query = text;
            },
            onEscape: () => {
              choosing = null;
            },
          }),
        ]),
        col(
          { w: "full", maxH: 232, scrollY: true, px: menuLayout.pad, pb: menuLayout.pad },
          items.concat(
            note
              ? row({ px: menuLayout.rowPad, py: 6 }, [label(note, "meta", { wrap: true })])
              : [],
          ),
        ),
      ],
    );
  }

  function addMenu() {
    const { schedule, sources, rest } = offered(kinds.list());
    const item = menuItems(source, (next) => {
      source = next;
      hovered();
    });
    const plain = (kind) =>
      item({
        key: prefix + "-add-" + kind.kind,
        symbol: kind.icon ?? "automations",
        title: kind.title,
        trailing: kind.typed ? [label(kind.typed, "reference", { shrink: false })] : undefined,
        onPress: () => add(kind.kind),
      });
    const dismiss = () => {
      adding = false;
      source = null;
    };
    const ofSource = ({ id, title, icon: symbol, settingsPage, kinds: [first] }) => {
      const key = prefix + "-add-from-" + id;
      if (first.connected !== false) return item({ key, symbol, title, submenu: id });
      const connects = connect && settingsPage;
      return item({
        key,
        symbol,
        title: connects ? "Connect " + title : title,
        titleNode: label(title, "control", { color: "text-weaker" }),
        disabled: !connects,
        trailing: connects
          ? [label("Connect", "control", { color: "text-interactive", shrink: false })]
          : undefined,
        onPress: () => {
          dismiss();
          connect(settingsPage);
        },
      });
    };
    const opened = sources.find((each) => each.id === source);
    return [
      anchored(
        {
          anchor: prefix + "-add-trigger",
          focusReturn: prefix + "-add-trigger",
          side: "bottom",
          align: "start",
          gap: 4,
          onDismiss: dismiss,
        },
        [
          menu({ key: prefix + "-add-trigger-menu", width: 200, label: "Add trigger" }, [
            ...schedule.map(plain),
            ...sources.map(ofSource),
            rest.length && (schedule.length || sources.length) ? menuDivider() : null,
            ...rest.map(plain),
          ]),
        ],
      ),
      opened
        ? anchored(
            {
              anchor: prefix + "-add-from-" + opened.id,
              side: "right",
              align: "start",
              gap: 4,
              onClose: () => {
                source = null;
              },
            },
            [
              menu(
                {
                  key: prefix + "-add-from-" + opened.id + "-menu",
                  width: 190,
                  label: opened.title,
                },
                opened.kinds.map((kind, index) =>
                  menuItem({
                    key: prefix + "-add-" + kind.kind,
                    title: kind.title,
                    autoFocus: index === 0,
                    onPress: () => add(kind.kind),
                  }),
                ),
              ),
            ],
          )
        : null,
    ];
  }

  /** The open menu and its submenu, null while closed. */
  function overlay() {
    if (choosing && drafts[choosing.index]) return [fieldMenu(), null];
    return adding ? addMenu() : [null, null];
  }

  return {
    set,
    startFrom,
    movedFrom,
    startWith: (kind) => {
      drafts = [added(kind)];
      removed = false;
      open(0);
    },
    receive,
    rows,
    overlay,
    result,
    changed: () =>
      removed || drafts.some((draft) => draft.added || Object.keys(draft.edits).length > 0),
    count: () => drafts.length,
    /** Whether events fire any of them, so the hourly limit applies. */
    followEvents: () => drafts.some(({ stored }) => descriptorOf(stored.kind)?.events),
    closeMenus: () => {
      adding = false;
      source = null;
      choosing = null;
    },
    disconnect: () => {
      optionsKey = null;
      adding = false;
      source = null;
      choosing = null;
      if (endpoint?.key)
        endpoint = { error: "Connection lost. Close this trigger and open it again." };
    },
  };
}

module.exports = {
  choiceMenu,
  choiceRow,
  createTriggerEditor,
  createTriggerKinds,
  dayAndTime,
  describe,
  graceMenu,
  graceTitle,
  group,
  limitMenu,
  limitTitle,
  projectNames,
  sourceSymbol,
  startsWhen,
  triggerSymbol,
  until,
  waitingTitle,
};
