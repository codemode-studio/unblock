const { button, dialogActions, iconButton, input, label, openUrl, row } = require("./view");
const dock = require("./dock");

const PREFIX = "un-secret://v1/";
const link = /\[([A-Za-z_]\w*)\]\((un-secret:\/\/v1\/[^\s)]+)\)/g;

/** What a pasted secret is in a message: its name, and the file the agent finds it in. */
const format = (name, file) =>
  "[" +
  name +
  "](" +
  PREFIX +
  encodeURIComponent(file).replace(
    /[!'()*]/g,
    (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase(),
  ) +
  ")";
const holds = (text) => text.search(link) >= 0;
const plain = (text) => text.replace(link, "$1");

/** What a person has typed for each request, until it is answered. */
const typed = new Map();

/** The request for a secret that the run `running` waits on. */
function pending(items, running) {
  return items.findLast(
    (item) =>
      item.type === "secret_request" &&
      item.secretStatus === "pending" &&
      item.status === "waiting" &&
      item.runId === running?.id,
  );
}

const place = (url) => url.replace(/^https?:\/\//, "").replace(/\/$/, "");

/** The island's card for `item`. `answer` takes the secret, or nothing to decline. */
function card(item, answer) {
  const { id, reason, url } = item;
  const draft = typed.get(id) ?? { value: "", shown: false };
  typed.set(id, draft);
  const value = draft.value.trim();
  const settle = (given) => () => {
    typed.delete(id);
    answer(given);
  };
  const save = answer && value ? settle(value) : undefined;
  return {
    key: "secret-request-" + id,
    tone: "warning",
    symbol: "key",
    message: item.label,
    children: [
      row({ w: "full", gap: 6, wrap: true, align: "center" }, [
        label(reason, "control", { color: "text-weak", wrap: true }),
        url
          ? openUrl({ key: "secret-page", url }, [
              row({ role: "link", label: "Open " + place(url), focusable: true }, [
                label(place(url), "control", { color: "text-interactive" }),
              ]),
            ])
          : null,
      ]),
      input({
        key: "secret-field",
        id: "secret-" + id + (draft.shown ? "-shown" : ""),
        name: item.label,
        placeholder: "Paste it here",
        mono: true,
        secure: !draft.shown,
        transient: true,
        initial: draft.value,
        onChange: ({ text }) => {
          draft.value = text;
        },
        onSubmit: () => save?.(),
        keepText: true,
        trailing: iconButton({
          key: "secret-show",
          title: draft.shown ? "Hide" : "Show",
          symbol: draft.shown ? "eye-off" : "eye",
          size: 24,
          onPress() {
            draft.shown = !draft.shown;
          },
        }),
      }),
    ],
    footer: dialogActions([
      button({
        key: "secret-decline",
        title: "Decline",
        compact: true,
        quiet: true,
        onPress: answer ? settle(undefined) : undefined,
      }),
      button({
        key: "secret-save",
        title: "Save",
        compact: true,
        primary: true,
        disabled: !save,
        onPress: save,
      }),
    ]),
  };
}

/** Says that a pasted key is not in the message, and lets it back in. */
function kept({ asText, dismiss }) {
  return {
    key: "kept-secret",
    symbol: "key",
    message: "Key kept out of the message",
    actions: [dock.action({ key: "secret-as-text", title: "Paste as text", onPress: asText })],
    dismiss,
  };
}

const OUTCOMES = { saved: "Got", declined: "Declined", cancelled: "Asked for" };
const outcome = ({ secretStatus }) => OUTCOMES[secretStatus] ?? OUTCOMES.cancelled;

module.exports = { card, format, holds, kept, link, outcome, pending, plain };
