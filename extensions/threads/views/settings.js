const rpc = require("./rpc");
const { settingsModelPicker } = require("./pickers");

function makePickerView(host, settingId, { writer = false, fallback } = {}) {
  let catalog = null;
  let catalogError = null;
  let catalogKey = null;
  let catalogMachine = null;
  let epoch = 0;

  function resetCatalog() {
    epoch++;
    catalog = null;
    catalogError = null;
    catalogKey = null;
    catalogMachine = null;
  }

  function refresh(state) {
    if (catalogKey || !state?.connected) return;
    catalogError = null;
    const currentEpoch = epoch;
    catalogMachine = state.target?.remote ? state.target.machine : "local";
    catalogKey = {
      id: host.invoke("threads.providers", {}),
      epoch: currentEpoch,
    };
  }

  function ensureLoaded(state) {
    const machine = state.target?.remote ? state.target.machine : "local";
    if (catalogMachine && catalogMachine !== machine) {
      resetCatalog();
    }
    if (!catalog && !catalogKey && state?.connected) {
      refresh(state);
    }
  }

  function receive(frame, unwrap) {
    if (!catalogKey || frame.id !== catalogKey.id) return false;
    const expected = catalogKey;
    catalogKey = null;
    if (expected.epoch !== epoch) return true;
    const result = unwrap(frame);
    if (!Array.isArray(result)) {
      catalogError = rpc.reason(frame.error, "Unable to read models.");
    } else {
      catalog = result;
    }
    return true;
  }

  function disconnect() {
    epoch++;
    catalogKey = null;
  }

  return {
    onShow(state) {
      if (state?.byId?.has(settingId)) ensureLoaded(state);
    },
    onTargetChange() {
      resetCatalog();
    },
    onHide() {
      if (host.isOpenSelect(settingId)) host.closeSelect();
    },
    receive,
    disconnect,
    render(state) {
      const setting = state.byId.get(settingId);
      if (!setting) return null;
      const uiMeta = setting.ui ?? {};
      const title = uiMeta.label ?? setting.title ?? "Model";
      const hint = uiMeta.hint;
      const disabled = state.disabled;
      const picker = settingsModelPicker({
        writer,
        mixed: !!setting.mixed,
        inherited: !!fallback && !setting.value,
        value: setting.value ?? state.byId.get(fallback)?.value,
        presets: state.byId.get("threads.modelPresets")?.value,
        providers: catalog,
        error: catalogError,
        disabled,
        open: host.isOpenSelect(settingId),
        onOpen: () => host.openSelect(settingId),
        onDismiss: () => host.closeSelect(),
        refresh: () => refresh(state),
        onChange: (value) => host.writeSetting(setting, value, !writer),
      });
      return host.shared.settingRow({
        setting,
        title,
        hint,
        disabled,
        rightControl: picker.trigger,
        extra: [picker.overlay, picker.options],
      });
    },
  };
}

module.exports = function createThreadsSettingsViews(host) {
  return {
    "threads.settings.providers": require("./providers").settings(host),
    "threads.settings.writer": makePickerView(host, "threads.writer", { writer: true }),
  };
};
module.exports.makePickerView = makePickerView;
