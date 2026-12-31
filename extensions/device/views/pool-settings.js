const rpc = require("./rpc");
const {
  button,
  col,
  dialog,
  fieldError,
  formRow,
  icon,
  input,
  row,
  settingRow,
  stepper,
} = require("./view");

function countOf(draft, { key, least, greatest }) {
  const count = Number(draft[key].trim() || NaN);
  return Number.isInteger(count) && count >= least && count <= greatest ? count : null;
}

/**
 * A pool's row on the Devices page, and the dialog that connects it. A pool says:
 * - `id`, its extension, whose `connect` and `disconnect` commands it calls, and its `title`.
 * - `setting`, where its connection is saved, and `savedOf`, which reads one or answers null.
 * - `detailOf(saved)`, what its row says once connected.
 * - `limits`, the numbers at the end of its dialog.
 * - `draftOf(saved)`, `problemOf(draft)` with the field that is wrong and what to do about it, and
 *   `inputOf(draft)`, what `connect` gets beside the limits.
 * - `rows(draft, tools)`, what its dialog asks, and `heard(draft, result)`, whether that connected.
 */
module.exports = function createPoolSettings(host, pool) {
  const { id: poolId, title, limits } = pool;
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

  function ask(command, given, then) {
    const id = host.invoke(poolId + "." + command, given);
    if (id) asked.set(id, then);
    return !!id;
  }

  function draftOf(saved) {
    return {
      ...pool.draftOf(saved),
      of: saved,
      ...Object.fromEntries(
        limits.map(({ key, initial }) => [key, String(saved?.[key] ?? initial)]),
      ),
      versions: Object.fromEntries(limits.map(({ key }) => [key, 0])),
      isTried: false,
      isSaving: false,
      error: null,
    };
  }

  function problemOf(draft) {
    const problem = pool.problemOf(draft);
    if (problem) return problem;
    const wrong = limits.find((limit) => countOf(draft, limit) === null);
    return wrong
      ? [wrong.key, "Enter " + wrong.least + " to " + wrong.greatest + "."]
      : (pool.limitsProblemOf?.(draft) ?? null);
  }

  function save(layer) {
    const draft = form;
    draft.error = null;
    draft.isSaving = ask(
      "connect",
      {
        ...pool.inputOf(draft),
        ...Object.fromEntries(limits.map((limit) => [limit.key, countOf(draft, limit)])),
        layer,
      },
      (result, reason) => {
        draft.isSaving = false;
        draft.error = reason;
        if (!reason && (pool.heard?.(draft, result) ?? true) && form === draft) form = null;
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

  function close() {
    form = null;
  }

  function poolForm(draft, { height, disabled, layer }) {
    const formId = poolId + "-form";
    const problem = draft.isTried ? problemOf(draft) : null;
    const errorAt = (key) => (problem?.[0] === key ? problem[1] : undefined);
    const submit = () => {
      draft.isTried = true;
      if (!disabled && !draft.isSaving && !problemOf(draft)) save(layer);
    };
    const onEscape = draft.isSaving ? undefined : close;
    const field = (key, name, options) =>
      input({
        id: formId + "-" + key,
        name,
        value: draft[key],
        valueVersion: 0,
        transient: true,
        keepText: true,
        error: errorAt(key),
        onEscape,
        onSubmit: submit,
        onChange: ({ text }) => {
          draft[key] = text;
        },
        ...options,
      });
    const number = ({ key, title: name, least, greatest, step }) => {
      const count = Number(draft[key].trim() || NaN);
      return col({ grow: 1, minW: 0, w: 0 }, [
        formRow({ title: name, vertical: true }, [
          stepper({
            key: formId + "-" + key,
            name,
            initial: draft[key],
            value: draft[key],
            valueVersion: draft.versions[key],
            error: errorAt(key),
            less: !(count <= least),
            more: !(count >= greatest),
            onEscape,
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
        key: formId,
        title: (draft.of ? "Edit " : "Connect ") + title,
        width: 420,
        maxH: height,
        scrollY: true,
        focusReturn: poolId + "-connect",
        onDismiss: close,
        pending: draft.isSaving,
        submit: {
          key: formId + "-save",
          title: draft.of ? "Save" : "Connect",
          disabled,
          onPress: submit,
        },
      },
      [
        draft.error ? fieldError(formId + "-error", draft.error) : null,
        ...pool.rows(draft, { formId, field, ask, disabled: disabled || draft.isSaving }),
        row(
          { key: formId + "-limits", w: "full", gap: 12, align: "start", shrink: false },
          limits.map(number),
        ),
        pool.footnote?.() ?? null,
      ],
    );
  }

  return {
    onHide: clear,
    onScopeChange: clear,
    onTargetChange: clear,
    disconnect() {
      const lost = [...asked.values()];
      asked = new Map();
      for (const then of lost) then(null, "Connection lost. Try again.");
      error = null;
    },
    receive(frame, unwrap) {
      const then = asked.get(frame.id);
      if (!then) return false;
      asked.delete(frame.id);
      const result = unwrap(frame);
      const failed = frame.error || !result;
      then(result, failed ? rpc.reason(frame.error, title + " didn’t answer. Try again.") : null);
      return true;
    },
    render(state) {
      const saved = pool.savedOf(state.byId.get(pool.setting)?.value);
      const disabled = state.disabled || !state.connected;
      const layer = state.spaceLayer;
      return [
        settingRow(
          {
            key: poolId + "-row",
            leading: icon(pool.symbol, "icon-strong", 20),
            title,
            detail: saved ? pool.detailOf(saved) : undefined,
          },
          [
            button({
              key: poolId + "-connect",
              title: saved ? "Edit" : "Connect",
              disabled: disabled || isLeaving,
              onPress: () => {
                error = null;
                form = draftOf(saved);
              },
            }),
            saved
              ? button({
                  key: poolId + "-disconnect",
                  title: "Disconnect",
                  disabled: disabled || isLeaving,
                  onPress: () => disconnect(layer),
                })
              : null,
          ],
        ),
        error ? fieldError(poolId + "-error", error) : null,
        form ? poolForm(form, { height: state.height, disabled, layer }) : null,
      ];
    },
  };
};
