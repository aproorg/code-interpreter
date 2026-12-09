#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>
#include "supervisor-denies.h"
#include "picture-chrome-args.h"

/* Takes the picture jail's nsjail run out of the API process. The API runs under sandbox-supervisor-policy,
 * which denies socketpair/sendmsg/sendmmsg, and every child inherits that; Chrome traps without them. This helper
 * starts before the filter, carries the same filter minus those three, and runs nothing but one fixed nsjail
 * command line built from validated values.
 *
 * Protocol, one request at a time: fd 0 carries "v1 <reqDir> <outDir> <width> <height> <uid> <gid>\n" (at most
 * MAX_LINE bytes); fd 1 answers "<exitcode> <len>\n" and <len> bytes of nsjail's output tail. A refusal is
 * exit code -1 with the reason as the body. EOF on fd 0 ends the helper. */

#define MAX_LINE 4096
#define MAX_TAIL 65536
#define DEADLINE_SECONDS 35 /* PICTURE_HELPER_DEADLINE_S overrides it, for tests */
#define MEM_MAX "1073741824"
#define ROOT "/tmp/sandbox"
#define MIN_SIDE 200
#define MAX_SIDE 4000
#define NOBODY 65534
#define DEFAULT_ID_COUNT 8UL

static void write_all(const char *data, size_t len) {
    while (len > 0) {
        ssize_t n = write(1, data, len);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) exit(1);
        data += n;
        len -= (size_t)n;
    }
}

static void reply(int code, const char *body, size_t len) {
    char head[48];
    int n = snprintf(head, sizeof head, "%d %zu\n", code, len);
    write_all(head, (size_t)n);
    write_all(body, len);
}

static void refuse(const char *reason) { reply(-1, reason, strlen(reason)); }

static int parse_number(const char *s, unsigned long *out) {
    size_t n = strlen(s);
    if (n == 0 || n > 10) return 0;
    for (size_t i = 0; i < n; i++) if (s[i] < '0' || s[i] > '9') return 0;
    *out = strtoul(s, NULL, 10);
    return 1;
}

static unsigned long env_number(const char *name, unsigned long fallback) {
    const char *v = getenv(name);
    unsigned long n;
    return v && parse_number(v, &n) ? n : fallback;
}

static int is_dir(const char *path) {
    struct stat st;
    return lstat(path, &st) == 0 && S_ISDIR(st.st_mode);
}

/* /tmp/sandbox/<id>[/<name>...]: plain names only, never "." or "..", and every folder on the way a real folder. */
static int plain_folder(const char *path) {
    size_t root = strlen(ROOT);
    size_t len = strlen(path);
    if (len <= root + 1 || len >= MAX_LINE || strncmp(path, ROOT "/", root + 1) != 0) return 0;
    char walked[MAX_LINE];
    memcpy(walked, path, root);
    walked[root] = 0;
    if (!is_dir("/tmp") || !is_dir(walked)) return 0;
    size_t start = root + 1;
    for (int first = 1; start <= len; first = 0) {
        size_t end = start;
        while (path[end] && path[end] != '/') {
            char c = path[end];
            int word = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '-';
            if (!word && !(c == '.' && !first)) return 0;
            end++;
        }
        size_t part = end - start;
        if (part == 0 || (part == 1 && path[start] == '.') || (part == 2 && path[start] == '.' && path[start + 1] == '.')) return 0;
        memcpy(walked, path, end);
        walked[end] = 0;
        if (!is_dir(walked)) return 0;
        if (!path[end]) return 1;
        start = end + 1;
    }
    return 0;
}

static int plain_file(const char *dir, const char *name) {
    char path[MAX_LINE + 16];
    struct stat st;
    snprintf(path, sizeof path, "%s/%s", dir, name);
    return lstat(path, &st) == 0 && S_ISREG(st.st_mode);
}

/* The same range the API hands out: SANDBOX_JOB_UID_COUNT ids from the base (config.ts: it defaults to
 * SANDBOX_MAX_CONCURRENT_JOBS, which defaults to 8; the gid range uses the same count). */
static int job_id(const char *field, unsigned long base_default, const char *base_env, unsigned long *out) {
    unsigned long v;
    if (!parse_number(field, &v)) return 0;
    if (strcmp(getenv("SANDBOX_PER_JOB_UIDS") ? getenv("SANDBOX_PER_JOB_UIDS") : "true", "true") != 0) {
        *out = NOBODY;
        return v == NOBODY;
    }
    unsigned long base = env_number(base_env, base_default);
    unsigned long count = env_number("SANDBOX_JOB_UID_COUNT", env_number("SANDBOX_MAX_CONCURRENT_JOBS", DEFAULT_ID_COUNT));
    *out = v;
    return v >= base && v < base + count;
}

