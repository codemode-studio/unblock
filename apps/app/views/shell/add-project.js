const platform = require("./platform");
const rpc = require("./rpc");
const {
  box,
  col,
  row,
  label,
  icon,
  button,
  iconButton,
  feedback,
  dialog,
  confirmDialog,
  input: textInput,
  menuItem,
  pickFolder,
  openFolder,
  reveal,
  progressRing,
  menuLayout,
  tile,
} = require("./view");

const SOURCES = [
  {
    id: "new",
    key: "add-project-source-new",
    symbol: "plus",
    title: "New project",
    detail: "Create a new folder and Git repository",
    terms: "new project create empty folder repository git init",
  },
  {
    id: "local",
    key: "add-project-source-local",
    symbol: "folder",
    title: "Local folder",
    detail: "Browse folders on this machine",
    terms: "local folder directory path browse disk open files",
  },
  {
    id: "git-url",
    key: "add-project-source-git-url",
    symbol: "link",
    title: "Git URL",
    detail: "Clone a repository from a URL",
    terms: "git url clone remote repository https ssh",
  },
];

let opened = false;
let session = 0;
let step = "sources";
let onAddProject = null;

let serial = 0;
const outgoing = [];

let inputText = "";
let inputVersion = 0;
let focusVersion = 0;
let highlight = 0;

let homePath = null;
let browseRequest = null;
let browseRequestedDir = null;
let browseAutoFill = false;
let browsePath = null;
let browseParent = null;
let browseEntries = [];
let browseTruncated = false;
let browseError = null;

let newParent = null;
let createRequest = null;
let createError = null;

let cloneTargetUrl = "";
let cloneRequest = null;
let cloneCancelRequest = null;
let cloneActivePath = null;
let cloneProgress = null;
let cloneError = null;

/** What other machines share and this one lacks, and the one that is open. */
let offers = [];
const nameOf = ({ title, value }) => (typeof value?.title === "string" ? value.title : title);

const repositoryOf = ({ key }) => key.slice(key.indexOf("/") + 1);

/** Its tile, or the one its name gives when the icon is one this version can't draw. */
function offerTile(each) {
  const title = nameOf(each);
  try {
    return tile({ title, projectIcon: each.value?.icon }, 16);
  } catch {
    return tile({ title }, 16);
  }
}
let offer = null;
let forgetRequest = null;
let confirmingForget = false;

function invoke(id, input) {
  const key = "project-picker:" + ++serial;
  outgoing.push({ id: key, method: "command.invoke", params: { id, input } });
  return key;
}

function setInput(text) {
  inputText = text;
  inputVersion++;
}

function refocus() {
  focusVersion++;
}

function stripTrailingSlash(path) {
  if (!path || path === "/") return path;
  const trimmed = path.replace(/\/+$/, "");
  return trimmed || "/";
}

function formatDirInput(path) {
  if (!path) return "";
  return path === "/" ? "/" : stripTrailingSlash(path) + "/";
}

function parentDir(path) {
  const clean = stripTrailingSlash(path);
  if (!clean || clean === "/") return null;
  const idx = clean.lastIndexOf("/");
  if (idx < 0) return null;
  return idx === 0 ? "/" : clean.slice(0, idx);
}

function joinPath(base, name) {
  if (!base) return name;
  const cleanBase = base === "/" ? "" : stripTrailingSlash(base);
  const cleanName = name.replace(/^\/+/, "");
  return cleanBase + "/" + cleanName;
}

function parseBrowseInput(text) {
  if (!text) return { dir: browsePath, filter: "" };
  if (!text.startsWith("/")) return { dir: browsePath, filter: text };
  if (text === "/") return { dir: "/", filter: "" };
  if (text.endsWith("/")) return { dir: stripTrailingSlash(text), filter: "" };
  const idx = text.lastIndexOf("/");
  return {
    dir: idx === 0 ? "/" : text.slice(0, idx),
    filter: text.slice(idx + 1),
  };
}

