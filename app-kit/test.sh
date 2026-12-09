#!/bin/sh
# Check la-build in the app-kit image stage (good fixture builds, two bad ones fail with the error shown), then
# la-shot with headless Chrome: network blocked, stub powers, errors reported, canned MCP data used.
# Usage: app-kit/test.sh   (from the repo root; needs docker). Exits 1 on the first failed check.
set -e
docker buildx build -q --target app-kit-builder -f api/Dockerfile -t app-kit-test --load . >/dev/null
printf 'FROM app-kit-test\nRUN apt-get update && apt-get install -y --no-install-recommends chromium-headless-shell fonts-dejavu && rm -rf /var/lib/apt/lists/*\n' \
  | docker build -q -t app-kit-shot-test - >/dev/null
run() { # fixture, then extra commands after la-build; DOCKER_OPTS adds docker run options
  docker run --rm $DOCKER_OPTS --network none --read-only --tmpfs /tmp --tmpfs /mnt/data:rw,noexec \
    -v "$PWD/app-kit/la-build:/usr/local/bin/la-build:ro" -v "$PWD/app-kit/la-shot:/usr/local/bin/la-shot:ro" \
    -v "$PWD/app-kit/fixtures/$1:/src:ro" app-kit-shot-test sh -c "cp -r /src /mnt/data/app && cd ${RUN_CWD:-/} && la-build $2" 2>&1 || true
}
check() { # name, output, then grep patterns that must all match (a leading ! means must not match)
  name=$1; out=$2; shift 2
  for p in "$@"; do
    case $p in
      !*) if echo "$out" | grep -q -- "${p#!}"; then echo "FAIL $name: found '${p#!}'"; echo "$out"; exit 1; fi ;;
      *) if ! echo "$out" | grep -q -- "$p"; then echo "FAIL $name: missing '$p'"; echo "$out"; exit 1; fi ;;
    esac
  done
  echo "ok $name"
}
check "good builds" "$(run good)" "la-build: ok"
check "page stamped with the source fingerprint" "$(run good '&& cat /mnt/data/app/dist/index.html')" \
  '<meta name="la-source" content="a1e6e35c8ebc47911df2471b380246130ae3ec488243f189ab2ae689db798349">'
check "first build run from inside the project (bun caches the folder at start)" "$(RUN_CWD=/mnt/data/app run good)" "la-build: ok"
check "badcall fails the type check" "$(run badcall)" "TS2554"
check "syntax fails" "$(run syntax)" "TS17008"
check "good page pictured with no errors" "$(run good '&& la-shot')" "la-shot: no errors"
check "errors reported and network blocked" "$(run shoterr '&& la-shot')" "Uncaught Error: thrown on purpose" \
  "console.error: broken on purpose" "network blocked" "!NETWORK REACHED" "la-shot: 2 error"
check "canned MCP data used" "$(run mcpdata '&& la-shot')" "la-shot: no errors" "!no canned answer"
check "la-build works when the jail denies socketpair" \
  "$(DOCKER_OPTS="--security-opt seccomp=$PWD/app-kit/fixtures/no-socketpair.json" run good)" "la-build: ok"
check "la-build still shows type errors when socketpair is denied" \
  "$(DOCKER_OPTS="--security-opt seccomp=$PWD/app-kit/fixtures/no-socketpair.json" run badcall)" "TS2554" "type check failed"
check "in a job la-shot files a request and runs no Chrome" \
  "$(run good '&& SANDBOX_LANGUAGE=bash la-shot && cat /mnt/data/app/dist/.la-shot/request.json && ls /mnt/data/app/dist | tr "\\n" " "')" \
  "la-shot: picture requested" '{"width":1024,"height":640}' "index.html $" "!NETWORK"
check "in a job la-shot passes the size and leaves no old picture" \
  "$(run good '&& touch /mnt/data/app/dist/shot.png && SANDBOX_LANGUAGE=bash la-shot --width 900 --height 600 && cat /mnt/data/app/dist/.la-shot/request.json && ls /mnt/data/app/dist/.la-shot | tr "\\n" " " && ls /mnt/data/app/dist | tr "\\n" " "')" \
  '{"width":900,"height":600}' "index.html request.json index.html $"
check "plain multi-file html builds to one page with css and js inlined" \
  "$(run plain '&& cat /mnt/data/app/dist/index.html')" "la-build: ok" "#010203" "PLAINJS-marker" '<meta name="la-source"' \
  '!<link' '!src=' '!style.css' '!app.js'
check "plain page pictured with no errors" "$(run plain '&& la-shot')" "la-shot: no errors"
check "plain page with a remote script url is refused" "$(run plainremote)" "la-build:.*https://cdn.example.com/lib.js" "!la-build: ok"
check "main.tsx wins over index.html" "$(run both '&& cat /mnt/data/app/dist/index.html')" "la-build: ok" "main.tsx" "!PLAINJS-marker" "TSX-marker"
