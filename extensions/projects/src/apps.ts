import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { EDITORS, type EditorId } from "@unblock/orchestration-contracts";
import { Setting } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const FILE_MANAGER = "file-manager" satisfies EditorId;
const ICON_PIXELS = 64;
const LAUNCH_ANSWERS_WITHIN = "2 seconds";

export const App = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  icon: Schema.optional(Schema.String).annotate({
    description: "The app's own icon as a data URL, where the machine has one to give.",
  }),
});
export type App = typeof App.Type;

export const Preferred = Setting.make("projects.openIn", {
  title: "Open folders in",
  description: "The app projects.openIn uses when it is given none, by its id in projects.apps.",
  schema: Schema.String,
  default: FILE_MANAGER,
  ui: { page: "projects", hidden: true },
});

export class AppFailed extends Schema.TaggedError<AppFailed>()("AppFailed", {
  message: Schema.String,
}) {}

interface Installed {
  readonly id: EditorId;
  readonly name: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly bundle?: string;
}

const BUNDLE_NAMES: { readonly [id in EditorId]?: string } = {
  vscode: "Visual Studio Code",
  "vscode-insiders": "Visual Studio Code - Insiders",
};

const exists = (path: string, mode = NodeFS.constants.F_OK) =>
  NodeFS.promises.access(path, mode).then(
    () => true,
    () => false,
  );

const firstExisting = async (paths: ReadonlyArray<string>, mode?: number) => {
  const found = await Promise.all(paths.map((path) => exists(path, mode)));
  return paths.find((_, index) => found[index]);
};

const onMac = async (): Promise<ReadonlyArray<Installed>> => {
  const folders = [
    NodePath.join(process.env["HOME"] ?? NodeOS.homedir(), "Applications"),
    "/Applications",
  ];
  const editors = await Promise.all(
    EDITORS.map(async ({ id, label }) => {
      const bundle = await firstExisting(
        folders.map((folder) => NodePath.join(folder, `${BUNDLE_NAMES[id] ?? label}.app`)),
      );
      return bundle === undefined
        ? []
        : [{ id, name: label, command: "open", args: ["-a", bundle], bundle }];
    }),
  );
  return [
    {
      id: FILE_MANAGER,
      name: "Finder",
      command: "open",
      args: ["-a", "Finder"],
      bundle: "/System/Library/CoreServices/Finder.app",
    },
    ...editors.flat(),
  ];
};

const onLinux = async (): Promise<ReadonlyArray<Installed>> => {
  const folders = (process.env["PATH"] ?? "").split(NodePath.delimiter).filter(Boolean);
  const onPath = (names: ReadonlyArray<string>) =>
    firstExisting(
      names.flatMap((name) => folders.map((folder) => NodePath.join(folder, name))),
      NodeFS.constants.X_OK,
    );
  const found = await Promise.all(
    EDITORS.map(async (editor) => {
      const command = await onPath(editor.commands ?? ["xdg-open"]);
      return command === undefined
        ? []
        : [
            {
              id: editor.id,
              name: editor.id === FILE_MANAGER ? "Files" : editor.label,
              command,
              args: "baseArgs" in editor ? editor.baseArgs : [],
            },
          ];
    }),
  );
  return found
    .flat()
    .toSorted((a, b) => Number(b.id === FILE_MANAGER) - Number(a.id === FILE_MANAGER));
};

const installed = Effect.promise(() => (process.platform === "darwin" ? onMac() : onLinux()));

const output = (command: string, args: ReadonlyArray<string>) =>
  new Promise<string>((resolve, reject) =>
    NodeChildProcess.execFile(command, args, { timeout: 5000 }, (error, stdout) =>
      error ? reject(error) : resolve(stdout.trim()),
    ),
  );

const readIcon = async (bundle: string) => {
  const contents = NodePath.join(bundle, "Contents");
  const info = NodePath.join(contents, "Info.plist");
  const name = await output("plutil", ["-extract", "CFBundleIconFile", "raw", info]);
  const file = NodePath.join(contents, "Resources", name.endsWith(".icns") ? name : `${name}.icns`);
  const folder = await NodeFS.promises.mkdtemp(NodePath.join(NodeOS.tmpdir(), "unblock-icon-"));
  try {
    const png = NodePath.join(folder, "icon.png");
    const size = String(ICON_PIXELS);
    await output("sips", ["-s", "format", "png", "-z", size, size, file, "--out", png]);
    return `data:image/png;base64,${await NodeFS.promises.readFile(png, "base64")}`;
  } finally {
    await NodeFS.promises.rm(folder, { recursive: true, force: true });
  }
};

const icons = new Map<string, Promise<string | undefined>>();
const iconOf = (bundle: string) => {
  const known = icons.get(bundle) ?? readIcon(bundle).catch(() => undefined);
  icons.set(bundle, known);
  return known;
};

const preferredAmong = (apps: ReadonlyArray<Installed>) =>
  Effect.map(Setting.get(Preferred), (id) => apps.find((app) => app.id === id) ?? apps[0]);

export const Listing = Schema.Struct({
  apps: Schema.Array(App),
  preferred: Schema.optional(Schema.String),
});

export const list = Effect.gen(function* () {
  const found = yield* installed;
  const preferred = yield* preferredAmong(found);
  const apps = yield* Effect.promise(() =>
    Promise.all(
      found.map(async ({ id, name, bundle }): Promise<App> => {
        return { id, name, icon: bundle === undefined ? undefined : await iconOf(bundle) };
      }),
    ),
  );
  return { apps, ...(preferred === undefined ? {} : { preferred: preferred.id }) };
});

const launch = (app: Installed, folder: string) =>
  Effect.callback<void, AppFailed>((resume) => {
    const failed = (why: string) =>
      resume(Effect.fail(new AppFailed({ message: `${app.name} could not open: ${why}` })));
    const child = NodeChildProcess.spawn(app.command, [...app.args, folder], {
      detached: true,
      stdio: "ignore",
    });
    child.once("error", (error) => failed(error.message));
    child.once("exit", (code) =>
      code === 0 ? resume(Effect.void) : failed(`it exited with code ${code}.`),
    );
    child.unref();
  }).pipe(Effect.timeoutOrElse({ duration: LAUNCH_ANSWERS_WITHIN, orElse: () => Effect.void }));

export const open = (folder: string, id: string | undefined) =>
  Effect.gen(function* () {
    const found = yield* installed;
    const app =
      id === undefined ? yield* preferredAmong(found) : found.find((each) => each.id === id);
    if (app === undefined) {
      return yield* new AppFailed({
        message:
          id === undefined
            ? "This machine has no app to open a folder in. Install a file manager or an editor."
            : `${id} is not installed on this machine. projects.apps lists what is.`,
      });
    }
    yield* launch(app, folder);
    if (id !== undefined) yield* Setting.set(Preferred.id, app.id, "user");
    return { app: app.id };
  });