function requestBrowse(path, autoFill) {
  browseError = null;
  browseRequestedDir = path ?? null;
  browseAutoFill = autoFill;
  browseRequest = invoke("threads.browse", path ? { path } : {});
}

function resetTransient() {
  step = "sources";
  inputText = "";
  inputVersion++;
  focusVersion++;
  highlight = 0;
  browseRequest = null;
  browseRequestedDir = null;
  browseAutoFill = false;
  browseError = null;
  createRequest = null;
  createError = null;
  cloneTargetUrl = "";
  cloneRequest = null;
  cloneCancelRequest = null;
  cloneActivePath = null;
  cloneProgress = null;
  cloneError = null;
  offer = null;
  confirmingForget = false;
  forgetRequest = null;
}

let focusReturn;
function open(trigger = "add-project") {
  focusReturn = trigger;
  session++;
  opened = true;
  browsePath = null;
  browseParent = null;
  browseEntries = [];
  browseTruncated = false;
  newParent = homePath;
  resetTransient();
}

function close() {
  if (!opened) return;
  session++;
  opened = false;
  onAddProject = null;
  browseRequest = null;
  createRequest = null;
  cloneRequest = null;
  cloneCancelRequest = null;
  cloneActivePath = null;
  cloneProgress = null;
}

function disconnect() {
  session++;
  opened = false;
  onAddProject = null;
  outgoing.length = 0;
  homePath = null;
  browsePath = null;
  browseParent = null;
  browseEntries = [];
  browseTruncated = false;
  newParent = null;
  resetTransient();
}

const busy = () => Boolean(createRequest || cloneRequest || cloneCancelRequest || forgetRequest);

function goSources() {
  if (busy()) return;
  step = "sources";
  offer = null;
  confirmingForget = false;
  browseRequest = null;
  browseError = null;
  createError = null;
  cloneError = null;
  highlight = 0;
  setInput("");
  refocus();
}

function enterLocal() {
  step = "local";
  highlight = 0;
  browseError = null;
  if (browsePath) {
    setInput(formatDirInput(browsePath));
    requestBrowse(browsePath, false);
  } else {
    setInput("");
    requestBrowse(null, true);
  }
  refocus();
}

function enterNew() {
  step = "new";
  highlight = 0;
  createError = null;
  newParent = newParent ?? homePath ?? browsePath;
  setInput("");
  if (!newParent) requestBrowse(null, false);
  refocus();
}

function enterGitUrl() {
  step = "git-url";
  highlight = 0;
  cloneError = null;
  cloneActivePath = null;
  cloneProgress = null;
  setInput("");
  refocus();
}

function enterOffer(chosen) {
  enterGitUrl();
  offer = chosen;
  setInput(chosen.address);
}

function forget() {
  if (busy()) return;
  cloneError = null;
  forgetRequest = invoke("sync.forget", { key: offer.key });
}

function browseTo(dir) {
  if (!dir) return;
  highlight = 0;
  setInput(formatDirInput(dir));
  requestBrowse(dir, false);
  refocus();
}

function browseUp() {
  const target =
    inputText.startsWith("/") && inputText.length > 1
      ? (() => {
          const clean = stripTrailingSlash(inputText);
          return clean === browsePath ? browseParent : parentDir(clean);
        })()
      : browseParent;
  if (target) browseTo(target);
  else goSources();
}

function visibleSources() {
  const needle = inputText.trim().toLowerCase();
  if (!needle) return SOURCES;
  return SOURCES.filter(
    (source) =>
      source.title.toLowerCase().includes(needle) ||
      source.detail.toLowerCase().includes(needle) ||
      source.terms.includes(needle),
  );
}

function visibleOffers() {
  const needle = inputText.trim().toLowerCase();
  return offers.filter((each) =>
    [each.title, nameOf(each)].some((name) => name.toLowerCase().includes(needle)),
  );
}

