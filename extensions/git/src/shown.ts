import * as GitVcsDriver from "@unblock/orchestration/vcs/GitVcsDriver";
import { GitCommandError } from "@unblock/orchestration-contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

type Driver = GitVcsDriver.GitVcsDriver["Service"];

/** A changed file as `git.diff` showed it, so a commit can hold no more than its caller saw. */
export const File = Schema.Struct({
  path: Schema.NonEmptyString,
  previousPath: Schema.optional(Schema.NonEmptyString),
  blob: Schema.optional(Schema.String.check(Schema.isPattern(/^[0-9a-f]{4,64}$/))),
});
export type File = typeof File.Type;

interface Staged {
  readonly path: string;
  readonly before: string;
  readonly after: string;
}

const stagedIn = (raw: string): ReadonlyArray<Staged> => {
  const parts = raw.split("\0");
  const staged: Array<Staged> = [];
  for (let next = 0; next + 1 < parts.length; next += 2) {
    const [, , before = "", after = ""] = parts[next]!.split(" ");
    staged.push({ path: parts[next + 1]!, before, after });
  }
  return staged;
};

const isDeletion = ({ after }: Staged) => /^0+$/.test(after);

/** The staged files `shown` leaves out, or shows with other contents. */
export const unseen = (staged: ReadonlyArray<Staged>, shown: ReadonlyArray<File>) => {
  const files = new Map(shown.map((file) => [file.path, file]));
  const left = new Set(shown.flatMap(({ previousPath }) => previousPath ?? []));
  const before = new Map(staged.map((each) => [each.path, each.before]));
  return staged
    .filter((each) => {
      const file = files.get(each.path);
      if (file === undefined) return !(isDeletion(each) && left.has(each.path));
      return file.blob === undefined
        ? each.after !== before.get(file.previousPath ?? file.path)
        : !each.after.startsWith(file.blob);
    })
    .map(({ path }) => path);
};

/** Has the commits of an effect refuse anything their caller was not shown, just before Git records them. */
export const only =
  (
    driver: Driver,
    shown: ReadonlyArray<File> | undefined,
    files: ReadonlyArray<string> | undefined,
  ) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    shown === undefined
      ? effect
      : Effect.provideService(effect, GitVcsDriver.CommitGuard, (cwd) =>
          Effect.gen(function* () {
            const { stdout } = yield* driver.execute({
              operation: "git.commit.shown",
              cwd,
              args: [
                "-c",
                "diff.relative=false",
                "diff",
                "--cached",
                "--raw",
                "--no-abbrev",
                "--no-renames",
                "--no-ext-diff",
                "--ignore-submodules=none",
                "-z",
              ],
              maxOutputBytes: Number.POSITIVE_INFINITY,
            });
            const staged = stagedIn(stdout);
            const [first, ...others] = unseen(
              files === undefined
                ? staged
                : staged.filter(({ path }) =>
                    files.some(
                      (file) => file === "." || path === file || path.startsWith(`${file}/`),
                    ),
                  ),
              shown,
            );
            if (first === undefined) return;
            const more = others.length === 0 ? "" : ` and ${others.length} more`;
            return yield* new GitCommandError({
              operation: "git.commit.shown",
              command: "git commit",
              cwd,
              detail: `${first}${more} changed after you were shown the changes, so nothing was committed. Look at them again, then commit.`,
            });
          }),
        );
