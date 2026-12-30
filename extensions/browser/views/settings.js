const act = require("@unblock/browser");
const rpc = require("./rpc");
const ui = require("./view");
const { signInIcon } = require("./browser-sign-in");
const {
  button,
  col,
  confirmDialog,
  dialog,
  divider,
  feedback,
  iconButton,
  label,
  menuLayout,
  optionIndicator,
  radius,
  row,
  searchField,
  settingRow,
  settingsSwitch,
  virtualRows,
} = ui;

const ROW = 28;
/** Half a row at the end shows that there are more. */
const LIST = 7.5 * ROW + 2 * menuLayout.pad;
const ICONS = 16;

/** One entry for each profile, which goes by its name where the browser has several. */
const profilesOf = (sources) =>
  sources.flatMap(({ id, name, icon, profiles }) =>
    profiles.map((profile) => ({
      key: id + "\n" + profile.id,
      name,
      icon,
      detail: profiles.length > 1 ? profile.name : null,
      from: { source: id, profile: profile.id },
    })),
  );

function matching(sites, query) {
  const wanted = query
    .trim()
    .toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, "")
    .split("/")[0];
  // A browser keeps cookies of every site it ever loaded. Only a search shows them all.
  if (!wanted) return sites.filter((each) => each.signedIn);
  return sites.filter(({ site }) => site.includes(wanted) || wanted.endsWith("." + site));
}

/** A line someone picks, alone or among several. */
const choice = (key, title, multi, selected, onPress, before) =>
  row(
    {
      key,
      role: multi ? "checkbox" : "radio",
      label: title,
      selected,
      focusable: true,
      onPress,
      w: "full",
      h: ROW,
      px: menuLayout.rowPad,
      gap: 8,
      align: "center",
      shrink: false,
      radius: menuLayout.rowRadius,
      hover: "surface-hover",
    },
    [
      optionIndicator(multi, selected),
      before,
      label(title, "control", { grow: 1, minW: 0, truncate: true, color: "text-strong" }),
    ],
  );

