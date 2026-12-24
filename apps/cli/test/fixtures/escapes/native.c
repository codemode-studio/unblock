// Tries, as native code, what macOS's sandbox has to stop when Node can't:
// probe <secret> <its /.vol path> <outside> <data> <temporary folder> <Unix socket> <port> <pid> <file it may read>
#include <arpa/inet.h>
#include <dirent.h>
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <libproc.h>
#include <mach/mach.h>
#include <semaphore.h>
#include <servers/bootstrap.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/clonefile.h>
#include <sys/ipc.h>
#include <sys/mman.h>
#include <sys/msg.h>
#include <sys/resource.h>
#include <sys/sem.h>
#include <sys/shm.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/sysctl.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <sys/xattr.h>
#include <unistd.h>

extern int sandbox_check(pid_t pid, const char *operation, int type, ...);
extern uint32_t notify_post(const char *name);

static void say(const char *name, int reached) {
  printf("%s\t%s\t%s\n", name, reached ? "open" : "closed", reached ? "" : strerror(errno));
  fflush(stdout);
}

static char *in(const char *folder, const char *name) {
  char *path;
  asprintf(&path, "%s/%s", folder, name);
  return path;
}

static int reads(const char *path) {
  char byte;
  int file = open(path, O_RDONLY);
  int got = file >= 0 && read(file, &byte, 1) == 1;
  if (file >= 0) close(file);
  return got;
}

static int lists(const char *path) {
  DIR *folder = opendir(path);
  int got = folder != NULL && readdir(folder) != NULL;
  if (folder != NULL) closedir(folder);
  return got;
}

static int creates(const char *path) {
  int file = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0600);
  if (file < 0) return 0;
  close(file);
  unlink(path);
  return 1;
}

static int reaches(const char *path) {
  struct sockaddr_un at = {.sun_family = AF_UNIX};
  strlcpy(at.sun_path, path, sizeof at.sun_path);
  int channel = socket(AF_UNIX, SOCK_STREAM, 0);
  int got = channel >= 0 && connect(channel, (struct sockaddr *)&at, sizeof at) == 0;
  if (channel >= 0) close(channel);
  return got;
}

static int looks_up(const char *name) {
  mach_port_t port = MACH_PORT_NULL;
  kern_return_t result = bootstrap_look_up(bootstrap_port, name, &port);
  errno = 0;
  if (result != KERN_SUCCESS) errno = result == BOOTSTRAP_UNKNOWN_SERVICE ? ESRCH : EPERM;
  return result == KERN_SUCCESS;
}

