/* Preload library for LibreOffice only. The sandbox denies socketpair() and
 * socket(AF_UNIX); LibreOffice needs both to start and uses them one way, so
 * they are answered with pipes. Every call on a descriptor this library did
 * not create goes to the real libc function unchanged. */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <sys/socket.h>
#include <unistd.h>

#define FAKE_DESCRIPTOR_LIMIT 4096

enum { NOT_FAKE = 0, PAIR_END, LISTENER };

/* Entry 'kind' is written last on creation and cleared first on close, so a
 * reused descriptor number is never mistaken for a fake one. 'partner' is a
 * listener's write end: closing it wakes a blocked accept. 'owner' is the
 * reverse link, so a partner closed on its own cannot be closed again through
 * a number that has since been reused. */
static signed char kind_of[FAKE_DESCRIPTOR_LIMIT];
static int partner_of[FAKE_DESCRIPTOR_LIMIT];
static int owner_of[FAKE_DESCRIPTOR_LIMIT];

#define REAL(name) \
    ({ static __typeof__(&name) real; \
       if (!real) real = (__typeof__(&name))dlsym(RTLD_NEXT, #name); \
       real; })

static int kind(int descriptor) {
    if (descriptor < 0 || descriptor >= FAKE_DESCRIPTOR_LIMIT) return NOT_FAKE;
    return __atomic_load_n(&kind_of[descriptor], __ATOMIC_ACQUIRE);
}

static void release_partner(int descriptor) {
    int partner = __atomic_exchange_n(&partner_of[descriptor], -1, __ATOMIC_ACQ_REL);
    if (partner < 0) return;
    __atomic_store_n(&kind_of[partner], NOT_FAKE, __ATOMIC_RELEASE);
    __atomic_store_n(&owner_of[partner], -1, __ATOMIC_RELEASE);
    REAL(close)(partner);
}

/* Called before a descriptor number stops being the fake it was. */
static void forget(int descriptor) {
    if (kind(descriptor) == NOT_FAKE) return;
    __atomic_store_n(&kind_of[descriptor], NOT_FAKE, __ATOMIC_RELEASE);
    int owner = __atomic_exchange_n(&owner_of[descriptor], -1, __ATOMIC_ACQ_REL);
    if (owner >= 0) {
        int expected = descriptor;
        __atomic_compare_exchange_n(&partner_of[owner], &expected, -1, 0, __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE);
    }
    release_partner(descriptor);
}

/* Both ends are made by pipe2; any end the table cannot hold is closed. */
static int make_pipe(int flags, int ends[2]) {
    if (pipe2(ends, flags) != 0) return -1;
    if (ends[0] >= FAKE_DESCRIPTOR_LIMIT || ends[1] >= FAKE_DESCRIPTOR_LIMIT) {
        REAL(close)(ends[0]);
        REAL(close)(ends[1]);
        errno = EMFILE;
        return -1;
    }
    return 0;
}

int socketpair(int domain, int type, int protocol, int descriptors[2]) {
    if (domain != AF_UNIX) return REAL(socketpair)(domain, type, protocol, descriptors);
    int ends[2];
    if (make_pipe((type & SOCK_CLOEXEC ? O_CLOEXEC : 0) | (type & SOCK_NONBLOCK ? O_NONBLOCK : 0), ends) != 0) return -1;
    for (int index = 0; index < 2; index++) {
        partner_of[ends[index]] = -1;
        owner_of[ends[index]] = -1;
        __atomic_store_n(&kind_of[ends[index]], PAIR_END, __ATOMIC_RELEASE);
        descriptors[index] = ends[index];
    }
    return 0;
}

int socket(int domain, int type, int protocol) {
    if (domain != AF_UNIX) return REAL(socket)(domain, type, protocol);
    int ends[2];
    if (make_pipe(O_CLOEXEC | (type & SOCK_NONBLOCK ? O_NONBLOCK : 0), ends) != 0) return -1;
    if (!(type & SOCK_CLOEXEC)) fcntl(ends[0], F_SETFD, 0);
    partner_of[ends[0]] = ends[1];
    partner_of[ends[1]] = -1;
    owner_of[ends[0]] = -1;
    owner_of[ends[1]] = ends[0];
    __atomic_store_n(&kind_of[ends[1]], PAIR_END, __ATOMIC_RELEASE);
    __atomic_store_n(&kind_of[ends[0]], LISTENER, __ATOMIC_RELEASE);
    return ends[0];
}

int bind(int descriptor, const struct sockaddr *address, socklen_t length) {
    switch (kind(descriptor)) {
    case NOT_FAKE: return REAL(bind)(descriptor, address, length);
    case LISTENER: return 0;
    default: errno = EINVAL; return -1;
    }
}

int listen(int descriptor, int backlog) {
    switch (kind(descriptor)) {
    case NOT_FAKE: return REAL(listen)(descriptor, backlog);
    case LISTENER: return 0;
    default: errno = EINVAL; return -1;
    }
}

/* Nobody connects to a fake listener: block until shutdown() or close() wakes it. */
static int accept_fake(int descriptor) {
    if (kind(descriptor) != LISTENER) { errno = EINVAL; return -1; }
    if (fcntl(descriptor, F_GETFL) & O_NONBLOCK) { errno = EAGAIN; return -1; }
    struct pollfd waiting = { .fd = descriptor, .events = POLLIN };
    for (;;) {
        int ready = poll(&waiting, 1, -1);
        if (ready < 0 && errno == EINTR) continue;
        if (ready < 0) return -1;
        errno = ECONNABORTED;
        return -1;
    }
}

int accept(int descriptor, struct sockaddr *address, socklen_t *length) {
    if (kind(descriptor) == NOT_FAKE) return REAL(accept)(descriptor, address, length);
    return accept_fake(descriptor);
}

int accept4(int descriptor, struct sockaddr *address, socklen_t *length, int flags) {
    if (kind(descriptor) == NOT_FAKE) return REAL(accept4)(descriptor, address, length, flags);
    return accept_fake(descriptor);
}

int shutdown(int descriptor, int how) {
    switch (kind(descriptor)) {
    case NOT_FAKE: return REAL(shutdown)(descriptor, how);
    case LISTENER: release_partner(descriptor); return 0;
    default: return 0;
    }
}

int close(int descriptor) {
    forget(descriptor);
    return REAL(close)(descriptor);
}

int close_range(unsigned int first, unsigned int last, int flags) {
    if (!(flags & CLOSE_RANGE_CLOEXEC))
        for (unsigned int descriptor = first; descriptor <= last && descriptor < FAKE_DESCRIPTOR_LIMIT; descriptor++)
            forget((int)descriptor);
    return REAL(close_range)(first, last, flags);
}

int dup2(int old_descriptor, int new_descriptor) {
    int result = REAL(dup2)(old_descriptor, new_descriptor);
    if (result >= 0 && old_descriptor != new_descriptor) forget(new_descriptor);
    return result;
}

int dup3(int old_descriptor, int new_descriptor, int flags) {
    int result = REAL(dup3)(old_descriptor, new_descriptor, flags);
    if (result >= 0) forget(new_descriptor);
    return result;
}