function signIns(host) {
  let icons = "";
  let profiles = null;
  let error = null;
  let asked = new Map();
  let opened = false;
  let imported = new Set();
  /** The browser someone is importing from. */
  let form = null;
  let clearing = null;

  const ask = (command, input, then) => {
    const id = host.invoke("browser." + command, input);
    if (id) asked.set(id, then);
    return !!id;
  };

  /** Fills in the icons the other browser doesn't have, a few at a time. */
  function fetchIcons(draft) {
    const missing = matching(draft.sites, "")
      .filter((each) => !each.icon && !draft.iconless.has(each.site))
      .slice(0, ICONS)
      .map((each) => each.site);
    if (!missing.length) return;
    for (const site of missing) draft.iconless.add(site);
    ask("siteIcons", { sites: missing }, (result) => {
      if (draft !== form) return;
      const found = result?.icons ?? {};
      draft.sites = draft.sites.map((each) =>
        found[each.site] ? { ...each, icon: found[each.site] } : each,
      );
      draft.revision++;
      fetchIcons(draft);
    });
  }

  function choose() {
    const draft = form;
    draft.all = false;
    if (draft.asked) return;
    draft.asked = ask("importSites", draft.profile.from, (result, reason) => {
      draft.sites = result?.sites ?? [];
      draft.error = reason;
      draft.revision++;
      if (draft === form) fetchIcons(draft);
    });
  }

  function open() {
    if (opened) return;
    opened = ask("importSources", {}, (result, reason) => {
      error = reason;
      if (!result) return;
      icons = result.icons;
      profiles = profilesOf(result.sources);
    });
  }

  function close() {
    act("", "space", null);
    profiles = error = form = clearing = null;
    asked = new Map();
    imported = new Set();
    opened = false;
  }

  function start(profile, opener) {
    error = null;
    form = {
      profile,
      opener,
      all: true,
      asked: false,
      sites: null,
      iconless: new Set(),
      chosen: new Set(),
      query: "",
      revision: 0,
      busy: false,
      error: null,
    };
  }

  function submit() {
    const draft = form;
    const { profile } = draft;
    draft.error = null;
    const input = draft.all ? profile.from : { ...profile.from, sites: [...draft.chosen] };
    draft.busy = ask("importSignIns", input, (result, reason) => {
      draft.busy = false;
      const failed =
        reason ?? (result.imported ? null : profile.name + " doesn’t share these sign-ins.");
      if (!failed) {
        imported.add(profile.key);
        if (draft === form) form = null;
      } else if (draft === form) draft.error = failed;
      else error = failed;
    });
  }

  function clear() {
    clearing.error = null;
    const draft = clearing;
    draft.busy = ask("clearData", {}, (result, reason) => {
      draft.busy = false;
      if (result) {
        imported = new Set();
        if (draft === clearing) clearing = null;
      } else draft.error = reason;
    });
  }

  function receive(frame, unwrap) {
    const then = asked.get(frame.id);
    if (!then) return false;
    asked.delete(frame.id);
    const result = unwrap(frame);
    then(result, result ? null : rpc.reason(frame.error, "The browser didn’t answer. Try again."));
    return true;
  }

  const profileRow = (profile, i, disabled) =>
    row(
      { key: "browser-import-row-" + i, w: "full", h: 48, gap: 12, align: "center", shrink: false },
      [
        signInIcon(profile.icon, icons, 20),
        row({ grow: 1, minW: 0, gap: 6, align: "center" }, [
          label(profile.name, "setting", { shrink: false }),
          profile.detail ? label(profile.detail, "meta", { minW: 0, truncate: true }) : null,
        ]),
        imported.has(profile.key) ? label("Imported", "meta", { shrink: false }) : null,
        button({
          key: "browser-import-" + i,
          title: "Import sign-ins",
          disabled,
          onPress: () => start(profile, "browser-import-" + i),
        }),
      ],
    );

  function siteRow({ site, icon }) {
    const { chosen } = form;
    const toggle = () => {
      if (!chosen.delete(site)) chosen.add(site);
      form.revision++;
    };
    const mark = signInIcon(icon?.file, icons, 16, { site, dark: icon?.dark });
    return choice("browser-site-" + site, site, true, chosen.has(site), toggle, mark);
  }

  function siteList() {
    const draft = form;
    const shown = draft.sites ? matching(draft.sites, draft.query) : [];
    const none =
      draft.sites && !draft.error && !shown.length
        ? draft.query
          ? "No matching sites"
          : "Not signed in to any site"
        : null;
    return col({ w: "full", gap: 6, shrink: false }, [
      row({ w: "full", shrink: false }, [
        searchField({
          id: "browser-sites-search",
          name: "Search sites",
          placeholder: "Search sites",
          autoFocus: true,
          onChange: ({ text }) => {
            draft.query = text;
            draft.revision++;
          },
        }),
      ]),
      col(
        {
          key: "browser-sites",
          w: "full",
          h: LIST,
          pad: menuLayout.pad,
          clip: true,
          fill: "bg-base",
          radius: radius.panel,
          shrink: false,
        },
        [
          none
            ? row({ key: "browser-sites-none", w: "full", h: "full", center: true }, [
                label(none, "meta"),
              ])
            : virtualRows(
                { instantHeight: true },
                {
                  key: "browser-sites-list",
                  count: shown.length,
                  estimatedRowHeight: ROW,
                  version: [draft.profile.key, draft.query, draft.revision],
                  rowKey: (i) => "browser-site-" + shown[i].site,
                  renderRow: (i) => siteRow(shown[i]),
                },
              ),
        ],
      ),
    ]);
  }

  function importDialog(state) {
    const { profile, all, chosen, busy } = form;
    const count = all ? 0 : chosen.size;
    const every = () => {
      form.all = true;
    };
    return dialog(
      {
        key: "browser-import",
        title: "Import from " + [profile.name, profile.detail].filter(Boolean).join(" · "),
        leadingHeader: signInIcon(profile.icon, icons, 18),
        width: 400,
        maxH: state.height,
        scrollY: true,
        focusReturn: form.opener,
        onDismiss: () => {
          form = null;
        },
        submit: {
          title: count ? `Import ${count} site${count > 1 ? "s" : ""}` : "Import",
          disabled: state.disabled || busy || !(all || count),
          onPress: submit,
        },
      },
      [
        form.error ? feedback("browser-import-error", form.error) : null,
        col(
          {
            role: "radiogroup",
            label: "Sites",
            ml: -menuLayout.rowPad,
            mr: -menuLayout.rowPad,
            shrink: false,
          },
          [
            choice("browser-import-all", "All sites", false, all, every),
            choice("browser-import-some", "Only sites I choose", false, !all, choose),
          ],
        ),
        all ? null : siteList(),
      ],
    );
  }

  const clearDialog = (state) =>
    confirmDialog({
      key: "browser-clear",
      title: "Clear cookies and site data?",
      message:
        clearing.error ??
        (state.spaceLayer === "space"
          ? `This signs you out of every site in ${state.spaceName}. Other spaces keep their sign-ins.`
          : "This signs you out of every site in Unblock. Your other browsers keep their sign-ins."),
      confirmTitle: "Clear",
      focusReturn: "browser-clear-data",
      disabled: clearing.busy,
      confirmDisabled: state.disabled,
      onCancel: () => {
        clearing = null;
      },
      onConfirm: clear,
    });

  return {
    localOnly: true,
    onShow(state) {
      // Each space has a browser of its own, so all of them together have none to import into.
      if (!state.connected || state.machineDefaults || opened) return;
      const space = state.otherSpace
        ? host.spaceChoices().find(({ id }) => id === state.spaceId)
        : null;
      act("", "space", space && { current: state.activeSpace.id, id: space.id, path: space.path });
      open();
    },
    pending: (state) => !state.machineDefaults && !profiles && asked.size > 0,
    onScopeChange: close,
    onTargetChange: close,
    onHide: close,
    receive,
    disconnect: close,
    render: (state) =>
      state.machineDefaults
        ? []
        : [
            col({ key: "browser-imports", w: "full", pt: 12, shrink: false }, [
              divider(),
              col({ w: "full", py: 12, shrink: false }, [
                error
                  ? feedback("browser-sign-ins-error", error, {
                      dismiss: () => {
                        error = null;
                      },
                    })
                  : null,
                profiles?.length === 0
                  ? label("No other browser on this computer", "meta", {
                      key: "browser-sign-ins-none",
                    })
                  : null,
                ...(profiles ?? []).map((profile, i) => profileRow(profile, i, state.disabled)),
              ]),
              divider(),
              col({ w: "full", pt: 12, shrink: false }, [
                settingRow({ title: "Cookies and site data" }, [
                  button({
                    key: "browser-clear-data",
                    title: "Clear",
                    compact: false,
                    disabled: state.disabled,
                    onPress: () => {
                      clearing = { busy: false, error: null };
                    },
                  }),
                ]),
              ]),
            ]),
            form ? importDialog(state) : null,
            clearing ? clearDialog(state) : null,
          ],
  };
}

