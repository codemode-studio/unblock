const rpc = require("./rpc");
const ui = require("./view");
const { signInIcon } = require("./browser-sign-in");
const {
  button,
  col,
  divider,
  feedback,
  iconButton,
  label,
  radius,
  row,
  searchField,
  selection,
  settingRow,
  settingsSwitch,
  virtualRows,
} = ui;

const HEIGHT = 440;
const LIST = 188;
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
  if (!wanted) return sites.filter((each) => each.signedIn || each.imported);
  return sites.filter(({ site }) => site.includes(wanted) || wanted.endsWith("." + site));
}

function signIns(host) {
  let icons = "";
  let profiles = null;
  let selected = null;
  let sites = new Map();
  let query = "";
  let revision = 0;
  let error = null;
  let asked = new Map();
  let fetched = false;
  const iconless = new Set();

  const ask = (command, input, then) => {
    const id = host.invoke("browser." + command, input);
    if (id) asked.set(id, then);
  };

  function read(profile) {
    ask("importSites", profile.from, (result, reason) => {
      if (result) {
        sites.set(profile.key, result.sites);
        fetchIcons(profile);
      } else {
        error = reason;
        sites.set(profile.key, []);
      }
      revision++;
    });
  }

  /** Fills in the icons the other browser doesn't have, a few at a time. */
  function fetchIcons(profile) {
    const missing = matching(sites.get(profile.key) ?? [], "")
      .filter((each) => !each.icon && !iconless.has(each.site))
      .slice(0, ICONS)
      .map((each) => each.site);
    if (!missing.length) return;
    for (const site of missing) iconless.add(site);
    ask("siteIcons", { sites: missing }, (result) => {
      const found = result?.icons ?? {};
      sites.set(
        profile.key,
        sites
          .get(profile.key)
          .map((each) => (found[each.site] ? { ...each, icon: found[each.site] } : each)),
      );
      revision++;
      fetchIcons(profile);
    });
  }

  function select(profile) {
    selected = profile;
    query = "";
    revision++;
    if (!sites.has(profile.key)) read(profile);
  }

  function open() {
    if (fetched) return;
    fetched = true;
    ask("importSources", {}, (result, reason) => {
      if (!result) {
        error = reason;
        return;
      }
      icons = result.icons;
      profiles = profilesOf(result.sources);
      if (profiles.length) select(profiles[0]);
    });
  }

  function close() {
    profiles = selected = error = null;
    sites = new Map();
    asked = new Map();
    query = "";
    fetched = false;
    iconless.clear();
  }

  /** Marks the sites at once. A sign-in comes from one browser, so the others let go of it. */
  function mark(names, profile, imported) {
    for (const [key, list] of sites) {
      sites.set(
        key,
        list.map((each) =>
          names.has(each.site) ? { ...each, imported: imported && key === profile.key } : each,
        ),
      );
    }
    revision++;
  }

  function change(names, imported) {
    const profile = selected;
    const before = sites;
    sites = new Map(sites);
    error = null;
    mark(new Set(names), profile, imported);
    const undo = (reason) => {
      error = reason;
      const were = new Map(before.get(profile.key).map((each) => [each.site, each.imported]));
      for (const name of names) mark(new Set([name]), profile, were.get(name) ?? false);
    };
    if (!imported) {
      ask("removeSignIns", { sites: names }, (result, reason) => {
        if (!result) undo(reason);
      });
      return;
    }
    ask("importSignIns", { ...profile.from, sites: names }, (result, reason) => {
      if (!result) undo(reason);
      else if (!result.imported) undo(profile.name + " doesn’t share these sign-ins.");
    });
  }

  function receive(frame, unwrap) {
    const then = asked.get(frame.id);
    if (!then) return false;
    asked.delete(frame.id);
    const result = unwrap(frame);
    then(result, result ? null : rpc.reason(frame.error, "Couldn’t read the other browser."));
    return true;
  }

  function profileRow(profile) {
    const chosen = profile === selected;
    const count = sites.get(profile.key)?.filter((each) => each.imported).length;
    return row(
      {
        key: "browser-profile-" + profile.key,
        role: "tab",
        label: [profile.name, profile.detail].filter(Boolean).join(", "),
        selected: chosen,
        focusable: true,
        onPress: () => select(profile),
        w: "full",
        h: profile.detail ? 48 : 36,
        px: 10,
        gap: 10,
        align: "center",
        shrink: false,
        radius: radius.lg,
        hover: chosen ? undefined : "surface-hover",
      },
      [
        selection("browser-profiles", chosen, radius.lg, false),
        signInIcon(profile.icon, icons, 18),
        col({ grow: 1, minW: 0, gap: 2 }, [
          label(profile.name, "control", { truncate: true, color: "text-strong" }),
          profile.detail ? label(profile.detail, "meta", { truncate: true }) : null,
        ]),
        count ? label(String(count), "meta", { shrink: false }) : null,
      ],
    );
  }

  const siteRow = ({ site, icon, imported }, disabled) =>
    row({ w: "full", h: 36, px: 10, gap: 10, align: "center", shrink: false }, [
      signInIcon(icon?.file, icons, 16, { site, dark: icon?.dark }),
      label(site, "control", { grow: 1, minW: 0, truncate: true, color: "text-strong" }),
      settingsSwitch({
        key: "browser-site-" + site,
        title: site,
        checked: imported,
        disabled,
        onPress: () => change([site], !imported),
      }),
    ]);

  function siteList(disabled) {
    const known = sites.get(selected.key);
    const shown = known ? matching(known, query) : [];
    const all = shown.length > 0 && shown.every((each) => each.imported);
    const none =
      known && !shown.length ? (query ? "No matching sites" : "Not signed in to any site") : null;
    return col({ grow: 1, minW: 0, h: "full" }, [
      row({ w: "full", h: 48, pl: 10, pr: 10, gap: 8, align: "center", shrink: false }, [
        searchField(
          {
            id: "browser-sites-search-" + selected.key,
            name: "Search sites",
            placeholder: "Search sites",
            onChange: ({ text }) => {
              query = text;
              revision++;
            },
          },
          null,
          true,
        ),
        button({
          key: "browser-sites-all",
          title: all ? "Turn all off" : "Turn all on",
          compact: true,
          disabled: disabled || !shown.length,
          onPress: () =>
            change(
              shown.filter((each) => each.imported === all).map((each) => each.site),
              !all,
            ),
        }),
      ]),
      divider(),
      none
        ? row({ key: "browser-sites-none", w: "full", grow: 1, center: true }, [
            label(none, "meta"),
          ])
        : col({ key: "browser-sites", w: "full", grow: 1, minH: 0, clip: true }, [
            virtualRows(
              { instantHeight: true },
              {
                key: "browser-sites-list",
                count: shown.length,
                estimatedRowHeight: 36,
                version: [selected.key, query, revision, disabled],
                rowKey: (i) => "browser-site-row-" + shown[i].site,
                renderRow: (i) => siteRow(shown[i], disabled),
              },
            ),
          ]),
    ]);
  }

  return {
    localOnly: true,
    onShow(state) {
      if (state.connected) open();
    },
    pending: () => !profiles && asked.size > 0,
    onScopeChange: close,
    onTargetChange: close,
    onHide: close,
    receive,
    disconnect: close,
    render: (state) => [
      error
        ? col({ key: "browser-sign-ins-problem", w: "full", pb: 8, shrink: false }, [
            feedback("browser-sign-ins-error", error, {
              dismiss: () => {
                error = null;
              },
            }),
          ])
        : null,
      profiles?.length === 0
        ? label("No other browser on this computer", "meta", { key: "browser-sign-ins-none" })
        : null,
      selected
        ? col(
            {
              key: "browser-sign-ins",
              w: "full",
              h: HEIGHT,
              mt: 12,
              shrink: false,
              shadow: "raised",
              fill: "bg-base",
              radius: radius.panel,
            },
            [
              row({ w: "full", h: "full", radius: radius.panel, clip: true }, [
                col(
                  {
                    key: "browser-profiles",
                    w: LIST,
                    h: "full",
                    shrink: false,
                    pad: 8,
                    gap: 2,
                    scrollY: true,
                  },
                  profiles.map(profileRow),
                ),
                divider({ vertical: true }),
                siteList(state.disabled),
              ]),
            ],
          )
        : null,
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
