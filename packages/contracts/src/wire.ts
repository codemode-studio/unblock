/**
 * The names and texts of the kernel's protocol that a client shares with the Schemas without
 * loading Effect: `un run`'s fast path imports this module and nothing else from the contracts.
 */

/** The protocol this kernel speaks. A client sends its own in `kernel.hello`. */
export const PROTOCOL_VERSION = 1;

/** The variable a thread's agent process gets its credential in, which `un` presents to the kernel. */
export const THREAD_CREDENTIAL_ENV = "UNBLOCK_THREAD_CREDENTIAL";

/** The variable that names the socket of the kernel that issued the thread's credential; `un` presents the credential only there. */
export const THREAD_SOCKET_ENV = "UNBLOCK_THREAD_SOCKET";

/** The variable that names the canonical home of the kernel that issued the thread's credential. */
export const THREAD_HOME_ENV = "UNBLOCK_THREAD_HOME";

/** The request header that carries a thread's credential on the kernel's socket. */
export const CREDENTIAL_HEADER = "unblock-credential";

/** What each failure `command.invoke` answers with says, by its tag. */
export const invokeFailures = {
  CommandNotFound: (failure: { readonly id: string }) => `No command named ${failure.id}.`,
  CommandInputInvalid: (failure: { readonly id: string; readonly issue: string }) =>
    `Input for ${failure.id} is invalid: ${failure.issue}`,
  CommandFailed: (failure: { readonly id: string; readonly reason: string }) =>
    `${failure.id} failed: ${failure.reason}`,
  CommandNotAllowed: (failure: {
    readonly id: string;
    readonly level: string;
    readonly needs: string;
  }) => {
    const approvals =
      failure.level === "approval-required" ? " Approvals are not available yet." : "";
    return `${failure.id} needs the ${failure.needs} level; this caller has ${failure.level}.${approvals}`;
  },
  CommandNotExposed: (failure: { readonly id: string; readonly only?: string | undefined }) =>
    failure.only === "link"
      ? `${failure.id} is only for a machine linked to this one, calling over its link.`
      : `${failure.id} is not available to agents.`,
  CommandFenced: (failure: { readonly id: string; readonly link: string }) =>
    `${failure.id} isn't open to work that came from ${failure.link} through a link below full access. Its owner can run it on the machine this ran on.`,
  LinkGone: (failure: { readonly link: string }) =>
    `The link from ${failure.link} that started this work was removed.`,
  ConnectionBusy: (failure: { readonly limit: string; readonly count: number }) =>
    failure.limit === "waiting"
      ? `This connection already has ${failure.count} commands waiting to run. Wait for some to finish, then send again.`
      : failure.limit === "streams"
        ? `This connection already has ${failure.count} streams open. Close one before opening another.`
        : `The kernel is starting and already holds ${failure.count} calls waiting for it. Send again once it has started.`,
  KernelStopping: () =>
    "The kernel stopped before it finished starting, so nothing was run. Start it again with `un serve`.",
  CredentialInvalid: () =>
    "This shell belongs to a thread whose credential is no longer valid here: its agent session ended, or the thread is gone. Nothing was run.",
};

const isInvokeFailure = (tag: unknown): tag is keyof typeof invokeFailures =>
  typeof tag === "string" && Object.hasOwn(invokeFailures, tag);

/**
 * What a failure of `command.invoke` says, read from its JSON as the kernel sent it, or undefined
 * for a tag this module does not know.
 */
export const invokeFailureMessage = (failure: { readonly _tag?: unknown }) => {
  if (!isInvokeFailure(failure._tag)) return undefined;
  // The kernel encoded this failure with the Schema of its tag, so it has that tag's fields.
  const say: (failure: never) => string = invokeFailures[failure._tag];
  return say(failure as never);
};
