import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { FIND_IN_TERMINAL } from "../apps/app/inspector.mjs";

const MAC = process.platform === "darwin";

const KEYS = `import sys, termios, tty
saved = termios.tcgetattr(0)
tty.setraw(0)
sys.stdout.write("\\x1b[?1049h\\x1b[2J\\x1b[Hready\\r\\n")
sys.stdout.flush()
while True:
    key = sys.stdin.buffer.read1(16)
    if key == b"q":
        break
    sys.stdout.write(repr(key) + "\\r\\n")
    sys.stdout.flush()
sys.stdout.write("\\x1b[?1049l")
termios.tcsetattr(0, termios.TCSADRAIN, saved)
`;

const LOOK = `for c in 1 2 3 4 5 6 7; do printf "\\033[3\${c}mcolor\${c}\\033[0m "; done; echo
for c in 1 2 3 4 5 6 7; do printf "\\033[9\${c}mlight\${c}\\033[0m "; done; echo
printf "\\033[1mbold\\033[0m \\033[3mitalic\\033[0m \\033[4munder\\033[0m \\033[9mstruck\\033[0m \\033[7mreversed\\033[0m \\033[2mfaint\\033[0m\n"
printf "┌──────┬──────┐\n│ café │ 日本 │\n├──────┼──────┤\n│ 🚀   │ ▁▃▅▇ │\n└──────┴──────┘\n"
for i in 16 52 88 124 160 196 202 208 214 220 226; do printf "\\033[48;5;\${i}m  "; done; printf "\\033[0m\n"
printf "main \uEA71 \uF00C \uE0B0
"
echo README.md:3
`;

