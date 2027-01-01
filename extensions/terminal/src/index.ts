import { Command, DataDirectory, Extension, KernelHome, Setting, Stream } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { OUTPUT_MOST } from "./run.ts";
import { discoverShells, shellOptionLabel } from "./shells.ts";
import * as Terminals from "./terminals.ts";
import { AttachmentId, Cols, Item, Rows, Terminal, TerminalId, WRITE_MOST } from "./terminals.ts";

const ConfirmEnd = Setting.make("terminal.confirmEnd", {
  title: "Ask before ending a terminal session",
  description: "Confirm before stopping the shell and its running commands.",
  sync: true,
  schema: Schema.Boolean,
  default: false,
  ui: {
    page: "general",
    sectionKey: "section.confirmations",
    sectionOrder: 20,
    order: 10,
    scopes: ["user"],
    labelKey: "setting.confirmEnd.label",
    hintKey: "setting.confirmEnd.hint",
    control: "switch",
  },
});

const makeShellSetting = () =>
  Setting.make("terminal.shell", {
    title: "Terminal shell",
    description: "The program a new terminal runs. Empty means $SHELL, or /bin/sh without it.",
    schema: Schema.String,
    default: "",
    ui: {
      page: "threads",
      sectionKey: "section.terminal",
      sectionOrder: 40,
      order: 10,
      scopes: ["user", "machine"],
      labelKey: "setting.shell.label",
      hintKey: "setting.shell.hint",
      placeholderKey: "setting.shell.placeholder",
      control: "select",
      options: [
        { value: "", labelKey: "setting.shell.placeholder" },
        ...discoverShells().map((shellPath) => ({
          value: shellPath,
          label: shellOptionLabel(shellPath),
        })),
      ],
      allowCustom: "string",
      mono: true,
    },
  });

const ThreadInput = Schema.Struct({ threadId: Schema.String });
const TerminalInput = Schema.Struct({ threadId: Schema.String, terminalId: TerminalId });

const List = Command.make("terminal.list", {
  title: "List a thread's terminals",
  input: ThreadInput,
  output: Schema.Struct({ terminals: Schema.Array(Terminal) }),
  access: "read",
  expose: ["palette", "cli", "link"],
});

const Open = Command.make("terminal.open", {
  title: "Open a terminal",
  description:
    "Starts a shell for a thread in its worktree, or its project's folder when it has none. Watch it with the terminal.output stream.",
  input: Schema.Struct({
    threadId: Schema.String,
    cols: Schema.optional(Cols),
    rows: Schema.optional(Rows),
  }),
  output: Terminal,
  access: "destructive",
  expose: ["cli", "link"],
});

const OpenSignIn = Command.make("terminal.openSignIn", {
  title: "Sign in to an agent from a terminal",
  description:
    "Runs the agent's own sign-in program, with its configured program and login folder, in a terminal that only a person can use. Watch, type into and close it with the other terminal commands and the threadId this answers. Opening it again ends the one before, and it stops the agent's sessions on that account.",
  input: Schema.Struct({
    instanceId: Schema.String.annotate({ description: "An agent's `id` from threads.providers." }),
    methodId: Schema.optional(
      Schema.String.annotate({ description: "The `id` of one of that agent's `authMethods`." }),
    ),
    cols: Schema.optional(Cols),
    rows: Schema.optional(Rows),
  }),
  output: Terminal,
  access: "admin",
  expose: ["cli", "link"],
});

const Write = Command.make("terminal.write", {
  title: "Type into a terminal",
  description:
    "Writes text to the shell. With attachmentId, as the watcher that controls the terminal; without, takes control for this write and hands it back.",
  input: Schema.Struct({
    ...TerminalInput.fields,
    data: Schema.String.check(Schema.isMaxLength(WRITE_MOST)),
    attachmentId: Schema.optional(AttachmentId),
  }),
  output: Schema.Struct({}),
  access: "destructive",
  expose: ["cli", "link"],
});

const Resize = Command.make("terminal.resize", {
  title: "Resize a terminal",
  description: "Sets the size, as the watcher that controls the terminal when one does.",
  input: Schema.Struct({
    ...TerminalInput.fields,
    cols: Cols,
    rows: Rows,
    attachmentId: Schema.optional(AttachmentId),
  }),
  output: Schema.Struct({}),
  access: "destructive",
  expose: ["cli", "link"],
});

const Control = Command.make("terminal.control", {
  title: "Take control of a terminal",
  description:
    "Makes a watcher, by the attachmentId its terminal.output snapshot gave, the one that types and sets the size; the one before only watches.",
  input: Schema.Struct({
    ...TerminalInput.fields,
    attachmentId: AttachmentId,
    cols: Cols,
    rows: Rows,
  }),
  output: Schema.Struct({}),
  access: "destructive",
  expose: ["cli", "link"],
});

