const { icon, iconButton, label, menu, menuDivider, menuItem, row } = require("./view");

function trigger(pressed, onPress) {
  return iconButton({
    key: "developer",
    title: "Developer",
    symbol: "code",
    size: 30,
    pressed,
    onPress,
  });
}

function kernel(live) {
  const status = live.connected
    ? "Connected"
    : live.error
      ? "Disconnected"
      : live.connection
        ? "Reconnecting"
        : "Connecting";
  return row({ key: "kernel-status", label: status, h: 32, px: 6, gap: 10, align: "center" }, [
    icon("terminal", "text-weak", 15),
    label("Kernel", "control", { grow: 1 }),
    label(live.connected || live.error ? status : "Offline", "control"),
  ]);
}

function developerMenu(live, expand) {
  return menu({ key: "developer-menu", width: 220, label: "Developer" }, [
    live ? kernel(live) : null,
    live ? menuDivider() : null,
    menuItem({ key: "expand", title: "Expand all", symbol: "expand", onPress: () => expand(true) }),
    menuItem({
      key: "collapse",
      title: "Collapse all",
      symbol: "collapse-all",
      onPress: () => expand(false),
    }),
  ]);
}

module.exports = { trigger, menu: developerMenu };
