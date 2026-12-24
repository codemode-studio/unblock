import * as NodePath from "node:path";

export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

/** What a sandboxed process reaches on macOS, each as the real path the system knows it by. */
export interface Reach {
  /** The only program it can be. */
  readonly node: string;
  /** The libraries Node loads that macOS doesn't bring, as Homebrew's Node has. */
  readonly libraries: ReadonlyArray<string>;
  /** Links the libraries name each other by. */
  readonly links: ReadonlyArray<string>;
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
const profile = (paths: {
  readonly libraries: ReadonlyArray<string>;
  readonly shelves: ReadonlyArray<string>;
  readonly reads: ReadonlyArray<string>;
  readonly passed: ReadonlyArray<string>;
}) =>
  `(version 1)
(deny default)
; macOS allows these unless they are named. The two fcntl commands change a file opened for reading.
(deny file-map-executable
  (subpath (param "DATA"))${each("subpath", "READ", paths.reads)})
(deny distributed-notification-post file-link iokit-get-properties managed-preference-read nvram*
  process-info* process-info-codesignature user-preference-read)
(deny mach-lookup (xpc-service-name-prefix ""))
(deny system-fcntl (fcntl-command 80 110))
; System V IPC, whose objects outlive the process and share a few places on the whole Mac.
(deny syscall-unix
  (syscall-number 251 252 253 254 255 256 258 259 260 261 262 263 264 265))

(allow process-exec (literal (param "NODE")))
(allow signal (target self))
(allow process-info-codesignature (target self))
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
  (subpath "/Library/Apple/usr/libexec/oah")${each("literal", "LIBRARY", paths.libraries)})
(allow file-read*
  (literal "/")${each("literal", "SHELF", paths.shelves)})
(allow file-read*
  (literal "/dev/null")
  (literal "/dev/random")
  (literal "/dev/urandom")
  (subpath "/usr/share/zoneinfo")
  (subpath "/private/var/db/timezone")
  (subpath (param "DATA"))${each("subpath", "READ", paths.reads)})
(allow file-read-metadata${each("literal", "PASSED", paths.passed)})
(allow file-write-data (literal "/dev/null"))
; Changing a file's times takes all of file-write*. The rules below take back what data mustn't hold.
(allow file-write* (subpath (param "DATA")))
(deny file-write-setugid (subpath (param "DATA")))
(deny file-write-create (subpath (param "DATA")))
(allow file-write-create
  (require-all
    (subpath (param "DATA"))
    (require-any (vnode-type REGULAR-FILE) (vnode-type DIRECTORY))))
(deny file-write-acl file-write-create file-write-flags file-write-mode file-write-owner file-write-unlink
  file-write-xattr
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

const named = (name: string, paths: ReadonlyArray<string>) =>
  paths.flatMap((path, index) => ["-D", `${name}_${index}=${path}`]);

/** The start of a command line that runs what follows it with nothing within reach but `reach`. */
export const inSeatbelt = ({ node, libraries, links, reads, data }: Reach) => {
  const shelves = [...new Set(libraries.map((path) => NodePath.posix.dirname(path)))];
  const passed = [...new Set([...above([node, ...libraries, ...links, ...reads, data]), ...links])];
  return [
    SANDBOX_EXEC,
    "-p",
    profile({ libraries, shelves, reads, passed }),
    "-D",
    `NODE=${node}`,
    "-D",
    `DATA=${data}`,
    ...named("LIBRARY", libraries),
    ...named("SHELF", shelves),
    ...named("READ", reads),
    ...named("PASSED", passed),
    "--",
  ];
};
