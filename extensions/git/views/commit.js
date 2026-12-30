const rpc = require("./rpc");
const ui = require("./view");
const { box, col, label, menuLayout, radius, row } = ui;

const LOST =
  "The connection was lost, so this commit may not have been made. Check what is still uncommitted.";
const PUSH_LOST = "The connection was lost during the push. Push again to make sure it arrived.";

/** What someone is about to commit in each folder a thread works in. */
const drafts = new Map();
/** The draft each request belongs to and what its answer does, by the request. */
const waiting = new Map();

function draftOf(threadId, folder) {
  const key = threadId + "\n" + folder;
  if (!drafts.has(key)) {
    drafts.set(key, {
      id: "commit-message-" + key,
      message: "",
      /** Counts what is typed, so an answer can tell the message is no longer the one it is for. */
      typed: 0,
      /** Counts what is put in the field, which then shows it. */
      put: 0,
      /** The version of each file as last shown. */
      seen: new Map(),
      /** The files last taken in, by path. */
      files: new Map(),
      /** Files left out by hand. */
      off: new Set(),
      /** Files that appeared or changed while the bar was open, left out until someone ticks them. */
      held: new Set(),
      busy: null,
      writing: false,
      attempt: null,
      unpushed: false,
      /** The branch the last push was for. */
      branch: null,
      error: null,
      menu: false,
    });
  }
  return drafts.get(key);
}

const versionOf = (file) => (file.blob ?? "") + "\n" + (file.previousPath ?? "");

const filesOf = (source) =>
  new Map(source.parsed.filter((file) => file.named).map((file) => [file.path, file]));

function putMessage(draft, message) {
  draft.message = message;
  draft.put++;
}

function clearMessage(draft) {
  putMessage(draft, "");
  draft.typed++;
}

/** The branch checked out when `state` was read, or null for a detached HEAD. */
function branchOf({ sources }) {
  const head = sources.find(({ kind }) => kind === "branch-range")?.headRef;
  return head && head !== "HEAD" ? head : null;
}

/** What became of a commit that failed or whose answer was lost, by the paths of the next read. */
function settle(draft, present, complete) {
  const { attempt } = draft;
  draft.attempt = null;
  const landed = complete && attempt.paths.every((path) => !present.has(path));
  if (landed) {
    if (draft.typed === attempt.typed) clearMessage(draft);
    draft.unpushed = attempt.push;
  }
  if (attempt.lost) draft.error = landed ? (attempt.push ? PUSH_LOST : null) : LOST;
}

/**
 * Takes in the files `state` shows now, unless they may come from a read during a commit. Git moves
 * files between its lists then, so such a read can miss some.
 */
function show(draft, state) {
  if (draft.busy || !state.current()) return;
  const { source } = state;
  const reads = draft.state !== state || draft.read !== state.read;
  if (draft.source === source && !reads) return;
  const files = filesOf(source);
  if (reads) {
    const opens = draft.state !== state && !draft.kept && !draft.message.trim();
    if (opens) draft.held.clear();
    draft.before = opens ? null : draft.seen;
    draft.seen = new Map();
    draft.kept = false;
    const present = new Set((source.files ?? source.parsed).map(({ path }) => path));
    for (const left of [draft.off, draft.held])
      for (const path of left) if (!present.has(path)) left.delete(path);
    if (draft.attempt) settle(draft, present, !source.truncated || !!source.files);
    if (draft.unpushed && draft.branch && draft.branch !== branchOf(state))
      Object.assign(draft, { error: null, unpushed: false });
  }
  for (const [path, file] of files) {
    if (draft.seen.has(path)) continue;
    const version = versionOf(file);
    if (draft.before && draft.before.get(path) !== version) draft.held.add(path);
    draft.seen.set(path, version);
  }
  Object.assign(draft, { source, state, read: state.read, files });
}

