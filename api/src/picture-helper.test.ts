import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { jailCommand } from './picture';

// These build the helper with gcc and chown request folders to job ids, so they need Linux and root:
// api/test-picture.sh runs them as root in a container (CI: .github/workflows/apro-picture.yml).
const AS_ROOT = process.platform === 'linux' && process.getuid?.() === 0;

/* Builds sandbox-picture-helper with the Dockerfile's flags and drives it through its pipes, with NSJAIL_PATH
 * pointing at a stub that prints its argv. Needs gcc and Linux (api/test-picture.sh runs it in a container). */

const printArgv = 'for a in "$@"; do printf "%s\\n" "$a"; done';
const SRC = __dirname;
const GCC = ['-O2', '-static', '-Wall', '-Wextra', '-Werror', `-I${SRC}`];
const ROOT = '/tmp/sandbox';
const BASE = 200000;

let work: string;
let helper: string;
let ran: string;
let probe: string;
let policy: string;
const made: string[] = [];

function build(out: string, source: string): string {
  const r = spawnSync('gcc', [...GCC, '-o', out, source], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`gcc ${source}: ${r.stderr}`);
  return out;
}

function stub(name: string, body: string): string {
  const file = path.join(work, name);
  fs.writeFileSync(file, `#!/bin/sh\necho run >> ${ran}\n${body}\n`, { mode: 0o755 });
  return file;
}


beforeAll(() => {
  if (!AS_ROOT) return;
  fs.mkdirSync(ROOT, { recursive: true });
  work = fs.mkdtempSync(path.join(os.tmpdir(), 'picture-helper-'));
  ran = path.join(work, 'ran');
  helper = build(path.join(work, 'helper'), path.join(SRC, 'picture-helper.c'));
  policy = build(path.join(work, 'policy'), path.join(SRC, 'supervisor-policy.c'));
  fs.writeFileSync(path.join(work, 'probe.c'), `
#define _GNU_SOURCE
#include <errno.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <sys/uio.h>
#include <unistd.h>
#define SHOW(name, call) do { errno = 0; long r = (long)(call); printf("%s=%s\\n", name, r < 0 ? (errno == EPERM ? "EPERM" : "other") : "ok"); } while (0)
int main(void) {
    int sv[2] = { -1, -1 };
    char byte = 'x';
    struct iovec io = { &byte, 1 };
    struct msghdr msg;
    memset(&msg, 0, sizeof msg);
    msg.msg_iov = &io;
    msg.msg_iovlen = 1;
    struct mmsghdr mm;
    memset(&mm, 0, sizeof mm);
    mm.msg_hdr = msg;
    SHOW("socketpair", socketpair(AF_UNIX, SOCK_STREAM, 0, sv));
    SHOW("sendmsg", sendmsg(sv[0], &msg, 0));
    SHOW("sendmmsg", sendmmsg(sv[0], &mm, 1, 0));
    SHOW("socket_unix", socket(AF_UNIX, SOCK_STREAM, 0));
    SHOW("io_uring_setup", syscall(SYS_io_uring_setup, 1, NULL));
    SHOW("io_uring_enter", syscall(SYS_io_uring_enter, -1, 0, 0, 0, NULL, 0));
    SHOW("io_uring_register", syscall(SYS_io_uring_register, -1, 0, NULL, 0));
    return 0;
}
`);
  probe = build(path.join(work, 'probe'), path.join(work, 'probe.c'));
});

afterAll(() => {
  if (!AS_ROOT) return;
  fs.rmSync(work, { recursive: true, force: true });
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});

/* Job workspaces belong to the job's identity; the helper only binds folders that do. */
function own(f: { req: string; out: string }, uid = BASE + 7, gid = uid) {
  for (const d of [f.req, f.out]) fs.chownSync(d, uid, gid);
}

function folders(uid = BASE + 7, gid = uid): { id: string; req: string; out: string } {
  const id = fs.mkdtempSync(path.join(ROOT, 'ph-')).slice(ROOT.length + 1);
  made.push(path.join(ROOT, id));
  const req = path.join(ROOT, id, 'req');
  const out = path.join(ROOT, id, 'out');
  fs.mkdirSync(req);
  fs.mkdirSync(out);
  fs.writeFileSync(path.join(req, 'index.html'), '<html></html>');
  fs.chownSync(req, uid, gid);
  fs.chownSync(out, uid, gid);
  return { id, req, out };
}

