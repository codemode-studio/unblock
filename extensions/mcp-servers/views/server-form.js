const {
  col,
  control,
  dialog,
  fieldError,
  formRow,
  iconButton,
  iconTextButton,
  input,
  label,
  optionIndicator,
  row,
  segments,
} = require("./view");

const NAME = /^[a-z][a-z0-9_-]{0,47}$/;
const VARIABLE = /^[A-Za-z_]\w*$/;
const HEADER = /^[A-Za-z][\w-]*$/;
const ADDRESS = /^https?:\/\/[^\s/?#]+\S*$/i;
const SAVED = "Saved. Type to replace it.";
const STORED = { secret: "stored" };

let made = 0;
const line = (fields) => ({ id: ++made, ...fields });

const isSecret = (value) => typeof value === "object" && "secret" in value;

const variableLines = (values, needs) =>
  Object.entries(values ?? {}).map(([name, value]) =>
    line({
      name,
      secret: isSecret(value),
      value: typeof value === "string" ? value : (value.value ?? ""),
      saved: isSecret(value) && !needs?.includes(name) ? name : null,
    }),
  );

/** What a person is typing of a server: a new one, or one of theirs. */
function draftOf(server) {
  return {
    of: server ?? null,
    isUrl: server?.url !== undefined,
    name: server?.name ?? "",
    command: server?.command ?? "",
    args: (server?.args ?? []).map((text) => line({ text })),
    env: variableLines(server?.env, server?.needs),
    url: typeof server?.url === "string" ? server.url : "",
    headers: variableLines(server?.headers, server?.needs),
    isManual: !!server?.client,
    clientId: server?.client?.id ?? "",
    clientSecret: "",
    isTried: false,
    isSaving: false,
    error: null,
  };
}

const isBlank = ({ name, value }) => !name.trim() && !value;

const originOf = (url) =>
  /^(https?:\/\/[^\s/?#]+)/i
    .exec(url)?.[1]
    .toLowerCase()
    .replace(/^(http:.*):80$|^(https:.*):443$/, "$1$2");

/** Whether what was saved for the server's address may be sent to the one typed. */
function isSameOrigin({ of, url }) {
  const saved = isSecret(of?.url) ? of.url.origin : of?.url;
  return (
    (!url.trim() && isSecret(of?.url)) || (!!saved && originOf(saved) === originOf(url.trim()))
  );
}

const isKept = (draft, { name, value, secret, saved }) =>
  secret && !value && saved === name.trim() && (!draft.isUrl || isSameOrigin(draft));

function linesProblem(draft) {
  const [lines, pattern, rule] = draft.isUrl
    ? [draft.headers, HEADER, "Use letters, digits, - and _, starting with a letter."]
    : [draft.env, VARIABLE, "Use letters, digits and _, not starting with a digit."];
  const names = new Set();
  for (const each of lines) {
    if (isBlank(each)) continue;
    const name = each.name.trim();
    const key = draft.isUrl ? name.toLowerCase() : name;
    if (!pattern.test(name)) return [each.id, rule];
    if (names.has(key)) return [each.id, name + " is here twice."];
    if (each.secret && !each.value && !isKept(draft, each)) return [each.id, "Enter its value."];
    names.add(key);
  }
  return null;
}

/** What keeps `draft` from being saved: the field it is in, and what to do about it. */
function problemOf(draft, names) {
  if (!draft.of) {
    const name = draft.name.trim();
    if (!NAME.test(name)) {
      return ["name", "Use lowercase letters, digits, - and _, starting with a letter."];
    }
    if (names.includes(name)) return ["name", "You already have a server with this name."];
  }
  if (!draft.isUrl) {
    return draft.command.trim()
      ? linesProblem(draft)
      : ["command", "Enter the command that starts the server."];
  }
  const isUrlKept = !draft.url.trim() && isSecret(draft.of?.url);
  if (!isUrlKept && !ADDRESS.test(draft.url.trim())) {
    return ["url", "Enter an address that starts with https://."];
  }
  return (
    linesProblem(draft) ??
    (draft.isManual && !draft.clientId.trim() ? ["client", "Enter the client ID."] : null)
  );
}

function valuesOf(draft, lines, plain) {
  return Object.fromEntries(
    lines
      .filter((each) => !isBlank(each))
      .map((each) => [
        each.name.trim(),
        isKept(draft, each) ? STORED : each.secret ? { secret: each.value } : plain(each.value),
      ]),
  );
}

const keepsClientSecret = (draft) =>
  !!draft.of?.client?.secret && draft.of.client.id === draft.clientId.trim() && isSameOrigin(draft);

/** `draft` as mcp-servers.set takes it. */
function inputOf(draft) {
  const common = {
    name: draft.of?.name ?? draft.name.trim(),
    ...(draft.of ? { readOnlyTools: draft.of.readOnlyTools } : { enabled: true }),
  };
  if (!draft.isUrl) {
    return {
      ...common,
      command: draft.command.trim(),
      args: draft.args.map(({ text }) => text).filter(Boolean),
      env: valuesOf(draft, draft.env, (value) => ({ value })),
    };
  }
  const url = draft.url.trim();
  const isPrivate = url !== draft.of?.url && (isSecret(draft.of?.url) || url.includes("?"));
  const clientSecret = draft.clientSecret
    ? { secret: draft.clientSecret }
    : keepsClientSecret(draft)
      ? STORED
      : undefined;
  return {
    ...common,
    url: !url ? STORED : isPrivate ? { secret: url } : url,
    headers: valuesOf(draft, draft.headers, (value) => value),
    ...(draft.isManual
      ? { clientId: draft.clientId.trim(), ...(clientSecret ? { clientSecret } : {}) }
      : {}),
  };
}

/** `close` ends it without saving, `save` sends what `inputOf` made of it. */
function serverForm(draft, { names, isGone, height, disabled, close, save }) {
  const problem = draft.isTried ? problemOf(draft, names) : null;
  const errorAt = (place) => (problem?.[0] === place ? problem[1] : undefined);
  const field = (id, name, holder, key, options = {}) =>
    input({
      id: "mcp-form-" + id,
      name,
      placeholder: "",
      value: holder[key],
      valueVersion: 0,
      transient: true,
      keepText: true,
      onEscape: draft.isSaving ? undefined : close,
      onChange: ({ text }) => {
        holder[key] = text;
      },
      ...options,
    });

  const heading = (title, action) =>
    row(
      {
        key: "mcp-form-heading-" + title,
        w: "full",
        minH: 28,
        align: "center",
        gap: 8,
        shrink: false,
      },
      [label(title, "control", { weight: 500, color: "text-strong", grow: 1, minW: 0 }), action],
    );

  const add = (key, title, fields) =>
    iconTextButton({
      key: "mcp-form-" + title.toLowerCase().replaceAll(" ", "-"),
      title,
      symbol: "plus",
      compact: true,
      onPress: () => {
        draft[key] = [...draft[key], line(fields)];
      },
    });

  const remove = (key, each, title) =>
    iconButton({
      key: "mcp-form-remove-" + each.id,
      title,
      symbol: "close",
      size: control.h,
      onPress: () => {
        draft[key] = draft[key].filter(({ id }) => id !== each.id);
      },
    });

  function args() {
    return col({ key: "mcp-form-args", w: "full", gap: 6, shrink: false }, [
      heading("Arguments", add("args", "Add argument", { text: "" })),
      ...draft.args.map((each, index) =>
        row({ key: "mcp-form-arg-row-" + each.id, w: "full", gap: 4, align: "center" }, [
          field("arg-" + each.id, "Argument " + (index + 1), each, "text", {
            mono: true,
            grow: 1,
            minW: 0,
            w: undefined,
          }),
          remove("args", each, "Remove argument"),
        ]),
      ),
    ]);
  }

  function secretBox(each) {
    // A saved value is nowhere to be shown from, so it stays secret until another is typed.
    const isFixed = isKept(draft, each);
    return row(
      {
        key: "mcp-form-secret-" + each.id,
        role: "checkbox",
        label: "Secret",
        selected: each.secret,
        h: control.h,
        px: 6,
        gap: 6,
        align: "center",
        shrink: false,
        ...(isFixed
          ? { disabled: true }
          : {
              focusable: true,
              onPress: () => {
                each.secret = !each.secret;
              },
            }),
      },
      [
        optionIndicator(true, each.secret),
        label("Secret", "control", { color: isFixed ? "text-weaker" : "text-strong" }),
      ],
    );
  }

  function variables(key, title, action, kind, example) {
    return col({ key: "mcp-form-" + key, w: "full", gap: 6, shrink: false }, [
      heading(title, add(key, action, { name: "", value: "", secret: true, saved: null })),
      ...draft[key].flatMap((each) => {
        const error = errorAt(each.id);
        return [
          row({ key: "mcp-form-row-" + each.id, w: "full", gap: 4, align: "center" }, [
            field("name-" + each.id, kind + " name", each, "name", {
              placeholder: example,
              mono: true,
              w: 164,
              invalid: !!error,
            }),
            field(
              (each.secret ? "secret-value-" : "value-") + each.id,
              "Value of " + (each.name.trim() || kind.toLowerCase()),
              each,
              "value",
              {
                placeholder: isKept(draft, { ...each, value: "" }) ? SAVED : "Value",
                secure: each.secret,
                mono: !each.secret,
                grow: 1,
                minW: 0,
                w: undefined,
                invalid: !!error,
              },
            ),
            secretBox(each),
            remove(key, each, "Remove " + kind.toLowerCase()),
          ]),
          error ? fieldError("mcp-form-error-" + each.id, error) : null,
        ];
      }),
    ]);
  }

  const program = () => [
    formRow({ key: "mcp-form-command-row", title: "Command", vertical: true }, [
      field("command", "Command", draft, "command", {
        placeholder: "npx",
        mono: true,
        autoFocus: !!draft.of,
        error: errorAt("command"),
      }),
    ]),
    args(),
    variables("env", "Environment variables", "Add variable", "Variable", "API_KEY"),
  ];

  const registration = () => [
    heading(
      "Client registration",
      segments(
        [
          { key: "automatic", title: "Automatic" },
          { key: "manual", title: "Manual" },
        ],
        draft.isManual ? "manual" : "automatic",
        (choice) => {
          draft.isManual = choice === "manual";
          draft.isTried = false;
        },
        "mcp-form-registration",
        true,
      ),
    ),
    ...(draft.isManual
      ? [
          formRow(
            {
              key: "mcp-form-client-id-row",
              title: "Client ID",
              vertical: true,
              hint: "Register http://127.0.0.1/callback as the client’s redirect address.",
            },
            [
              field("client-id", "Client ID", draft, "clientId", {
                mono: true,
                error: errorAt("client"),
              }),
            ],
          ),
          formRow({ key: "mcp-form-client-secret-row", title: "Client secret", vertical: true }, [
            field("client-secret", "Client secret", draft, "clientSecret", {
              placeholder: keepsClientSecret(draft) ? SAVED : "Optional",
              secure: true,
            }),
          ]),
        ]
      : []),
  ];

  const address = () => [
    formRow({ key: "mcp-form-url-row", title: "URL", vertical: true }, [
      field("url", "URL", draft, "url", {
        placeholder: isSecret(draft.of?.url) ? SAVED : "https://",
        mono: true,
        autoFocus: !!draft.of,
        error: errorAt("url"),
      }),
    ]),
    variables("headers", "Headers", "Add header", "Header", "Authorization"),
    ...registration(),
  ];

  return dialog(
    {
      key: "mcp-server-form",
      title: draft.of ? "Edit " + draft.of.name : "Add server",
      width: 536,
      maxH: height,
      scrollY: true,
      focusReturn: draft.of ? "mcp-server-options-" + draft.of.name : "mcp-server-add",
      onDismiss: close,
      pending: draft.isSaving,
      submit: {
        key: "mcp-form-save",
        title: draft.of ? "Save" : "Add server",
        disabled: disabled || isGone,
        onPress: () => {
          draft.isTried = true;
          if (!problemOf(draft, names)) save(inputOf(draft));
        },
      },
    },
    [
      isGone || draft.error
        ? fieldError("mcp-form-error", isGone ? "This server was removed." : draft.error)
        : null,
      draft.of
        ? null
        : formRow({ key: "mcp-form-name-row", title: "Name", vertical: true }, [
            field("name", "Name", draft, "name", { autoFocus: true, error: errorAt("name") }),
          ]),
      draft.of
        ? null
        : row({ key: "mcp-form-kind-row", w: "full", shrink: false }, [
            segments(
              [
                { key: "command", title: "Command" },
                { key: "url", title: "URL" },
              ],
              draft.isUrl ? "url" : "command",
              (choice) => {
                draft.isUrl = choice === "url";
                draft.isTried = false;
              },
              "mcp-form-kind",
            ),
          ]),
      ...(draft.isUrl ? address() : program()),
    ],
  );
}

module.exports = { draftOf, serverForm };
