const { box, button, col, icon, label, radius, rich, row, submitField } = require("./view");

function prose(content, props = {}) {
  const parts = content.split("`");
  const style = { size: 14, lineHeight: 22, color: "text-strong", wrap: true, ...props };
  if (parts.length < 3) return label(content, "body", style);
  return rich(
    parts.map((part, i) => (i % 2 ? { text: part, mono: true, size: 13 } : part)),
    style,
  );
}

function pending(items, answers, runtimeRequests) {
  return items.findLast((item) => {
    if (item.status !== "waiting") return false;
    if (item.type !== "approval_request" && item.type !== "user_input_request") return false;
    if (answers.has(item.requestId)) return false;
    const runtime = runtimeRequests?.get(item.requestId);
    if (runtime?.status && runtime.status !== "pending") return false;
    return true;
  });
}

function heading(content, badgeText = null) {
  return row({ w: "full", gap: 10, align: "center" }, [
    prose(content, { weight: 500, grow: 1 }),
    badgeText ? label(badgeText, "meta", { color: "text-weaker", shrink: false }) : null,
  ]);
}

function optionValue(option) {
  return option.value !== undefined ? option.value : option.label;
}

function resolveAnswer(asked, draft) {
  const selectionsRequired =
    asked.multiSelect === true && asked.required === true && asked.minSelections !== undefined;
  const custom = asked.allowCustomAnswer === false ? "" : (draft?.custom ?? "").trim();
  const offered = new Set(asked.options.map(optionValue));
  const selected = (draft?.selected ?? []).filter((value) => offered.has(value));
  if (asked.multiSelect === true) {
    if (selected.length === 0) {
      if (selectionsRequired) return null;
      if (custom.length > 0) return custom;
      if (asked.required === true) return null;
      return [];
    }
    if (selected.length < (asked.minSelections ?? 1)) return null;
    return custom.length > 0 && asked.allowCustomAnswer !== false
      ? [...selected, custom]
      : selected;
  }
  if (custom.length > 0 && asked.allowCustomAnswer !== false) return custom;
  if (selected.length > 0) return selected[0];
  return null;
}

function buildAnswers(questions, drafts, messageMode) {
  const out = {};
  let count = 0;
  for (const asked of questions) {
    const value = resolveAnswer(asked, drafts[asked.id]);
    if (value === null) {
      if (asked.required === false) continue;
      return null;
    }
    out[asked.id] = value;
    count++;
  }
  if (messageMode && count === 0) return null;
  return out;
}

function ensureDraft(store, item) {
  const signature = item.questions
    .map(
      (q) =>
        `${q.id}:${q.options.length}:${q.multiSelect ? 1 : 0}:${q.required === false ? 0 : 1}:${q.initialAnswer ?? ""}`,
    )
    .join("|");
  let state = store.get(item.requestId);
  if (!state || state.signature !== signature) {
    const drafts = {};
    const single = item.questions.length === 1;
    for (const q of item.questions) {
      const defaultSelected =
        single &&
        !q.multiSelect &&
        q.options.length > 0 &&
        q.initialAnswer === undefined &&
        q.required !== false
          ? [optionValue(q.options[0])]
          : [];
      drafts[q.id] = { selected: defaultSelected, custom: q.initialAnswer ?? "" };
    }
    state = { signature, index: 0, drafts };
    store.set(item.requestId, state);
  }
  if (state.index >= item.questions.length) state.index = Math.max(0, item.questions.length - 1);
  return state;
}

const order = { decline: 0, cancel: 0, acceptForSession: 1, acceptAlways: 2, accept: 3 };

function pushHooksBox(hooks) {
  const rows = [];
  if (hooks.branch)
    rows.push(label("Branch: " + hooks.branch, "reference", { color: "text-weak", wrap: true }));
  for (const file of hooks.files ?? [])
    rows.push(label(file, "reference", { color: "text-weak", wrap: true }));
  for (const cmd of hooks.commands ?? [])
    rows.push(
      row({ w: "full", gap: 6, align: "center" }, [
        label(cmd.name, "meta", { color: "text-weaker", shrink: false }),
        label(cmd.command, "reference", { color: "text-weak", wrap: true, grow: 1, minW: 0 }),
      ]),
    );
  if (!rows.length) return null;
  return col({ w: "full", fill: "bg-weak", radius: radius.lg, py: 10, px: 12, gap: 4 }, rows);
}