/** The commit bar of the checkout `state` compares, which `call` reaches and `reload` reads again. */
function session(state, call, reload) {
  const { threadId, folder } = state;
  const draft = draftOf(threadId, folder);
  show(draft, state);
  const { files, source } = draft;
  const ticked = (path) => files.has(path) && !draft.off.has(path) && !draft.held.has(path);
  const chosen = [...files.values()].filter(({ path }) => ticked(path));
  const all = chosen.length === files.size;
  const unsettled = state.unsettled();
  const working = !!draft.busy;

  const tick = (path, on) => {
    draft.held.delete(path);
    if (on) draft.off.delete(path);
    else draft.off.add(path);
  };
  const ask = (id, input, done) => {
    const key = call("command.invoke", id, { folder, ...input });
    waiting.set(key, { draft, done });
  };
  const failed = (error, fallback) => {
    draft.error = rpc.reason(error, fallback);
  };
  const chosenFiles = () => ({
    files: chosen
      .flatMap(({ path, previousPath }) => (previousPath ? [previousPath, path] : [path]))
      .map((path) => state.root + "/" + path),
  });
  /** Names the files, unless they are every change there is, which also finishes a merge. */
  const named = () =>
    all && !source.truncated && files.size === source.parsed.length ? {} : chosenFiles();
  const forBranch = () => (draft.branch ? { expectedBranch: draft.branch } : {});

  function commit(push) {
    draft.menu = false;
    draft.error = null;
    draft.unpushed = false;
    draft.busy = push ? "Pushing" : "Committing";
    const attempt = { push, typed: draft.typed, paths: chosen.map(({ path }) => path) };
    draft.attempt = { ...attempt, lost: true };
    const shown = chosen.map(({ path, previousPath, blob }) => ({
      path,
      ...(previousPath && { previousPath }),
      ...(blob && { blob }),
    }));
    if (push) draft.branch = branchOf(state);
    const input = {
      message: draft.message.trim(),
      shown,
      ...named(),
      ...(push && forBranch()),
    };
    ask(push ? "git.push" : "git.commit", input, (result, error) => {
      draft.busy = null;
      if (!error && result.commit.status === "created") {
        draft.attempt = null;
        if (draft.typed === attempt.typed) clearMessage(draft);
      } else if (!error) {
        draft.attempt = null;
        draft.error = "Nothing was committed. These changes are already in a commit.";
      } else if (!rpc.interrupted(error)) {
        draft.attempt = attempt;
        failed(error, "The commit failed.");
      }
      reload();
    });
  }

  function pushAgain() {
    draft.error = null;
    draft.busy = "Pushing";
    draft.pushes = true;
    ask("git.push", forBranch(), (_result, error) => {
      draft.busy = null;
      draft.pushes = false;
      draft.unpushed = !!error;
      if (error)
        draft.error = rpc.interrupted(error) ? PUSH_LOST : rpc.reason(error, "The push failed.");
      reload();
    });
  }

  function write() {
    const { typed } = draft;
    draft.error = null;
    draft.writing = true;
    ask("git.writeCommitMessage", chosenFiles(), (result, error) => {
      draft.writing = false;
      if (draft.typed !== typed) return;
      if (error) failed(error, "The connection was lost before the message was written.");
      else putMessage(draft, result.message);
    });
  }

  function problem() {
    if (!draft.error && !draft.unpushed) return null;
    return row({ w: "full", align: "start", gap: 8, shrink: false }, [
      col({ grow: 1, minW: 0, maxH: 120, scrollY: true, py: 6 }, [
        ui.feedback("commit-error", draft.error ?? "This commit isn’t pushed."),
      ]),
      draft.unpushed
        ? ui.button({
            key: "commit-push-again",
            title: "Push",
            compact: true,
            disabled: working || unsettled,
            onPress: pushAgain,
          })
        : null,
      ui.iconButton({
        key: "commit-error-dismiss",
        title: "Dismiss error",
        symbol: "close",
        color: "icon-weak",
        onPress: working
          ? undefined
          : () => {
              draft.error = null;
              draft.unpushed = false;
            },
      }),
    ]);
  }

  function message() {
    const { id } = draft;
    return row(
      {
        key: "commit-message",
        role: "textbox",
        w: "full",
        minH: 56,
        shrink: false,
        pl: 12,
        pr: 6,
        py: 6,
        gap: 8,
        align: "start",
        fill: "bg-base",
        shadow: "input",
        radius: radius.lg,
      },
      [
        col({ grow: 1, minW: 0, py: 3 }, [
          ui.textField({
            id,
            name: "Commit message",
            placeholder: "Message",
            transient: true,
            keepText: true,
            breakOnReturn: true,
            maxLines: 6,
            initial: draft.message,
            value: draft.message,
            valueVersion: draft.put,
            onChange: ({ text }) => {
              if (text === draft.message) return;
              draft.message = text;
              draft.typed++;
            },
          }),
        ]),
        ui.iconButton({
          key: "commit-write",
          title: "Write message",
          symbol: draft.writing ? "spinner" : "regenerate",
          spinning: draft.writing,
          size: 24,
          onPress: draft.writing || working || unsettled || !chosen.length ? undefined : write,
        }),
      ],
    );
  }

  function everyFile() {
    const some = !all && chosen.length > 0;
    return row(
      {
        key: "commit-all",
        role: "checkbox",
        label: "All files",
        selected: all,
        focusable: !working,
        onPress: working
          ? undefined
          : () => {
              for (const path of files.keys()) tick(path, !all);
            },
        h: 28,
        px: 6,
        ml: -6,
        gap: 8,
        align: "center",
        shrink: false,
        radius: menuLayout.rowRadius,
        hover: working ? undefined : "surface-hover",
      },
      [
        ui.optionIndicator(true, all, some),
        label("All files", "control", { color: "text-strong" }),
      ],
    );
  }

  function actions() {
    const count = chosen.length;
    const ready = !working && !unsettled && count > 0 && !!draft.message.trim();
    if (!ready) draft.menu = false;
    const dismiss = () => {
      draft.menu = false;
    };
    return [
      ui.splitButton({
        key: "commit",
        title: draft.busy ?? "Commit " + count + (count === 1 ? " file" : " files"),
        primary: true,
        disabled: !ready,
        optionsDisabled: !ready,
        options: "More ways to commit",
        open: draft.menu,
        onPress: () => commit(false),
        onOptions: () => {
          draft.menu = !draft.menu;
        },
      }),
      draft.menu
        ? ui.anchored(
            {
              anchor: "commit-split",
              side: "top",
              align: "end",
              gap: 6,
              focusReturn: "commit-options",
              onDismiss: dismiss,
            },
            [
              ui.menu({ key: "commit-menu", label: "More ways to commit", width: 184 }, [
                ui.menuItem({
                  key: "commit-push",
                  symbol: "up",
                  title: "Commit and push",
                  autoFocus: true,
                  onPress: () => commit(true),
                }),
              ]),
            ],
          )
        : null,
    ];
  }

  return {
    ticked,
    tick: working ? null : (path) => tick(path, !ticked(path)),
    bar() {
      const failure = problem();
      if (!files.size && !failure && !working) return null;
      return col({ key: "commit-bar", w: "full", shrink: false }, [
        ui.divider(),
        col({ w: "full", pad: 12, gap: 10, shrink: false }, [
          failure,
          files.size || working ? message() : null,
          files.size || working
            ? row({ w: "full", align: "center", gap: 8 }, [
                everyFile(),
                box({ grow: 1 }),
                ...actions(),
              ])
            : null,
        ]),
      ]);
    },
  };
}

function receive(frame) {
  const asked = waiting.get(frame.id);
  if (!asked) return false;
  waiting.delete(frame.id);
  asked.done(frame.result, frame.error);
  return true;
}

function offline() {
  for (const { draft } of waiting.values()) {
    if (draft.pushes) Object.assign(draft, { error: PUSH_LOST, unpushed: true, pushes: false });
    else if (draft.writing && !draft.busy)
      draft.error = "The connection was lost before the message was written.";
    Object.assign(draft, { busy: null, writing: false });
  }
  waiting.clear();
  for (const draft of drafts.values()) draft.kept = true;
}

module.exports = { session, receive, offline };
