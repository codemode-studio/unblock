// The button's states, the release notes card, the dialog and the capsule follow T3 Code
// (https://github.com/pingdotgg/t3code), apps/web/src/components/sidebar/ at commit b8dbec2cb.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration-shared/LICENSE-T3CODE.

const view = require("./view");
const { ago } = require("./time");
const { anchored, box, button, col, dialog, divider, hoverIntent, icon, iconButton } = view;
const { label, openUrl, popover, progressRing, radius, rich, row, spin, toolbarLayout } = view;

const SIZE = toolbarLayout.size;
const CARD_OPENS = 300;
const CARD_CLOSES = 150;
const SLOW_AFTER = 3 * 60 * 1000;
const RELEASES = "https://github.com/codemode-studio/unblock/releases";
const ended = ({ status }) => status === "done" || status === "failed";

const plural = (count, word) => count + " " + word + (count === 1 ? "" : "s");

function elapsed(since) {
  const minutes = Math.floor((Date.now() - since) / 60_000);
  return minutes < 1 ? null : minutes + "m";
}

function link(key, url, title) {
  return openUrl({ key, url }, [
    row(
      {
        role: "link",
        label: title,
        align: "center",
        gap: 4,
        radius: radius.sm,
        hover: "surface-hover",
      },
      [label(title, "meta", { color: "text-weak" }), icon("open-file", "icon-weak", 12)],
    ),
  ]);
}

const dated = ({ version, releasedAt }) => {
  const at = Date.parse(releasedAt);
  return Number.isFinite(at) ? version + " · " + ago(at) : version;
};

function bullet({ label: name, text }) {
  const style = { size: 13, lineHeight: 19, color: "text-strong" };
  return row({ w: "full", gap: 8, align: "start", shrink: false }, [
    label("•", "prose", { ...style, color: "text-weaker" }),
    rich(name ? [{ text: name + ".", weight: 600 }, " " + text] : [text], {
      ...style,
      grow: 1,
      minW: 0,
      wrap: true,
    }),
  ]);
}

function release(note, offered) {
  return col({ w: "full", gap: 6, shrink: false }, [
    note.version === offered
      ? null
      : label(dated(note), "meta", { weight: 500, color: "text-weak" }),
    ...note.items.map(bullet),
    note.footer
      ? label(note.footer, "prose", {
          weight: 600,
          color: "text-strong",
          wrap: true,
        })
      : null,
    note.url
      ? link("release-" + note.version, note.url, note.stats ?? "View release on GitHub")
      : null,
  ]);
}

function releaseNotes({ phase, available, notes, olderReleases }) {
  const offered = notes.find(({ version }) => version === available.version);
  return [
    col({ w: "full", gap: 2, shrink: false }, [
      label(
        phase === "ready"
          ? "Update ready to install"
          : phase === "preparing"
            ? "Downloading update"
            : "Update ready to download",
        "card",
      ),
      label(dated(offered ?? available), "meta"),
    ]),
    col({ w: "full", gap: 16, shrink: false }, [
      ...notes.map((note) => release(note, available.version)),
      olderReleases
        ? link("older-releases", RELEASES, plural(olderReleases, "older release") + " on GitHub")
        : null,
    ]),
  ];
}

const onDisc = (glyph) =>
  box({ w: 16, h: 16 }, [
    glyph,
    box({ pin: { top: -2, right: -2 }, w: 6, h: 6, radius: 3, fill: "accent" }),
  ]);

const readyIcon = () =>
  box({ w: 16, h: 16 }, [
    icon("reload", "icon-strong", 16),
    row(
      {
        pin: { bottom: -4, right: -4 },
        w: 10,
        h: 10,
        radius: 5,
        center: true,
        fill: "surface-inverse",
      },
      [icon("check", "text-on-inverse", 8)],
    ),
  ]);

const ringed = (percent) =>
  box({ w: SIZE, h: SIZE }, [
    box({ pin: { top: 0, left: 0 }, w: SIZE, h: SIZE }, [
      progressRing({ fraction: Math.min(1, Math.max(0, (percent ?? 0) / 100)) }),
    ]),
    row({ w: SIZE, h: SIZE, center: true }, [icon("update", "icon-strong", 16)]),
  ]);

/** How much of its download a machine has. Unpacking comes after it and reports none. */
const downloaded = ({ step, percent }) => (step === "unpack" ? 100 : percent);