function approval(item, respond, runtime) {
  const notResumable = runtime?.responseCapability?.type === "not_resumable";
  const supportsFeedback =
    !notResumable &&
    (runtime?.responseCapability?.type !== "live" ||
      runtime.responseCapability.supportsFeedback !== false);
  const command = item.requestKind === "command" && item.prompt?.match(/`([^`]+)`/)?.[1];
  const offered = item.options ?? [
    { decision: "decline", label: "Decline" },
    { decision: "acceptForSession", label: "Always allow this session" },
    { decision: "accept", label: "Approve" },
  ];
  const decline = offered.find((o) => o.decision === "decline");
  const options = offered
    .filter((o) => !(decline && o.decision === "cancel"))
    .toSorted((a, b) => (order[a.decision] ?? 1) - (order[b.decision] ?? 1));
  const refusal = decline ?? options.find((o) => o.decision === "cancel");
  const canAnswer = !!respond && !notResumable;
  const warnings = options.map((o) => o.warning).filter(Boolean);
  const overrideNote =
    item.fullAccessOverride === "ask_rule"
      ? "Required by your ask rule."
      : item.fullAccessOverride === "provider_check"
        ? "Required by the provider even with full access."
        : null;
  return {
    symbol: "access",
    title: command ? "Run this command?" : "Waiting for your approval",
    unanswerable: "Choose above to continue",
    fieldId: "request-" + item.requestId,
    showField: supportsFeedback && !!decline,
    transientField: false,
    body: [
      command ? null : heading(item.prompt ?? "Allow this?"),
      item.appName ? label(item.appName, "meta", { color: "text-weak" }) : null,
      command
        ? col({ w: "full", fill: "bg-weak", radius: radius.lg, py: 10, px: 12 }, [
            label(command, "reference", { color: "text-weak", wrap: true }),
          ])
        : null,
      item.pushHooks ? pushHooksBox(item.pushHooks) : null,
      item.reason ? label(item.reason, "control", { color: "text-weaker", wrap: true }) : null,
      overrideNote ? label(overrideNote, "meta", { color: "text-weak", wrap: true }) : null,
      ...warnings.map((warning) => label(warning, "meta", { color: "status-warning", wrap: true })),
      notResumable
        ? row({ key: "request-not-resumable", w: "full" }, [
            label(runtime.responseCapability.reason, "meta", {
              color: "status-warning",
              wrap: true,
            }),
          ])
        : null,
    ],
    placeholder: "Or tell the agent what to do instead",
    primary:
      canAnswer && options.some((o) => o.decision === "accept")
        ? () => respond({ kind: "approval", decision: "accept" })
        : undefined,
    dismiss:
      canAnswer && refusal
        ? () => respond({ kind: "approval", decision: refusal.decision })
        : undefined,
    reply:
      canAnswer && supportsFeedback && decline
        ? (note) => respond({ kind: "approval", decision: "decline", feedback: note })
        : undefined,
    actions: options.map((option) =>
      button({
        compact: true,
        key: "decide-" + option.decision,
        title: option.label,
        primary: option.decision === "accept",
        quiet: option.decision === "decline" || option.decision === "cancel",
        disabled: !canAnswer,
        onPress: canAnswer
          ? () => respond({ kind: "approval", decision: option.decision })
          : undefined,
      }),
    ),
  };
}

function optionIndicator(multi, selected) {
  if (multi) {
    return row({ w: 14, h: 22, align: "center", shrink: false }, [
      row(
        {
          w: 14,
          h: 14,
          radius: radius.sm,
          center: true,
          fill: selected ? "accent" : undefined,
          border: selected ? "accent" : "icon-weak",
          borderWidth: 1.3,
        },
        [selected ? icon("check", "text-on-accent", 10) : null],
      ),
    ]);
  }
  return row({ w: 14, h: 22, align: "center", shrink: false }, [
    row({
      w: 14,
      h: 14,
      radius: 7,
      border: selected ? "text-interactive" : "icon-weak",
      borderWidth: selected ? 4 : 1.3,
    }),
  ]);
}

function stepBar(questions, state) {
  if (questions.length <= 1) return null;
  return row({ key: "request-steps", w: "full", gap: 4, align: "center" }, [
    ...questions.map((q, i) => {
      const current = i === state.index;
      const done = resolveAnswer(q, state.drafts[q.id]) !== null;
      return row(
        {
          key: "request-step-" + i,
          role: "button",
          label: q.header || "Question " + (i + 1),
          selected: current,
          focusable: true,
          onPress: () => {
            state.index = i;
          },
          h: 24,
          px: 8,
          gap: 4,
          align: "center",
          radius: radius.lg,
          fill: current ? "surface-2" : undefined,
          hover: "surface-hover",
        },
        [
          done ? icon("check", "text-interactive", 11) : null,
          label(q.header || "Question " + (i + 1), "meta", {
            color: current ? "text-strong" : "text-weak",
            weight: 500,
          }),
        ],
      );
    }),
    box({ grow: 1 }),
    label(state.index + 1 + " / " + questions.length, "meta", {
      color: "text-weaker",
      tabular: true,
    }),
  ]);
}

function question(item, respond, store, runtime) {
  const state = ensureDraft(store, item);
  const questions = item.questions;
  const asked = questions[state.index];
  const draft = state.drafts[asked.id];
  const multi = asked.multiSelect === true;
  const messageMode =
    item.responseMode === "message" || runtime?.responseCapability?.type === "message";
  const notResumable = runtime?.responseCapability?.type === "not_resumable";
  const canAnswer = !!respond && !notResumable;
  const multiStep = questions.length > 1;
  const isLast = state.index >= questions.length - 1;
  const fieldId = multiStep
    ? "request-" + item.requestId + "-" + state.index
    : "request-" + item.requestId;
  const showField = !notResumable && asked.allowCustomAnswer !== false;
  const transientField = multiStep || asked.initialAnswer !== undefined;
  const canAdvance = resolveAnswer(asked, draft) !== null || asked.required === false;
  const resolvedAll = buildAnswers(questions, state.drafts, messageMode);
  const canSubmit = canAnswer && resolvedAll !== null;
  const toggleOption = (option) => {
    const value = optionValue(option);
    if (multi) {
      draft.selected = draft.selected.includes(value)
        ? draft.selected.filter((entry) => entry !== value)
        : [...draft.selected, value];
    } else if (asked.required === false && draft.selected[0] === value) {
      draft.selected = [];
    } else {
      draft.selected = [value];
    }
  };
  const submitAll = (note) => {
    if (note !== undefined) draft.custom = note;
    const answers = buildAnswers(questions, state.drafts, messageMode);
    if (!answers || !canAnswer) return;
    const customNotes = questions
      .map((q) => (state.drafts[q.id]?.custom ?? "").trim())
      .filter(Boolean);
    const trimmed = note?.trim() || customNotes.join("\n\n") || undefined;
    const single = !multiStep ? answers[asked.id] : undefined;
    const chosenLabel =
      typeof single === "string"
        ? (asked.options.find((o) => optionValue(o) === single)?.label ?? single)
        : undefined;
    respond({
      kind: "user_input",
      answers,
      note: trimmed,
      label: chosenLabel,
    });
  };
  const skip = canAnswer
    ? () => respond({ kind: "user_input", skip: !messageMode, cancel: messageMode })
    : undefined;
  const advance = (note) => {
    if (note !== undefined) draft.custom = note;
    if (resolveAnswer(asked, draft) !== null || asked.required === false) {
      state.index = Math.min(questions.length - 1, state.index + 1);
    }
  };
  const answerButton = button({
    compact: true,
    key: "answer",
    title: "Answer",
    primary: true,
    disabled: !canSubmit,
    onPress: canSubmit ? () => submitAll() : undefined,
  });
  const nextButton = button({
    compact: true,
    key: "request-next",
    title: "Next",
    primary: true,
    disabled: !canAdvance || notResumable,
    onPress: canAdvance && !notResumable ? () => advance() : undefined,
  });
  const requirementNote =
    multi && asked.minSelections > 1 ? "Select at least " + asked.minSelections + "." : null;
  const actions = [
    button({
      compact: true,
      key: "skip",
      title: messageMode ? "Dismiss" : "Skip",
      quiet: true,
      disabled: !canAnswer,
      onPress: skip,
    }),
    multiStep && state.index > 0
      ? button({
          compact: true,
          key: "request-back",
          title: "Back",
          quiet: true,
          disabled: notResumable,
          onPress: notResumable
            ? undefined
            : () => {
                state.index = Math.max(0, state.index - 1);
              },
        })
      : null,
    isLast
      ? showField && canSubmit
        ? submitField({ field: fieldId }, [answerButton])
        : answerButton
      : nextButton,
  ].filter(Boolean);
  return {
    symbol: "chat",
    title: "Waiting for your answer",
    unanswerable: "Choose an answer above",
    step: String(state.index),
    fieldId,
    size: asked.options.some((option) => option.preview) ? draft.selected.join() : "",
    showField,
    transientField,
    initialField: transientField ? draft.custom : undefined,
    onChange: ({ text }) => {
      draft.custom = text;
    },
    body: [
      stepBar(questions, state),
      heading(asked.question, asked.required === false ? "Optional" : null),
      requirementNote ? label(requirementNote, "meta", { color: "text-weaker" }) : null,
      asked.options.length
        ? col(
            {
              key: "choices",
              role: multi ? "group" : "radiogroup",
              label: asked.header,
              ml: -8,
              mr: -8,
            },
            asked.options.map((option, i) => {
              const value = optionValue(option);
              const selected = draft.selected.includes(value);
              return row(
                {
                  key: "choice-" + i,
                  role: multi ? "checkbox" : "radio",
                  selected,
                  label: option.label,
                  focusable: !notResumable,
                  onPress: notResumable ? undefined : () => toggleOption(option),
                  w: "full",
                  py: 8,
                  px: 10,
                  gap: 10,
                  radius: radius.lg,
                  fill: selected ? "surface-press" : undefined,
                  hover: notResumable ? undefined : "surface-hover",
                },
                [
                  optionIndicator(multi, selected),
                  col({ grow: 1, minW: 0, gap: 2 }, [
                    prose(option.label),
                    option.description
                      ? label(option.description, "control", { color: "text-weaker", wrap: true })
                      : null,
                    selected && option.preview
                      ? col(
                          { w: "full", fill: "bg-weak", radius: radius.lg, py: 6, px: 8, mt: 4 },
                          [label(option.preview, "reference", { color: "text-weak", wrap: true })],
                        )
                      : null,
                  ]),
                ],
              );
            }),
          )
        : null,
      notResumable
        ? row({ key: "request-not-resumable", w: "full" }, [
            label(runtime.responseCapability.reason, "meta", {
              color: "status-warning",
              wrap: true,
            }),
          ])
        : null,
    ],
    placeholder: asked.options.length ? "Or write your own answer" : "Write your answer",
    primary: isLast
      ? canSubmit
        ? () => submitAll()
        : undefined
      : canAdvance && !notResumable
        ? () => advance()
        : undefined,
    dismiss: skip,
    reply: isLast
      ? canSubmit
        ? (note) => submitAll(note)
        : undefined
      : canAdvance && !notResumable
        ? (note) => advance(note)
        : undefined,
    actions,
  };
}

module.exports = { pending, approval, question, prose, optionValue, resolveAnswer, buildAnswers };
