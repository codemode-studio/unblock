import * as NodeFSP from "node:fs/promises";

interface Lease {
  /** How long a lock outlives the process that stopped refreshing it, in milliseconds. */
  readonly stale: number;
}

const folderOf = (file: string) => `${file}.lock`;

const codeOf = (cause: unknown) =>
  cause instanceof Error && "code" in cause ? cause.code : undefined;

const refreshedAt = (folder: string) =>
  NodeFSP.stat(folder).then(
    ({ mtimeMs }) => mtimeMs,
    (cause: unknown) => {
      if (codeOf(cause) === "ENOENT") return undefined;
      throw cause;
    },
  );

const isLive = (at: number | undefined, { stale }: Lease) =>
  at !== undefined && Date.now() - at < stale;

/** Whether a live process holds the lock. */
export const check = async (file: string, lease: Lease) =>
  isLive(await refreshedAt(folderOf(file)), lease);

/**
 * Takes a lock every process of this machine sees, and returns what gives it back. Fails with the
 * code ELOCKED while another holds it. A folder is the lock because making one is atomic, and its
 * modification time is the lease. It hooks no signal, so the kernel's own shutdown decides when
 * the process ends; a lock left by a process that was killed goes stale instead.
 */
export const lock = async (
  file: string,
  options: Lease & { readonly update: number; readonly onCompromised: () => void },
) => {
  const folder = folderOf(file);
  const take = () =>
    NodeFSP.mkdir(folder).then(
      () => true,
      (cause: unknown) => {
        if (codeOf(cause) === "EEXIST") return false;
        throw cause;
      },
    );
  if (!(await take())) {
    const stale = !isLive(await refreshedAt(folder), options);
    if (stale) await NodeFSP.rm(folder, { recursive: true, force: true });
    if (!stale || !(await take()))
      throw Object.assign(new Error(`${file} is locked.`), { code: "ELOCKED" });
  }

  let held = true;
  let mine = await refreshedAt(folder);
  const isMine = async () => mine !== undefined && (await refreshedAt(folder)) === mine;
  const refresh = async () => {
    if (!(await isMine())) {
      if (!held) return;
      held = false;
      options.onCompromised();
      return;
    }
    const now = new Date();
    await NodeFSP.utimes(folder, now, now);
    mine = await refreshedAt(folder);
  };
  let turn = Promise.resolve();
  const timer = setInterval(() => {
    turn = turn.then(() => (held ? refresh() : undefined)).catch(() => undefined);
  }, options.update);
  timer.unref();

  return async () => {
    clearInterval(timer);
    await turn;
    if (!held) return;
    held = false;
    if (await isMine()) await NodeFSP.rm(folder, { recursive: true, force: true });
  };
};
