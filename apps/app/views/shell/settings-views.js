const factories = [
  require("./about"),
  require("./threads-settings"),
  require("./github-settings"),
  require("./themes-settings"),
  require("./projects-settings"),
  require("./bots-settings"),
  require("./shortcuts-settings"),
  require("./browser-settings"),
  require("./device-settings"),
  require("./simlock-settings"),
  require("./expo-simulators-settings"),
  require("./mcp-servers-settings"),
];

module.exports = function createSettingsViews(host) {
  const views = new Map();
  for (const factory of factories) {
    for (const [id, view] of Object.entries(factory(host))) {
      views.set(id, view);
    }
  }
  return views;
};
