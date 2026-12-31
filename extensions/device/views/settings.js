const { icon, iconTextButton, settingRow } = require("./view");

/** What a machine has devices with, or what it could be given to have some. */
function hintOf(machine, { away, sources } = {}) {
  if (machine.disabled) return "Link it with full access to use its devices";
  if (away) return "Can’t reach it";
  if (!sources) return undefined;
  if (sources.ready.length) return sources.ready.join(", ");
  const programs = sources.missing.map(({ needs }) => needs).filter((needs) => needs !== "a Mac");
  return "Needs " + programs.join(" or ");
}

/** This machine and the linked ones, each with what its devices come from. */
function machines(host) {
  /** What each machine answers by its id: `{ stream, sources, away }`. */
  const followed = new Map();

  function clear() {
    for (const { stream } of followed.values()) if (stream) host.unsubscribe(stream);
    followed.clear();
  }

  return {
    onShow(state) {
      if (!state.connected) return;
      const wanted = new Map(
        state.machines.filter(({ disabled }) => !disabled).map((each) => [each.machine, each]),
      );
      for (const [id, { stream }] of followed) {
        if (wanted.has(id)) continue;
        if (stream) host.unsubscribe(stream);
        followed.delete(id);
      }
      for (const [id, { remote }] of wanted) {
        if (followed.has(id)) continue;
        followed.set(id, {
          stream: host.subscribe("device.sources", {}, remote ? id : undefined),
        });
      }
    },
    onHide: clear,
    onScopeChange: clear,
    onTargetChange: clear,
    disconnect: () => followed.clear(),
    receive(frame) {
      const about = followed.values().find(({ stream }) => stream && stream === frame.id);
      if (!about) return false;
      if (frame.error) about.stream = null;
      if (frame.away !== undefined) about.away = frame.away !== null;
      const latest = frame.chunk && frame.result.at(-1)?.item;
      if (latest) about.sources = latest;
      return true;
    },
    headingAction: (state) =>
      iconTextButton({
        key: "device-settings-set-up-machine",
        title: "Set up machine",
        symbol: "plus",
        disabled: !state.connected,
        onPress: () => host.open("machines", { setup: true }),
      }),
    render: (state) =>
      state.machines.map((machine) =>
        settingRow({
          key: "device-settings-machine-" + machine.machine,
          leading: icon(host.machineIcon(machine.machine), "icon-strong", 20),
          title: machine.name,
          detail: hintOf(machine, followed.get(machine.machine)),
        }),
      ),
  };
}

module.exports = function createDeviceSettingsViews(host) {
  return { "device.settings.machines": machines(host) };
};
