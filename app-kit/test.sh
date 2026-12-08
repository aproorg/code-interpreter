#!/bin/sh
# Check la-build in the app-kit image stage: the good fixture builds one page, the two bad ones fail with the error shown.
# Usage: app-kit/test.sh   (from the repo root; needs docker)
set -e
docker buildx build -q --target app-kit-builder -f api/Dockerfile -t app-kit-test --load . >/dev/null
run() {
  docker run --rm --network none --read-only --tmpfs /tmp --tmpfs /mnt/data:rw,noexec \
    -v "$PWD/app-kit/la-build:/usr/local/bin/la-build:ro" -v "$PWD/app-kit/fixtures/$1:/src:ro" app-kit-test \
    sh -c 'cp -r /src /mnt/data/app && la-build'
}
run good | grep -q "la-build: ok" && echo "ok good builds"
run badcall 2>&1 | grep -q "TS2554" && echo "ok badcall fails the type check"
run syntax 2>&1 | grep -q "TS17008" && echo "ok syntax fails"
