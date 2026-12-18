const rpc = require("./rpc");
const {
  anchored,
  box,
  button,
  col,
  copyText,
  feedback,
  icon,
  iconButton,
  label,
  menu,
  menuDivider,
  menuItem,
  privateText,
  radius,
  row,
} = require("./view");

function knownLogins(entry, pinnedLogin) {
  const set = new Set();
  if (pinnedLogin) set.add(pinnedLogin);
  if (entry.data?.chosen?.login) set.add(entry.data.chosen.login);
  for (const account of entry.data?.accounts ?? []) {
    if (account.login) set.add(account.login);
  }
  return [...set];
}

function dedupeAccounts(accounts) {
  const out = [];
  const seen = new Set();
  for (const account of accounts ?? []) {
    if (!account?.login) continue;
    const key = account.source + ":" + account.login;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(account);
  }
  return out;
}

function sanitizeLogins(message, logins) {
  if (!message) return message;
  let out = String(message);
  for (const login of logins) {
    if (!login) continue;
    out = out.split("@" + login).join("hidden account");
    out = out.split(login).join("hidden account");
  }
  return out;
}

module.exports = function createGithubSettingsViews(host, folder) {
  const byHost = new Map();
  let lastScopeKey = null;

  function entryFor(hostName) {
    let entry = byHost.get(hostName);
    if (!entry) {
      entry = {
        host: hostName,
        data: null,
        loaded: false,
        readKey: null,
        saveKey: null,
        error: null,
        revealed: false,
        copied: false,
        epoch: 0,
      };
      byHost.set(hostName, entry);
    }
    return entry;
  }

  function hideAll() {
    for (const entry of byHost.values()) {
      entry.revealed = false;
      entry.copied = false;
    }
  }

  function resetAll() {
    for (const entry of byHost.values()) {
      entry.epoch++;
      entry.data = null;
      entry.loaded = false;
      entry.readKey = null;
      entry.saveKey = null;
      entry.error = null;
      entry.revealed = false;
      entry.copied = false;
    }
  }

  function syncScope(state) {
    if (state?.scopeKey && state.scopeKey !== lastScopeKey) {
      lastScopeKey = state.scopeKey;
      hideAll();
    }
  }

  function refreshHost(entry, state) {
    if (!state?.connected || entry.readKey) return;
    entry.error = null;
    const currentEpoch = entry.epoch;
    entry.readKey = {
      id: host.invoke("source-control.accounts", { host: entry.host, folder }),
      epoch: currentEpoch,
    };
  }

  function chooseAccount(entry, login, state) {
    if (!state?.connected || entry.saveKey || state.busy) return;
    host.closeSelect();
    entry.visibleOption = null;
    entry.revealed = false;
    entry.error = null;
    const currentEpoch = entry.epoch;
    entry.saveKey = {
      id: host.invoke("source-control.chooseAccount", {
        host: entry.data?.host ?? entry.host,
        folder,
        login,
      }),
      epoch: currentEpoch,
      state,
    };
  }

  function receive(frame, unwrap) {
    for (const entry of byHost.values()) {
      if (entry.readKey && frame.id === entry.readKey.id) {
        const expected = entry.readKey;
        entry.readKey = null;
        if (expected.epoch !== entry.epoch) return true;
        const result = unwrap(frame);
        if (frame.error || !result || !Array.isArray(result.accounts)) {
          entry.error = rpc.reason(frame.error, "Unable to read GitHub accounts.");
        } else {
          entry.error = null;
          entry.revealed = false;
          entry.loaded = true;
          entry.data = result;
        }
        return true;
      }
      if (entry.saveKey && frame.id === entry.saveKey.id) {
        const expected = entry.saveKey;
        entry.saveKey = null;
        if (expected.epoch !== entry.epoch) return true;
        const result = unwrap(frame);
        if (frame.error || result === undefined) {
          entry.error = rpc.interrupted(frame.error)
            ? "Connection lost. Check your GitHub account before trying again."
            : rpc.reason(frame.error, "Unable to save GitHub account.");
        } else {
          entry.error = null;
          refreshHost(entry, expected.state);
        }
        return true;
      }
    }
    return false;
  }

  function disconnect() {
    for (const entry of byHost.values()) {
      entry.epoch++;
      entry.readKey = null;
      if (entry.saveKey) {
        entry.saveKey = null;
        entry.error = "Connection lost. Check your GitHub account before trying again.";
      }
      entry.revealed = false;
      entry.copied = false;
    }
  }

  function renderAccountChoice(entry, pinnedLogin, accounts, state, triggerKey) {
    const disabled = state.disabled;
    const open = host.isOpenSelect(triggerKey);
    const trigger = host.shared.settingsSelectTrigger({
      key: triggerKey,
      title: "GitHub account",
      valueText: pinnedLogin ? "Selected account" : "Automatic",
      open,
      disabled,
      onPress() {
        entry.visibleOption = null;
        if (open) host.closeSelect();
        else host.openSelect(triggerKey);
      },
    });

    let dropdown = null;
    if (open && !disabled) {
      const items = [
        menuItem({
          key: "github-account-option-active",
          title: "Automatic",
          detail: folder
            ? "Use the account for this host."
            : "Follow the active account in GitHub CLI.",
          wrapDetail: true,
          marked: !pinnedLogin,
          onPress: () => chooseAccount(entry, null, state),
        }),
      ];
      if (accounts.length) items.push(menuDivider());
      accounts.forEach((account, index) => {
        const detail =
          account.source === "saved" ? "Saved token" : account.active ? "Current" : "Use account";
        const visible = entry.visibleOption === account;
        items.push(
          row(
            { key: "github-account-" + index, w: "full", h: 36, gap: 6, align: "center", pl: 6 },
            [
              col({ grow: 1, minW: 0 }, [
                privateText({
                  key: "github-account-name-" + index,
                  title: "account " + (index + 1),
                  text: "@" + account.login,
                  revealed: visible,
                  onPress() {
                    entry.visibleOption = visible ? null : account;
                  },
                }),
              ]),
              col({ w: 136, shrink: false }, [
                menuItem({
                  key: "github-account-option-" + index,
                  title: detail,
                  marked: pinnedLogin === account.login,
                  onPress: () => chooseAccount(entry, account.login, state),
                }),
              ]),
            ],
          ),
        );
      });
      dropdown = anchored(
        {
          anchor: triggerKey,
          side: "bottom",
          align: "end",
          gap: 4,
          onDismiss: () => host.closeSelect(),
          focusReturn: triggerKey,
        },
        [menu({ key: triggerKey + "-menu", width: 276, label: "GitHub account" }, items)],
      );
    }

    return { trigger, dropdown };
  }

  return {
    "github.settings.accounts": {
      onShow(state) {
        syncScope(state);
        const hostName = state.section?.props?.host || "github.com";
        const entry = entryFor(hostName);
        if (
          !entry.loaded &&
          !entry.readKey &&
          state.connected &&
          (state.target || !state.hasLinks)
        ) {
          refreshHost(entry, state);
        }
      },
      onTargetChange() {
        resetAll();
      },
      onHide() {
        hideAll();
        if (host.isOpenSelect("github-account-select")) host.closeSelect();
      },
      receive,
      disconnect,
      render(state) {
        syncScope(state);
        const hostName = state.section?.props?.host || "github.com";
        const entry = entryFor(hostName);
        const hostAccounts = state.byId.get("source-control.accounts")?.value;
        const projectAccounts = state.byId.get("source-control.projectAccounts")?.value;
        const pinnedLogin = folder
          ? entry.data?.chosen?.by === "project"
            ? entry.data.chosen.login
            : undefined
          : hostAccounts &&
              typeof hostAccounts === "object" &&
              typeof hostAccounts[hostName] === "string"
            ? hostAccounts[hostName]
            : undefined;
        const hasRepoOverrides =
          !folder &&
          projectAccounts &&
          typeof projectAccounts === "object" &&
          Object.keys(projectAccounts).some((key) => key.startsWith(hostName + "/"));

        const accounts = dedupeAccounts(entry.data?.accounts ?? []);
        const logins = knownLogins(entry, pinnedLogin);
        const chosen = entry.data?.chosen ?? null;
        const unavailable = entry.data?.unavailable
          ? entry.revealed
            ? entry.data.unavailable
            : sanitizeLogins(entry.data.unavailable, logins)
          : null;
        const errorText = entry.error
          ? entry.revealed
            ? entry.error
            : sanitizeLogins(entry.error, logins)
          : null;
        const stalePin =
          !!pinnedLogin &&
          entry.loaded &&
          !accounts.some((account) => account.login === pinnedLogin);
        const hasSensitive = accounts.length > 0 || !!pinnedLogin || !!chosen?.login;
        const busy = state.disabled;
        const signedOut = entry.loaded && accounts.length === 0 && !pinnedLogin;

        let subtitle = null;
        if (chosen) {
          if (chosen.source === "saved") subtitle = "Saved token";
        } else if (signedOut) {
          subtitle = "Not signed in";
        }
        const activeAccount = accounts.find((a) => a.source === "command" && a.active) ?? null;
        const displayLogin = pinnedLogin ?? chosen?.login ?? activeAccount?.login ?? null;

        const refreshBtn = iconButton({
          key: "github-accounts-refresh",
          title: "Refresh GitHub accounts",
          symbol: "reload",
          size: 28,
          iconSize: 14,
          color: "icon-base",
          onPress:
            !state.connected || entry.readKey || entry.saveKey
              ? undefined
              : () => refreshHost(entry, state),
        });

        const resetBtn = pinnedLogin
          ? iconButton({
              key: "github-account-reset",
              title: "Use automatic GitHub account",
              symbol: "revert",
              size: 28,
              iconSize: 14,
              corner: radius.md,
              color: "icon-base",
              onPress: busy ? undefined : () => chooseAccount(entry, null, state),
            })
          : null;

        let pickerTrigger = null;
        let dropdown = null;
        if (accounts.length > 1 || pinnedLogin || (folder && accounts.length)) {
          const picker = renderAccountChoice(
            entry,
            pinnedLogin,
            accounts,
            state,
            "github-account-select",
          );
          pickerTrigger = picker.trigger;
          dropdown = picker.dropdown;
        } else if (accounts.length === 1) {
          pickerTrigger = label("Signed in", "meta", {
            color: "text-weak",
            size: 12,
            lineHeight: 17,
            shrink: false,
          });
        } else if (signedOut) {
          const loginCmd = "gh auth login --hostname " + (entry.data?.host ?? hostName);
          pickerTrigger = copyText(
            {
              text: loginCmd,
              onCopied: () => {
                entry.copied = true;
              },
            },
            [
              button({
                key: "github-copy-login",
                title: entry.copied ? "Copied" : "Copy gh auth login",
                compact: true,
                onPress: () => {},
              }),
            ],
          );
        }

        const hasSecondLine = !!subtitle || (hasSensitive && !!displayLogin);
        const rows = [
          row(
            {
              key: "github-account-row",
              w: "full",
              ...(hasSecondLine ? { minH: 54, py: 7 } : { h: 43 }),
              align: "center",
              gap: 10,
              shrink: false,
            },
            [
              row(
                {
                  grow: 1,
                  minW: 0,
                  gap: 10,
                  align: hasSecondLine ? "start" : "center",
                },
                [
                  box({ pt: hasSecondLine ? 1 : 0, shrink: false }, [
                    icon("github", "text-strong", 18),
                  ]),
                  col({ grow: 1, minW: 0, gap: 2 }, [
                    label(folder ? "GitHub account" : "GitHub", "body", {
                      size: 14,
                      lineHeight: 20,
                      color: "text-strong",
                      truncate: true,
                    }),
                    hasSensitive && displayLogin
                      ? row({ align: "center", gap: 6 }, [
                          privateText({
                            key: "github-accounts-reveal",
                            title: "GitHub account",
                            text: "@" + displayLogin,
                            revealed: entry.revealed,
                            style: "meta",
                            onPress: () => {
                              entry.revealed = !entry.revealed;
                            },
                          }),
                          subtitle
                            ? label("· " + subtitle, "meta", {
                                color: "text-weak",
                                size: 12,
                                lineHeight: 17,
                                truncate: true,
                                minW: 0,
                              })
                            : null,
                        ])
                      : subtitle
                        ? label(subtitle, "meta", {
                            color: "text-weak",
                            size: 12,
                            lineHeight: 17,
                            wrap: true,
                          })
                        : null,
                  ]),
                ],
              ),
              row({ align: "center", gap: 6, shrink: false }, [
                refreshBtn,
                resetBtn,
                pickerTrigger,
              ]),
              dropdown,
            ],
          ),
        ];

        if (signedOut) {
          rows.push(
            row({ key: "github-signed-out-guidance", w: "full", pb: 6, pl: 28, shrink: false }, [
              col({ grow: 1, minW: 0 }, [
                label("Run the copied command in a terminal, then refresh.", "meta", {
                  color: "text-weak",
                  size: 12,
                  lineHeight: 17,
                  wrap: true,
                }),
              ]),
            ]),
          );
        }

        if (stalePin) {
          rows.push(
            row(
              {
                key: "github-stale-pin",
                w: "full",
                py: 6,
                pl: 28,
                align: "center",
                gap: 10,
                shrink: false,
              },
              [
                col({ grow: 1, minW: 0 }, [
                  label(
                    "The selected GitHub account is no longer signed in. Choose another account or switch back to Automatic.",
                    "meta",
                    {
                      color: "status-warning",
                      size: 12,
                      lineHeight: 17,
                      wrap: true,
                    },
                  ),
                ]),
                button({
                  key: "github-account-use-active",
                  title: "Use Automatic",
                  compact: true,
                  disabled: busy,
                  onPress: () => chooseAccount(entry, null, state),
                }),
              ],
            ),
          );
        }

        if (hasRepoOverrides) {
          rows.push(
            row({ key: "github-repo-precedence", w: "full", pb: 6, pl: 28, shrink: false }, [
              col({ grow: 1, minW: 0 }, [
                label(
                  "Repository account overrides take priority over this host default.",
                  "meta",
                  {
                    color: "text-weak",
                    size: 12,
                    lineHeight: 17,
                    wrap: true,
                  },
                ),
              ]),
            ]),
          );
        }

        if (unavailable) {
          rows.push(
            row({ key: "github-accounts-unavailable", w: "full", pb: 6, pl: 28, shrink: false }, [
              col({ grow: 1, minW: 0 }, [
                label(unavailable, "meta", {
                  color: "status-warning",
                  size: 12,
                  lineHeight: 17,
                  wrap: true,
                }),
              ]),
            ]),
          );
        }

        if (errorText) {
          rows.push(
            box({ w: "full", pb: 6, pl: 28, shrink: false }, [
              feedback("github-accounts-error", errorText, {
                dismiss: () => {
                  entry.error = null;
                },
              }),
            ]),
          );
        }

        return col({ key: "github-accounts-section", w: "full", shrink: false }, rows);
      },
    },

    "github.settings.accountSummary": {
      onShow(state) {
        syncScope(state);
        const hostName = state.section?.props?.host || "github.com";
        const entry = entryFor(hostName);
        if (
          !entry.loaded &&
          !entry.readKey &&
          state.connected &&
          (state.target || !state.hasLinks)
        ) {
          refreshHost(entry, state);
        }
      },
      onTargetChange() {
        resetAll();
      },
      onHide() {
        hideAll();
      },
      receive,
      disconnect,
      render(state) {
        syncScope(state);
        const hostName = state.section?.props?.host || "github.com";
        const entry = entryFor(hostName);
        const chosen = entry.data?.chosen ?? null;
        const hasAccount = !!chosen?.login;
        const modeLabel = chosen
          ? chosen.by === "host"
            ? "Pinned"
            : chosen.source === "saved"
              ? "Saved token"
              : "Default"
          : entry.loaded
            ? "Not signed in"
            : hostName;

        return row(
          {
            key: "github-account-summary-row",
            w: "full",
            minH: 54,
            py: 7,
            align: "center",
            gap: 10,
            shrink: false,
          },
          [
            row({ grow: 1, minW: 0, gap: 10, align: "start" }, [
              box({ pt: 1, shrink: false }, [icon("github", "text-strong", 20)]),
              col({ grow: 1, minW: 0, gap: 2 }, [
                label("GitHub", "body", {
                  size: 14,
                  lineHeight: 20,
                  weight: 500,
                  color: "text-strong",
                  truncate: true,
                }),
                hasAccount
                  ? row({ align: "center", gap: 6 }, [
                      privateText({
                        key: "github-summary-reveal",
                        title: "GitHub account",
                        text: "@" + chosen.login,
                        revealed: entry.revealed,
                        style: "meta",
                        onPress: () => {
                          entry.revealed = !entry.revealed;
                        },
                      }),
                      label("· " + modeLabel, "meta", {
                        color: "text-weak",
                        size: 12,
                        lineHeight: 17,
                        shrink: false,
                      }),
                    ])
                  : label(modeLabel, "meta", {
                      color: "text-weak",
                      size: 12,
                      lineHeight: 17,
                      truncate: true,
                    }),
              ]),
            ]),
            row({ align: "center", gap: 6, shrink: false }, [
              button({
                key: "github-accounts-manage",
                title: "Manage",
                onPress: () => host.navigate("source-control"),
              }),
            ]),
          ],
        );
      },
    },
  };
};

module.exports.forProject = function forProject(host, project, repository) {
  if (repository?.canonicalKey?.split("/")[0] !== "github.com") return null;
  return module.exports(host, project.workspaceRoot)["github.settings.accounts"];
};