function visibleBrowseEntries() {
  const { dir, filter } = parseBrowseInput(inputText);
  if (dir && browsePath && dir !== browsePath) return [];
  const needle = filter.trim().toLowerCase();
  if (!needle) return browseEntries;
  const prefix = [];
  const contains = [];
  for (const entry of browseEntries) {
    const lower = entry.name.toLowerCase();
    if (lower.startsWith(needle)) prefix.push(entry);
    else if (lower.includes(needle)) contains.push(entry);
  }
  return prefix.concat(contains);
}

function resolvedLocalFolder() {
  if (inputText && inputText !== inputText.trim()) return inputText;
  const trimmed = inputText.trim();
  if (!trimmed) return browsePath;
  if (trimmed.startsWith("/")) return stripTrailingSlash(trimmed);
  const entries = visibleBrowseEntries();
  if (entries.length > 0) {
    const clamped = Math.max(0, Math.min(entries.length - 1, highlight));
    return entries[clamped].path;
  }
  return browsePath ? joinPath(browsePath, trimmed) : trimmed;
}

function resolvedNewFolder() {
  const name = inputText.trim();
  if (!name) return null;
  if (name.startsWith("/")) return stripTrailingSlash(name);
  if (!newParent) return null;
  return joinPath(newParent, name);
}

function submitLocal() {
  if (!onAddProject) return;
  const folder = resolvedLocalFolder();
  if (!folder) return;
  const callback = onAddProject;
  close();
  callback({ folder });
}

function submitNew() {
  if (!onAddProject || createRequest) return;
  const name = inputText.trim();
  if (!name) {
    createError = "Enter a project name.";
    return;
  }
  const folder = resolvedNewFolder();
  if (!folder) {
    createError = "Choose a parent folder.";
    return;
  }
  createError = null;
  createRequest = invoke("projects.create", { folder });
}

function submitClone() {
  if (!onAddProject || busy() || confirmingForget) return;
  const url = inputText.trim();
  if (!url) {
    cloneError = "Enter a Git repository URL.";
    return;
  }
  cloneError = null;
  cloneTargetUrl = url;
  cloneActivePath = null;
  cloneProgress = null;
  cloneRequest = invoke("threads.clone", { url });
}

function stopClone() {
  if (!cloneActivePath || cloneCancelRequest) return;
  cloneRequest = null;
  cloneCancelRequest = invoke("threads.cloneCancel", { folder: cloneActivePath });
}

function submitPrimary() {
  if (step === "local") return submitLocal();
  if (step === "new") return submitNew();
  if (step === "git-url") return submitClone();
  activateHighlighted();
}

function activateHighlighted() {
  const sources = visibleSources();
  const all = [...sources, ...visibleOffers()];
  const at = Math.max(0, Math.min(all.length - 1, highlight));
  if (at < sources.length) activateSource(sources[at].id);
  else if (all.length) enterOffer(all[at]);
}

function activateSource(id) {
  if (id === "new") return enterNew();
  if (id === "local") return enterLocal();
  if (id === "git-url") return enterGitUrl();
}

function handleEnter(primary) {
  if (primary) return submitPrimary();
  if (step === "sources") return activateHighlighted();
  if (step === "local") {
    const entries = visibleBrowseEntries();
    if (entries.length > 0) {
      const chosen = entries[Math.max(0, Math.min(entries.length - 1, highlight))];
      browseTo(chosen.path);
      return;
    }
    submitLocal();
    return;
  }
  if (step === "new") return submitNew();
  if (step === "git-url") return submitClone();
}

function moveHighlight(delta) {
  const count =
    step === "sources"
      ? visibleSources().length + visibleOffers().length
      : step === "local"
        ? visibleBrowseEntries().length
        : 0;
  if (count <= 0) return;
  const clamped = Math.max(0, Math.min(count - 1, highlight));
  highlight = Math.max(0, Math.min(count - 1, clamped + delta));
}

