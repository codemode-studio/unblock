import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import type { Window } from "./desktop.ts";
import { reasonOf } from "./switch.ts";

/** How this system keeps the versions of an installed Unblock, and puts one in use. */
export interface Copies {
  /** Where this keeps everything but the version in use and the data. */
  readonly root: string;
  /** What a release's file for this system ends in. */
  readonly ending: string;
  /** The tree in use, whichever version that is. */
  readonly current: string;
  /** What opens the window of the version in use. */
  readonly window: Pick<Window, "binary" | "app">;
  /** Why this copy can't replace itself, for a person to act on. */
  readonly stuck: () => string | undefined;
  /** The tree of a version that isn't in use. */
  readonly treeOf: (version: string) => string;
  /** Unpacks a release's file inside `staging` and answers the tree in it. */
  readonly unpack: (archive: string, staging: string) => string;
  /** Moves an unpacked tree beside the version in use. */
  readonly keep: (tree: string, version: string) => void;
  /** Puts `version` in use. Does nothing when it already is. */
  readonly use: (version: string) => void;
}

const DATA = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
const IN_APP = path.join("Contents", "Resources", "app");

const run = (command: string, ...args: ReadonlyArray<string>) => {
  const ran = spawnSync(command, args, { encoding: "utf8" });
  if (ran.status !== 0) throw new Error(reasonOf(ran));
};

const versionIn = (tree: string) => {
  const file = path.join(tree, "release.json");
  if (!fs.existsSync(file)) return undefined;
  return (JSON.parse(fs.readFileSync(file, "utf8")) as { version: string }).version;
};

/** Folders under `versions`, and a link to the one in use. */
export const folders = (root: string): Copies => {
  const current = path.join(root, "current");
  const treeOf = (version: string) => path.join(root, "versions", version);
  return {
    root,
    ending: ".tar.gz",
    current,
    window: { binary: path.join(current, "bin/unblock") },
    stuck: () => undefined,
    treeOf,
    unpack: (archive, staging) => {
      const tree = path.join(staging, "tree");
      fs.mkdirSync(tree);
      run("tar", "-xzf", archive, "-C", tree, "--strip-components=1");
      return tree;
    },
    keep: (tree, version) => fs.renameSync(tree, treeOf(version)),
    use: (version) => {
      const next = `${current}.${process.pid}`;
      fs.rmSync(next, { force: true });
      fs.symlinkSync(path.join("versions", version), next);
      fs.renameSync(next, current);
    },
  };
};

/** Refuses `next` when its signature is broken or, for a release, when another team made it than made `app`. */
export const checkSignature = (next: string, app: string) => {
  const { stderr } = spawnSync("codesign", ["--display", "--verbose=2", app], { encoding: "utf8" });
  const team = /^TeamIdentifier=(\w{10})$/m.exec(stderr)?.[1];
  const by = team
    ? ["-R", `=anchor apple generic and certificate leaf[subject.OU] = "${team}"`]
    : [];
  run("codesign", "--verify", "--deep", "--strict", ...by, next);
};

/** One app where the person put it, and the other versions as whole apps outside it. */
export const apps = (root: string, app: string): Copies => {
  const appOf = (version: string) => path.join(root, "versions", version, "Unblock.app");
  const stuck = () => {
    if (/^\/Volumes\/|\/AppTranslocation\//.test(app)) {
      return "Unblock is running from its disk image. Drag it to Applications and open it there, and it can update itself.";
    }
    if (fs.existsSync(root) && app.startsWith(`${fs.realpathSync(root)}/`)) {
      return "This is the copy Unblock keeps to go back to. Drag it to Applications and open it there.";
    }
    try {
      fs.accessSync(path.dirname(app), fs.constants.W_OK);
      return fs.statSync(path.dirname(app)).dev === fs.statSync(os.homedir()).dev
        ? undefined
        : "Unblock is on another disk than your home folder, so it can’t update itself there. Move it to the Applications folder in your home.";
    } catch {
      return `This account can’t change ${path.dirname(app)}, so Unblock can’t update itself there. Move it to the Applications folder in your home, or update it from an administrator’s account.`;
    }
  };
  return {
    root,
    ending: ".dmg",
    current: path.join(app, IN_APP),
    window: { binary: path.join(app, "Contents/MacOS/unblock"), app },
    stuck,
    treeOf: (version) => path.join(appOf(version), IN_APP),
    unpack: (archive, staging) => {
      const mount = path.join(staging, "mount");
      const unpacked = path.join(staging, "Unblock.app");
      fs.mkdirSync(mount);
      run(
        "hdiutil",
        "attach",
        archive,
        "-nobrowse",
        "-readonly",
        "-noautoopen",
        "-mountpoint",
        mount,
      );
      try {
        run("ditto", path.join(mount, "Unblock.app"), unpacked);
      } finally {
        spawnSync("hdiutil", ["detach", mount, "-force"], { stdio: "ignore" });
      }
      checkSignature(unpacked, app);
      return path.join(unpacked, IN_APP);
    },
    keep: (tree, version) => {
      fs.mkdirSync(path.dirname(appOf(version)), { recursive: true });
      fs.renameSync(tree.slice(0, -IN_APP.length - 1), appOf(version));
    },
    use: (version) => {
      const before = versionIn(path.join(app, IN_APP));
      if (before === version) return;
      const reason = stuck();
      if (reason !== undefined) throw new Error(reason);
      const next = appOf(version);
      if (!fs.existsSync(next)) throw new Error(`Unblock ${version} is no longer in ${root}.`);
      const away = before && appOf(before);
      if (away) {
        fs.rmSync(away, { recursive: true, force: true });
        fs.mkdirSync(path.dirname(away), { recursive: true });
        fs.renameSync(app, away);
      }
      try {
        fs.renameSync(next, app);
      } catch (error) {
        if (away && !fs.existsSync(app)) fs.renameSync(away, app);
        throw error;
      }
    },
  };
};

/** The copies of the Unblock whose tree is `tree`. */
export const copiesOf = (tree: string): Copies =>
  tree.endsWith(`.app/${IN_APP}`)
    ? apps(
        path.resolve(
          process.env.UNBLOCK_INSTALL ||
            path.join(os.homedir(), "Library", "Application Support", "Unblock"),
        ),
        tree.slice(0, -IN_APP.length - 1),
      )
    : folders(path.resolve(process.env.UNBLOCK_INSTALL || path.join(DATA, "unblock", "app")));
