import * as NodePath from "node:path";

export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

/** What a sandboxed process reaches on macOS, each as the real path the system knows it by. */
export interface Reach {
  /** The only program it can be. */
  readonly node: string;
  /** Libraries outside macOS that Node loads, as Homebrew's does. */
  readonly libraries: ReadonlyArray<string>;
  readonly reads: ReadonlyArray<string>;
  readonly data: string;
}

const each = (filter: string, name: string, paths: ReadonlyArray<string>) =>
  paths.map((_, index) => `\n  (${filter} (param "${name}_${index}"))`).join("");

/** Every folder above `paths`, which Node looks at to resolve a path and macOS to follow a link. */
const above = (paths: ReadonlyArray<string>) => {
  const folders = new Set<string>();
  for (const path of paths) {
    let folder = NodePath.posix.dirname(path);
    while (!folders.has(folder)) {
      folders.add(folder);
      folder = NodePath.posix.dirname(folder);
    }
  }
  return [...folders].toSorted();
};

/** The rules, which hold no path of this machine: those come in as parameters. The last rule that matches decides. */
const profile = (
  libraries: ReadonlyArray<string>,
  reads: ReadonlyArray<string>,
  folders: ReadonlyArray<string>,
) =>
  `(version 1)
(deny default)
; macOS allows these unless they are named. The two fcntl commands change a file opened for reading.
(deny distributed-notification-post file-write-setugid iokit-get-properties managed-preference-read
  nvram* process-info* user-preference-read)
(deny mach-lookup (xpc-service-name-prefix ""))
(deny system-fcntl (fcntl-command 80 110))

(allow process-exec (literal (param "NODE")))
(allow signal (target self))
(allow process-info-pidinfo (target self))
(allow process-info-setcontrol (target self))

(allow file-read* file-map-executable
  (literal (param "NODE"))
  (subpath "/usr/lib")
  (subpath "/System/Library/dyld")
  (subpath "/System/Library/Frameworks")
  (subpath "/System/Library/PrivateFrameworks")
  (subpath "/System/Cryptexes/OS")
  (subpath "/System/Volumes/Preboot/Cryptexes/OS")
  (subpath "/Library/Apple/usr/libexec/oah")${each("literal", "LIBRARY", libraries)})
(allow file-read*
  (literal "/")
  (literal "/dev/null")
  (literal "/dev/random")
  (literal "/dev/urandom")
  (subpath "/usr/share/zoneinfo")
  (subpath "/private/var/db/timezone")
  (subpath (param "DATA"))${each("subpath", "READ", reads)})
(allow file-read-metadata${each("literal", "FOLDER", folders)})
(allow file-write-data
  (literal "/dev/null")
  (subpath (param "DATA")))
(allow file-write-unlink file-write-mode file-write-times
  (subpath (param "DATA")))
(allow file-write-create
  (require-all
    (subpath (param "DATA"))
    (require-any (vnode-type REGULAR-FILE) (vnode-type DIRECTORY))))
(deny file-write-create file-write-unlink file-write-mode
  (literal (param "DATA")))

(allow sysctl-read
  (sysctl-name "hw.activecpu")
  (sysctl-name "hw.byteorder")
  (sysctl-name "hw.cachelinesize")
  (sysctl-name "hw.cachelinesize_compat")
  (sysctl-name "hw.cpufamily")
  (sysctl-name "hw.cputype")
  (sysctl-name "hw.logicalcpu")
  (sysctl-name "hw.logicalcpu_max")
  (sysctl-name "hw.machine")
  (sysctl-name "hw.memsize")
  (sysctl-name "hw.ncpu")
  (sysctl-name "hw.pagesize")
  (sysctl-name "hw.pagesize_compat")
  (sysctl-name "hw.physicalcpu")
  (sysctl-name "hw.physicalcpu_max")
  (sysctl-name-prefix "hw.optional.")
  (sysctl-name-prefix "hw.perflevel")
  (sysctl-name "kern.hostname")
  (sysctl-name "kern.osproductversion")
  (sysctl-name "kern.osrelease")
  (sysctl-name "kern.ostype")
  (sysctl-name "kern.osversion")
  (sysctl-name "kern.secure_kernel")
  (sysctl-name "kern.usrstack64")
  (sysctl-name "kern.version")
  (sysctl-name "machdep.cpu.brand_string")
  (sysctl-name "sysctl.proc_cputype"))
`;

/** The start of a command line that runs what follows it with nothing within reach but `reach`. */
export const inSeatbelt = ({ node, libraries, reads, data }: Reach) => {
  const folders = above([node, ...libraries, ...reads, data]);
  const parameters = {
    NODE: node,
    DATA: data,
    ...Object.fromEntries(libraries.map((path, index) => [`LIBRARY_${index}`, path])),
    ...Object.fromEntries(reads.map((path, index) => [`READ_${index}`, path])),
    ...Object.fromEntries(folders.map((path, index) => [`FOLDER_${index}`, path])),
  };
  return [
    SANDBOX_EXEC,
    "-p",
    profile(libraries, reads, folders),
    ...Object.entries(parameters).flatMap(([name, path]) => ["-D", `${name}=${path}`]),
    "--",
  ];
};