const turning = () =>
  row({ w: SIZE, h: SIZE, center: true, shrink: false }, [
    spin({ id: "update-turning", active: true }, [icon("reload", "icon-strong", 16)]),
  ]);

const secondsLeft = ({ restartAt }) =>
  restartAt ? Math.max(0, Math.ceil((restartAt - Date.now()) / 1000)) : null;

function detail(name, status, color, error) {
  return col({ w: "full", gap: 2, shrink: false }, [
    row({ w: "full", align: "center", gap: 12 }, [
      label(name, "control", { grow: 1, minW: 0, truncate: true, color: "text-strong" }),
      label(status, "meta", { shrink: false, tabular: true, color }),
    ]),
    error ? label(error, "meta", { wrap: true, color: "text-weak" }) : null,
  ]);
}

function table(rows) {
  const cell = (content, props) => col({ minW: 0, ...props }, content);
  const line = (key, name, app, running) =>
    row({ key, w: "full", gap: 16, align: "start", shrink: false }, [
      cell(name, { w: 180, shrink: false }),
      cell(app, { grow: 1 }),
      cell(running, { shrink: false }),
    ]);
  return col({ w: "full", gap: 8, shrink: false }, [
    line("update-columns", [label("Machine", "meta")], [label("Unblock", "meta")], []),
    ...rows.flatMap(({ name, title, app, note, running }) => [
      divider(),
      line(
        "update-row-" + name,
        [label(title, "control", { truncate: true, color: "text-strong" })],
        [
          label(app, "control", { truncate: true, color: "text-strong" }),
          note ? label(note, "meta") : null,
        ],
        [
          running
            ? label(running + " running", "control", { color: "status-warning", tabular: true })
            : null,
        ],
      ),
    ]),
  ]);
}

