const { makePickerView } = require("./threads-settings");

module.exports = function createBotsSettingsViews(host) {
  return {
    "bots.settings.defaultModel": makePickerView(host, "bots.defaultModel", {
      fallback: "threads.defaultModel",
      unattended: true,
    }),
  };
};