function handleInputChange(text) {
  inputText = text;
  if (step === "sources") {
    highlight = 0;
    return;
  }
  if (step === "local") {
    browseError = null;
    highlight = 0;
    const { dir } = parseBrowseInput(text);
    if (dir && dir !== browsePath && dir !== browseRequestedDir) {
      requestBrowse(dir, false);
    }
    return;
  }
  if (step === "new") {
    createError = null;
    return;
  }
  if (step === "git-url") {
    cloneError = null;
  }
}

function handleBackspace(text) {
  if (step === "local") {
    if (!text) return goSources();
    if (text.endsWith("/") && text.length > 1) return browseUp();
    return;
  }
  if ((step === "new" || step === "git-url") && !text) {
    goSources();
  }
}

function receive(frame) {
  const id = frame?.id;
  if (typeof id !== "string" || !id.startsWith("project-picker:")) return false;
  if (!opened) return true;

  if (browseRequest && id === browseRequest) {
    browseRequest = null;
    if (frame.error) {
      browseEntries = [];
      browseTruncated = false;
      browseError = rpc.interrupted(frame.error)
        ? "Connection lost."
        : rpc.reason(frame.error, "Unable to list folders.");
      return true;
    }
    const result = frame.result ?? {};
    const path = result.path ?? null;
    if (browseRequestedDir === null && path) homePath = path;
    if (path) {
      browsePath = path;
      browseParent = result.parent ?? null;
      browseEntries = Array.isArray(result.entries) ? result.entries : [];
      browseTruncated = Boolean(result.truncated);
      browseError = null;
      if (!newParent) newParent = path;
      if (step === "local") {
        if (browseAutoFill && !inputText) {
          setInput(formatDirInput(path));
        } else if (
          browseRequestedDir &&
          inputText === formatDirInput(browseRequestedDir) &&
          formatDirInput(path) !== inputText
        ) {
          setInput(formatDirInput(path));
        }
        highlight = 0;
      }
    }
    return true;
  }

  if (createRequest && id === createRequest) {
    createRequest = null;
    if (frame.error) {
      createError = rpc.interrupted(frame.error)
        ? "Connection lost. Check the project before trying again."
        : rpc.reason(frame.error, "Unable to create the project.");
      return true;
    }
    const callback = onAddProject;
    close();
    callback?.(frame.result);
    return true;
  }

  if (cloneRequest && id === cloneRequest) {
    cloneRequest = null;
    if (frame.error) {
      cloneActivePath = null;
      cloneProgress = null;
      cloneError = rpc.interrupted(frame.error)
        ? "Connection lost. Check the clone before trying again."
        : rpc.reason(frame.error, "Unable to clone the repository.");
      return true;
    }
    const clone = frame.result?.clone;
    if (!clone) return true;
    if (clone.state === "done") {
      const callback = onAddProject;
      const isOffered = offer && clone.repository === repositoryOf(offer);
      const taken = isOffered ? { repository: clone.repository } : {};
      close();
      callback?.({ folder: clone.path, ...taken });
      return true;
    }
    if (clone.state === "failed") {
      cloneActivePath = null;
      cloneProgress = null;
      cloneError = clone.error || "Unable to clone the repository.";
      return true;
    }
    if (clone.state === "cloning") {
      cloneActivePath = clone.path;
      cloneProgress = clone.progress ?? null;
      cloneRequest = invoke("threads.clone", {
        url: cloneTargetUrl,
        folder: clone.path,
      });
    }
    return true;
  }

  if (forgetRequest && id === forgetRequest) {
    forgetRequest = null;
    if (frame.error) cloneError = rpc.reason(frame.error, "Unable to forget the project.");
    else goSources();
    return true;
  }

  if (cloneCancelRequest && id === cloneCancelRequest) {
    cloneCancelRequest = null;
    cloneActivePath = null;
    cloneProgress = null;
    if (frame.error) {
      cloneError = rpc.reason(frame.error, "Unable to cancel the clone.");
    }
    return true;
  }

  return true;
}

