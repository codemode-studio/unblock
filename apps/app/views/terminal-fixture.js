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

module.exports = ({ sessions, responses }, input) => {
  const { threadId, tab, cwd } = input;
  const initial = sessions[threadId];
  const session =
    !tab.command && initial?.terminalId === tab.id
      ? { ...initial }
      : {
          threadId,
          terminalId: tab.id,
          cwd,
          worktreePath: cwd,
          status: "running",
          label: tab.title,
          history: "",
          pid: null,
          exitCode: null,
          exitSignal: null,
          updatedAt: input.now,
        };
  const terminal = {
    session,
    clear() {
      session.history = "";
    },
    end() {
      session.status = "exited";
      session.exitCode = 0;
    },
    restart() {
      this.clear();
      session.status = "running";
      session.exitCode = null;
    },
    submit(text) {
      for (const line of text.split(/\r?\n/)) {
        const command = line.trim();
        if (command === "clear") {
          this.clear();
          continue;
        }
        session.history += "$ " + line + "\n";
        if (command === "exit") {
          this.end();
          break;
        }
        if (command) {
          const response = reply(command, input, responses);
          if (response) session.history += response.trimEnd() + "\n";
        }
      }
    },
  };
  if (tab.command) terminal.submit(tab.command);
  return terminal;
};