/** Waits for a thread's shell to print `pattern` and returns everything it shows. */
export async function shellSays(run, target, pattern) {
  const deadline = Date.now() + 8_000;
  for (;;) {
    const { text } = await run("terminal.read", { rows: 60, ...target });
    if (pattern.test(text)) return text;
    assert.ok(Date.now() < deadline, `The shell never said ${pattern}:\n${text}`);
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
}

/** Uses the terminal beside a thread as a person does, and reads the shell to see what reached it. */
export async function checkTerminal(tools) {
  const { run, nextTurn, finish, passed, modelSelection, repo } = tools;
  const { wait, gone, tap, input, capture } = tools;
  await run("settings.set", { id: "terminal.shell", value: "/bin/bash" });
  const { threadId } = await run("threads.create", {
    folder: repo,
    title: "Try the shell",
    modelSelection,
    accessMode: "auto-accept-edits",
  });
  writeFileSync(join(repo, "keys.py"), KEYS);
  const type = (text) => input({ type: "type", text, every: 0 });
  const press = (name, ...held) => {
    const mods = Object.fromEntries(
      held.map((mod) => [mod === "ctrl" && !MAC ? "cmd" : mod, true]),
    );
    return input({ type: "key", name, ...mods }, { type: "key-up", name, ...mods });
  };
  const says = (pattern, terminalId) =>
    shellSays(run, { threadId, ...(terminalId ? { terminalId } : {}) }, pattern);

  await tap(threadId);
  await wait({ key: "composer-" + threadId });
  await tap("right-panel");
  await tap("surface-terminal");
  await wait({ key: "terminal-view" });
  await says(/\$ ?$/m);
  await type("echo one-$((20 + 3))");
  await press("Enter");
  await says(/^one-23$/m);
  await capture("terminal-shell");
  passed("Typed a command into the shell and saw what it printed");

  await type("printf 'c=%s l=%s\\n' $(tput cols) $(tput lines)");
  await press("Enter");
  const [, cols, lines] = /c=(\d+) l=(\d+)/.exec(await says(/^c=\d+ l=\d+$/m));
  const shell = (await capture("terminal-size")).find((e) => e.key === "terminal-grid");
  assert.ok(Number(cols) > 40 && Number(lines) > 20, `The shell is ${cols} by ${lines}`);
  assert.ok(shell.rect[2] / Number(cols) > 5, JSON.stringify(shell));
  passed("The shell has the size of the panel");

  writeFileSync(join(repo, "look.sh"), LOOK);
  await type("clear; sh " + join(repo, "look.sh"));
  await press("Enter");
  await says(/^README\.md:3$/m);
  const grid = (await capture("terminal-colors")).find((e) => e.key === "terminal-grid");
  const row = (await run("terminal.read", { threadId, rows: Number(lines) })).text
    .split("\n")
    .indexOf("README.md:3");
  const at = {
    x: grid.rect[0] + 20,
    y: grid.rect[1] + (row + 0.5) * (grid.rect[3] / Number(lines)),
  };
  await input(
    { hold: MAC ? "cmd" : "ctrl" },
    { type: "move", ...at },
    { type: "down", ...at },
    { type: "up", ...at },
    { hold: "" },
  );
  await wait({ key: "panel-tab-code-README.md" });
  await capture("terminal-followed");
  await tap("panel-tab-terminal-1");
  await wait({ key: "terminal-view" });
  passed("Following a file the shell printed opens it beside the thread");

  await type("ech");
  await press("Tab");
  await type(" tab-done");
  await press("Enter");
  await says(/^tab-done$/m);
  await press("Up");
  await press("Enter");
  await says(/^tab-done\n[^]*^tab-done$/m);
  await type("echo wrong word");
  await press("w", "ctrl");
  await type("kept");
  await press("Enter");
  await says(/^wrong kept$/m);
  await type("sleep 60");
  await press("Enter");
  await press("c", "ctrl");
  await type("echo after-stop");
  await press("Enter");
  await says(/^after-stop$/m);
  passed("Completion, history, Ctrl+W and Ctrl+C reach the shell");

  await type("python3 " + join(repo, "keys.py"));
  await press("Enter");
  await says(/^ready$/m);
  await press("b", "ctrl");
  await press("Escape");
  await press("Left");
  await type("é");
  await capture("terminal-full-screen");
  await says(/b'\\x02'[^]*b'\\x1b'[^]*b'\\x1b\[D'[^]*b'\\xc3\\xa9'/);
  await type("q");
  await says(/after-stop/);
  passed("A full-screen program gets each key as it is pressed, and leaves the shell as it was");

  await type("seq 1 400");
  await press("Enter");
  await says(/^400$/m);
  await press("PageUp", "shift");
  await capture("terminal-scrolled");
  await input(...FIND_IN_TERMINAL);
  await type("137");
  await capture("terminal-find");
  await press("Escape");
  passed("Scrolled back and searched the scrollback");

  await type("PS1='$ '; clear; echo copied-word");
  await press("Enter");
  await says(/^copied-word$/m);
  const screen = (await capture("terminal-word")).find((e) => e.key === "terminal-grid");
  const line = (await run("terminal.read", { threadId, rows: Number(lines) })).text
    .split("\n")
    .indexOf("copied-word");
  const word = {
    x: screen.rect[0] + 20,
    y: screen.rect[1] + (line + 0.5) * (screen.rect[3] / Number(lines)),
  };
  const selectWord = async () => {
    await input(
      { type: "move", ...word },
      { type: "down", ...word },
      { type: "up", ...word },
      { type: "down", ...word },
      { type: "up", ...word },
    );
    await wait({ key: "terminal-quote-bar" });
  };
  await selectWord();
  await capture("terminal-selected");
  const openMenu = async () => {
    await input(
      { type: "move", ...word },
      { type: "down", button: "secondary", ...word },
      { type: "up", button: "secondary", ...word },
    );
    await wait({ key: "terminal-actions" });
  };
  await openMenu();
  const [left, top] = (await capture("terminal-menu")).find(
    (e) => e.key === "terminal-actions",
  ).rect;
  assert.ok(
    Math.abs(left - word.x) < 2 && Math.abs(top - word.y) < 2,
    `The menu is at ${left}, ${top}, not ${word.x}, ${word.y}`,
  );
  await press("Escape");
  await gone("terminal-actions");
  passed("A right-click opened the menu at the pointer");

  if (!MAC) {
    await press("c", "ctrl");
    await type("echo pasted-");
    await press("v", "ctrl");
    await says(/echo pasted-copied-word$/m);
    await press("Enter");
    await says(/^pasted-copied-word$/m);
    await capture("terminal-pasted");
    passed("Ctrl+C copied the selected word and Ctrl+V pasted it");
  }

  await type(
    "clear; echo copied-word; for i in 1 2 3 4 5 6 7 8 9; do printf 'row %s %0150d\\n' $i 0; done",
  );
  await press("Enter");
  await says(/row 9 0/);
  await selectWord();
  await tap("terminal-quote-selection");
  await wait({ key: "composer-" + threadId, text: "copied-word" });
  await openMenu();
  await tap("terminal-selectAll");
  await wait({ key: "terminal-quote-bar" });
  await capture("terminal-quote-all");
  await tap("terminal-quote-selection");
  await gone("terminal-quote-bar");
  await type("Where is this from?");
  await capture("terminal-quoted");
  await press("Enter");
  const agent = await nextTurn(threadId);
  assert.match(
    agent.text,
    /^\[terminal-quote-1\] \[terminal-quote-2\] Where is this from\?\n\n<terminal_quotes>/,
  );
  assert.match(agent.text, /"text": "copied-word"/);
  assert.match(agent.text, /row 9 0+/);
  await finish(agent, "done", "From echo.");
  await wait({ text: "Worked for" });
  await capture("terminal-quote-sent");
  passed("Quote put the selection in the message and the agent read it");
  return { threadId, says, type, press };
}