const Close = Command.make("terminal.close", {
  title: "Close a terminal",
  description: "Ends the shell and everything running in it.",
  input: TerminalInput,
  output: Schema.Struct({}),
  access: "destructive",
  expose: ["palette", "cli", "link"],
});

const Read = Command.make("terminal.read", {
  title: "Read a terminal",
  description:
    "The last rows of a thread's terminal as text, its screen's height when rows is left out. Without terminalId, the last one that runs.",
  input: Schema.Struct({
    threadId: Schema.String,
    terminalId: Schema.optional(TerminalId),
    rows: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5000 }))),
  }),
  output: Schema.Struct({
    terminal: Terminal,
    text: Schema.String,
    cursor: Schema.Struct({ x: Schema.Int, y: Schema.Int }),
  }),
  access: "read",
  expose: ["cli", "agent"],
});

const RunTimeout = Schema.optional(
  Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 300 })),
);

const RunOutput = Schema.Struct({
  terminalId: Schema.Int,
  exitCode: Schema.NullOr(Schema.Int),
  output: Schema.String,
  truncated: Schema.Boolean,
  timedOut: Schema.Boolean,
  controlTaken: Schema.Boolean,
});

const ScriptId = Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1));

const Run = Command.make("terminal.run", {
  title: "Run a command in a terminal",
  description: `Types a shell command into a thread's terminal, where the person sees it, and returns its exit code and the last ${OUTPUT_MOST / 1024} KiB of its output once it ends. Without terminalId, the last one that runs (an agent's own), or a new one. After timeoutSeconds (default 30, at most 300), or when a person takes control, it returns what came so far; read the rest with terminal.read.`,
  input: Schema.Struct({
    threadId: Schema.String,
    terminalId: Schema.optional(TerminalId),
    command: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(WRITE_MOST / 2)),
    timeoutSeconds: RunTimeout,
  }),
  output: RunOutput,
  access: "destructive",
  expose: ["cli", "agent"],
});

const RunScript = Command.make("terminal.runScript", {
  title: "Run a saved project script in a terminal",
  description: `Runs a saved script by ID in the thread’s checkout. Returns the exit code and last ${OUTPUT_MOST / 1024} KiB of output.`,
  input: Schema.Struct({
    threadId: Schema.String,
    scriptId: ScriptId,
    terminalId: Schema.optional(TerminalId),
    timeoutSeconds: RunTimeout,
  }),
  output: Schema.Struct({
    ...RunOutput.fields,
    scriptId: Schema.String,
    scriptName: Schema.String,
  }),
  access: "destructive",
  expose: ["cli", "agent"],
});

const Output = Stream.make("terminal.output", {
  title: "A terminal's output",
  description:
    "A snapshot with this watcher's attachmentId, then base64 output at byte offsets. Resume with that ID and offset for replay or a fresh snapshot. A person here or on a machine linked at full access can set claimIfFree on a new watch to take input only when free. Check the snapshot's role before typing.",
  input: Schema.Struct({
    ...TerminalInput.fields,
    attachmentId: Schema.optional(AttachmentId),
    claimIfFree: Schema.optional(Schema.Boolean),
  }),
  item: Item,
  access: "read",
});

export default Extension.make({
  activate: Effect.gen(function* () {
    const Shell = makeShellSetting();
    yield* Setting.declare(Shell);
    yield* Setting.declare(ConfirmEnd);
    const settings = yield* Setting.Settings;
    const { path: data } = yield* DataDirectory;
    const { path: home } = yield* KernelHome;
    const terminals = yield* Terminals.make({
      data,
      home,
      shell: Setting.get(Shell).pipe(
        Effect.provideService(Setting.Settings, settings),
        Effect.orElseSucceed(() => ""),
        Effect.map((shell) => shell || process.env.SHELL || "/bin/sh"),
      ),
    });
    yield* Command.handle(List, (input, caller) =>
      Effect.map(terminals.list(input.threadId, caller), (all) => ({ terminals: all })),
    );
    yield* Command.handle(Open, terminals.open);
    yield* Command.handle(OpenSignIn, terminals.openSignIn);
    yield* Command.handle(Write, (input, caller) => Effect.as(terminals.write(input, caller), {}));
    yield* Command.handle(Resize, (input, caller) =>
      Effect.as(terminals.resize(input, caller), {}),
    );
    yield* Command.handle(Control, (input, caller) =>
      Effect.as(terminals.control(input, caller), {}),
    );
    yield* Command.handle(Close, (input, caller) => Effect.as(terminals.close(input, caller), {}));
    yield* Command.handle(Read, terminals.read);
    yield* Command.handle(Run, terminals.run);
    yield* Command.handle(RunScript, terminals.runScript);
    yield* Stream.handle(Output, (input, { after, caller }) =>
      terminals.watch(input, after, caller),
    );
  }),
});