function renderInput(placeholder, options = {}) {
  const { mono = false, backspace = false, backspaceBoundary = false, leading = "find" } = options;
  return textInput({
    key: "add-project-input-box",
    id: "add-project-input",
    symbol: leading || undefined,
    name: placeholder,
    placeholder,
    mono,
    transient: true,
    keepText: true,
    autoFocus: true,
    value: inputText,
    valueVersion: inputVersion,
    focusRequest: focusVersion,
    backspaceBoundary,
    onChange: ({ text }) => handleInputChange(text),
    onHistory:
      step === "sources" || step === "local"
        ? ({ step: delta }) => moveHighlight(delta)
        : undefined,
    onBackspace: backspace ? ({ text }) => handleBackspace(text) : undefined,
    onSubmit: ({ primary }) => handleEnter(Boolean(primary)),
    onSubmitBlank: ({ primary }) => handleEnter(Boolean(primary)),
    onEscape: createRequest || confirmingForget || cloneCancelRequest ? undefined : close,
  });
}

function renderSourcesBody() {
  const sources = visibleSources();
  const others = visibleOffers();
  const active = Math.max(0, Math.min(sources.length + others.length - 1, highlight));
  const section = (title) =>
    row({ w: "full", h: 24, px: menuLayout.rowPad, align: "center", shrink: false }, [
      label(title, "section"),
    ]);
  return col({ w: "full", grow: 1, minH: 0, gap: 8 }, [
    renderInput("Choose a source"),
    col({ w: "full", gap: 2, minH: 0, shrink: true, scrollY: true, key: "add-project-list" }, [
      sources.length || !others.length ? section("Sources") : null,
      ...(sources.length || others.length
        ? sources.map((source, index) =>
            menuItem({
              key: source.key,
              symbol: source.symbol,
              title: source.title,
              detail: source.detail,
              active: index === active,
              trailing: index === active ? [icon("right", "text-weaker", 10)] : undefined,
              onPress: () => activateSource(source.id),
            }),
          )
        : [
            row({ w: "full", py: 12, px: menuLayout.rowPad }, [
              label("No matching sources", "meta"),
            ]),
          ]),
      others.length ? section("On other machines") : null,
      ...others.map((each, index) =>
        menuItem({
          key: "add-project-offer-" + each.key,
          leading: offerTile(each),
          title: nameOf(each),
          detail: each.title + " · " + each.from,
          active: sources.length + index === active,
          trailing:
            sources.length + index === active ? [icon("right", "text-weaker", 10)] : undefined,
          onPress: () => enterOffer(each),
        }),
      ),
    ]),
  ]);
}

function renderLocalBody(openedSession, canSubmit) {
  const entries = visibleBrowseEntries();
  const active = Math.max(0, Math.min(entries.length - 1, highlight));
  const { filter } = parseBrowseInput(inputText);
  const listNode = col(
    { key: "add-project-list", w: "full", grow: 1, minH: 0, shrink: true, scrollY: true, gap: 2 },
    [
      browseParent
        ? menuItem({
            key: "add-project-browse-up",
            symbol: "left",
            title: "..",
            trailing: [label(browseParent, "reference", { truncate: true })],
            height: 28,
            onPress: browseUp,
          })
        : null,
      ...entries.map((entry, index) =>
        menuItem({
          key: "add-project-entry-" + index,
          symbol: entry.isRepository ? "branch" : "folder",
          title: entry.name,
          active: index === active,
          height: 30,
          trailing: [icon("right", "text-weaker", 10)],
          onPress: () => browseTo(entry.path),
        }),
      ),
      browsePath !== null && entries.length === 0 && !browseError
        ? row({ w: "full", py: 12, px: menuLayout.rowPad }, [
            label(filter.trim() ? "No matching folders" : "No subfolders", "meta"),
          ])
        : null,
      browseTruncated
        ? row({ w: "full", py: 4, px: menuLayout.rowPad }, [
            label("Showing first " + entries.length + " folders. Type to narrow.", "meta"),
          ])
        : null,
    ],
  );
  const current = browsePath?.startsWith("/") && !browseError && !browseRequest;
  const openFiles = button({
    key: "add-project-open-files",
    title: platform.mac ? "Open in Finder" : "Open in Files",
    quiet: true,
    compact: true,
    disabled: !current,
  });
  return col({ w: "full", grow: 1, minH: 0, gap: 8 }, [
    localPath(openedSession, canSubmit),
    row({ w: "full", align: "center" }, [
      label("Directories", "meta", { px: menuLayout.rowPad, grow: 1 }),
      current ? openFolder({ folder: browsePath }, [openFiles]) : openFiles,
    ]),
    browseError ? feedback("add-project-error", browseError) : null,
    entries.length > 0 ? reveal({ target: "add-project-entry-" + active }, [listNode]) : listNode,
  ]);
}

