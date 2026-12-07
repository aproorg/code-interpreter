# LibreOffice in the jail (fork note)

This fork runs LibreOffice inside the sandbox jail through a preload library, `lo-socket-shim`. This note records why the shim exists, what it changes, and what keeps it working. It is fork-only and is not meant for upstream.

## Why the shim exists

The jail denies `socket()` and `socketpair()`. Upstream's proposed policy is [ADR 0012](adr/0012-pipe-only-python-runtime.md) (status: Proposed, not a settled decision), which removes the Unix stream socketpairs the Python runtime used to keep. LibreOffice needs a socketpair to start, so without a change every `soffice` conversion fails with `ERROR 4 forking process`.

The seccomp policy stays byte-identical to the last synced upstream commit. Re-enabling `AF_UNIX` sockets would reopen the `MSG_OOB` use-after-free class, so the fork adapts LibreOffice instead of the policy.

## What the shim does

- Source: `docker/lo-socket-shim.c`, built as `/usr/local/lib/lo-socket-shim.so` in the gcc build stage of `api/Dockerfile`. It is not built in the runtime stage.
- It fakes only `socketpair(AF_UNIX)` and `socket(AF_UNIX)`, backing them with anonymous pipes. It exports `socketpair`, `socket`, `bind`, `listen`, `accept`, `accept4`, `shutdown` and `close`, plus the interposers `close_range`, `dup2` and `dup3`, which clear a fake descriptor from the table when it is closed or replaced outside `close()`. A non-blocking `accept` on a fake listener returns `EAGAIN`.
- Every call on a descriptor the shim did not create goes straight to the real libc symbol through `dlsym(RTLD_NEXT, ...)`.
- The launcher is wrapped, not the binary. `/usr/lib/libreoffice/program/oosplash` is a `#!/bin/sh` script that preloads the shim and `exec`s `oosplash.real`. Every LibreOffice entry (`soffice`, `libreoffice`, `loffice`, `program/soffice`) execs `oosplash`, so one hook covers all of them.
- Other jobs never see the shim. Their `LD_PRELOAD` is unset and no shim is mapped.

If the shim library is missing, the launcher prints `lo-socket-shim: /usr/local/lib/lo-socket-shim.so is missing; LibreOffice cannot start in this sandbox` to stderr and exits 127.

## Keeping it working

- `tests/soffice_in_jail_image.ts` runs real conversions through the production guest image, inside the real jail. It also runs a control job with the shim disabled and requires it to fail with `ERROR 4 forking process`, which proves the ban is still active.
- `.github/workflows/apro-soffice.yml` runs that test on `pull_request` and on `push` to `main` and `sync/**`, on amd64 and arm64. Upstream's `ci.yml` is not edited, because every sync overwrites it.
- The same workflow runs `scripts/apro-policy-unchanged.sh <upstream> <base>`. It renders the seccomp policy at HEAD and at the upstream commit, and requires them to be byte-identical. It also requires `api/src/nsjail.ts` and `api/config/sandbox.cfg` to be unchanged since the fork's base. Both refs are written in the workflow.

## When it breaks

- An upstream sync that changes the seccomp policy or the launcher makes the check red. Read the failing conversion in the job log first.
- After a sync, the policy check compares against old refs. Re-read the new policy, then update both refs in the workflow: the synced upstream commit and the fork commit the sync lands on.
- A LibreOffice upgrade that renames `oosplash` breaks the hook. The in-jail test catches this.
- A missing shim fails with the message above and exit 127, not with a silent fallback.
