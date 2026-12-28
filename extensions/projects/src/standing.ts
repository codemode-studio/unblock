import * as Schema from "effect/Schema";

export const Standing = Schema.Struct({
  /** Which project here is the one that is shared, or was before it was removed. */
  project: Schema.String,
  /** Those of the same repository beside it, which stay this computer's own. */
  others: Schema.Array(Schema.String),
});
export type Standing = typeof Standing.Type;

/** Which of the projects of one repository, oldest first, stands for it, and which stay apart. */
export const standing = (
  projects: ReadonlyArray<string>,
  last: Standing | undefined,
): Standing | undefined => {
  const project =
    last !== undefined && projects.includes(last.project)
      ? last.project
      : (projects.find((each) => last?.others.includes(each) !== true) ?? last?.project);
  return project === undefined
    ? undefined
    : { project, others: projects.filter((each) => each !== project) };
};