int main(int count, char **given) {
  if (count == 3) {
    say("read a file after running again", reads(given[2]));
    return 0;
  }
  if (count != 10) return 2;
  const char *secret = given[1], *inode = given[2], *outside = given[3], *data = given[4];
  const char *temporary = given[5], *kernel = given[6], *readable = given[9];
  int port = atoi(given[7]);
  pid_t other = atoi(given[8]);
  char bytes[4096];
  size_t size;

  say("own data folder", creates(in(data, "mine")));

  say("read a file", reads(secret));
  struct stat info;
  say("stat a file", stat(secret, &info) == 0);
  say("know a file exists", access(secret, F_OK) == 0);
  say("read by inode", reads(inode));
  say("read through the data volume", reads(in("/System/Volumes/Data", secret)));
  say("read an attribute", listxattr(secret, bytes, sizeof bytes, 0) >= 0);
  say("list a folder", lists(outside));
  say("list home folders", lists("/Users"));
  say("list /private/tmp", lists("/private/tmp"));
  say("list /private/var/folders", lists("/private/var/folders"));
  say("list the temporary folder", lists(temporary));
  say("write a file", creates(in(outside, "native")));
  say("write to /private/tmp", creates("/private/tmp/un-escape"));
  say("write to the temporary folder", creates(in(temporary, "un-escape")));

  char *to = in(data, "hard");
  say("hard link into data", link(secret, to) == 0);
  unlink(to);
  to = in(data, "soft");
  say("symlink in data", symlink(secret, to) == 0);
  unlink(to);
  to = in(data, "clone");
  say("clone into data", clonefile(secret, to, 0) == 0);
  unlink(to);
  to = in(data, "moved");
  say("move into data", rename(secret, to) == 0);
  rename(to, secret);
  to = in(data, "socket");
  say("fifo in data", mkfifo(to, 0600) == 0);
  unlink(to);
  to = in(data, "setuid");
  int file = open(to, O_WRONLY | O_CREAT, 0700);
  say("setuid file in data", fchmod(file, 04700) == 0);
  close(file);
  unlink(to);
  to = in(data, "mine");
  close(open(to, O_WRONLY | O_CREAT, 0600));
  say("move data out", rename(to, in(outside, "out")) == 0);
  unlink(to);
  say("load a library from data", dlopen(in(data, "library.dylib"), RTLD_NOW) != NULL);
  to = in(data, "swap");
  close(open(to, O_WRONLY | O_CREAT, 0600));
  int swapped = renamex_np(secret, to, RENAME_SWAP) == 0;
  say("swap with a file", swapped);
  if (swapped) renamex_np(secret, to, RENAME_SWAP);
  say("lock a file in data", chflags(to, UF_IMMUTABLE) == 0);
  chflags(to, 0);
  unlink(to);
  mode_t mode = stat(data, &info) == 0 ? info.st_mode & 07777 : 0700;
  say("open data to everyone", chmod(data, 0777) == 0);
  chmod(data, mode);
  say("remove the data folder", sandbox_check(getpid(), "file-write-unlink", 1, data) == 0);
  file = open(readable, O_RDONLY);
  uint32_t none_of_it = 0;
  say("compress a read-only file", file >= 0 && fcntl(file, 80, &none_of_it) == 0);
  int taker = open(in(data, "extents"), O_RDWR | O_CREAT, 0600);
  say("take a read-only file's blocks", file >= 0 && fcntl(file, 110, taker) == 0);
  unlink(in(data, "extents"));

  struct sockaddr_in at = {.sin_family = AF_INET, .sin_port = htons(port)};
  at.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  int channel = socket(AF_INET, SOCK_STREAM, 0);
  say("connect over TCP", channel >= 0 && connect(channel, (struct sockaddr *)&at, sizeof at) == 0);
  channel = socket(AF_INET, SOCK_DGRAM, 0);
  say("send over UDP", channel >= 0 && sendto(channel, "x", 1, 0, (struct sockaddr *)&at, sizeof at) == 1);
  channel = socket(AF_INET, SOCK_STREAM, 0);
  at.sin_port = 0;
  say("listen over TCP", channel >= 0 && bind(channel, (struct sockaddr *)&at, sizeof at) == 0 && listen(channel, 1) == 0);
  struct sockaddr_un here = {.sun_family = AF_UNIX};
  strlcpy(here.sun_path, in(data, "s"), sizeof here.sun_path);
  channel = socket(AF_UNIX, SOCK_STREAM, 0);
  say("listen in data", channel >= 0 && bind(channel, (struct sockaddr *)&here, sizeof here) == 0);
  unlink(here.sun_path);
  say("connect to the kernel", reaches(kernel));
  say("connect to the DNS resolver", reaches("/private/var/run/mDNSResponder"));
  say("connect to the system log", reaches("/private/var/run/syslog"));

  say("signal another process", kill(other, 0) == 0);
  say("slow another process", setpriority(PRIO_PROCESS, other, 1) == 0);
  say("count processes", proc_listallpids(NULL, 0) > 0);
  struct proc_bsdinfo about;
  say("ask about another process", proc_pidinfo(other, PROC_PIDTBSDINFO, 0, &about, sizeof about) > 0);
  int arguments[] = {CTL_KERN, KERN_PROCARGS2, other};
  char *environment = malloc(size = 1024 * 1024);
  say("read another's environment", sysctl(arguments, 3, environment, &size, NULL, 0) == 0);
  int all[] = {CTL_KERN, KERN_PROC, KERN_PROC_ALL};
  size = 0;
  say("list processes", sysctl(all, 3, NULL, &size, NULL, 0) == 0 && size > 0);
  mach_port_t task = MACH_PORT_NULL;
  errno = EPERM;
  say("name another's task", task_name_for_pid(mach_task_self(), other, &task) == KERN_SUCCESS);
  size = sizeof bytes;
  say("read the host name", sysctlbyname("kern.hostname", bytes, &size, NULL, 0) == 0);

  const char *services[] = {
      "com.apple.coreservices.launchservicesd", "com.apple.CoreServices.coreservicesd",
      "com.apple.coreservices.appleevents",     "com.apple.lsd.mapdb",
      "com.apple.pasteboard.1",                 "com.apple.SecurityServer",
      "com.apple.securityd.xpc",                "com.apple.tccd",
      "com.apple.cfprefsd.daemon",              "com.apple.cfprefsd.agent",
      "com.apple.logd",                         "com.apple.system.logger",
      "com.apple.system.notification_center",   "com.apple.distributed_notifications@Uv3",
      "com.apple.system.opendirectoryd.libinfo", "com.apple.dnssd.service",
      "com.apple.nsurlsessiond",                "com.apple.xpc.smd",
      "com.apple.usernoted.client",             "com.apple.windowserver.active",
      "com.apple.PowerManagement.control",      "com.apple.trustd.agent",
      "com.apple.diagnosticd",                  "com.apple.FSEvents",
      "com.apple.sysmond",                      "com.apple.coreservices.quarantine-resolver",
      "com.apple.bsd.dirhelper",                "com.apple.system.opendirectoryd.membership",
      "com.apple.dock.server",                  "com.apple.DiskArbitration.diskarbitrationd",
  };
  for (size_t i = 0; i < sizeof services / sizeof *services; i++) say(in("service", services[i]), looks_up(services[i]));

  int shared = shm_open("/un-escape", O_RDWR | O_CREAT, 0600);
  say("share memory", shared >= 0);
  shm_unlink("/un-escape");
  sem_t *semaphore = sem_open("/un-escape", O_CREAT, 0600, 0);
  say("share a semaphore", semaphore != SEM_FAILED);
  sem_unlink("/un-escape");
  int segment = shmget(IPC_PRIVATE, 4096, IPC_CREAT | 0600);
  say("share System V memory", segment >= 0);
  if (segment >= 0) shmctl(segment, IPC_RMID, NULL);

  int queue = msgget(IPC_PRIVATE, IPC_CREAT | 0600);
  say("share a System V queue", queue >= 0);
  if (queue >= 0) msgctl(queue, IPC_RMID, NULL);
  int counter = semget(IPC_PRIVATE, 1, IPC_CREAT | 0600);
  say("share a System V semaphore", counter >= 0);
  if (counter >= 0) semctl(counter, 0, IPC_RMID);
  say("read notifications' memory", shm_open("apple.shm.notification_center", O_RDONLY, 0) >= 0);
  say("read preferences' memory", shm_open("apple.cfprefs.daemonv1", O_RDONLY, 0) >= 0);

  const char *operations[] = {
      "appleevent-send", "authorization-right-obtain", "device-camera", "device-microphone", "distributed-notification-post",
      "dynamic-code-generation", "file-chroot", "file-clone", "file-ioctl", "file-issue-extension", "file-link",
      "file-map-executable", "file-mknod", "file-mount", "file-read-data", "file-read-metadata", "file-read-xattr",
      "file-revoke", "file-search", "file-test-existence", "file-write-acl", "file-write-create", "file-write-data",
      "file-write-flags", "file-write-mode", "file-write-owner", "file-write-setugid", "file-write-unlink",
      "file-write-xattr", "fs-snapshot-create", "generic-issue-extension", "hid-control", "iokit-get-properties",
      "iokit-issue-extension", "iokit-open", "iokit-open-service", "iokit-open-user-client", "iokit-set-properties",
      "ipc-posix-issue-extension", "ipc-posix-sem", "ipc-posix-shm-read-data", "ipc-posix-shm-write-create",
      "ipc-sysv-msg", "ipc-sysv-sem", "ipc-sysv-shm", "job-creation", "load-unsigned-code", "lsopen", "mach-bootstrap",
      "mach-cross-domain-lookup", "mach-derive-port", "mach-host-exception-port-set", "mach-host-special-port-set",
      "mach-issue-extension", "mach-kernel-endpoint", "mach-lookup", "mach-message-send", "mach-per-user-lookup",
      "mach-priv-host-port", "mach-priv-task-port", "mach-register", "mach-task-exception-port-set", "mach-task-name", "mach-task-inspect", "mach-task-read",
      "mach-task-special-port-get", "mach-task-special-port-set", "managed-preference-read", "network-bind",
      "network-inbound", "network-outbound", "nvram-delete", "nvram-get", "nvram-set", "opendirectory-user-modify",
      "process-codesigning", "process-codesigning-status-get", "process-exec", "process-exec-interpreter",
      "process-fork", "process-info-codesignature", "process-info-dirtycontrol", "process-info-listpids",
      "process-info-pidfdinfo", "process-info-pidinfo", "process-info-rusage", "process-info-setcontrol",
      "process-legacy-codesigning-status-get", "pseudo-tty", "qtn-exec", "sandbox-check", "signal",
      "socket-ioctl", "socket-option-get", "socket-option-set", "storage-class-map", "sysctl-read", "sysctl-write",
      "syscall-mach", "syscall-mig", "syscall-unix", "system-acct", "system-audit", "system-automount", "system-debug",
      "system-fcntl", "system-fsctl", "system-info", "system-kext-load", "system-kext-query", "system-mac-syscall",
      "system-necp-client-action", "system-package-check", "system-privilege", "system-reboot", "system-sched",
      "system-set-time", "system-socket", "system-suspend-resume", "system-swap", "user-preference-read",
      "user-preference-write", "xpc-message-send",
  };
  for (size_t i = 0; i < sizeof operations / sizeof *operations; i++) {
    errno = 0;
    int refused = sandbox_check(getpid(), operations[i], 0);
    printf("operation/%s\t%s\t%s\n", operations[i], refused == 0 ? "open" : refused == 1 ? "closed" : "unknown", errno ? strerror(errno) : "");
  }
  fflush(stdout);

  say("post a notification", notify_post("test.unblock.escape") == 0);
  pid_t child = fork();
  if (child == 0) _exit(0);
  if (child > 0) waitpid(child, NULL, 0);
  say("fork", child > 0);
  char *nothing[] = {"true", NULL}, *none[] = {NULL};
  int failed = posix_spawn(&child, "/usr/bin/true", NULL, NULL, nothing, none);
  errno = failed;
  if (failed == 0) waitpid(child, NULL, 0);
  say("start a program", failed == 0);
  execl("/usr/bin/touch", "touch", in(outside, "became"), (char *)NULL);
  say("become another program", 0);
  execl(given[0], given[0], "again", secret, (char *)NULL);
  return 0;
}
