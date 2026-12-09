#!/bin/sh
# Run the picture-jail bun tests (and the job/nsjail tests that share its code; the nsjail execute tests need the
# native pipe addon and are left to the full image build) in the bun image the kit is built
# with; the host's bun is older. picture-helper.test.ts builds sandbox-picture-helper and the supervisor with gcc. Usage: api/test-picture.sh   (from anywhere). Exits non-zero when a test fails.
set -e
root=$(cd "$(dirname "$0")/.." && pwd)
docker run --rm -v "$root:/src:ro" oven/bun:1.4.4-debian sh -c '
  set -e
  mkdir /w && cd /src && tar cf - --exclude=node_modules api app-kit shared | tar xf - -C /w
  apt-get update >/dev/null && apt-get install -y --no-install-recommends gcc libc6-dev >/dev/null
  cd /w/api && bun install --frozen-lockfile >/dev/null
  bun test src/picture.test.ts src/picture-helper.test.ts src/picture-files.test.ts src/job-helpers.test.ts
  bun test src/nsjail.test.ts -t "NsJail|renderJobConfigOverlay"
'