interface Reply { code: number; body: string }

class Session {
  child: ChildProcessWithoutNullStreams;
  private buf = Buffer.alloc(0);
  private waiting: (() => void) | null = null;
  exited: Promise<number | null>;

  constructor(nsjail: string, env: Record<string, string> = {}, bin = helper) {
    // fds 3-7 are extra inherited descriptors, there to prove the helper does not pass them on.
    this.child = spawn(bin, [], { env: { NSJAIL_PATH: nsjail, ...env }, stdio: ['pipe', 'pipe', 'pipe', 'pipe', 'pipe', 'pipe', 'pipe', 'pipe'] }) as ChildProcessWithoutNullStreams;
    this.child.stdout.on('data', d => {
      this.buf = Buffer.concat([this.buf, d]);
      this.waiting?.();
    });
    this.exited = new Promise(r => this.child.on('close', code => r(code)));
  }

  async reply(): Promise<Reply> {
    for (;;) {
      const nl = this.buf.indexOf(10);
      if (nl >= 0) {
        const [code, len] = this.buf.subarray(0, nl).toString().split(' ').map(Number);
        if (this.buf.length >= nl + 1 + len) {
          const body = this.buf.subarray(nl + 1, nl + 1 + len).toString('utf8');
          this.buf = this.buf.subarray(nl + 1 + len);
          return { code, body };
        }
      }
      await new Promise<void>(r => { this.waiting = r; });
    }
  }

  async ask(line: string): Promise<Reply> {
    this.child.stdin.write(`${line}\n`);
    return this.reply();
  }

  async end(): Promise<number | null> {
    this.child.stdin.end();
    return this.exited;
  }
}

const line = (req: string, out: string, w: string | number = 900, h: string | number = 700, uid: string | number = BASE + 7, gid: string | number = BASE + 7) =>
  `v1 ${req} ${out} ${w} ${h} ${uid} ${gid}`;

const ranCount = () => (fs.existsSync(ran) ? fs.readFileSync(ran, 'utf8').split('\n').filter(Boolean).length : 0);
const resetRan = () => fs.rmSync(ran, { force: true });

