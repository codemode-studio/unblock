// What the sidebar says about agent updates, and when, follows T3 Code
// (https://github.com/pingdotgg/t3code), apps/web/src/components/ProviderUpdateLaunchNotification.logic.ts
// and sidebar/SidebarProviderUpdatePill.tsx at commit b8dbec2cb.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

const {
  icon,
  iconButton,
  label,
  lead,
  radius,
  row,
  sidebarLayout,
  spin,
  tooltip,
} = require("./view");

const SUCCESS_STAYS = 3000;

const statusOf = (agent) => agent?.update?.status;
const isUpdating = (agent) => ["queued", "running"].includes(statusOf(agent));

/** The agents one press updates, each program once. */
const updatable = (list) =>
  list.filter((agent) => agent.canUpdate && !agent.sameProgramAs && !isUpdating(agent));

/** The agents with a new version someone here can install, now or along with the system. */
const offered = (list, automatic) =>
  list.filter(
    (agent) => (agent.system && agent.latest) || (!automatic && updatable([agent]).length > 0),
  );

const offerKey = ({ id, latest }) => id + "@" + latest;
const endKey = ({ id, update }) => id + ":" + update.status + ":" + update.finishedAt;
const hasEnded = (agent) => ["failed", "unchanged", "succeeded"].includes(statusOf(agent));
const counted = (list, one, several) => (list.length === 1 ? one(list[0]) : several(list.length));

/** The sidebar's line above its footer. It opens Settings → Providers, where the updates are. */
function createNotice({ open, automatic }) {
  let list = null;
  let followed = false;
  let hidden = new Set();
  const ended = new Set();
  const leaving = new Map();

  function take(next) {
    if (!next) {
      list = null;
      return;
    }
    const first = !followed;
    followed = true;
    list = next;
    for (const agent of list.filter(hasEnded)) {
      const key = endKey(agent);
      if (first) ended.add(key);
      else if (statusOf(agent) === "succeeded" && !ended.has(key) && !leaving.has(key)) {
        leaving.set(
          key,
          setTimeout(() => {
            leaving.delete(key);
            ended.add(key);
          }, SUCCESS_STAYS),
        );
      }
    }
  }

  const dismissing = (agents) => () => agents.forEach((agent) => ended.add(endKey(agent)));

  function current() {
    if (!list) return null;
    const own = list.filter((agent) => !agent.sameProgramAs);
    const updating = own.filter(isUpdating);
    if (updating.length) {
      return {
        about: updating.map(({ id }) => id),
        glyph: () =>
          spin({ id: "agent-updates-spin", active: true }, [icon("spinner", "icon-base", 16)]),
        text: counted(
          updating,
          ({ name }) => "Updating " + name,
          (count) => "Updating " + count + " agents",
        ),
        detail: updating.length === 1 ? updating[0].update.message : null,
      };
    }
    const news = own.filter((agent) => hasEnded(agent) && !ended.has(endKey(agent)));
    const over = (status) => news.filter((agent) => statusOf(agent) === status);
    const failed = over("failed");
    if (failed.length) {
      return {
        about: failed.map(endKey),
        glyph: () => icon("failed", "status-danger", 16),
        text: counted(
          failed,
          ({ name }) => "Couldn’t update " + name,
          (count) => "Couldn’t update " + count + " agents",
        ),
        detail: failed.length === 1 ? failed[0].update.message : null,
        dismiss: dismissing(failed),
      };
    }
    const unchanged = over("unchanged");
    if (unchanged.length) {
      return {
        about: unchanged.map(endKey),
        glyph: () => icon("failed", "status-warning", 16),
        text: counted(
          unchanged,
          ({ name }) => "Still outdated: " + name,
          (count) => "Still outdated: " + count + " agents",
        ),
        detail: unchanged.length === 1 ? unchanged[0].update.message : null,
        dismiss: dismissing(unchanged),
      };
    }
    const updated = over("succeeded");
    if (updated.length) {
      return {
        about: updated.map(endKey),
        glyph: () => icon("passed", "status-success", 16),
        text: counted(
          updated,
          (agent) => "Updated " + agent.name + (agent.version ? " to " + agent.version : ""),
          (count) => "Updated " + count + " agents",
        ),
      };
    }
    const offers = offered(list, automatic()).filter((agent) => !hidden.has(offerKey(agent)));
    if (!offers.length) return null;
    return {
      about: offers.map(offerKey),
      glyph: () => icon("update", "icon-base", 16),
      text: counted(
        offers,
        ({ name }) => "New version of " + name,
        (count) => "New versions of " + count + " agents",
      ),
      detail: offers.map(({ name, latest }) => name + " " + latest).join("\n"),
      dismiss: () => {
        hidden = new Set([...hidden, ...offers.map(offerKey)]);
      },
    };
  }

  /** Changes with everything the line shows or acts on, for what caches the sidebar. */
  function version() {
    const notice = current();
    return notice && [notice.text, notice.detail, ...notice.about].join("\n");
  }

  return {
    take(next) {
      const before = version();
      take(next);
      return version() !== before;
    },
    version,
    draw() {
      const notice = current();
      if (!notice) return null;
      const { glyph, text, detail, dismiss } = notice;
      const face = row(
        {
          key: "agent-updates-open",
          role: "button",
          label: text,
          focusable: true,
          onPress: open,
          grow: 1,
          minW: 0,
          h: "full",
          pl: sidebarLayout.inner,
          gap: sidebarLayout.inner,
          align: "center",
          radius: radius.lg,
          hover: "surface-hover",
          press: "surface-press",
        },
        [lead(glyph()), label(text, "control", { grow: 1, minW: 0, truncate: true })],
      );
      return row(
        {
          key: "agent-updates",
          w: "full",
          h: 32,
          gap: 2,
          align: "center",
          shrink: false,
        },
        [
          detail ? tooltip({ text: detail, side: "top" }, [face]) : face,
          dismiss
            ? iconButton({
                key: "agent-updates-dismiss",
                title: "Dismiss",
                symbol: "close",
                color: "icon-weak",
                onPress: dismiss,
              })
            : null,
        ],
      );
    },
    session: () => [...hidden],
    restore(saved) {
      if (Array.isArray(saved)) hidden = new Set(saved.filter((each) => typeof each === "string"));
    },
    remember: () => list,
    recall(saved) {
      if (Array.isArray(saved))
        list = saved.filter((agent) => !isUpdating(agent) && !hasEnded(agent));
    },
  };
}

module.exports = { createNotice, isUpdating, updatable };
