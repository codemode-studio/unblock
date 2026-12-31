const rpc = require("./rpc");
const {
  button,
  col,
  control,
  copyText,
  dialog,
  fieldError,
  formRow,
  icon,
  iconButton,
  input,
  label,
  radius,
  row,
  settingRow,
  stepper,
} = require("./view");

const ADDRESS = /^https?:\/\/[^\s/?#]+\S*$/i;
const NEW_TOKEN = "simlock --gateway token create --role agent";
const MOST = { key: "most", title: "Devices at once", least: 1, greatest: 20, step: 1 };
const MINUTES = {
  key: "minutes",
  title: "Minutes for each device",
  least: 5,
  greatest: 240,
  step: 5,
};

const hostOf = (url) => /^https?:\/\/([^\s/?#]+)/i.exec(url)?.[1] ?? url;
const originOf = (url) => /^https?:\/\/[^\s/?#]+/i.exec(url.trim())?.[0].toLowerCase();

/** What a person is typing of the gateway: a new one, or the one they have. */
const draftOf = (saved) => ({
  of: saved,
  url: saved?.url ?? "",
  token: "",
  most: String(saved?.most ?? 2),
  minutes: String(saved?.minutes ?? 60),
  versions: { most: 0, minutes: 0 },
  isTried: false,
  isSaving: false,
  error: null,
  turnOn: null,
});

const keepsToken = ({ of, url }) => !!of && originOf(of.url) === originOf(url);

function countOf(draft, { key, least, greatest }) {
  const count = Number(draft[key].trim() || NaN);
  return Number.isInteger(count) && count >= least && count <= greatest ? count : null;
}

/** What keeps `draft` from being sent: the field it is in, and what to do about it. */
function problemOf(draft) {
  if (!ADDRESS.test(draft.url.trim()))
    return ["url", "Enter an address that starts with https://."];
  if (!draft.token.trim() && !keepsToken(draft)) return ["token", "Enter the agent token."];
  for (const field of [MOST, MINUTES]) {
    if (countOf(draft, field) !== null) continue;
    return [field.key, "Enter " + field.least + " to " + field.greatest + "."];
  }
  return null;
}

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

const turnOnRows = ({ gateway, workers }) =>
  col({ key: "simlock-form-turn-on", w: "full", gap: 12, shrink: false }, [
    fieldError(
      "simlock-form-off",
      "This pool has features off that Unblock needs. Run these, restart Simlock, then connect again.",
    ),
    ...[
      ["On the gateway", "gateway", gateway],
      ["On its workers", "workers", workers],
    ].flatMap(([title, key, lines]) =>
      lines.length
        ? [
            formRow({ key: "simlock-form-" + key + "-row", title, vertical: true }, [
              commands("simlock-form-" + key, lines),
            ]),
          ]
        : [],
    ),
  ]);

function gatewayForm(draft, { height, disabled, close, save }) {
  const problem = draft.isTried ? problemOf(draft) : null;
  const errorAt = (key) => (problem?.[0] === key ? problem[1] : undefined);
  const submit = () => {
    draft.isTried = true;
    if (!disabled && !draft.isSaving && !problemOf(draft)) save();
  };
  const field = (key, name, options) =>
    input({
      id: "simlock-form-" + key,
      name,
      value: draft[key],
      valueVersion: 0,
      transient: true,
      keepText: true,
      mono: true,
      error: errorAt(key),
      onEscape: draft.isSaving ? undefined : close,
      onSubmit: submit,
      onChange: ({ text }) => {
        draft[key] = text;
      },
      ...options,
    });
  const number = (about) => {
    const { key, title, least, greatest, step } = about;
    const count = Number(draft[key].trim() || NaN);
    return col({ grow: 1, minW: 0, w: 0 }, [
      formRow({ title, vertical: true }, [
        stepper({
          key: "simlock-form-" + key,
          name: title,
          initial: draft[key],
          value: draft[key],
          valueVersion: draft.versions[key],
          error: errorAt(key),
          less: !(count <= least),
          more: !(count >= greatest),
          onEscape: draft.isSaving ? undefined : close,
          onSubmit: submit,
          onChange: ({ text }) => {
            draft[key] = text;
          },
          onStep(by) {
            const from = Number.isFinite(count) ? count : least;
            const next = by > 0 ? Math.floor(from / step) + 1 : Math.ceil(from / step) - 1;
            draft[key] = String(Math.min(greatest, Math.max(least, next * step)));
            draft.versions[key]++;
          },
        }),
      ]),
    ]);
  };

  return dialog(
    {
      key: "simlock-form",
      title: draft.of ? "Edit Simlock" : "Connect Simlock",
      width: 420,
      maxH: height,
      scrollY: true,
      focusReturn: "simlock-connect",
      onDismiss: close,
      pending: draft.isSaving,
      submit: {
        key: "simlock-form-save",
        title: draft.of ? "Save" : "Connect",
        disabled,
        onPress: submit,
      },
    },
    [
      draft.error ? fieldError("simlock-form-error", draft.error) : null,
      draft.turnOn ? turnOnRows(draft.turnOn) : null,
      formRow({ key: "simlock-form-url-row", title: "Gateway address", vertical: true }, [
        field("url", "Gateway address", {
          placeholder: "https://gateway.example.ts.net",
          autoFocus: true,
        }),
      ]),
      formRow({ key: "simlock-form-token-row", title: "Agent token", vertical: true }, [
        field("token", "Agent token", {
          placeholder: keepsToken(draft) ? "Saved. Type to replace it." : "slk_…",
          secure: true,
          mono: false,
        }),
      ]),
      keepsToken(draft)
        ? null
        : formRow(
            {
              key: "simlock-form-new-token-row",
              title: "Run on the gateway to make a token",
              vertical: true,
            },
            [commands("simlock-form-new-token", [NEW_TOKEN])],
          ),
      row({ key: "simlock-form-limits", w: "full", gap: 12, align: "start", shrink: false }, [
        number(MOST),
        number(MINUTES),
      ]),
    ],
  );
}

module.exports = function createSimlockSettingsViews(host) {
  /** What each command sent does with its answer, by the request's id. */
  let asked = new Map();
  let form = null;
  let error = null;
  let isLeaving = false;

  function clear() {
    asked = new Map();
    form = error = null;
    isLeaving = false;
  }

  function ask(command, input, then) {
    const id = host.invoke("simlock." + command, input);
    if (id) asked.set(id, then);
    return !!id;
  }

  function save(layer) {
    const draft = form;
    const token = draft.token.trim();
    draft.error = draft.turnOn = null;
    draft.isSaving = ask(
      "connect",
      {
        url: draft.url.trim(),
        ...(token ? { token } : {}),
        most: countOf(draft, MOST),
        minutes: countOf(draft, MINUTES),
        layer,
      },
      (result, reason) => {
        draft.isSaving = false;
        draft.error = reason;
        if (result?.connected === false) draft.turnOn = result.turnOn;
        else if (form === draft && !reason) form = null;
      },
    );
  }

  function disconnect(layer) {
    error = null;
    isLeaving = ask("disconnect", { layer }, (_, reason) => {
      isLeaving = false;
      error = reason;
    });
  }

  return {
    "simlock.settings": {
      onHide: clear,
      onScopeChange: clear,
      onTargetChange: clear,
      disconnect() {
        asked = new Map();
        isLeaving = false;
        if (!form?.isSaving) return;
        form.isSaving = false;
        form.error = "Connection lost. Try again.";
      },
      receive(frame, unwrap) {
        const then = asked.get(frame.id);
        if (!then) return false;
        asked.delete(frame.id);
        const result = unwrap(frame);
        const failed = frame.error || !result;
        then(result, failed ? rpc.reason(frame.error, "Simlock didn’t answer. Try again.") : null);
        return true;
      },
      render(state) {
        const saved = state.byId.get("simlock.gateway")?.value;
        const connected = saved?.url ? saved : null;
        const disabled = state.disabled || !state.connected;
        const layer = state.spaceLayer;
        return [
          settingRow(
            {
              key: "simlock-row",
              leading: icon("simlock", "icon-strong", 20),
              title: "Simlock",
              detail: connected ? hostOf(connected.url) : undefined,
            },
            [
              button({
                key: "simlock-connect",
                title: connected ? "Edit" : "Connect",
                disabled: disabled || isLeaving,
                onPress: () => {
                  error = null;
                  form = draftOf(connected);
                },
              }),
              connected
                ? button({
                    key: "simlock-disconnect",
                    title: "Disconnect",
                    disabled: disabled || isLeaving,
                    onPress: () => disconnect(layer),
                  })
                : null,
            ],
          ),
          error ? fieldError("simlock-error", error) : null,
          form
            ? gatewayForm(form, {
                height: state.height,
                disabled,
                close: () => {
                  form = null;
                },
                save: () => save(layer),
              })
            : null,
        ];
      },
    },
  };
};