describe.skipIf(!AS_ROOT)('sandbox-picture-helper refuses without running nsjail', () => {
  let s: Session;
  beforeAll(() => { s = new Session(stub('stub-refuse', printArgv)); });
  afterAll(async () => { await s.end(); });

  async function refused(request: string, why: RegExp): Promise<void> {
    resetRan();
    const r = await s.ask(request);
    expect(r.code).toBe(-1);
    expect(r.body).toMatch(why);
    expect(ranCount()).toBe(0);
  }
  const SHAPE = /plain folder/;
  const f = AS_ROOT ? folders() : ({} as ReturnType<typeof folders>); // the describe body runs even when skipped

  // catches: a regexp-only check that lets ".." through because "." is in the allowed characters
  test('a ".." component, even when it lands on a real folder', () => refused(line(`${f.req}/../req`, f.out), SHAPE));
  test('a "." component', () => refused(line(`${f.req}/./`.slice(0, -1), f.out), SHAPE));
  // catches: lstat on the last part only, or stat instead of lstat
  test('a symlinked request folder', () => {
    const link = path.join(ROOT, f.id, 'link');
    fs.symlinkSync(f.req, link);
    return refused(line(link, f.out), SHAPE);
  });
  test('a symlinked folder in the middle of the path', () => {
    const link = path.join(ROOT, f.id, 'midlink');
    fs.symlinkSync(path.join(ROOT, f.id), link);
    return refused(line(`${link}/req`, f.out), SHAPE);
  });
  test('a symlinked output folder', () => {
    const link = path.join(ROOT, f.id, 'outlink');
    fs.symlinkSync(f.out, link);
    return refused(line(f.req, link), SHAPE);
  });
  test('the sandbox root itself', () => refused(line(ROOT, f.out), SHAPE));
  test('a folder outside /tmp/sandbox', () => refused(line('/etc', f.out), SHAPE));
  // catches: startswith without the separator
  test('a sibling that only shares the prefix (/tmp/sandboxx)', () => {
    fs.mkdirSync('/tmp/sandboxx/ph', { recursive: true });
    made.push('/tmp/sandboxx');
    fs.writeFileSync('/tmp/sandboxx/ph/index.html', 'x');
    return refused(line('/tmp/sandboxx/ph', f.out), SHAPE);
  });
  test('a folder that does not exist', () => refused(line(`${ROOT}/nope-${f.id}`, f.out), SHAPE));
  test('a trailing slash', () => refused(line(`${f.req}/`, f.out), SHAPE));
  test('a double slash', () => refused(line(`${ROOT}//${f.id}/req`, f.out), SHAPE));
  test('a character outside the allowed set in the output folder', () => refused(line(f.req, `${ROOT}/a$b`), SHAPE));
  test('a dot in the first folder name under the root', () => {
    fs.mkdirSync(`${ROOT}/${f.id}.x`);
    made.push(`${ROOT}/${f.id}.x`);
    return refused(line(f.req, `${ROOT}/${f.id}.x`), SHAPE);
  });
  test('index.html missing', () => {
    const g = folders();
    fs.rmSync(path.join(g.req, 'index.html'));
    return refused(line(g.req, g.out), /index\.html/);
  });
  // catches: stat instead of lstat on index.html
  test('index.html a symlink', () => {
    const g = folders();
    fs.rmSync(path.join(g.req, 'index.html'));
    fs.symlinkSync('/etc/passwd', path.join(g.req, 'index.html'));
    return refused(line(g.req, g.out), /index\.html/);
  });
  test('index.html a folder', () => {
    const g = folders();
    fs.rmSync(path.join(g.req, 'index.html'));
    fs.mkdirSync(path.join(g.req, 'index.html'));
    return refused(line(g.req, g.out), /index\.html/);
  });

  const SIZE = /width and height/;
  // catches: > for >= on each end, and each side checked on its own
  test('width 199', () => refused(line(f.req, f.out, 199, 700), SIZE));
  test('width 4001', () => refused(line(f.req, f.out, 4001, 700), SIZE));
  test('height 199', () => refused(line(f.req, f.out, 900, 199), SIZE));
  test('height 4001', () => refused(line(f.req, f.out, 900, 4001), SIZE));
  test('width 0', () => refused(line(f.req, f.out, 0, 700), SIZE));
  test('width negative', () => refused(line(f.req, f.out, -900, 700), SIZE));
  test('width 900.5', () => refused(line(f.req, f.out, '900.5', 700), SIZE));
  test('width 1e3', () => refused(line(f.req, f.out, '1e3', 700), SIZE));
  test('width 0x384', () => refused(line(f.req, f.out, '0x384', 700), SIZE));
  test('width wider than any integer', () => refused(line(f.req, f.out, '99999999999999999999', 700), SIZE));

  const WHO = /uid or gid/;
  // catches: only the lower bound, an upper bound off by one, uid checked but not gid
  test('uid just under the base', () => refused(line(f.req, f.out, 900, 700, BASE - 1), WHO));
  test('uid just past the range (base + 65536)', () => refused(line(f.req, f.out, 900, 700, BASE + 65536), WHO));
  test('uid 0', () => refused(line(f.req, f.out, 900, 700, 0), WHO));
  test('uid 65534 while per-job uids are on', () => refused(line(f.req, f.out, 900, 700, 65534), WHO));
  test('gid just under the base', () => refused(line(f.req, f.out, 900, 700, BASE, BASE - 1), WHO));
  test('gid just past the range', () => refused(line(f.req, f.out, 900, 700, BASE, BASE + 65536), WHO));
  test('uid not a number', () => refused(line(f.req, f.out, 900, 700, 'root'), WHO));

  const FORM = /not a v1 request|too many fields/;
  test('garbage', () => refused('hello', FORM));
  test('an empty line', () => refused('', FORM));
  test('another version', () => refused(line(f.req, f.out).replace('v1', 'v2'), FORM));
  test('a field short', () => refused(`v1 ${f.req} ${f.out} 900 700 ${BASE}`, FORM));
  test('a field too many', () => refused(`${line(f.req, f.out)} extra`, FORM));
  test('eight fields from a double space', () => refused(line(f.req, f.out).replace(' 900', '  900'), FORM));
  test('a tab instead of spaces', () => refused(line(f.req, f.out).split(' ').join('\t'), FORM));

  // catches: > for >= on the 4096 limit; a refused long line killing the loop
  test('a line over 4096 bytes is refused, and the next good line is still served', async () => {
    resetRan();
    const long = await s.ask(`v1 ${'a'.repeat(4096)}`);
    expect(long).toEqual({ code: -1, body: 'la-shot: refused: request line too long' });
    expect(ranCount()).toBe(0);
    const ok = await s.ask(line(f.req, f.out));
    expect(ok.code).toBe(0);
    expect(ranCount()).toBe(1);
  });
  test('a line of exactly 4096 bytes with its newline is judged on its content, not its length', async () => {
    const r = await s.ask(`v1 ${'a'.repeat(4096 - 1 - 3 - 1)}`);
    expect(r.body).not.toMatch(/too long/);
    expect(r.code).toBe(-1);
  });
  test('a line of 4097 bytes with its newline is too long', async () => {
    const r = await s.ask(`v1 ${'a'.repeat(4096 - 3)}`);
    expect(r.body).toMatch(/too long/);
  });
});

