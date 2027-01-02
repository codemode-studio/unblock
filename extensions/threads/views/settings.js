const rpc = require("./rpc");
const { settingsModelPicker } = require("./pickers");
const { catalogSource } = require("./providers");

function makePickerView(
  host,
  settingId,
  { writer = false, fallback, unattended = false, title: ownTitle } = {},
) {
  let catalog = null;
  let catalogError = null;
  let catalogKey = null;
  let catalogFrom = null;
  let epoch = 0;
  const catalogs = new Map();

  function resetCatalog() {
    epoch++;
    catalog = null;
    catalogError = null;
    catalogKey = null;
    catalogFrom = null;
  }

  function refresh(state) {
    if (catalogKey || !state?.connected) return;
    catalogError = null;
    const currentEpoch = epoch;
    catalogFrom = catalogSource(state);
    catalogKey = {
      id: host.invoke("threads.providers", {}),
      epoch: currentEpoch,
    };
  }

  function ensureLoaded(state) {
    const source = catalogSource(state);
    if (catalogFrom && catalogFrom !== source) {
      resetCatalog();
      catalog = catalogs.get(source) ?? null;
      refresh(state);
    }
    if (!catalog && !catalogKey && !catalogError && state?.connected) {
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
      catalogs.set(catalogFrom, result);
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
    onScopeChange() {
      if (host.isOpenSelect(settingId)) host.closeSelect();
    },
    onTargetChange() {
      resetCatalog();
      catalogs.clear();
    },
    pending: () => !catalog && !!catalogKey,
    onHide() {
      if (host.isOpenSelect(settingId)) host.closeSelect();
    },
    receive,
    disconnect,
    render(state) {
      const setting = state.byId.get(settingId);
      if (!setting) return null;
      const uiMeta = setting.ui ?? {};
      const title = ownTitle ?? uiMeta.label ?? setting.title ?? "Model";
      const hint = ownTitle ? undefined : uiMeta.hint;
      const disabled = state.disabled;
      const picker = settingsModelPicker({
        writer,
        unattended,
        mixed: !!setting.mixed,
        inherited: !!fallback && !setting.value,
        value: setting.value ?? state.byId.get(fallback)?.value,
        presets: state.byId.get("threads.modelPresets")?.value,
        hiddenModels: state.byId.get("threads.hiddenModels")?.value,
        modelOrder: state.byId.get("threads.modelOrder")?.value,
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
        notice: picker.shown.notice,
        rightControl: picker.trigger,
        extra: [picker.overlay, picker.options],
      });
    },
  };
}

module.exports = function createThreadsSettingsViews(host) {
  return {
    "threads.settings.providers": require("./providers").settings(host),
    "threads.settings.snoozePresets": require("./snooze-options")(host),
    "threads.settings.writer": makePickerView(host, "threads.writer", { writer: true }),
  };
};
module.exports.makePickerView = makePickerView;
