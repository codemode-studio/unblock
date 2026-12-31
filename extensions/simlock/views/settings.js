const createPoolSettings = require("./pool-settings");
const {
  col,
  control,
  copyText,
  fieldError,
  formRow,
  iconButton,
  label,
  radius,
  row,
} = require("./view");

const ADDRESS = /^https?:\/\/[^\s/?#]+\S*$/i;
const NEW_TOKEN = "simlock --gateway token create --role agent";

const hostOf = (url) => /^https?:\/\/([^\s/?#]+)/i.exec(url)?.[1] ?? url;
const originOf = (url) => /^https?:\/\/[^\s/?#]+/i.exec(url.trim())?.[0].toLowerCase();
const keepsToken = ({ of, url }) => !!of && originOf(of.url) === originOf(url);

/** Commands to run elsewhere, copied together. */
const commands = (key, lines) =>
  row(
    {
      key,
      w: "full",
      pl: 12,
      pr: 4,
      py: 4,
      gap: 8,
      align: "center",
      fill: "surface-2",
      radius: radius.lg,
    },
    [
      col(
        { grow: 1, minW: 0, py: 4, gap: 4 },
        lines.map((line) => label(line, "reference", { color: "text-strong", wrap: true })),
      ),
      copyText({ text: lines.join("\n") }, [
        iconButton({
          key: key + "-copy",
          title: lines.length === 1 ? "Copy command" : "Copy commands",
          symbol: "copy",
          size: control.h,
          onPress: () => {},
        }),
      ]),
    ],
  );

const turnOnRows = (formId, { gateway, workers }) =>
  col({ key: formId + "-turn-on", w: "full", gap: 12, shrink: false }, [
    fieldError(
      formId + "-off",
      "This pool has features off that Unblock needs. Run these, restart Simlock, then connect again.",
    ),
    ...[
      ["On the gateway", "gateway", gateway],
      ["On its workers", "workers", workers],
    ].flatMap(([title, key, lines]) =>
      lines.length
        ? [
            formRow({ key: formId + "-" + key + "-row", title, vertical: true }, [
              commands(formId + "-" + key, lines),
            ]),
          ]
        : [],
    ),
  ]);

module.exports = (host) => ({
  "simlock.settings": createPoolSettings(host, {
    id: "simlock",
    title: "Simlock",
    symbol: "simlock",
    setting: "simlock.gateway",
    limits: [
      { key: "most", title: "Devices at once", initial: 2, least: 1, greatest: 20, step: 1 },
      {
        key: "minutes",
        title: "Minutes for each device",
        initial: 60,
        least: 5,
        greatest: 240,
        step: 5,
      },
    ],
    savedOf: (value) => (value?.url ? value : null),
    detailOf: ({ url }) => hostOf(url),
    draftOf: (saved) => ({ url: saved?.url ?? "", token: "", turnOn: null }),
    problemOf(draft) {
      if (!ADDRESS.test(draft.url.trim()))
        return ["url", "Enter an address that starts with https://."];
      if (!draft.token.trim() && !keepsToken(draft)) return ["token", "Enter the agent token."];
      return null;
    },
    inputOf(draft) {
      const token = draft.token.trim();
      draft.turnOn = null;
      return { url: draft.url.trim(), ...(token ? { token } : {}) };
    },
    heard(draft, { connected, turnOn }) {
      if (!connected) draft.turnOn = turnOn;
      return connected;
    },
    rows: (draft, { formId, field }) => [
      draft.turnOn ? turnOnRows(formId, draft.turnOn) : null,
      formRow({ key: formId + "-url-row", title: "Gateway address", vertical: true }, [
        field("url", "Gateway address", {
          placeholder: "https://gateway.example.ts.net",
          mono: true,
          autoFocus: true,
        }),
      ]),
      formRow({ key: formId + "-token-row", title: "Agent token", vertical: true }, [
        field("token", "Agent token", {
          placeholder: keepsToken(draft) ? "Saved. Type to replace it." : "slk_…",
          secure: true,
        }),
      ]),
      keepsToken(draft)
        ? null
        : formRow(
            {
              key: formId + "-new-token-row",
              title: "Run on the gateway to make a token",
              vertical: true,
            },
            [commands(formId + "-new-token", [NEW_TOKEN])],
          ),
    ],
  }),
});