describe.skipIf(!AS_ROOT)('sandbox-picture-helper runs one fixed nsjail command for a good request', () => {
  const expected = (req: string, out: string, w: number, h: number, uid: number, gid: number, cgroup = true, cfg = '/sandbox_api/config/picture.cfg') => [
    '-q', '--config', cfg, '--seccomp_policy', '/sandbox_api/config/picture.kafel',
    '--user', `65534:${uid}:1`, '--group', `65534:${gid}:1`,
    '-s', '/usr/bin:/bin', '-s', '/usr/lib:/lib', '-s', '/usr/lib64:/lib64',
    '-R', `${req}:/mnt/in`, '-B', `${out}:/mnt/data`,
    ...(fs.existsSync('/etc/fonts') ? ['-R', '/etc/fonts'] : fs.existsSync('/sandbox-rootfs/etc/fonts') ? ['-R', '/sandbox-rootfs/etc/fonts:/etc/fonts'] : []),
    '--time_limit', '30', '--rlimit_as', 'inf', '--rlimit_fsize', '100', '--rlimit_nofile', '1024',
    '--rlimit_nproc', '256', '--rlimit_core', '0', '--rlimit_cpu', '30', '--rlimit_stack', 'soft', '--rlimit_memlock', '0',
    ...(cgroup ? ['--use_cgroupv2', '--cgroup_mem_max', '1073741824'] : []),
    '--', '/usr/local/bin/spec-guard', ...jailCommand(w, h),
  ];
  const argv = (r: Reply) => r.body.split('\n').slice(0, -1);

  test('the exact argv, with the chrome flags from picture.ts', async () => {
    const s = new Session(stub('stub-ok', printArgv), { SANDBOX_JOB_UID_COUNT: '16' });
    const f = folders(BASE + 7, BASE + 8);
    const r = await s.ask(line(f.req, f.out, 900, 700, BASE + 7, BASE + 8));
    await s.end();
    expect(r.code).toBe(0);
    expect(argv(r)).toEqual(expected(f.req, f.out, 900, 700, BASE + 7, BASE + 8));
  });

  // catches: building the command from the request line instead of from the validated numbers
  test('numbers with leading zeros are passed on as plain numbers', async () => {
    const s = new Session(stub('stub-zeros', printArgv), { SANDBOX_JOB_UID_COUNT: '16' });
    const f = folders(BASE + 7, BASE + 8);
    const r = await s.ask(line(f.req, f.out, '0900', '0700', `0${BASE + 7}`, `0${BASE + 8}`));
    await s.end();
    expect(argv(r)).toEqual(expected(f.req, f.out, 900, 700, BASE + 7, BASE + 8));
  });

  test('both ends of every range are accepted: 200x200 at the lowest ids, 4000x4000 at the highest', async () => {
    const s = new Session(stub('stub-edges', printArgv), { SANDBOX_JOB_UID_COUNT: '16' });
    const f = folders(BASE, BASE);
    const low = await s.ask(line(f.req, f.out, 200, 200, BASE, BASE));
    own(f, BASE + 15);
    const high = await s.ask(line(f.req, f.out, 4000, 4000, BASE + 15, BASE + 15));
    await s.end();
    expect(argv(low)).toEqual(expected(f.req, f.out, 200, 200, BASE, BASE));
    expect(argv(high)).toEqual(expected(f.req, f.out, 4000, 4000, BASE + 15, BASE + 15));
  });

  // catches: a range of 65536 ids when the API only hands out SANDBOX_JOB_UID_COUNT of them
  test('the id range ends at base + SANDBOX_JOB_UID_COUNT (default 8, or SANDBOX_MAX_CONCURRENT_JOBS)', async () => {
    const s = new Session(stub('stub-count', printArgv));
    const t = new Session(stub('stub-count-jobs', printArgv), { SANDBOX_MAX_CONCURRENT_JOBS: '3' });
    const f = folders(BASE + 8, BASE + 8);
    const past = await s.ask(line(f.req, f.out, 900, 700, BASE + 8, BASE + 8));
    own(f, BASE + 7);
    const last = await s.ask(line(f.req, f.out, 900, 700, BASE + 7, BASE + 7));
    const jobs = await t.ask(line(f.req, f.out, 900, 700, BASE + 3, BASE + 3));
    await s.end();
    await t.end();
    expect(past.code).toBe(-1);
    expect(past.body).toMatch(/not a job identity/);
    expect(last.code).toBe(0);
    expect(jobs.code).toBe(-1);
  });

  // catches: binding a folder some other job (or the API) owns into this job's jail
  test('a folder owned by anyone but the job identity is refused, nsjail not run', async () => {
    const s = new Session(stub('stub-owner', printArgv));
    resetRan();
    const f = folders();
    own({ req: f.req, out: f.out }, BASE + 6, BASE + 7);
    const wrongUid = await s.ask(line(f.req, f.out));
    own({ req: f.req, out: f.out }, BASE + 7, BASE + 6);
    const wrongGid = await s.ask(line(f.req, f.out));
    own({ req: f.req, out: f.out }, BASE + 7);
    fs.chownSync(f.out, 0, 0);
    const wrongOut = await s.ask(line(f.req, f.out));
    await s.end();
    for (const r of [wrongUid, wrongGid, wrongOut]) {
      expect(r.code).toBe(-1);
      expect(r.body).toMatch(/not owned by the job identity/);
    }
    expect(ranCount()).toBe(0);
  });

  test('SANDBOX_JOB_UID_BASE and SANDBOX_JOB_GID_BASE move the accepted range', async () => {
    const s = new Session(stub('stub-base', printArgv), { SANDBOX_JOB_UID_BASE: '1000', SANDBOX_JOB_GID_BASE: '5000' });
    const f = folders(1000, 5000);
    const ok = await s.ask(line(f.req, f.out, 900, 700, 1000, 5000));
    const swapped = await s.ask(line(f.req, f.out, 900, 700, 5000, 1000));
    await s.end();
    expect(argv(ok)).toEqual(expected(f.req, f.out, 900, 700, 1000, 5000));
    expect(swapped.code).toBe(-1);
  });

  test('without per-job uids only 65534 is accepted', async () => {
    const s = new Session(stub('stub-nobody', printArgv), { SANDBOX_PER_JOB_UIDS: 'false' });
    const f = folders(65534, 65534);
    const ok = await s.ask(line(f.req, f.out, 900, 700, 65534, 65534));
    const per = await s.ask(line(f.req, f.out, 900, 700, BASE, BASE));
    await s.end();
    expect(argv(ok)).toEqual(expected(f.req, f.out, 900, 700, 65534, 65534));
    expect(per.code).toBe(-1);
  });

  test('cgroup v2 off: no cgroup flags; PICTURE_CFG names the config', async () => {
    const s = new Session(stub('stub-nocg', printArgv), { SANDBOX_USE_CGROUPV2: 'false', PICTURE_CFG: '/tmp/picture-no-cgroup.cfg' });
    const f = folders();
    const r = await s.ask(line(f.req, f.out));
    await s.end();
    expect(argv(r)).toEqual(expected(f.req, f.out, 900, 700, BASE + 7, BASE + 7, false, '/tmp/picture-no-cgroup.cfg'));
  });

  test("nsjail's exit code is the reply code, and its output the body", async () => {
    const s = new Session(stub('stub-exit', 'echo to-stdout; echo to-stderr >&2; exit 3'));
    const f = folders();
    const r = await s.ask(line(f.req, f.out));
    await s.end();
    expect(r.code).toBe(3);
    expect(r.body.split('\n').sort()).toEqual(['', 'to-stderr', 'to-stdout']);
  });

  test('nsjail dying on a signal replies 128 plus the signal', async () => {
    const s = new Session(stub('stub-kill', 'kill -9 $$'));
    const f = folders();
    const r = await s.ask(line(f.req, f.out));
    await s.end();
    expect(r.code).toBe(137);
  });

  // catches: an unbounded body, and keeping the head of the output instead of the tail
  test('output over 64 KiB is cut to its last 65536 bytes', async () => {
    const s = new Session(stub('stub-big', 'i=0; while [ $i -lt 3000 ]; do printf "%099d\\n" $i; i=$((i+1)); done; echo THE-END'));
    const f = folders();
    const r = await s.ask(line(f.req, f.out));
    await s.end();
    expect(Buffer.byteLength(r.body)).toBe(65536);
    expect(r.body.endsWith('THE-END\n')).toBe(true);
    expect(r.body).not.toContain(`${'0'.repeat(99)}\n`);
  });

  test("nsjail's stdin is /dev/null, not the request pipe", async () => {
    const s = new Session(stub('stub-stdin', 'cat; echo done'));
    const f = folders();
    const r = await s.ask(line(f.req, f.out));
    await s.end();
    expect(r.body).toBe('done\n');
  });

  // catches: execve with the helper's own descriptors and environment
  test('nsjail gets only fds 0-2 (the helper\'s inherited fds 3-7 are closed) and no environment', async () => {
    const s = new Session(stub('stub-fds', 'ls /proc/self/fd | sort -n | tr "\\n" " "; echo; env | wc -l'), { SECRET: 'x' });
    const f = folders();
    const r = await s.ask(line(f.req, f.out));
    await s.end();
    const [fds, envCount] = r.body.split('\n');
    expect(fds.trim()).toBe('0 1 2 3');
    expect(Number(envCount)).toBeLessThanOrEqual(2);
  });

  test('two requests sent together are answered in order', async () => {
    const s = new Session(stub('stub-two', printArgv));
    const a = folders();
    const b = folders();
    s.child.stdin.write(`${line(a.req, a.out)}\n${line(b.req, b.out)}\n`);
    const one = await s.reply();
    const two = await s.reply();
    await s.end();
    expect(argv(one)).toContain(`${a.req}:/mnt/in`);
    expect(argv(two)).toContain(`${b.req}:/mnt/in`);
  });

  // The helper ends its jail at 35 s; the stub's child must go too.
  test('a jail still running at 35 s is killed with its children, and the helper answers 137', async () => {
    const pidFile = path.join(work, 'sleeper.pid');
    const s = new Session(stub('stub-hang', `sleep 300 & echo $! > ${pidFile}; wait`));
    const f = folders();
    const started = Date.now();
    const r = await s.ask(line(f.req, f.out));
    const took = Date.now() - started;
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    const alive = (() => { try { process.kill(pid, 0); return true; } catch { return false; } })();
    await s.end();
    expect(r.code).toBe(137);
    expect(took).toBeGreaterThanOrEqual(34_500);
    expect(took).toBeLessThan(40_000);
    expect(alive).toBe(false);
  }, 60_000);
});

