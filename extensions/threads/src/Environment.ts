import type { Caller } from "@unblock/contracts/caller";
import { ExtensionPoint } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const Variable = Schema.Struct({
  name: Schema.String,
  /** A value threads keeps out of what it stores and streams for the thread. */
  secret: Schema.optional(Schema.Boolean),
});
export type Variable = typeof Variable.Type;

/** An extension that adds variables to the processes of a thread's agent. */
export const Descriptor = Schema.Struct({
  title: Schema.String,
  /** Every variable it may set; threads drops any other it sets. */
  variables: Schema.Array(Variable),
});
export type Descriptor = typeof Descriptor.Type;

export interface Session {
  /** The folder the thread works in: its worktree, or its project's folder. */
  readonly folder: string;
  /** The thread's agent, as its commands are called. */
  readonly caller: Caller;
}

export interface Implementation {
  /**
   * The variables the agent's processes get for one session, asked for as it
   * starts. They are never stored; a failure leaves this extension's out.
   */
  readonly variables: (session: Session) => Effect.Effect<Readonly<Record<string, string>>>;
}

export const point = ExtensionPoint.make<Descriptor, Implementation>("threads/environment");

const KERNEL_NAMES = ["UNBLOCK_", "LD_", "DYLD_", "NODE_OPTIONS", "HOME", "PATH", "PATH_SEPARATOR"];
const DEADLINE = "5 seconds";

/**
 * Whether `name` is one of `names`, where a name ending in `_` stands for
 * every variable it starts.
 */
export const listed = (name: string, names: ReadonlyArray<string>) =>
  names.some((each) => (each.endsWith("_") ? name.startsWith(each) : name === each));

export interface Given {
  readonly variables: Readonly<Record<string, string>>;
  /** The values of the variables declared secret. */
  readonly secrets: ReadonlyArray<string>;
}

/**
 * What every contribution gives `session`. A contribution sets only what it
 * declares, never the kernel's variables or `agents` (the names the agents
 * configure themselves with), and a variable two contributions set goes to
 * neither, as a host two extensions claim does.
 */
export const variablesFor = (
  contributions: ReadonlyArray<ExtensionPoint.Contribution<Descriptor, Implementation>>,
  agents: ReadonlyArray<string>,
  session: Session,
) =>
  Effect.gen(function* () {
    const kept = [...KERNEL_NAMES, ...agents];
    const given = yield* Effect.forEach(
      contributions,
      ({ extensionId, descriptor, implementation }) =>
        Effect.gen(function* () {
          const declared = new Map(descriptor.variables.map((each) => [each.name, each]));
          for (const name of declared.keys()) {
            if (listed(name, kept)) {
              yield* Effect.logWarning(
                `${extensionId} may not set ${name} for a thread's agent; it was left out.`,
              );
            }
          }
          const variables = yield* implementation.variables(session).pipe(
            Effect.timeoutOrElse({
              duration: DEADLINE,
              orElse: () =>
                Effect.logWarning(
                  `${extensionId} gave a thread's agent no variables within ${DEADLINE}`,
                ).pipe(Effect.as({})),
            }),
            Effect.catchCause((cause) =>
              Effect.logWarning(`${extensionId} gave a thread's agent no variables`, cause).pipe(
                Effect.as({}),
              ),
            ),
          );
          const allowed: Array<readonly [Variable, string]> = [];
          for (const [name, value] of Object.entries(variables)) {
            const variable = declared.get(name);
            if (variable === undefined) {
              yield* Effect.logWarning(
                `${extensionId} set ${name} for a thread's agent without declaring it; it was left out.`,
              );
            } else if (!listed(name, kept)) {
              allowed.push([variable, value]);
            }
          }
          return allowed;
        }),
      { concurrency: "unbounded" },
    );
    const owners = new Map<string, number>();
    for (const variables of given) {
      for (const [{ name }] of variables) owners.set(name, (owners.get(name) ?? 0) + 1);
    }
    const merged: Record<string, string> = {};
    const secrets: Array<string> = [];
    for (const variables of given) {
      for (const [{ name, secret }, value] of variables) {
        if (owners.get(name) !== 1) continue;
        merged[name] = value;
        if (secret === true && value !== "") secrets.push(value);
      }
    }
    return { variables: merged, secrets } satisfies Given;
  });
