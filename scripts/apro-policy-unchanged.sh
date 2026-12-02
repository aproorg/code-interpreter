#!/usr/bin/env bash
# Usage: apro-policy-unchanged.sh <upstream-ref> <base-ref>
# Fails unless the rendered seccomp policy at HEAD equals the one at <upstream-ref>
# and api/src/nsjail.ts and api/config/sandbox.cfg are unchanged from <base-ref>.
set -euo pipefail

[ $# -eq 2 ] || { echo "usage: $0 <upstream-ref> <base-ref>" >&2; exit 2; }
upstream=$1
base=$2
root=$(git rev-parse --show-toplevel)
tmp=$(mktemp -d)
cleanup() {
  git -C "$root" worktree remove --force "$tmp/head" 2>/dev/null || true
  git -C "$root" worktree remove --force "$tmp/upstream" 2>/dev/null || true
  rm -rf "$tmp"
}
trap cleanup EXIT

# Older bun lacks perf_hooks.monitorEventLoopDelay, which metrics.ts calls at import.
cat >"$tmp/preload.ts" <<'EOF'
import ph from 'perf_hooks';
(ph as any).monitorEventLoopDelay = () => ({ enable() {}, disable() {}, reset() {} });
EOF

render() {
  git -C "$root" worktree add --detach "$tmp/$1" "$2" >/dev/null 2>&1
  (cd "$tmp/$1/api" && bun --preload "$tmp/preload.ts" scripts/dump-seccomp-policy.ts >"$tmp/$1.policy")
  [ -s "$tmp/$1.policy" ] || { echo "empty policy rendered at $2" >&2; exit 1; }
}

render head HEAD
render upstream "$upstream"

if ! diff "$tmp/upstream.policy" "$tmp/head.policy" >&2; then
  echo "seccomp policy at HEAD differs from $upstream" >&2
  exit 1
fi

if ! git -C "$root" diff --exit-code "$base" -- api/src/nsjail.ts api/config/sandbox.cfg >&2; then
  echo "api/src/nsjail.ts or api/config/sandbox.cfg changed since $base" >&2
  exit 1
fi
echo "seccomp policy identical to $upstream; nsjail.ts and sandbox.cfg unchanged since $base"