describe.skipIf(!AS_ROOT)('sandbox-picture-helper lifecycle', () => {
  test('EOF on its input ends it with exit 0', async () => {
    const s = new Session(stub('stub-eof', printArgv));
    expect(await s.end()).toBe(0);
  });

  test('a half line then EOF also ends with exit 0, running nothing', async () => {
    resetRan();
    const s = new Session(stub('stub-half', printArgv));
    s.child.stdin.write('v1 /tmp/sandbox/x');
    expect(await s.end()).toBe(0);
    expect(ranCount()).toBe(0);
  });

  // catches: waitpid(…, 0) after the output ended, which waits forever for an nsjail that closed its pipes and stayed
  test('an nsjail that closes its output and keeps running is killed at the deadline', async () => {
    const s = new Session(stub('stub-mute', 'exec 1>&- 2>&-; exec sleep 300'), { PICTURE_HELPER_DEADLINE_S: '2' });
    const f = folders();
    const started = Date.now();
    const r = await s.ask(line(f.req, f.out));
    const took = Date.now() - started;
    await s.end();
    expect(r.code).toBe(137);
    expect(took).toBeGreaterThanOrEqual(1_500);
    expect(took).toBeLessThan(6_000);
  }, 20_000);

  test('a missing nsjail is a reply, not a crash: 127, and the helper keeps serving', async () => {
    const s = new Session('/nonexistent/nsjail');
    const f = folders();
    const first = await s.ask(line(f.req, f.out));
    const second = await s.ask('garbage');
    expect(first.code).toBe(127);
    expect(second.code).toBe(-1);
    expect(await s.end()).toBe(0);
  });
});

