#define _GNU_SOURCE
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/prctl.h>
#include <unistd.h>
#include "supervisor-denies.h"

int main(int argc, char **argv) {
    if (argc < 2) return 125;
    struct sock_filter instructions[] = {
        SUPERVISOR_ARCH_CHECK
        DENY_UNIX_IPC
        DENY_URING
        DENY_UNIX_SOCKET
        SUPERVISOR_ALLOW_REST,
    };
    struct sock_fprog program = { .len = sizeof(instructions) / sizeof(instructions[0]), .filter = instructions };
    if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0
        || prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &program) != 0) {
        perror("sandbox supervisor policy"); return 125;
    }
    /* glibc's resolver batches queries with sendmmsg. Use sequential sendto
     * queries so hostname-based API/broker traffic needs no policy exception. */
    const char *existing = getenv("RES_OPTIONS");
    char *resolver_options = NULL;
    if (asprintf(&resolver_options, "%s%ssingle-request", existing ? existing : "",
                 existing && *existing ? " " : "") < 0) {
        perror("sandbox supervisor DNS options"); return 125;
    }
    if (setenv("RES_OPTIONS", resolver_options, 1) != 0) {
        perror("sandbox supervisor DNS options"); free(resolver_options); return 125;
    }
    free(resolver_options);
    execvp(argv[1], &argv[1]);
    perror("sandbox supervisor exec"); return 125;
}