/* Every job workspace is chowned to the job's identity (workspace-isolation.ts), and so is what the jail makes in
 * it. With per-job ids on, a folder owned by anyone else is not this job's and is not bound into a jail. */
static int owned_by(const char *path, unsigned long uid, unsigned long gid) {
    struct stat st;
    const char *per = getenv("SANDBOX_PER_JOB_UIDS");
    if (per && strcmp(per, "true") != 0) return 1;
    return lstat(path, &st) == 0 && st.st_uid == uid && st.st_gid == gid;
}

struct tail {
    char data[MAX_TAIL];
    size_t len;
};

static void tail_add(struct tail *t, const char *data, size_t n) {
    if (n >= MAX_TAIL) {
        data += n - MAX_TAIL;
        n = MAX_TAIL;
    }
    if (t->len + n > MAX_TAIL) {
        size_t drop = t->len + n - MAX_TAIL;
        memmove(t->data, t->data + drop, t->len - drop);
        t->len -= drop;
    }
    memcpy(t->data + t->len, data, n);
    t->len += n;
}

static long now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return ts.tv_sec * 1000L + ts.tv_nsec / 1000000L;
}

static void run_nsjail(char **argv) {
    int out[2];
    if (pipe2(out, O_CLOEXEC) != 0) return refuse("la-shot: helper could not open a pipe");
    pid_t pid = fork();
    if (pid < 0) {
        close(out[0]);
        close(out[1]);
        return refuse("la-shot: helper could not fork");
    }
    if (pid == 0) {
        char *no_env[] = { NULL };
        setpgid(0, 0);
        int null = open("/dev/null", O_RDONLY);
        if (null < 0 || dup2(null, 0) < 0 || dup2(out[1], 1) < 0 || dup2(out[1], 2) < 0) _exit(126);
        for (int fd = 3; fd < 4096; fd++) close(fd);
        execve(argv[0], argv, no_env);
        _exit(127);
    }
    setpgid(pid, pid);
    close(out[1]);
    static struct tail tail;
    tail.len = 0;
    long deadline = now_ms() + (long)env_number("PICTURE_HELPER_DEADLINE_S", DEADLINE_SECONDS) * 1000L;
    int timed_out = 0;
    for (;;) {
        long left = deadline - now_ms();
        if (left <= 0) {
            timed_out = 1;
            break;
        }
        struct pollfd p = { .fd = out[0], .events = POLLIN };
        int ready = poll(&p, 1, (int)left);
        if (ready < 0 && errno == EINTR) continue;
        if (ready < 0) break;
        if (ready == 0) continue;
        char chunk[4096];
        ssize_t n = read(out[0], chunk, sizeof chunk);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) break;
        tail_add(&tail, chunk, (size_t)n);
    }
    close(out[0]);
    int status = 0;
    /* nsjail can close its output and keep running, so the wait honours the deadline too. */
    for (int killed = 0;;) {
        if (timed_out && !killed) {
            kill(-pid, SIGKILL);
            kill(pid, SIGKILL);
            killed = 1;
        }
        pid_t r = waitpid(pid, &status, WNOHANG);
        if (r == pid || (r < 0 && errno != EINTR)) break;
        if (!killed && now_ms() >= deadline) {
            timed_out = 1;
            continue;
        }
        struct timespec nap = { 0, 10 * 1000000L };
        nanosleep(&nap, NULL);
    }
    int code = WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
    reply(code, tail.data, tail.len);
}

