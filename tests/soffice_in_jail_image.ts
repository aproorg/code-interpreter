// Run in a disposable guest rootfs image with --privileged --network none.
// Converts office files with LibreOffice inside the shipped jail, through the
// installed entrypoint and bundled API, so the image, the jail policy, the
// preload shim and the launcher hook all run together.
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, writeFileSync, renameSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  EXECUTION_MANIFEST_HEADER,
  executionManifestBodySha256,
  signExecutionManifestWithPrivateKey,
} from '../api/src/execution-manifest';

const shimPath = '/usr/local/lib/lo-socket-shim.so';
const missingLibraryMessage = `lo-socket-shim: ${shimPath} is missing; LibreOffice cannot start in this sandbox`;
const conversionLimitMilliseconds = 30000;
const entries = ['soffice', 'libreoffice', 'loffice', '/usr/lib/libreoffice/program/soffice'];

const runtime = '/pkgs/bash/1.0.0';
mkdirSync(runtime, { recursive: true });
writeFileSync(`${runtime}/pkg-info.json`, JSON.stringify({ language: 'bash', version: '1.0.0' }));
writeFileSync(`${runtime}/.package-installed`, '');
writeFileSync(`${runtime}/run`, '#!/bin/sh\nexec /bin/bash "$@"\n', { mode: 0o755 });

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const base = 'http://127.0.0.1:2000/api/v2';