function renderNewBody(openedSession) {
  const preview = resolvedNewFolder();
  const parentButton = button({
    key: "add-project-new-parent",
    title: "Choose folder",
    compact: true,
    disabled: Boolean(createRequest),
  });
  return col({ w: "full", grow: 1, minH: 0, gap: 10 }, [
    renderInput("Project name", { backspace: true, leading: "plus" }),
    row({ w: "full", align: "center", gap: 8, px: 2, shrink: false }, [
      col({ grow: 1, minW: 0, gap: 2 }, [
        label("Location", "section"),
        label(preview ?? newParent ?? "/", "reference", {
          key: "add-project-new-preview",
          truncate: true,
        }),
      ]),
      createRequest
        ? parentButton
        : pickFolder(
            {
              onPick(answer) {
                if (openedSession !== session) return;
                if (answer?.folder) {
                  newParent = answer.folder;
                  createError = null;
                  refocus();
                } else if (answer?.error) {
                  createError = answer.error;
                }
              },
            },
            [parentButton],
          ),
    ]),
    createError ? feedback("add-project-error", createError) : null,
  ]);
}

function renderGitUrlBody(openedSession, canSubmit) {
  const percent = cloneProgress?.percent;
  return col({ w: "full", grow: 1, minH: 0, gap: 10 }, [
    renderInput("https://github.com/owner/repo.git", {
      mono: true,
      backspace: true,
      leading: "link",
    }),
    offer && !cloneRequest && !cloneCancelRequest ? offerFolder(openedSession, canSubmit) : null,
    cloneActivePath
      ? row({ w: "full", align: "center", gap: 8, px: 2, shrink: false }, [
          typeof percent === "number"
            ? box({ w: 14, h: 14, shrink: false }, [
                progressRing({ fraction: Math.max(0, Math.min(1, percent / 100)) }),
              ])
            : null,
          label(cloneActivePath, "reference", {
            key: "add-project-clone-path",
            grow: 1,
            truncate: true,
          }),
        ])
      : null,
    cloneError && !confirmingForget ? feedback("add-project-error", cloneError) : null,
  ]);
}

function localPath(openedSession, canSubmit) {
  const browse = iconButton({
    key: "add-project-choose-folder",
    title: "Choose folder",
    symbol: "folder",
  });
  return row({ w: "full", align: "center", gap: 4, shrink: false }, [
    col({ grow: 1, minW: 0 }, [
      renderInput("Enter a folder path", {
        mono: true,
        backspace: true,
        backspaceBoundary: true,
        leading: null,
      }),
    ]),
    canSubmit
      ? pickFolder(
          {
            onPick(answer) {
              if (openedSession !== session) return;
              const callback = onAddProject;
              close();
              callback?.(answer);
            },
          },
          [browse],
        )
      : browse,
  ]);
}