describe.skipIf(!AS_ROOT)('sandbox-picture-helper cannot be traced by its parent', () => {
  // catches: a helper left dumpable, so its root parent (the API) can read its memory and environment
  test('/proc/<pid>/environ of the running helper is closed to a same-user reader', async () => {
    const s = new Session(stub('stub-dump', printArgv));
    await s.ask('hello');
    let readable = true;
    try { fs.readFileSync(`/proc/${s.child.pid}/environ`); } catch { readable = false; }
    await s.end();
    expect(readable).toBe(false);
  });
});

describe.skipIf(!AS_ROOT)('images that ship the helper', () => {
  const kit = path.join(SRC, '..', '..');
  // catches: the launcher and worker images carry the helper but no picture policy or Chrome
  test('only the API image generates the picture policy, and entrypoint.sh starts no helper without it', () => {
    expect(fs.readFileSync(path.join(kit, 'api/Dockerfile'), 'utf8')).toContain('gen-picture.ts kafel > config/picture.kafel');
    const entry = fs.readFileSync(path.join(SRC, 'entrypoint.sh'), 'utf8');
    expect(entry).toContain('PICTURE_KAFEL is missing');
  });
});

describe.skipIf(!AS_ROOT)('sandbox-picture-helper seccomp filter is the supervisor filter minus socketpair, sendmsg and sendmmsg', () => {
  const lines = (out: string) => Object.fromEntries(out.trim().split('\n').map(l => l.split('=')));
  const f = () => folders();

  test('the supervisor itself denies all of them (the baseline)', () => {
    const r = spawnSync(policy, [probe], { encoding: 'utf8' });
    expect(lines(r.stdout)).toEqual({
      socketpair: 'EPERM', sendmsg: 'EPERM', sendmmsg: 'EPERM', socket_unix: 'EPERM',
      io_uring_setup: 'EPERM', io_uring_enter: 'EPERM', io_uring_register: 'EPERM',
    });
  });

  test('under the helper the three work and everything else on the list is still denied', async () => {
    const s = new Session(probe);
    const g = f();
    const r = await s.ask(line(g.req, g.out));
    await s.end();
    expect(lines(r.body)).toEqual({
      socketpair: 'ok', sendmsg: 'ok', sendmmsg: 'ok', socket_unix: 'EPERM',
      io_uring_setup: 'EPERM', io_uring_enter: 'EPERM', io_uring_register: 'EPERM',
    });
  });

  // catches: the filter being the container's own (socket_unix would work without the helper's filter)
  test('without any filter socket(AF_UNIX) works, so the denial above is the helper\'s', () => {
    const r = spawnSync(probe, [], { encoding: 'utf8' });
    expect(lines(r.stdout).socket_unix).toBe('ok');
  });
});