// Production open-file and process limits apply unless a case passes its own
// environment. The run timeout, CPU time and output cap are raised so one job can
// run many conversions; each conversion is timed under 30 s inside the job instead.
function startServer(extraEnvironment: Record<string, string> = {}) {
  const child = spawn('/sandbox_api/entrypoint.sh', [], {
    env: {
      ...process.env,
      // Hosted Docker runners do not delegate cgroups. NsJail namespaces,
      // per-job identities, seccomp and the supervisor filter remain enabled.
      SANDBOX_USE_CGROUPV2: 'false',
      SANDBOX_REQUIRE_EGRESS_MANIFEST: 'true',
      SANDBOX_EXECUTION_MANIFEST_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      SANDBOX_LOG_LEVEL: 'error',
      // Several conversions share one job.
      SANDBOX_RUN_TIMEOUT: '240000',
      SANDBOX_RUN_CPU_TIME: '240000',
      SANDBOX_OUTPUT_MAX_SIZE: '65536',
      ...extraEnvironment,
    },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  return { child, exited: once(child, 'exit') };
}
type Server = ReturnType<typeof startServer>;

async function waitUntilReady(running: Server) {
  for (let attempt = 0; attempt < 100; attempt++) {
    assert.equal(running.child.exitCode, null, 'guest entrypoint exited before API readiness');
    const ready = await fetch(`${base}/health`, { signal: AbortSignal.timeout(1000) })
      .then(response => response.ok).catch(() => false);
    if (ready) return;
    await Bun.sleep(100);
  }
  assert.fail('guest API did not become ready');
}

async function stopServer(running: Server) {
  running.child.kill('SIGTERM');
  const timer = setTimeout(() => running.child.kill('SIGKILL'), 5000);
  await running.exited;
  clearTimeout(timer);
}

let server = startServer();

type JobResult = { code: number; stdout: string; stderr: string };
let jobCounter = 0;

async function runJob(script: string, extraFiles: { name: string; content: string }[] = []): Promise<JobResult> {
  jobCounter++;
  const body = {
    session_id: `soffice-jail-${jobCounter}`,
    language: 'bash',
    version: '1.0.0',
    // Clearing the workspace on exit keeps the API from trying to upload every generated file.
    files: [{ name: 'main.sh', content: `trap 'find /mnt/data -mindepth 1 -delete' EXIT\n${script}` }, ...extraFiles],
  };
  const now = Math.floor(Date.now() / 1000);
  const manifest = signExecutionManifestWithPrivateKey({
    v: 1, exec_id: `soffice-jail-${jobCounter}`, tenant_id: 'test', user_id: 'test', session_key: 'test',
    input_files: [], read_sessions: [], output_session_id: body.session_id,
    max_upload_bytes: 1024, max_output_files: 1, max_requests: 10,
    iat: now, exp: now + 600, tool_call_socket: false,
    execute_body_sha256: executionManifestBodySha256(body),
  }, privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
  const response = await fetch(`${base}/execute`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [EXECUTION_MANIFEST_HEADER]: manifest },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(280000),
  });
  const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
  return result.run;
}

// Flat ODF text fixtures and a timed converter, generated inside the job so no binary is committed.
const preludeSource = String.raw`
cd /mnt/data
NS='xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0"'
header() { printf '<?xml version="1.0" encoding="UTF-8"?>\n<office:document %s office:version="1.3" office:mimetype="application/vnd.oasis.opendocument.%s">' "$NS" "$1"; }
make_fodp() {
  { header presentation; printf '<office:body><office:presentation>'
    for i in $(seq 1 "$1"); do
      printf '<draw:page draw:name="page%s"><draw:frame svg:x="2cm" svg:y="2cm" svg:width="20cm" svg:height="3cm"><draw:text-box><text:p>Slide %s</text:p></draw:text-box></draw:frame></draw:page>' "$i" "$i"
    done
    printf '</office:presentation></office:body></office:document>'; } > "$2"
}
make_fodt() { { header text; printf '<office:body><office:text><text:p>Hello document</text:p></office:text></office:body></office:document>'; } > "$1"; }
make_fods() { { header spreadsheet; printf '<office:body><office:spreadsheet><table:table table:name="Sheet1"><table:table-row><table:table-cell office:value-type="string"><text:p>Hello</text:p></table:table-cell><table:table-cell office:value-type="float" office:value="42"><text:p>42</text:p></table:table-cell></table:table-row></table:table></office:spreadsheet></office:body></office:document>'; } > "$1"; }
# convert <entry> <format> <file> -> one line: RESULT <file> <format> code= ms= magic=
convert() {
  local entry=$1 format=$2 file=$3 start end code
  start=$(date +%s%N)
  "$entry" --headless --convert-to "$format" --outdir /mnt/data "$file" > convert.log 2>&1
  code=$?
  end=$(date +%s%N)
  local output="/mnt/data/$(basename "@{file%.*}").@{format%%:*}"
  local magic=none
  [ -f "$output" ] && magic=$(head -c4 "$output" | tr -d '\0')
  echo "RESULT $(basename "$file") $format code=$code ms=$(( (end - start) / 1000000 )) magic=$magic"
  [ "$code" = 0 ] || tail -c 300 convert.log
}
`;
const prelude = preludeSource.replaceAll('@{', '${');

function parseResults(run: JobResult) {
  return [...run.stdout.matchAll(/^RESULT (\S+) (\S+) code=(\d+) ms=(\d+) magic=(.*)$/gm)].map(match => ({
    file: match[1], format: match[2], code: Number(match[3]), milliseconds: Number(match[4]), magic: match[5],
  }));
}

function assertConversion(run: JobResult, file: string, format: string, magic: string, label: string) {
  const found = parseResults(run).find(result => result.file === file && result.format === format);
  assert(found, `${label}: no result line for ${file} -> ${format}: ${JSON.stringify(run)}`);
  assert.equal(found.code, 0, `${label}: ${file} -> ${format} exited ${found.code}: ${JSON.stringify(run)}`);
  assert(found.magic.startsWith(magic), `${label}: ${file} -> ${format} output starts with ${JSON.stringify(found.magic)}, not ${magic}`);
  assert(found.milliseconds < conversionLimitMilliseconds, `${label}: ${file} -> ${format} took ${found.milliseconds} ms`);
}

// Runs inside the job under bun. Calls the shim's own exports through dlopen so they are
// reached even though the dynamic loader would otherwise resolve libc first.
const probe = String.raw`
import { dlopen, FFIType, ptr } from 'bun:ffi';
import { openSync, closeSync, readdirSync, readlinkSync, existsSync } from 'node:fs';
const mode = process.argv[2];
const i32 = FFIType.i32, pointer = FFIType.ptr;
const libc = dlopen('libc.so.6', {
  socketpair: { args: [i32, i32, i32, pointer], returns: i32 },
  socket: { args: [i32, i32, i32], returns: i32 },
  connect: { args: [i32, pointer, i32], returns: i32 },
  __errno_location: { args: [], returns: pointer },
}).symbols;
const { read } = await import('bun:ffi');
const errno = () => read.i32(libc.__errno_location());
const pairBuffer = new Int32Array(2);
const unixAddress = new Uint8Array(110); unixAddress[0] = 1; unixAddress.set(new TextEncoder().encode('/tmp/lo-probe.sock'), 2);
const tcpAddress = new Uint8Array(16); tcpAddress[0] = 2; tcpAddress[2] = 0; tcpAddress[3] = 80; tcpAddress.set([127, 0, 0, 1], 4);
const descriptors = () => new Set(readdirSync('/proc/self/fd'));
const target = (descriptor) => { try { return readlinkSync('/proc/self/fd/' + descriptor); } catch { return 'closed'; } };
const say = (text) => console.log(text);
if (mode === 'plain') {
  say('socketpair ' + libc.socketpair(1, 1, 0, ptr(pairBuffer)) + ' ' + errno());
  say('socket ' + libc.socket(1, 1, 0) + ' ' + errno());
} else {
  const shim = dlopen('/usr/local/lib/lo-socket-shim.so', {
    socketpair: { args: [i32, i32, i32, pointer], returns: i32 },
    socket: { args: [i32, i32, i32], returns: i32 },
    shutdown: { args: [i32, i32], returns: i32 },
    close: { args: [i32], returns: i32 },
    close_range: { args: [FFIType.u32, FFIType.u32, i32], returns: i32 },
    dup2: { args: [i32, i32], returns: i32 },
    dup3: { args: [i32, i32, i32], returns: i32 },
    accept: { args: [i32, pointer, pointer], returns: i32 },
    accept4: { args: [i32, pointer, pointer, i32], returns: i32 },
  }).symbols;
  if (mode === 'connect') {
    const beforeLinks = [...descriptors()].map((entry) => target(entry).replace(/\[\d+\]/, '')).filter((link) => link !== 'closed');
    say('pair ' + shim.socketpair(1, 1, 0, ptr(pairBuffer)));
    const listener = shim.socket(1, 1, 0);
    const pairEnds = [pairBuffer[0], pairBuffer[1]];
    say('unix connect ' + libc.connect(pairEnds[0], ptr(unixAddress), unixAddress.length) + ' ' + errno());
    say('tcp connect ' + libc.connect(listener, ptr(tcpAddress), tcpAddress.length) + ' ' + errno());
    say('inet socket ' + libc.socket(2, 1, 0) + ' ' + errno());
    const links = (set) => [...set].map((entry) => target(entry).replace(/\[\d+\]/, '')).filter((link) => link !== 'closed');
    const count = (list, wanted) => list.filter((link) => link === wanted).length;
    const after = links(descriptors());
    const pipesGained = count(after, 'pipe:') - count(beforeLinks, 'pipe:');
    say('gained pipes ' + pipesGained + ' others ' + (after.length - beforeLinks.length - pipesGained));
  }
  if (mode === 'close') {
    const before = descriptors().size;
    const listener = shim.socket(1, 1, 0);
    say('listener adds ' + (descriptors().size - before));
    shim.close(listener);
    say('listener close leaves ' + (descriptors().size - before));
    shim.socketpair(1, 1, 0, ptr(pairBuffer));
    const reused = pairBuffer[0];
    shim.close(reused);
    say('pair end closed ' + target(reused));
    const reopened = openSync('/dev/null', 'r');
    say('reused ' + (reopened === reused));
    say('shutdown on reused ' + shim.shutdown(reopened, 0) + ' ' + errno());
  }
  if (mode === 'reuse') {
    const baseline = descriptors();
    const newDescriptors = () => [...descriptors()].filter((entry) => !baseline.has(entry)).map(Number);
    const partnerOf = (listener) => newDescriptors().find((entry) => entry !== listener);
    const devNull = () => openSync('/dev/null', 'r');
    const first = shim.socket(1, 1, 0);
    const firstPartner = partnerOf(first);
    shim.close_range(firstPartner, firstPartner, 0);
    const swept = devNull();
    say('swept number reused ' + (swept === firstPartner));
    shim.close(first);
    say('after close_range reuse ' + target(swept));
    closeSync(swept);
    const second = shim.socket(1, 1, 0);
    const secondPartner = partnerOf(second);
    const stand = devNull();
    shim.dup2(stand, secondPartner);
    shim.close(second);
    say('after dup2 replace ' + target(secondPartner));
    closeSync(secondPartner); closeSync(stand);
    const third = shim.socket(1, 1, 0);
    shim.close_range(third, third, 0);
    say('listener swept leaves ' + newDescriptors().length);
  }
  if (mode === 'interpose') {
    const O_CLOEXEC = 0o2000000, CLOSE_RANGE_CLOEXEC = 4;
    const listenerWithPartner = () => {
      const before = descriptors();
      const listener = shim.socket(1, 1, 0);
      const partner = [...descriptors()].map(Number).find((entry) => entry !== listener && !before.has(String(entry)));
      return { listener, partner };
    };
    const first = listenerWithPartner();
    const stand = openSync('/dev/null', 'r');
    say('dup3 onto partner ' + shim.dup3(stand, first.partner, O_CLOEXEC));
    shim.close(first.listener);
    say('dup3 replaced partner ' + target(first.partner));
    const second = listenerWithPartner();
    say('dup3 onto itself ' + shim.dup3(second.listener, second.listener, 0) + ' ' + errno());
    say('shutdown after failed dup3 ' + shim.shutdown(second.listener, 0));
    say('accept after failed dup3 ' + shim.accept(second.listener, null, null) + ' ' + errno());
    const third = listenerWithPartner();
    const beforeRange = descriptors().size;
    say('close_range cloexec ' + shim.close_range(Math.min(third.listener, third.partner), Math.max(third.listener, third.partner), CLOSE_RANGE_CLOEXEC));
    say('close_range cloexec leaves ' + (descriptors().size - beforeRange));
    say('shutdown after close_range ' + shim.shutdown(third.listener, 0));
    say('accept after close_range ' + shim.accept(third.listener, null, null) + ' ' + errno());
  }
  if (mode === 'accept') {
    const nonBlocking = shim.socket(1, 1 | 2048, 0);
    say('accept nonblocking ' + shim.accept(nonBlocking, null, null) + ' ' + errno());
    say('accept4 nonblocking ' + shim.accept4(nonBlocking, null, null, 0) + ' ' + errno());
    const blocking = shim.socket(1, 1, 0);
    shim.shutdown(blocking, 0);
    say('accept after shutdown ' + shim.accept(blocking, null, null) + ' ' + errno());
  }
  if (mode === 'limit') {
    const held = [];
    const fillBelow = (number) => { for (;;) { const next = openSync('/dev/null', 'r'); held.push(next); if (next >= number - 1) return; } };
    fillBelow(4094);
    for (const first of [4094, 4095, 4096]) {
      while (held[held.length - 1] < first - 1) held.push(openSync('/dev/null', 'r'));
      pairBuffer[0] = -7; pairBuffer[1] = -7;
      const result = shim.socketpair(1, 1, 0, ptr(pairBuffer));
      const code = errno();
      say('pair at ' + first + ' result ' + result + (result === 0 ? ' ends ' + pairBuffer[0] + ',' + pairBuffer[1] : ' errno ' + code) +
        ' leaked ' + [first, first + 1].filter((descriptor) => existsSync('/proc/self/fd/' + descriptor)).length);
      if (result === 0) { shim.close(pairBuffer[0]); shim.close(pairBuffer[1]); }
    }
    const listenerResult = shim.socket(1, 1, 0);
    say('listener at limit ' + listenerResult + ' errno ' + errno());
  }
}
`;

try {
  await waitUntilReady(server);

  // Control: the real launcher without the shim must fail, which proves the ban is active.
  const control = await runJob(`${prelude}
make_fodt control.fodt
env -u LD_PRELOAD /usr/lib/libreoffice/program/oosplash.real --headless --convert-to pdf --outdir /mnt/data control.fodt > control.log 2>&1
echo "CONTROL code=$? pdf=$([ -f control.pdf ] && echo yes || echo no)"
tail -c 300 control.log
`);
  assert.match(control.stdout, /CONTROL code=(?!0)\d+ pdf=no/, `control without the shim must fail: ${JSON.stringify(control)}`);
  assert.match(control.stdout, /ERROR 4 forking process/, `control must fail on the socket ban: ${JSON.stringify(control)}`);

  // FR-02: ordinary jobs carry no preload in the environment or the memory map.
  const plain = await runJob(`echo "LD_PRELOAD=[\${LD_PRELOAD-unset}]"; echo "mapped=$(grep -c lo-socket-shim /proc/self/maps)"; [ -e /etc/ld.so.preload ] && echo "ld.so.preload present"`);
  assert.match(plain.stdout, /LD_PRELOAD=\[unset\]/, `plain job must not preload: ${JSON.stringify(plain)}`);
  assert.match(plain.stdout, /mapped=0/, `plain job must not map the shim: ${JSON.stringify(plain)}`);
  assert.doesNotMatch(plain.stdout, /ld\.so\.preload present/, 'a global preload file would load the shim into every job');

  // FR-01, FR-04: pptx, docx and xlsx to PDF through every entry. One job per entry.
  for (const entry of entries) {
    const run = await runJob(`${prelude}
make_fodp 1 deck.fodp; make_fodt note.fodt; make_fods sheet.fods
convert ${entry} pptx deck.fodp; convert ${entry} docx note.fodt; convert ${entry} xlsx sheet.fods
convert ${entry} pdf deck.pptx; convert ${entry} pdf note.docx; convert ${entry} pdf sheet.xlsx
`);
    for (const [file, format] of [['deck.fodp', 'pptx'], ['note.fodt', 'docx'], ['sheet.fods', 'xlsx']]) {
      assertConversion(run, file, format, 'PK', entry);
    }
    for (const file of ['deck.pptx', 'note.docx', 'sheet.xlsx']) assertConversion(run, file, 'pdf', '%PDF', entry);
  }

  // NFR-02 and FR-08: a 30-slide deck within the limit, then page 1 as PNG.
  const deck = await runJob(`${prelude}
make_fodp 30 big.fodp
convert soffice pptx big.fodp; convert soffice pdf big.pptx
pdftoppm -png -f 1 -l 1 big.pdf page
echo "PNG magic=$(head -c4 page-*1.png | tail -c3)"
`);
  assertConversion(deck, 'big.fodp', 'pptx', 'PK', '30 slides');
  assertConversion(deck, 'big.pptx', 'pdf', '%PDF', '30 slides');
  assert.match(deck.stdout, /PNG magic=PNG/, `pdftoppm must write a PNG: ${JSON.stringify(deck)}`);

  // Two conversions at once in one job, each with its own profile.
  const concurrent = await runJob(`${prelude}
make_fodt first.fodt; make_fodt second.fodt
soffice -env:UserInstallation=file:///mnt/data/profile-one --headless --convert-to pdf --outdir /mnt/data/one first.fodt > one.log 2>&1 &
first=$!
soffice -env:UserInstallation=file:///mnt/data/profile-two --headless --convert-to pdf --outdir /mnt/data/two second.fodt > two.log 2>&1 &
second=$!
wait $first; echo "ONE code=$? magic=$(head -c4 /mnt/data/one/first.pdf)"
wait $second; echo "TWO code=$? magic=$(head -c4 /mnt/data/two/second.pdf)"
`);
  assert.match(concurrent.stdout, /ONE code=0 magic=%PDF/, `first concurrent conversion: ${JSON.stringify(concurrent)}`);
  assert.match(concurrent.stdout, /TWO code=0 magic=%PDF/, `second concurrent conversion: ${JSON.stringify(concurrent)}`);

  // FR-11: random bytes named .pptx behind a zip signature (bare random bytes are imported as text and
  // give a PDF with exit 0) exit non-zero with no PDF inside the limit.
  const corrupt = await runJob(`${prelude}
{ printf 'PK\\003\\004'; head -c 4096 /dev/urandom; } > bad.pptx
convert soffice pdf bad.pptx
echo "PDF exists: $([ -f bad.pdf ] && echo yes || echo no)"
`);
  const corruptResult = parseResults(corrupt)[0];
  assert(corruptResult, `corrupt input produced no result line: ${JSON.stringify(corrupt)}`);
  assert.notEqual(corruptResult.code, 0, `corrupt input must exit non-zero: ${JSON.stringify(corrupt)}`);
  assert.equal(corruptResult.magic, 'none', 'corrupt input must write no PDF');
  assert(corruptResult.milliseconds < conversionLimitMilliseconds, `corrupt input took ${corruptResult.milliseconds} ms`);
  assert.match(corrupt.stdout, /PDF exists: no/);

  // FR-09: job code still gets EPERM from socketpair() and socket(AF_UNIX).
  const probeFile = { name: 'probe.ts', content: probe };
  const denied = await runJob('bun probe.ts plain', [probeFile]);
  assert.match(denied.stdout, /^socketpair -1 1$/m, `socketpair must give EPERM: ${JSON.stringify(denied)}`);
  assert.match(denied.stdout, /^socket -1 1$/m, `socket(AF_UNIX) must give EPERM: ${JSON.stringify(denied)}`);

  // FR-10: a job that preloads the shim gains pipes only and cannot connect anywhere.
  const connected = await runJob(`LD_PRELOAD=${shimPath} bun probe.ts connect`, [probeFile]);
  assert.match(connected.stdout, /^pair 0$/m, `shim socketpair must work: ${JSON.stringify(connected)}`);
  assert.match(connected.stdout, /^unix connect -1 \d+$/m, `unix connect must fail: ${JSON.stringify(connected)}`);
  assert.match(connected.stdout, /^tcp connect -1 \d+$/m, `tcp connect must fail: ${JSON.stringify(connected)}`);
  assert.match(connected.stdout, /^inet socket -1 1$/m, `AF_INET socket must still give EPERM: ${JSON.stringify(connected)}`);
  assert.match(connected.stdout, /^gained pipes 4 others 0$/m, `shim must add exactly four pipe ends: ${JSON.stringify(connected)}`);

  // close() on fake fds releases both ends and does not poison a reused descriptor number.
  const closing = await runJob(`LD_PRELOAD=${shimPath} bun probe.ts close`, [probeFile]);
  assert.match(closing.stdout, /^listener adds 2$/m, `a fake listener is two pipe ends: ${JSON.stringify(closing)}`);
  assert.match(closing.stdout, /^listener close leaves 0$/m, `closing a listener must release its write end: ${JSON.stringify(closing)}`);
  assert.match(closing.stdout, /^pair end closed closed$/m, `close() must reach the real close: ${JSON.stringify(closing)}`);
  assert.match(closing.stdout, /^reused true$/m, `reopened descriptor must reuse the number: ${JSON.stringify(closing)}`);
  assert.match(closing.stdout, /^shutdown on reused -1 88$/m, `a reused number is a real fd, so shutdown gives ENOTSOCK: ${JSON.stringify(closing)}`);

  // A listener's write end closed outside close() must not be closed again when the listener goes.
  const reuse = await runJob(`LD_PRELOAD=${shimPath} bun probe.ts reuse`, [probeFile]);
  assert.match(reuse.stdout, /^swept number reused true$/m, `close_range frees the partner number for reuse: ${JSON.stringify(reuse)}`);
  assert.match(reuse.stdout, /^after close_range reuse \/dev\/null$/m, `closing a listener must leave a reused partner number open: ${JSON.stringify(reuse)}`);
  assert.match(reuse.stdout, /^after dup2 replace \/dev\/null$/m, `closing a listener must leave a dup2-replaced partner number open: ${JSON.stringify(reuse)}`);
  assert.match(reuse.stdout, /^listener swept leaves 0$/m, `close_range over a listener must release its write end: ${JSON.stringify(reuse)}`);

  // dup3 over a listener's write end must not be closed again with the listener; a failing dup3 and a
  // CLOEXEC-only close_range must leave the table alone.
  const interposing = await runJob(`LD_PRELOAD=${shimPath} timeout 20 bun probe.ts interpose`, [probeFile]);
  // Wrong version: no dup3 interposer, so closing the listener closes the number dup3 put /dev/null on.
  assert.match(interposing.stdout, /^dup3 replaced partner \/dev\/null$/m, `closing a listener must leave a dup3-replaced partner number open: ${JSON.stringify(interposing)}`);
  // Wrong version: forget() before the real call, so the failed dup3 drops the listener from the table.
  assert.match(interposing.stdout, /^dup3 onto itself -1 22$/m, `dup3 onto itself must give EINVAL: ${JSON.stringify(interposing)}`);
  assert.match(interposing.stdout, /^accept after failed dup3 -1 103$/m, `a failed dup3 must leave the listener fake: ${JSON.stringify(interposing)}`);
  // Wrong version: the CLOEXEC guard removed, so the sweep forgets descriptors the kernel keeps open.
  assert.match(interposing.stdout, /^close_range cloexec leaves 0$/m, `close_range with CLOEXEC must close nothing: ${JSON.stringify(interposing)}`);
  assert.match(interposing.stdout, /^accept after close_range -1 103$/m, `close_range with CLOEXEC must leave the listener fake: ${JSON.stringify(interposing)}`);

  // accept on a fake listener: non-blocking returns EAGAIN at once; blocking still wakes on shutdown.
  const accepting = await runJob(`LD_PRELOAD=${shimPath} timeout 20 bun probe.ts accept`, [probeFile]);
  assert.match(accepting.stdout, /^accept nonblocking -1 11$/m, `non-blocking accept must give EAGAIN, not block: ${JSON.stringify(accepting)}`);
  assert.match(accepting.stdout, /^accept4 nonblocking -1 11$/m, `non-blocking accept4 must give EAGAIN, not block: ${JSON.stringify(accepting)}`);
  assert.match(accepting.stdout, /^accept after shutdown -1 103$/m, `blocking accept after shutdown gives ECONNABORTED: ${JSON.stringify(accepting)}`);

  // FR-06: with the library gone, soffice prints one line naming it and exits 127.
  renameSync(shimPath, `${shimPath}.away`);
  try {
    const missing = await runJob(`${prelude}
make_fodt missing.fodt
soffice --headless --convert-to pdf --outdir /mnt/data missing.fodt > out.log 2> err.log
echo "CODE=$?"
cat err.log
`);
    assert.match(missing.stdout, /^CODE=127$/m, `missing library must exit 127: ${JSON.stringify(missing)}`);
    const errorLines = missing.stdout.split('\n').filter(line => line.startsWith('lo-socket-shim:'));
    assert.deepEqual(errorLines, [missingLibraryMessage]);
    assert.equal(missing.stdout.split('\n').filter(line => !/^(CODE=127|)$/.test(line) && line !== missingLibraryMessage).length, 0,
      `stderr must hold the one line and nothing else: ${JSON.stringify(missing)}`);
  } finally {
    renameSync(`${shimPath}.away`, shimPath);
  }

  // Fake descriptor table limit: 4095 is the last number it holds; a pipe end at 4096 or above is refused.
  // This is the only case that needs more open files than the production default allows.
  await stopServer(server);
  server = startServer({ SANDBOX_MAX_OPEN_FILES: '8192' });
  await waitUntilReady(server);
  const limit = await runJob(`ulimit -n 8192; LD_PRELOAD=${shimPath} bun probe.ts limit`, [probeFile]);
  assert.match(limit.stdout, /^pair at 4094 result 0 ends 4094,4095 leaked 2$/m, `ends 4094 and 4095 fit: ${JSON.stringify(limit)}`);
  assert.match(limit.stdout, /^pair at 4095 result -1 errno 24 leaked 0$/m, `end 4096 does not fit, errno EMFILE, both ends closed: ${JSON.stringify(limit)}`);
  assert.match(limit.stdout, /^pair at 4096 result -1 errno 24 leaked 0$/m, `ends above 4096 do not fit, both ends closed: ${JSON.stringify(limit)}`);
  assert.match(limit.stdout, /^listener at limit -1 errno 24$/m, `a listener refuses too: ${JSON.stringify(limit)}`);

  console.log('PASS: LibreOffice converts inside the shipped jail');
} finally {
  await stopServer(server);
}