module.exports = function updates({ subscribe, unsubscribe, invoke, active, openAbout, confirm }) {
  let state = null;
  let everything = null;
  let stateKey = null;
  let machinesKey = null;
  let pending = null;
  let quit = false;
  let details = false;
  let skippedOpen = false;
  let dismissedFailure = null;
  let clock = null;
  const card = { open: false, over: new Set(), timer: null };

  const offered = () =>
    state && !["unsupported", "restarting"].includes(state.phase) ? state.available?.version : null;
  const others = () => (everything?.machines ?? []).filter(({ version }) => version);
  const run = () => everything?.run;

  function closeCard() {
    clearTimeout(card.timer);
    card.open = false;
    card.over.clear();
  }

  function over(part, inside) {
    if (inside) card.over.add(part);
    else card.over.delete(part);
    clearTimeout(card.timer);
    card.timer = setTimeout(
      () => {
        card.open = card.over.size > 0;
      },
      inside ? CARD_OPENS : CARD_CLOSES,
    );
  }

  function take(next) {
    state = next;
    if (state?.phase === "restarting" && state.window) quit = true;
  }

  function takeEverything(next) {
    const counting = !!everything?.run?.restartAt;
    everything = next;
    const { run: now } = next ?? {};
    const every = now?.restartAt
      ? 1000
      : now?.machines.some((machine) => !ended(machine))
        ? 30_000
        : 0;
    if (clock?.every !== every) {
      clearInterval(clock?.timer);
      clock = every ? { every, timer: setInterval(() => {}, every) } : null;
    }
    // An open popover would take the first click on Later.
    if (!now || (now.restartAt && !counting)) details = false;
  }

  function call(command, input = {}) {
    pending = { command, key: invoke(command, input) };
  }

  function dismiss() {
    invoke("updater.dismiss", {});
  }

  function ask() {
    closeCard();
    skippedOpen = false;
    invoke("updater.checkMachines", {});
    confirm();
  }

  /** What the button does now, which the palette offers too. */
  function step() {
    if (!state || pending || run()) return null;
    const version = offered();
    if (state.phase === "preparing" || state.phase === "checking" || state.phase === "restarting")
      return null;
    if (others().length) {
      const count = others().length + (version ? 1 : 0);
      return { title: "Update " + plural(count, "machine"), run: ask };
    }
    if (state.phase === "ready") return { title: "Restart to update", run: ask };
    if (version)
      return { title: "Download version " + version, run: () => call("updater.prepare") };
    if (state.phase === "idle")
      return { title: "Check for updates", run: () => call("updater.check") };
    return null;
  }

  function tip() {
    if (state.phase === "checking") return "Checking for updates…";
    if (state.phase === "preparing") {
      const percent = downloaded(state);
      return percent == null ? "Downloading update" : "Downloading update (" + percent + "%)";
    }
    if (state.error) return state.error + " Click to retry.";
    return step()?.title;
  }

  function control() {
    if (!state) return null;
    const { phase, error } = state;
    const version = offered();
    const several = others().length > 0;
    const checking = phase === "checking";
    if (!several && !version && !checking && !error) return null;
    if (phase === "unsupported" && !several) return null;
    const title = checking ? "Checking for updates…" : (step()?.title ?? tip());
    if (!several && !version) {
      return iconButton({
        key: "update",
        title,
        tooltip: tip(),
        symbol: "reload",
        spinning: checking,
        onPress: step()?.run,
      });
    }
    const glyph =
      phase === "preparing"
        ? ringed(downloaded(state))
        : several
          ? icon("update-all", "icon-strong", 16)
          : checking
            ? spin({ id: "update-checking", active: true }, [icon("reload", "icon-strong", 16)])
            : phase === "ready"
              ? readyIcon()
              : onDisc(icon("update", "icon-strong", 16));
    const act = step()?.run;
    const face = row(
      {
        key: "update",
        role: "button",
        label: title,
        ...(act ? { onPress: act, focusable: true, hoverTransition: 0.1 } : { disabled: true }),
        w: SIZE,
        h: SIZE,
        center: true,
        shrink: false,
        radius: SIZE / 2,
        fill: "surface-hover",
        hover: "surface-press",
        press: "surface-press",
      },
      [glyph],
    );
    const noted = version && state.notes?.length > 0 && !error;
    return noted
      ? hoverIntent({ id: "update", onHover: ({ inside }) => over("button", inside) }, [face])
      : view.tooltip({ text: tip() }, [face]);
  }

  function hoverCard() {
    if (!card.open || run() || !offered() || !state.notes?.length || state.error) return null;
    return anchored({ key: "update-card", anchor: "update", side: "top", align: "end", gap: 6 }, [
      hoverIntent({ id: "update-notes", onHover: ({ inside }) => over("card", inside) }, [
        popover(
          { key: "update-notes", label: "Release notes", width: 360, maxH: 480, scrollY: true },
          [col({ w: "full", gap: 12, shrink: false }, releaseNotes(state))],
        ),
      ]),
    ]);
  }

  const gettingHere = (now) =>
    !!now.version && !state?.error && !["ready", "restarting"].includes(state?.phase);

  /** How much of every download of the run arrived, or null once none is left. */
  function downloading(now) {
    const local = gettingHere(now);
    if (!local && !now.machines.some(({ status }) => status === "downloading")) return null;
    const parts = now.machines.map(({ status, percent }) =>
      status === "downloading" ? (percent ?? 0) : 100,
    );
    if (now.version) parts.push(local ? (downloaded(state ?? {}) ?? 0) : 100);
    return Math.floor(parts.reduce((sum, part) => sum + part, 0) / parts.length);
  }

  function capsuleOf(now) {
    const seconds = secondsLeft(now);
    if (state?.phase === "restarting") return { text: "Restarting…", glyph: turning() };
    if (now.active && seconds !== null)
      return { text: "Restart in", figure: seconds + "s", act: "Later", run: dismiss };
    const busy = now.machines.filter((machine) => !ended(machine));
    const slowest = busy.toSorted((a, b) => a.startedAt - b.startedAt)[0];
    const percent = now.active ? downloading(now) : null;
    if (slowest && Date.now() - slowest.startedAt >= SLOW_AFTER)
      return {
        text: slowest.label,
        figure: elapsed(slowest.startedAt),
        color: "status-warning",
        glyph: percent === null ? turning() : ringed(percent),
      };
    if (percent !== null)
      return {
        text: "Downloading",
        figure: percent ? percent + "%" : null,
        glyph: ringed(percent),
      };
    if (now.active)
      return {
        text: busy.length
          ? "Restarting " + (busy.length === 1 ? busy[0].label : plural(busy.length, "machine"))
          : "Updating…",
        glyph: turning(),
      };
    const failed = now.machines.filter(({ status }) => status === "failed");
    return {
      text: failed.length === 1 ? failed[0].label + " failed" : failed.length + " failed",
      color: "status-danger",
      act: "Retry",
      run: () => call("updater.update", { only: failed.map(({ name }) => name) }),
    };
  }

  function here(now) {
    const seconds = secondsLeft(now);
    if (state?.phase === "restarting") return "restarting";
    if (seconds !== null) return "restarts in " + seconds + "s";
    if (gettingHere(now)) {
      const percent = downloaded(state ?? {});
      return "downloading" + (percent == null ? "" : " " + percent + "%");
    }
    return "restarts last";
  }

  function capsule(now) {
    const { text, figure, color = "text-strong", glyph, act, run: press } = capsuleOf(now);
    const failed = !now.active;
    return row(
      {
        key: "update",
        minW: 0,
        shrink: true,
        h: SIZE,
        align: "center",
        radius: SIZE / 2,
        fill: details ? "surface-press" : "surface-hover",
      },
      [
        row(
          {
            key: "update-details",
            role: "button",
            label: figure ? text + " " + figure : text,
            focusable: true,
            onPress: () => {
              details = !details;
            },
            minW: 0,
            shrink: true,
            h: "full",
            pl: glyph ? 0 : 12,
            gap: 2,
            pr: act ? 4 : 12,
            align: "center",
            radius: SIZE / 2,
            hover: "surface-hover",
          },
          [
            glyph,
            label(text, "meta", { minW: 0, shrink: true, truncate: true, color }),
            figure ? label(figure, "meta", { pl: 2, shrink: false, tabular: true, color }) : null,
          ],
        ),
        act
          ? row(
              {
                key: "update-action",
                role: "button",
                label: act,
                focusable: true,
                onPress: press,
                h: "full",
                pl: 6,
                pr: 12,
                shrink: false,
                align: "center",
                radius: SIZE / 2,
                hover: "surface-hover",
              },
              [
                rich([{ text: act, underline: true }], {
                  size: 12,
                  lineHeight: 16,
                  color: "text-strong",
                }),
              ],
            )
          : null,
        details
          ? popover(
              {
                key: "update-run",
                anchor: "update",
                side: "top",
                align: "end",
                width: 280,
                label: "Update progress",
                focusReturn: "update-details",
                onDismiss: () => {
                  details = false;
                },
              },
              [
                now.version ? detail("This app", here(now)) : null,
                ...now.machines.map(({ label: name, status, startedAt, percent, error }) =>
                  detail(
                    name,
                    ended({ status })
                      ? status
                      : [status, percent == null ? elapsed(startedAt) : percent + "%"]
                          .filter(Boolean)
                          .join(" "),
                    status === "failed" ? "status-danger" : undefined,
                    error,
                  ),
                ),
                failed
                  ? row({ w: "full", justify: "end" }, [
                      button({
                        key: "update-dismiss",
                        title: "Dismiss",
                        compact: true,
                        quiet: true,
                        onPress: dismiss,
                      }),
                    ])
                  : null,
              ],
            )
          : null,
      ],
    );
  }

  function skipped(rows) {
    if (!rows.length) return null;
    return col({ w: "full", gap: 4, shrink: false }, [
      row(
        {
          key: "update-skipped",
          role: "button",
          label: rows.length + " skipped",
          focusable: true,
          align: "center",
          gap: 4,
          radius: radius.sm,
          hover: "surface-hover",
          onPress: () => {
            skippedOpen = !skippedOpen;
          },
        },
        [
          icon(skippedOpen ? "down" : "right", "icon-weak", 12),
          label(rows.length + " skipped", "meta"),
        ],
      ),
      ...(skippedOpen
        ? rows.map(({ name, label: title, skipped: why }) =>
            row({ key: "update-skipped-" + name, w: "full", gap: 12, pl: 16, align: "start" }, [
              label(title, "meta", { w: 120, shrink: false, truncate: true }),
              label(why, "meta", { grow: 1, minW: 0, wrap: true }),
            ]),
          )
        : []),
    ]);
  }

  return {
    follow() {
      const loaded = active();
      if (loaded && !stateKey) stateKey = subscribe("updater.state", { window: true });
      if (loaded && !machinesKey) machinesKey = subscribe("updater.machines", {});
      if (loaded || !stateKey) return;
      unsubscribe(stateKey);
      if (machinesKey) unsubscribe(machinesKey);
      stateKey = machinesKey = null;
      take(null);
      takeEverything(null);
    },
    receive(frame) {
      const latest = frame.chunk && Array.isArray(frame.result) ? frame.result.at(-1)?.item : null;
      if (stateKey && frame.id === stateKey) {
        if (latest) take(latest);
        else if (!frame.chunk) stateKey = null;
        return true;
      }
      if (machinesKey && frame.id === machinesKey) {
        if (latest) takeEverything(latest);
        return true;
      }
      if (pending && frame.id === pending.key) {
        const { command } = pending;
        pending = null;
        if (frame.error) openAbout();
        else if (command !== "updater.update" && frame.result) take(frame.result);
        return true;
      }
      return false;
    },
    disconnect() {
      stateKey = machinesKey = pending = null;
      closeCard();
      take(null);
      takeEverything(null);
    },
    state: () => state,
    takeQuit() {
      const asked = quit;
      quit = false;
      return asked;
    },
    step,
    /** The progress of a run, in place of the button. */
    capsule: () => (run() ? capsule(run()) : null),
    button: () => [control(), hoverCard()],
    dialog({ height }, { threads, close }) {
      const version = offered();
      const targets = others();
      const checking = !!everything?.checking;
      const missed = (everything?.machines ?? []).filter((machine) => machine.skipped);
      const working = (machine) =>
        threads.filter((thread) => thread.working && (thread.machine ?? null) === machine).length;
      const rows = [
        ...(version
          ? [
              {
                name: "",
                title: everything?.here ?? "This machine",
                app: "This app",
                note: targets.length ? "restarts last" : null,
                running: working(null),
              },
            ]
          : []),
        ...targets.map((target) => ({
          name: target.name,
          title: target.label,
          app: target.version,
          running: working(target.name),
        })),
      ];
      const alone = version && !targets.length;
      const running = rows.reduce((sum, each) => sum + each.running, 0);
      const title = alone
        ? "Install update " + version + " and restart Unblock?"
        : rows.length
          ? "Update " + plural(rows.length, "machine") + "?"
          : checking
            ? "Checking for updates…"
            : missed.length
              ? "Nothing to update"
              : "Up to date";
      const noted = version && state.notes?.length > 0;
      const body = [
        rows.length && !alone ? table(rows) : null,
        skipped(missed),
        ...(noted
          ? [
              alone && !missed.length ? null : divider(),
              col(
                { key: "update-dialog-notes", w: "full", gap: 12, shrink: false },
                releaseNotes(state),
              ),
            ]
          : []),
      ].filter(Boolean);
      return dialog(
        {
          key: "update-dialog",
          title,
          subtitle: version && !alone ? "Unblock " + version : undefined,
          width: 560,
          maxH: Math.min(720, height - 80),
          scrollY: true,
          hideClose: true,
          focusReturn: "update",
          onDismiss: close,
          footerLeft: running
            ? label(
                plural(running, "running thread") +
                  " will be interrupted and can resume after the restart.",
                "meta",
                { grow: 1, minW: 0, wrap: true },
              )
            : null,
          footer: [
            view.menuRow({ id: "update-cancel", autoFocus: true }, [
              button({ key: "update-cancel", title: "Cancel", compact: true, onPress: close }),
            ]),
            button({
              key: "update-confirm",
              title: "Update",
              compact: true,
              primary: true,
              disabled: !rows.length || !!pending,
              onPress: () => {
                close();
                if (alone && state.phase === "ready") call("updater.restart");
                else call("updater.update");
              },
            }),
          ],
        },
        body,
      );
    },
    toasts() {
      const { outcome } = everything ?? {};
      const items = [];
      if (outcome) {
        const count = outcome.updated.length;
        const updated = [
          outcome.version ? "this app" : null,
          count ? plural(count, "machine") : null,
        ].filter(Boolean);
        const failures = outcome.failed.length > 0;
        items.push({
          key: "update-outcome",
          tone: failures ? "error" : "success",
          ...(failures ? {} : { seconds: 8 }),
          title: updated.length ? "Updated " + updated.join(" and ") : "Update failed",
          message: outcome.failed.map(({ label: name, reason }) => name + ": " + reason).join("\n"),
          dismiss,
        });
      }
      const { failed, available, current } = state ?? {};
      if (failed && failed.version === available?.version && failed.version !== dismissedFailure) {
        items.push({
          key: "update-failed",
          tone: "error",
          title: "Update did not apply",
          message: "Unblock is still on " + current?.version + ". " + failed.reason,
          dismiss: () => {
            dismissedFailure = failed.version;
          },
        });
      }
      return items;
    },
  };
};