function offerFolder(openedSession, canSubmit) {
  const isIdle = canSubmit && !busy();
  const choose = button({
    key: "add-project-offer-folder",
    title: "Choose folder",
    compact: true,
    disabled: !isIdle,
  });
  const repository = repositoryOf(offer);
  return row({ w: "full", align: "center", gap: 8 }, [
    label("Existing checkout", "control", { grow: 1 }),
    isIdle
      ? pickFolder(
          {
            onPick(answer) {
              if (openedSession !== session || !answer) return;
              const callback = onAddProject;
              close();
              callback?.({ ...answer, repository });
            },
          },
          [choose],
        )
      : choose,
  ]);
}

function actions(canSubmit) {
  if (step === "sources") return { onPrimarySubmit: activateHighlighted };
  if (cloneRequest || cloneCancelRequest) {
    return {
      footerLeft: button({
        key: "add-project-stop",
        title: "Stop cloning",
        danger: true,
        compact: true,
        disabled: !cloneActivePath || !!cloneCancelRequest,
        onPress: stopClone,
      }),
      footer: button({
        key: "add-project-dismiss",
        title: "Close",
        compact: true,
        disabled: !!cloneCancelRequest,
        onPress: close,
      }),
    };
  }
  const local = step === "local";
  const creating = step === "new";
  return {
    footerLeft: [
      button({
        key: "add-project-back",
        title: "Back",
        compact: true,
        disabled: busy(),
        onPress: goSources,
      }),
      offer
        ? button({
            key: "add-project-offer-forget",
            title: "Forget everywhere",
            danger: true,
            compact: true,
            disabled: !canSubmit || busy(),
            onPress: () => {
              cloneError = null;
              confirmingForget = true;
            },
          })
        : null,
    ],
    cancelKey: "add-project-cancel",
    submit: {
      key: "add-project-submit",
      title: local ? "Add project" : creating ? "Create project" : "Clone repository",
      disabled:
        !canSubmit ||
        confirmingForget ||
        !(local ? resolvedLocalFolder() : creating ? resolvedNewFolder() : inputText.trim()),
      onPress: submitPrimary,
    },
    overlay: confirmingForget
      ? confirmDialog({
          key: "add-project-forget",
          title: "Forget “" + nameOf(offer) + "” everywhere?",
          message:
            cloneError ??
            "This removes the project offer from all machines. Existing checkouts stay.",
          confirmTitle: "Forget everywhere",
          confirmSymbol: null,
          focusReturn: "add-project-offer-forget",
          disabled: !!forgetRequest,
          onCancel: () => {
            confirmingForget = false;
            cloneError = null;
          },
          onConfirm: forget,
        })
      : null,
  };
}

function render(chrome, addProject, offered) {
  if (!opened) return null;
  offers = offered;
  onAddProject = addProject ?? null;
  const openedSession = session;
  const canSubmit = typeof onAddProject === "function";
  const width = Math.min(520, Math.max(320, (chrome?.width ?? 1440) - 32));
  const maxHeight = Math.min(460, Math.max(240, (chrome?.height ?? 900) - 64));
  const title =
    step === "new"
      ? "New project"
      : step === "git-url"
        ? offer
          ? nameOf(offer)
          : "Git URL"
        : step === "local"
          ? "Local folder"
          : "Add project";
  const body =
    step === "local"
      ? renderLocalBody(openedSession, canSubmit)
      : step === "new"
        ? renderNewBody(openedSession)
        : step === "git-url"
          ? renderGitUrlBody(openedSession, canSubmit)
          : renderSourcesBody();

  return dialog(
    {
      key: "add-project-dialog",
      label: "Add project",
      title,
      width,
      maxH: maxHeight,
      ...(step === "local" ? { height: Math.min(420, maxHeight) } : {}),
      focusReturn,
      onDismiss: close,
      pending: !!(createRequest || forgetRequest || cloneCancelRequest),
      closeKey: "add-project-close",
      hideClose: !!(cloneRequest || cloneCancelRequest),
      ...actions(canSubmit),
    },
    [body],
  );
}

module.exports = {
  open,
  render,
  receive,
  disconnect,
  drain: () => outgoing.splice(0),
};