static void handle(char *line) {
    char *field[8];
    int count = 0;
    for (char *p = line;; p++) {
        if (count == 8) return refuse("la-shot: refused: too many fields");
        field[count++] = p;
        while (*p && *p != ' ') p++;
        if (!*p) break;
        *p = 0;
    }
    if (count != 7 || strcmp(field[0], "v1") != 0) return refuse("la-shot: refused: not a v1 request");
    const char *req = field[1], *out = field[2];
    unsigned long width, height, uid, gid;
    if (!plain_folder(req) || !plain_folder(out)) return refuse("la-shot: refused: folder is not a plain folder under " ROOT);
    if (!plain_file(req, "index.html")) return refuse("la-shot: refused: index.html is missing or not a plain file");
    if (!parse_number(field[3], &width) || !parse_number(field[4], &height)
        || width < MIN_SIDE || width > MAX_SIDE || height < MIN_SIDE || height > MAX_SIDE) {
        return refuse("la-shot: refused: width and height must be whole numbers from 200 to 4000");
    }
    if (!job_id(field[5], 200000, "SANDBOX_JOB_UID_BASE", &uid) || !job_id(field[6], 200000, "SANDBOX_JOB_GID_BASE", &gid)) {
        return refuse("la-shot: refused: uid or gid is not a job identity");
    }

    if (!owned_by(req, uid, gid) || !owned_by(out, uid, gid)) return refuse("la-shot: refused: folder is not owned by the job identity");

    char user[48], group[48], bind_in[2 * MAX_LINE], bind_out[2 * MAX_LINE];
    snprintf(user, sizeof user, "%d:%lu:1", NOBODY, uid);
    snprintf(group, sizeof group, "%d:%lu:1", NOBODY, gid);
    snprintf(bind_in, sizeof bind_in, "%s:/mnt/in", req);
    snprintf(bind_out, sizeof bind_out, "%s:/mnt/data", out);
    char size[24];
    snprintf(size, sizeof size, "--window-size=%lu,%lu", width, height);

    const char *nsjail = getenv("NSJAIL_PATH") ? getenv("NSJAIL_PATH") : "/usr/sbin/nsjail";
    const char *cfg = getenv("PICTURE_CFG") ? getenv("PICTURE_CFG") : "/sandbox_api/config/picture.cfg";
    const char *jail[] = { PICTURE_JAIL_COMMAND };
    char *argv[96];
    int n = 0;
    argv[n++] = (char *)nsjail;
    char *fixed[] = {
        "-q", "--config", (char *)cfg, "--seccomp_policy", "/sandbox_api/config/picture.kafel",
        "--user", user, "--group", group,
        "-s", "/usr/bin:/bin", "-s", "/usr/lib:/lib", "-s", "/usr/lib64:/lib64",
        "-R", bind_in, "-B", bind_out,
        "--time_limit", "30", "--rlimit_as", "inf", "--rlimit_fsize", "100", "--rlimit_nofile", "1024",
        "--rlimit_nproc", "256", "--rlimit_core", "0", "--rlimit_cpu", "30", "--rlimit_stack", "soft",
        "--rlimit_memlock", "0",
    };
    for (size_t i = 0; i < sizeof fixed / sizeof fixed[0]; i++) argv[n++] = fixed[i];
    /* fontconfig config for Chrome's text; without it the page falls back to a serif face.
       The runner image keeps it only in the job rootfs, so fall back to that copy. */
    if (is_dir("/etc/fonts")) {
        argv[n++] = "-R";
        argv[n++] = "/etc/fonts";
    } else if (is_dir("/sandbox-rootfs/etc/fonts")) {
        argv[n++] = "-R";
        argv[n++] = "/sandbox-rootfs/etc/fonts:/etc/fonts";
    }
    const char *cgroup = getenv("SANDBOX_USE_CGROUPV2");
    if (!cgroup || strcmp(cgroup, "true") == 0) {
        argv[n++] = "--use_cgroupv2";
        argv[n++] = "--cgroup_mem_max";
        argv[n++] = MEM_MAX;
    }
    argv[n++] = "--";
    argv[n++] = "/usr/local/bin/spec-guard";
    for (size_t i = 0; i < sizeof jail / sizeof jail[0]; i++) {
        argv[n++] = strncmp(jail[i], "--window-size=", 14) == 0 ? size : (char *)jail[i];
    }
    argv[n] = NULL;
    run_nsjail(argv);
}

int main(void) {
    /* The API is this process's parent and runs as root: without this it could ptrace the helper, which carries a
     * filter the API does not. */
    if (prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) != 0) {
        perror("sandbox picture helper dumpable");
        return 125;
    }
    struct sock_filter instructions[] = {
        SUPERVISOR_ARCH_CHECK
        DENY_URING
        DENY_UNIX_SOCKET
        SUPERVISOR_ALLOW_REST,
    };
    struct sock_fprog program = { .len = sizeof(instructions) / sizeof(instructions[0]), .filter = instructions };
    if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0 || prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &program) != 0) {
        perror("sandbox picture helper policy");
        return 125;
    }
    signal(SIGPIPE, SIG_IGN);
    static char line[MAX_LINE + 1];
    for (;;) {
        size_t len = 0;
        int c, too_long = 0;
        while ((c = getchar_unlocked()) != EOF && c != '\n') {
            if (len < MAX_LINE) line[len] = (char)c;
            if (++len >= MAX_LINE) too_long = 1;
        }
        if (c == EOF) return 0;
        if (too_long) {
            refuse("la-shot: refused: request line too long");
            continue;
        }
        line[len] = 0;
        handle(line);
    }
}