describe.skipIf(!AS_ROOT)('entrypoint.sh gives the API the helper on fds 5 and 6', () => {
  // Runs the real "picture helper" block of entrypoint.sh, then execs a bun that asks for a picture through fds 5/6.
  function boot(helperBin: string, req: string, out: string, lateSmoke = false, kafel?: string, cgroup = 'true') {
    const entry = fs.readFileSync(path.join(SRC, 'entrypoint.sh'), 'utf8');
    let block = entry.slice(entry.indexOf('# >>> picture helper'), entry.indexOf('# <<< picture helper'));
    // A helper that has already stopped reading by the time the smoke line goes out, without a race in the test.
    if (lateSmoke) block = block.replace("printf 'smoke", "sleep 1; printf 'smoke");
    expect(block).toContain('coproc');
    const blockFile = path.join(work, 'block.sh');
    fs.writeFileSync(blockFile, block);
    const client = `
      import { helperClient, openHelperPipes } from ${JSON.stringify(path.join(SRC, 'picture'))};
      try {
        const r = await helperClient(openHelperPipes())({ reqDir: ${JSON.stringify(req)}, outDir: ${JSON.stringify(out)}, width: 900, height: 700, uid: ${BASE + 7}, gid: ${BASE + 7} });
        console.log('RESULT ' + JSON.stringify(r));
      } catch (e) { console.log('RESULT ' + (e as Error).message); }
      process.exit(0);`;
    // bun starts children with SIGPIPE ignored and bash would keep it ignored; the container starts it with the default.
    const r = spawnSync('perl', ['-e', '$SIG{PIPE} = "DEFAULT"; exec @ARGV', 'bash', '-c', `set -e; SANDBOX_USE_CGROUPV2=${cgroup}; . ${blockFile}; exec ${process.execPath} -e "$CLIENT"`], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', NSJAIL_PATH: stub('stub-boot', printArgv), PICTURE_HELPER_BIN: helperBin, PICTURE_KAFEL: kafel ?? stub('kafel', ''), CLIENT: client },
      timeout: 60_000,
    });
    return { out: r.stdout, err: r.stderr, result: r.stdout.split('\n').find(l => l.startsWith('RESULT '))?.slice(7) ?? '' };
  }

  test('a live helper answers its smoke test and takes the picture request from the API process', () => {
    const f = folders();
    const r = boot(helper, f.req, f.out);
    expect(r.out).toContain('Picture helper answered its smoke test');
    expect(r.result).toStartWith('{');
    const reply = JSON.parse(r.result) as Reply & { log?: string };
    expect(reply.code).toBe(0);
    expect(reply.log).toContain(`${f.req}:/mnt/in\n`);
  }, 60_000);

  test('no picture policy (launcher and worker images): a warning, no helper started, pictures unavailable', () => {
    const f = folders();
    const r = boot(helper, f.req, f.out, false, '/nonexistent/picture.kafel');
    expect(r.err).toContain('picture.kafel is missing; pictures will report unavailable');
    expect(r.result).toBe('la-shot: picture unavailable (helper not running)');
  }, 60_000);

  test('SANDBOX_USE_CGROUPV2 other than true or false warns', () => {
    const f = folders();
    const r = boot(helper, f.req, f.out, false, undefined, 'yes');
    expect(r.err).toContain('SANDBOX_USE_CGROUPV2=yes is neither true nor false');
  }, 60_000);

  test('no helper binary: a warning, the API still starts, pictures are unavailable', () => {
    const f = folders();
    const r = boot('/nonexistent/helper', f.req, f.out);
    expect(r.err).toContain('is missing; pictures will report unavailable');
    expect(r.result).toBe('la-shot: picture unavailable (helper not running)');
  }, 60_000);

  // catches: SIGPIPE from writing the smoke line to a helper that stopped reading ending the boot script
  test('a helper that stopped reading: a warning, the API still starts, pictures are unavailable', () => {
    const f = folders();
    const deaf = path.join(work, 'deaf-helper');
    fs.writeFileSync(deaf, '#!/bin/sh\nexec 0<&- 1>&- 2>&-\nexec sleep 20\n', { mode: 0o755 });
    const r = boot(deaf, f.req, f.out, true);
    expect(r.err).toContain('did not answer its smoke test');
    expect(r.result).toBe('la-shot: picture unavailable (helper not running)');
  }, 60_000);
});
