const { button, col, icon, label, radius, rich, row, submitField } = require("./view");

function prose(content, props = {}) {
  const parts = content.split("`");
  const style = { size: 14, lineHeight: 22, color: "text-strong", wrap: true, ...props };
  if (parts.length < 3) return label(content, "body", style);
  return rich(
    parts.map((part, i) => (i % 2 ? { text: part, mono: true, size: 13 } : part)),
    style,
  );
}

function pending(items, answers) {
  return items.findLast(
    (item) =>
      item.status === "waiting" &&
      !answers.has(item.requestId) &&
      (item.type === "approval_request" || item.type === "user_input_request"),
  );
}

function heading(content) {
  return row({ w: "full", gap: 10, align: "center" }, [
    icon("attention", "status-warning", 14),
    prose(content, { weight: 500, grow: 1 }),
  ]);
}

const order = { decline: 0, cancel: 0, acceptForSession: 1, accept: 2 };

function approval(item, answer) {
  const command = item.requestKind === "command" && item.prompt?.match(/`([^`]+)`/)?.[1];
  const options = (
    item.options ?? [
      { decision: "cancel", label: "Cancel" },
      { decision: "decline", label: "Decline" },
      { decision: "acceptForSession", label: "Always allow this session" },
      { decision: "accept", label: "Approve" },
    ]
  ).toSorted((a, b) => (order[a.decision] ?? 1) - (order[b.decision] ?? 1));
  const refusal =
    options.find((o) => o.decision === "decline") ?? options.find((o) => o.decision === "cancel");
  return {
    body: [
      heading(command ? "Run this command?" : (item.prompt ?? "Allow this?")),
      command
        ? col({ w: "full", fill: "bg-weak", radius: radius.lg, py: 10, px: 12 }, [
            label(command, "reference", { color: "text-weak", wrap: true }),
          ])
        : null,
      item.reason ? label(item.reason, "control", { color: "text-weaker", wrap: true }) : null,
    ],
    placeholder: "Or tell the agent what to do instead",
    primary: options.some((o) => o.decision === "accept") ? () => answer("accept") : undefined,
    dismiss: refusal ? () => answer(refusal.decision) : undefined,
    reply: refusal ? (note) => answer(refusal.decision, note) : undefined,
    actions: options.map((option) =>
      button({
        key: "decide-" + option.decision,
        title: option.label,
        compact: true,
        primary: option.decision === "accept",
        quiet: option.decision === "decline" || option.decision === "cancel",
        onPress: () => answer(option.decision),
      }),
    ),
  };
}

function question(item, answer, choice, choose, field) {
  const asked = item.questions[0];
  return {
    body: [
      heading(asked.question),
      col(
        { key: "choices", w: "full", role: "radiogroup", label: asked.header, ml: -10 },
        asked.options.map((option, i) =>
          row(
            {
              key: "choice-" + i,
              role: "radio",
              selected: choice === i,
              label: option.label,
              focusable: true,
              onPress: () => choose(i),
              w: "full",
              py: 8,
              px: 10,
              gap: 10,
              radius: radius.lg,
              fill: choice === i ? "surface-press" : undefined,
              hover: "surface-hover",
            },
            [
              row({ w: 14, h: 22, align: "center", shrink: false }, [
                row({
                  w: 14,
                  h: 14,
                  radius: 7,
                  border: choice === i ? "text-interactive" : "icon-weak",
                  borderWidth: choice === i ? 4 : 1.3,
                }),
              ]),
              col({ grow: 1, minW: 0 }, [
                prose(option.label),
                label(option.description, "control", { color: "text-weaker", wrap: true }),
              ]),
            ],
          ),
        ),
      ),
    ],
    placeholder: "Or write your own answer",
    primary: () => answer(asked.options[choice]?.label ?? "skip"),
    dismiss: () => answer("skip"),
    reply: (note) => answer("answer", note),
    actions: [
      button({
        key: "skip",
        title: "Skip",
        quiet: true,
        compact: true,
        onPress: () => answer("skip"),
      }),
      submitField({ field }, [
        button({
          key: "answer",
          title: "Answer",
          primary: true,
          compact: true,
          onPress: () => answer(asked.options[choice]?.label ?? "skip"),
        }),
      ]),
    ],
  };
}

module.exports = { pending, approval, question, prose };
