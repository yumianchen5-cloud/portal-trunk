/* Portal run jail: restrict this process (and its children) with Landlock so the
 * filesystem is readable/executable everywhere but writable only under the paths
 * given as arguments. Then exec the command.
 *
 * Why Landlock and not namespaces: on this host unprivileged user namespaces are
 * refused (`unshare --user --map-root-user` fails writing uid_map), so bwrap and
 * friends cannot work. Landlock is a per-process LSM that an unprivileged process
 * may apply to itself, needs no root, and is *enforced by the kernel* — which is
 * what makes "聊天脚本只能写自己工作区" a verifiable promise instead of a cwd
 * convention.
 *
 * Usage: run-jail <ro-or-rw-path[:rw]>... -- <cmd> [args...]
 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/landlock.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

#ifndef LANDLOCK_ACCESS_FS_REFER
#define LANDLOCK_ACCESS_FS_REFER (1ULL << 13)
#endif
#ifndef LANDLOCK_ACCESS_FS_TRUNCATE
#define LANDLOCK_ACCESS_FS_TRUNCATE (1ULL << 14)
#endif
#ifndef LANDLOCK_ACCESS_FS_IOCTL_DEV
#define LANDLOCK_ACCESS_FS_IOCTL_DEV (1ULL << 15)
#endif

static int ll_create_ruleset(const struct landlock_ruleset_attr *a, size_t s, __u32 f) {
  return syscall(__NR_landlock_create_ruleset, a, s, f);
}
static int ll_add_rule(int fd, enum landlock_rule_type t, const void *a, __u32 f) {
  return syscall(__NR_landlock_add_rule, fd, t, a, f);
}
static int ll_restrict_self(int fd, __u32 f) {
  return syscall(__NR_landlock_restrict_self, fd, f);
}

int main(int argc, char **argv) {
  int abi = ll_create_ruleset(NULL, 0, LANDLOCK_CREATE_RULESET_VERSION);
  if (abi < 0) { fprintf(stderr, "run-jail: landlock unavailable: %s\n", strerror(errno)); return 120; }
  /* ABI 3 is the first version that mediates truncate writes. */
  if (abi < 3) { fprintf(stderr, "run-jail: landlock ABI %d is too old; ABI >= 3 required\n", abi); return 131; }

  __u64 fs = LANDLOCK_ACCESS_FS_EXECUTE | LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_READ_DIR
           | LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_REMOVE_DIR | LANDLOCK_ACCESS_FS_REMOVE_FILE
           | LANDLOCK_ACCESS_FS_MAKE_CHAR | LANDLOCK_ACCESS_FS_MAKE_DIR | LANDLOCK_ACCESS_FS_MAKE_REG
           | LANDLOCK_ACCESS_FS_MAKE_SOCK | LANDLOCK_ACCESS_FS_MAKE_FIFO | LANDLOCK_ACCESS_FS_MAKE_BLOCK
           | LANDLOCK_ACCESS_FS_MAKE_SYM;
  if (abi >= 2) fs |= LANDLOCK_ACCESS_FS_REFER;
  if (abi >= 3) fs |= LANDLOCK_ACCESS_FS_TRUNCATE;
  if (abi >= 5) fs |= LANDLOCK_ACCESS_FS_IOCTL_DEV;

  struct landlock_ruleset_attr attr; memset(&attr, 0, sizeof(attr));
  attr.handled_access_fs = fs;
  int ruleset = ll_create_ruleset(&attr, sizeof(attr), 0);
  if (ruleset < 0) { fprintf(stderr, "run-jail: ruleset: %s\n", strerror(errno)); return 121; }

  __u64 ro = LANDLOCK_ACCESS_FS_EXECUTE | LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_READ_DIR;
  int i = 1;
  for (; i < argc && strcmp(argv[i], "--") != 0; i++) {
    char buf[4096];
    size_t n = strlen(argv[i]);
    int rw = 0;
    if (n > 3 && strcmp(argv[i] + n - 3, ":rw") == 0) { rw = 1; n -= 3; }
    if (n == 0 || n >= sizeof(buf)) { fprintf(stderr, "run-jail: bad path\n"); return 122; }
    memcpy(buf, argv[i], n); buf[n] = 0;
    int fd = open(buf, O_PATH | O_CLOEXEC);
    if (fd < 0) { fprintf(stderr, "run-jail: open %s: %s\n", buf, strerror(errno)); return 123; }
    struct stat st;
    if (fstat(fd, &st) != 0) { fprintf(stderr, "run-jail: stat %s: %s\n", buf, strerror(errno)); return 132; }
    struct landlock_path_beneath_attr pb; memset(&pb, 0, sizeof(pb));
    if (S_ISDIR(st.st_mode)) {
      pb.allowed_access = rw ? fs : ro;
    } else {
      __u64 file_ro = LANDLOCK_ACCESS_FS_READ_FILE;
      __u64 file_rw = file_ro | LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_TRUNCATE;
      if (abi >= 5) file_rw |= LANDLOCK_ACCESS_FS_IOCTL_DEV;
      pb.allowed_access = rw ? file_rw : file_ro;
    }
    pb.parent_fd = fd;
    if (ll_add_rule(ruleset, LANDLOCK_RULE_PATH_BENEATH, &pb, 0) != 0) {
      fprintf(stderr, "run-jail: add %s: %s\n", buf, strerror(errno)); return 124;
    }
    close(fd);
  }
  if (i + 1 >= argc) { fprintf(stderr, "run-jail: missing -- cmd\n"); return 125; }
  /* Every jailed workload (script, DSH, MCP-run exec) has the same
   * maximum per-process anonymous data allowance. This protects the
   * 4 GiB host from a single agent allocating gigabytes; it does not
   * replace an aggregate cgroup/pids budget for the entire process tree.
   */
  struct rlimit data_limit = { 768ULL * 1024 * 1024, 768ULL * 1024 * 1024 };
  if (setrlimit(RLIMIT_DATA, &data_limit) != 0) {
    fprintf(stderr, "run-jail: set data limit: %s\n", strerror(errno));
    return 129;
  }
  struct rlimit core_limit = { 0, 0 };
  if (setrlimit(RLIMIT_CORE, &core_limit) != 0) {
    fprintf(stderr, "run-jail: disable core dumps: %s\n", strerror(errno));
    return 130;
  }

  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) { fprintf(stderr, "run-jail: nnp: %s\n", strerror(errno)); return 126; }
  if (ll_restrict_self(ruleset, 0) != 0) { fprintf(stderr, "run-jail: restrict: %s\n", strerror(errno)); return 127; }
  close(ruleset);
  execvp(argv[i + 1], &argv[i + 1]);
  fprintf(stderr, "run-jail: exec %s: %s\n", argv[i + 1], strerror(errno));
  return 128;
}