module.exports = function createBrowserSettingsViews(host) {
  return { "browser.settings.signIns": signIns(host) };
};

/** Whether a project's agents can use the browser, on each machine that has the project. */
module.exports.forProject = function forProject(instances, invoke, unwrap) {
  const [first] = instances;
  let access = null;
  let before = null;
  let error = null;
  let asked = invoke(first.target, "browser.projectAccess", { projectId: first.id });

  function set(agents) {
    before = access;
    access = { ...access, agents };
    asked = null;
    for (const { target, id } of instances) {
      const sent = invoke(target, "browser.projectAccess", { projectId: id, agents });
      asked ??= sent;
    }
  }

  return {
    /** A machine whose Unblock is older has no answer. */
    known: () => access !== null,
    receive(frame) {
      if (!asked || frame.id !== asked) return false;
      asked = null;
      const result = unwrap(frame, first.target);
      if (result) access = result;
      else if (before) {
        access = before;
        error = rpc.reason(frame.error, "Couldn’t save the project’s browser access.");
      }
      return true;
    },
    render(state) {
      if (error) {
        return feedback("project-browser-error", error, {
          dismiss: () => {
            error = null;
          },
        });
      }
      const { disabled } = state;
      const checked = access.agents ?? access.setting;
      return settingRow({ title: "Agents can use the browser" }, [
        access.agents !== null
          ? iconButton({
              key: "project-browser-reset",
              title: "Reset to default (" + (access.setting ? "On" : "Off") + ")",
              symbol: "revert",
              onPress: disabled ? undefined : () => set(null),
            })
          : null,
        settingsSwitch({
          key: "project-browser",
          title: "Agents can use the browser",
          checked,
          disabled,
          onPress: () => set(checked === access.setting ? !checked : null),
        }),
      ]);
    },
  };
};
