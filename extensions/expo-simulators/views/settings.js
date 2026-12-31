const createPoolSettings = require("./pool-settings");
const { button, col, formRow, label, openUrl, row, select } = require("./view");

const NEW_TOKEN = "https://expo.dev/settings/access-tokens";
/** How many projects the menu shows before it scrolls. */
const SHOWN_MOST = 7;
const THREADS = "The thread’s project";

/** Reads the account's projects with the token typed, or the saved one. */
function loadProjects(draft, ask) {
  const token = draft.token.trim();
  if (draft.projects && draft.projectsOf === token) return;
  draft.projects = null;
  draft.projectsOf = token;
  draft.projectsError = null;
  if (!token && !draft.of) return;
  ask("projects", token ? { token } : {}, (result, reason) => {
    if (draft.projectsOf !== token) return;
    draft.projects = result?.projects ?? null;
    draft.projectsError = reason;
  });
}

function projectOptions(draft) {
  const none = { key: "expo-simulators-form-project-thread", value: null, title: THREADS };
  if (draft.projects) return [none, ...draft.projects.map(({ id, name }) => ({ id, title: name }))];
  const title = draft.projectsError
    ? draft.projectsError
    : draft.token.trim() || draft.of
      ? "Loading projects…"
      : "Enter an access token to choose another";
  return [none, { value: "wait", title, disabled: true }];
}

module.exports = (host) => ({
  "expo-simulators.settings": createPoolSettings(host, {
    id: "expo-simulators",
    title: "Expo Simulators",
    symbol: "expo",
    setting: "expo-simulators.account",
    limits: [
      {
        key: "minutes",
        title: "Stop after (min)",
        initial: 30,
        least: 1,
        greatest: 115,
        step: 5,
      },
      {
        key: "idle",
        title: "Stop when idle for (min)",
        initial: 10,
        least: 1,
        greatest: 60,
        step: 5,
      },
    ],
    savedOf: (value) => (value?.token ? value : null),
    detailOf: ({ project }) => project?.name ?? THREADS,
    draftOf: (saved) => ({
      token: "",
      project: saved?.project ?? null,
      isChoosing: false,
      projects: null,
      projectsOf: null,
      projectsError: null,
    }),
    problemOf: (draft) =>
      draft.token.trim() || draft.of ? null : ["token", "Enter an access token."],
    limitsProblemOf: ({ minutes, idle }) =>
      Number(idle) > Number(minutes) ? ["idle", "Enter " + minutes.trim() + " or less."] : null,
    inputOf(draft) {
      const token = draft.token.trim();
      return { ...(token ? { token } : {}), project: draft.project };
    },
    rows(draft, { formId, field, ask, disabled }) {
      const options = projectOptions(draft);
      return [
        formRow({ key: formId + "-token-row", title: "Access token", vertical: true }, [
          row({ w: "full", gap: 8, align: "start", shrink: false }, [
            col({ grow: 1, minW: 0, w: 0 }, [
              field("token", "Access token", {
                placeholder: draft.of ? "Saved. Type to replace it." : "",
                secure: true,
                autoFocus: true,
              }),
            ]),
            openUrl({ key: formId + "-new-token", url: NEW_TOKEN }, [
              button({ key: formId + "-create-token", title: "Create token", onPress: () => {} }),
            ]),
          ]),
        ]),
        formRow({ key: formId + "-project-row", title: "Project", vertical: true }, [
          select({
            key: formId + "-project",
            title: "Project",
            fill: true,
            align: "start",
            width: 380,
            height: options.length > SHOWN_MOST ? 240 : undefined,
            disabled,
            open: draft.isChoosing,
            options,
            value: draft.project?.id ?? null,
            valueText: draft.project?.name ?? THREADS,
            onOpen() {
              draft.isChoosing = true;
              loadProjects(draft, ask);
            },
            onDismiss() {
              draft.isChoosing = false;
            },
            onSelect(id) {
              draft.project = draft.projects?.find((project) => project.id === id) ?? null;
            },
          }),
        ]),
      ];
    },
    footnote: () =>
      label("Sessions bill your Expo account, which needs a paid plan.", "meta", {
        color: "text-weak",
        wrap: true,
      }),
  }),
});
