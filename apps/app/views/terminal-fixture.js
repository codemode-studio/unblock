const terminal = require("./terminal");

function reply(command, input, responses) {
  const { branch, workspace, cwd, project } = input;
  if (command === "pwd") return cwd;
  if (command === "git branch --show-current") return branch ?? "main";
  if (command === "git status" || command === "git status --short") {
    const changes = workspace.changed
      .map((entry) => " \u001b[33mM\u001b[0m " + entry.path)
      .join("\n");
    if (command === "git status --short") return changes;
    return "On branch " + (branch ?? "main") + "\n" + (changes || "Working tree clean");
  }
  if (command === "ls" || command.startsWith("ls ")) {
    const directory = command.slice(2).trim().replace(/\/$/, "");
    const { entries } = workspace.listEntries(directory === "-a" ? "" : directory);
    return entries
      .filter((entry) => directory === "-a" || !entry.path.startsWith("."))
      .map((entry) => entry.path.split("/").pop() + (entry.kind === "directory" ? "/" : ""))
      .join("  ");
  }
  if (command.startsWith("cat ")) {
    const file = workspace.readFile(command.slice(4).trim());
    return file?.contents ?? (file?.binary ? "Binary file" : "No such file");
  }
  if (command.startsWith("echo ")) return command.slice(5).replace(/^['"]|['"]$/g, "");
  if (command === "pnpm dev" && project?.title === "vorea")
    return "  \u001b[32mLocal\u001b[0m   http://localhost:3000/produtos/legging-flare-move";
  if (command === "help") return "pwd  ls  cat  echo  git status  pnpm test  pnpm dev  clear  exit";
  return Object.hasOwn(responses, command)
    ? responses[command]
    : "\u001b[33mNo recorded output for this command.\u001b[0m";
}

/** Each recorded terminal that was opened, by thread and tab. */
const opened = new Map();

const PROMPT = "\u001b[32m$\u001b[0m ";
const colored = (history) => history.replace(/^\$ /gm, PROMPT);

function start({ sessions }, { threadId, tab }) {
  const recorded = sessions[threadId];
  return {
    terminalId: tab.id,
    title: tab.title,
    status: "running",
    history: !tab.command && recorded?.terminalId === tab.id ? recorded.history : "",
    draft: "",
    commands: [],
    at: 0,
  };
}

function run(state, line, input, responses) {
  const command = line.trim();
  state.history += "$ " + line + "\n";
  state.draft = "";
  if (!command) return;
  state.commands.push(line);
  state.at = state.commands.length;
  if (command === "clear") state.history = "";
  else if (command === "exit") state.status = "exited";
  else {
    const response = reply(command, input, responses);
    if (response) state.history += response.trimEnd() + "\n";
  }
}

/** Edits the line as a shell would for the few keys a recording needs. */
function type(state, data, input, responses) {
  const recall = (step) => {
    state.at = Math.min(state.commands.length, Math.max(0, state.at + step));
    state.draft = state.commands[state.at] ?? "";
  };
  if (data === "\u001b[A" || data === "\u001bOA") return recall(-1);
  if (data === "\u001b[B" || data === "\u001bOB") return recall(1);
  for (const typed of data) {
    if (typed === "\r") run(state, state.draft, input, responses);
    else if (typed === "\u007f") state.draft = state.draft.slice(0, -1);
    else if (typed === "\u0003") {
      state.history += "$ " + state.draft + "^C\n";
      state.draft = "";
    } else if (typed === "\f") state.history = "";
    else if (typed >= " ") state.draft += typed;
  }
}

module.exports = ({ sessions, responses }, input) => {
  const { threadId, tab, cwd } = input;
  if (!opened.has(threadId)) opened.set(threadId, new Map());
  const terminals = opened.get(threadId);
  if (!terminals.has(tab.id)) {
    const state = start({ sessions }, input);
    terminals.set(tab.id, state);
    if (tab.command) run(state, tab.command, input, responses);
  }
  const state = terminals.get(tab.id);
  const running = state.status === "running";
  const id = threadId + "-" + tab.id;
  const end = () => {
    terminals.delete(tab.id);
    terminal.forget(id);
    input.open({ close: tab.id });
  };
  return terminal.view({
    ...input,
    id,
    source: {
      text: colored(state.history) + (running ? PROMPT + state.draft : ""),
      onInput: ({ data }) => type(state, data, input, responses),
    },
    name: state.title,
    sessions: [...terminals.values()],
    current: tab.id,
    select: ({ terminalId, title }) => input.open({ kind: "terminal", id: terminalId, title }),
    follow: ({ url, path }) =>
      input.open(
        url
          ? { kind: "browser", url }
          : { kind: "code", path: path.startsWith(cwd + "/") ? path.slice(cwd.length + 1) : path },
      ),
    rename: (title) => {
      state.title = title;
      input.title(title);
    },
    create: () => input.open("terminal"),
    restart: () => {
      state.status = "running";
      state.history = "";
    },
    close: end,
    end,
  });
};
