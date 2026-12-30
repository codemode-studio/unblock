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
const PENDING = PREFIX + "pending:";
const pendingLink = /\[[A-Za-z_]\w*\]\(un-secret:\/\/v1\/pending:([^\s)]+)\)( ?)/g;

/** `text` with the `keys` that are still being put in a file named where the caret is, at `at`. */
function withPending(text, at, keys) {
  if (!keys.length) return text;
  const names = keys.map(({ id, name }) => "[" + name + "](" + PENDING + id + ")").join(" ");
  const before = text.slice(0, at);
  const after = text.slice(at);
  return (
    (/\S$/.test(before) ? before + " " : before) + names + (/^\s/.test(after) ? "" : " ") + after
  );
}
/** `text` with each key named by its link in `links`, and without the keys that have none. */
const settled = (text, links) =>
  text.replace(pendingLink, (_, id, space) => (links?.has(id) ? links.get(id) + space : ""));

/** The keys being put in a file, by their call, each with the text field it was pasted in. */
const keeping = new Map();
/** The messages sent before the keys they name were in a file. */
const held = new Set();

/** The keys pasted in `composer` that no message has taken yet. */
const loose = (composer) =>
  Array.from(keeping, ([id, key]) => ({ id, ...key })).filter(
    (key) => key.composer === composer && ![...held].some(({ waits }) => waits.has(key.id)),
  );

/**
 * Holds the message `text` until the keys it names are in a file, unless they all are. Then `kept`
 * or, when one can't be, `refused` gets what puts their links in the text.
 */
function hold(text, { kept: go, refused }) {
  const waits = new Set(Array.from(text.matchAll(pendingLink), ([, id]) => id));
  if (waits.size) held.add({ waits, links: new Map(), go, refused });
  return waits.size > 0;
}

/**
 * Takes the link to the key that the call `id` put in a file, `named`, or why it has none. Returns what
 * the message that waited for it did, or the key when none did.
 */
function placed(id, named, reason) {
  const key = keeping.get(id);
  keeping.delete(id);
  for (const message of held) {
    if (!message.waits.delete(id)) continue;
    const fill = (text) => settled(text, message.links);
    if (named) message.links.set(id, named);
    if (named && message.waits.size) return {};
    held.delete(message);
    return { result: named ? message.go(fill) : message.refused(reason, fill) };
  }
  return { key };
}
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

module.exports = {
  card,
  format,
  hold,
  holds,
  keeping,
  kept,
  link,
  loose,
  outcome,
  pending,
  placed,
  plain,
  settled,
  withPending,
};
