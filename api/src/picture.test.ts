import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PassThrough } from 'stream';
import { config } from './config';
import type { NsJailResult } from './nsjail';
import * as picture from './picture';
import { JOB_SECCOMP_POLICY as SECCOMP_POLICY, PICTURE_SECCOMP_POLICY, derivePicturePolicy, takePicture, type PictureResult, type PictureShot } from './picture';

const lines = (s: string): string[] => s.split('\n');
const identity = { slot: 0, uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0, perJobUid: false };

describe('picture seccomp policy', () => {
  test('differs from the job policy by exactly the three audited edits', () => {
    const job = lines(SECCOMP_POLICY);
    const pic = lines(PICTURE_SECCOMP_POLICY);
    const removed = job.filter(l => !pic.includes(l)).sort();
    const added = pic.filter(l => !job.includes(l)).sort();
    expect(removed).toEqual([
      '    ptrace, memfd_create, personality, userfaultfd,',
      '    sendmsg, sendmmsg,',
      '    socket(domain) { domain != AF_VSOCK },',
      '    socketpair',
      '    io_uring_setup, io_uring_enter, io_uring_register, sched_setaffinity, vmsplice,',
    ].sort());
    expect(added).toEqual([
      '    ptrace, personality, userfaultfd,',
      '    socket(domain) { domain != AF_VSOCK }',
      '    io_uring_setup, io_uring_enter, io_uring_register, sched_setaffinity, vmsplice, memfd_create,',
    ].sort());
    expect(pic.length).toBe(job.length - 2);
  });

  test('still denies every socket() family and keeps vsock a kill', () => {
    expect(PICTURE_SECCOMP_POLICY).toContain('socket(domain) { domain != AF_VSOCK }');
    expect(PICTURE_SECCOMP_POLICY).toContain('socket(domain) { domain == AF_VSOCK },');
  });

  test('refuses to derive when the job policy lost a line the edits need (one assertion per edit)', () => {
    const drop = (needle: string) => SECCOMP_POLICY.replace(needle, 'x');
    expect(() => derivePicturePolicy(drop('\n    sendmsg, sendmmsg,'))).toThrow();
    expect(() => derivePicturePolicy(drop('\n    socketpair'))).toThrow();
    expect(() => derivePicturePolicy(drop('ptrace, memfd_create,'))).toThrow();
    expect(() => derivePicturePolicy(drop('sched_setaffinity, vmsplice,'))).toThrow();
  });

  test('refuses to derive when an edit would match twice', () => {
    expect(() => derivePicturePolicy(`${SECCOMP_POLICY}\n    sendmsg, sendmmsg,`)).toThrow();
  });
});

describe('picture.cfg', () => {
  test('differs from sandbox.cfg only by /dev/null rw, the /tmp size and the pids cap', () => {
    const base = lines(fs.readFileSync(path.join(__dirname, '../config/sandbox.cfg'), 'utf8'));
    const pic = lines(fs.readFileSync(path.join(__dirname, '../config/picture.cfg'), 'utf8'));
    expect(pic.length).toBe(base.length);
    const changed = base.map((l, i) => [i, l, pic[i]] as const).filter(([, a, b]) => a !== b);
    expect(changed.map(([, , b]) => b)).toEqual(['    rw: true', '    options: "size=256m"', 'cgroup_pids_max: 256']);
    const [first, second] = changed;
    expect(base[first[0] - 2]).toBe('    dst: "/dev/null"');
    expect(second[1]).toBe('    options: "size=20m"');
    expect(pic.join('\n')).toContain('noexec: true\n    options: "size=256m"');
  });
});

describe('la-shot and picture.ts agree', () => {
  let shot: typeof picture;
  beforeEach(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-shot-copy-'));
    fs.copyFileSync(path.join(__dirname, '../../app-kit/la-shot'), path.join(dir, 'la-shot.ts'));
    shot = await import(path.join(dir, 'la-shot.ts'));
  });

  const log = [
    '[1208/101010.1:INFO:CONSOLE(3)] "console.error: Þórður er ekki heima", source: file:///mnt/in/index.html (3)',
    '[1208/101010.2:INFO:CONSOLE(4)] "just a note", source: file:///mnt/in/index.html (4)',
    '[1208/101010.3:ERROR:CONSOLE(5)] "Uncaught Error: boom", source: file:///mnt/in/index.html (5)',
    '[1208/101010.4:WARNING:gpu_noise] ignored',
  ].join('\n');

  test('same console lines and the same summary text for one sample log', () => {
    const url = 'file:///mnt/in/index.html';
    const a = (shot as any).consoleLines(log, url);
    expect(picture.consoleLines(log, url)).toEqual(a);
    expect(a.length).toBe(3);
    expect(a[0]).toContain('Þórður er ekki heima');
    expect(picture.summary(a, '/mnt/data/app/dist/shot.png')).toEqual((shot as any).summary(a, '/mnt/data/app/dist/shot.png'));
    expect(picture.summary(a, 'p').errors).toBe(2);
    expect(picture.summary([], 'p').text).toBe('la-shot: no errors; picture p (it is shown to you with this result)');
  });

  test('same Chrome flags', () => {
    expect(picture.chromeArgs('/tmp', '/mnt/data/shot.png', 'file:///mnt/in/index.html', 900, 700))
      .toEqual((shot as any).chromeArgs('/tmp', '/mnt/data/shot.png', 'file:///mnt/in/index.html', 900, 700));
  });
});

describe('takePicture', () => {
  let sub: string;
  let calls: PictureShot[];
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

  // The runner is root in the image; these unit tests are not, so per-job owners are off here (as in download.test.ts).
  // The per-job-owner path is exercised by the image run (test-picture.sh) where the runner is root.
  const perJobUids = config.per_job_uids;
  beforeEach(() => {
    sub = fs.mkdtempSync(path.join(os.tmpdir(), 'picture-job-'));
    calls = [];
    (config as { per_job_uids: boolean }).per_job_uids = false;
  });
  afterEach(() => {
    (config as { per_job_uids: boolean }).per_job_uids = perJobUids;
    fs.rmSync(sub, { recursive: true, force: true });
  });

  const newRun = (code: number | null = 0): NsJailResult => ({
    stdout: 'built\n', stderr: '', code, signal: null, output: 'built\n', memory: null, message: null,
    status: null, cpu_time: null, wall_time: 1,
  });

  function request(body: string | null = JSON.stringify({ width: 1280, height: 800 })): string {
    const dir = path.join(sub, 'app/dist/.la-shot');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'index.html'), '<html></html>');
    if (body !== null) fs.writeFileSync(path.join(dir, 'request.json'), body);
    return dir;
  }

  const chromeLog = (...consoleLines: string[]) => consoleLines
    .map(m => `[1208/1:INFO:CONSOLE(1)] "${m}", source: file:///mnt/in/index.html (1)`).join('\n');

  function fakeJail(log: string, writePicture = true) {
    return async (o: PictureShot): Promise<PictureResult> => {
      calls.push(o);
      if (writePicture) fs.writeFileSync(path.join(o.outDir, 'shot.png'), PNG);
      return { code: 0, log };
    };
  }

  const take = (run: NsJailResult, jail: ReturnType<typeof fakeJail>) => takePicture({
    submissionDir: sub, identity, pkgdir: '/pkgs/bash/1.0.0', memoryLimit: 123456789, outputMaxSize: 1 << 20, run,
  }, jail);

  const left = () => fs.readdirSync(path.join(sub, 'app/dist'));

  test('no request folder: no picture work and the result is untouched (byte for byte)', async () => {
    fs.mkdirSync(path.join(sub, 'app/dist'), { recursive: true });
    const run = newRun(3);
    const before = JSON.stringify(run);
    await take(run, fakeJail(''));
    expect(calls.length).toBe(0);
    expect(JSON.stringify(run)).toBe(before);
  });

  test('no app folder at all, or a symlinked app folder: nothing happens', async () => {
    const run = newRun();
    const before = JSON.stringify(run);
    await take(run, fakeJail(''));
    fs.mkdirSync(path.join(sub, 'elsewhere/dist/.la-shot'), { recursive: true });
    fs.symlinkSync(path.join(sub, 'elsewhere'), path.join(sub, 'app'));
    await take(run, fakeJail(''));
    expect(calls.length).toBe(0);
    expect(JSON.stringify(run)).toBe(before);
    expect(fs.existsSync(path.join(sub, 'elsewhere/dist/.la-shot'))).toBe(true);
  });

  test('a clean page: the picture is saved, the report is appended, the exit code is unchanged', async () => {
    request();
    const run = newRun(0);
    await take(run, fakeJail(chromeLog('hello')));
    expect(fs.readFileSync(path.join(sub, 'app/dist/shot.png'))).toEqual(PNG);
    expect(run.code).toBe(0);
    const tail = 'la-shot: no errors; picture /mnt/data/app/dist/shot.png (it is shown to you with this result)\n';
    expect(run.stdout.startsWith('built\n')).toBe(true);
    expect(run.stdout.endsWith(tail)).toBe(true);
    expect(run.stdout).toContain('"hello"');
    expect(run.output.endsWith(tail)).toBe(true);
  });

  test('the helper is asked for the real request folder, the size, the job identity and its own output folder', async () => {
    const real = fs.realpathSync(request(JSON.stringify({ width: 900, height: 700 })));
    await take(newRun(), fakeJail(''));
    expect(calls.length).toBe(1);
    const [o] = calls;
    expect(o.reqDir).toBe(real);
    expect(o.width).toBe(900);
    expect(o.height).toBe(700);
    expect(o.uid).toBe(identity.uid);
    expect(o.gid).toBe(identity.gid);
    expect(o.outDir.startsWith(sub)).toBe(false);
  });

  test('the output folder is gone afterwards', async () => {
    request();
    await take(newRun(), fakeJail(''));
    expect(fs.existsSync(calls[0].outDir)).toBe(false);
  });

  test('page errors: exit code becomes 1 and the report lists each one, Icelandic intact', async () => {
    request();
    const run = newRun(0);
    await take(run, fakeJail(chromeLog('console.error: Þórður vantar', 'Uncaught Error: boom')));
    expect(run.code).toBe(1);
    expect(run.stdout).toContain('"console.error: Þórður vantar"');
    expect(run.stdout).toContain('"Uncaught Error: boom"');
    expect(run.stdout).toContain('la-shot: 2 error(s); picture /mnt/data/app/dist/shot.png');
    expect(run.output).toContain('la-shot: 2 error(s)');
  });

  test('page errors do not overwrite a failing exit code of the job itself', async () => {
    request();
    const run = newRun(2);
    await take(run, fakeJail(chromeLog('Uncaught Error: boom')));
    expect(run.code).toBe(2);
  });

  test('a console note that is not an error does not fail the job', async () => {
    request();
    const run = newRun(0);
    await take(run, fakeJail(chromeLog('console.warn: careful')));
    expect(run.code).toBe(0);
    expect(run.stdout).toContain('la-shot: no errors');
  });

  test('Chrome made no picture: code 1, the log tail is shown, no shot.png', async () => {
    request();
    const run = newRun(0);
    await take(run, fakeJail('Trace/breakpoint trap', false));
    expect(run.code).toBe(1);
    expect(run.stdout).toContain('la-shot: Chrome made no picture');
    expect(run.stdout).toContain('Trace/breakpoint trap');
    expect(left()).not.toContain('shot.png');
  });

  test('the jail failing to start is reported, not thrown', async () => {
    request();
    const run = newRun(0);
    await take(run, async () => { throw new Error('Failed to spawn nsjail: ENOENT'); });
    expect(run.code).toBe(1);
    expect(run.stdout).toContain('la-shot: picture failed to start');
    expect(left()).toEqual([]);
  });

  test('the request folder is deleted so it is never returned as an output file', async () => {
    request();
    await take(newRun(), fakeJail(''));
    expect(left()).toEqual(['shot.png']);
  });

  test('the request folder is deleted after a refusal too', async () => {
    request('nope');
    await take(newRun(), fakeJail(''));
    expect(left()).toEqual([]);
  });

  test('an old shot.png that is a symlink is replaced, never written through', async () => {
    const victim = path.join(sub, 'victim');
    fs.writeFileSync(victim, 'keep');
    request();
    fs.symlinkSync(victim, path.join(sub, 'app/dist/shot.png'));
    await take(newRun(), fakeJail(''));
    expect(fs.readFileSync(victim, 'utf8')).toBe('keep');
    expect(fs.lstatSync(path.join(sub, 'app/dist/shot.png')).isFile()).toBe(true);
    expect(fs.readFileSync(path.join(sub, 'app/dist/shot.png'))).toEqual(PNG);
  });

  describe('a request left behind with a bad shape is refused and Chrome is not run', () => {
    const refused = async (setup: () => void, why: RegExp) => {
      setup();
      const run = newRun(0);
      await take(run, fakeJail(chromeLog('x')));
      expect(calls.length).toBe(0);
      expect(run.code).toBe(1);
      const added = run.stdout.slice('built\n'.length);
      expect(added.trim().split('\n').length).toBe(1);
      expect(added).toMatch(/^la-shot: /);
      expect(added).toMatch(why);
      expect(left()).not.toContain('shot.png');
    };

    test('not JSON', () => refused(() => request('{width'), /request/));
    test('width and height as strings (a path, not a number)', () =>
      refused(() => request('{"width":"../../etc","height":"800"}'), /width|height/));
    test('width 99999', () => refused(() => request('{"width":99999,"height":800}'), /width|height/));
    test('width 4001 (just past the top)', () => refused(() => request('{"width":4001,"height":800}'), /width|height/));
    test('height 199 (just under the bottom)', () => refused(() => request('{"width":1280,"height":199}'), /width|height/));
    test('width 300.5 (not an integer)', () => refused(() => request('{"width":300.5,"height":800}'), /width|height/));
    test('missing height', () => refused(() => request('{"width":300}'), /width|height/));
    test('an array', () => refused(() => request('[1280,800]'), /request/));
    test('request.json missing', () => refused(() => request(null), /request.json/));
    test('index.html missing', () => refused(() => {
      request();
      fs.rmSync(path.join(sub, 'app/dist/.la-shot/index.html'));
    }, /index.html/));
    test('index.html is a symlink', () => refused(() => {
      const dir = request();
      fs.rmSync(path.join(dir, 'index.html'));
      fs.symlinkSync('/etc/passwd', path.join(dir, 'index.html'));
    }, /index.html/));
    test('request.json is a symlink', () => refused(() => {
      const dir = request();
      fs.rmSync(path.join(dir, 'request.json'));
      fs.symlinkSync('/etc/passwd', path.join(dir, 'request.json'));
    }, /request.json/));
    test('request.json is huge', () => refused(() => request(`{"width":300,"height":300,"pad":"${'x'.repeat(5000)}"}`), /request/));

    test('.la-shot is a symlink to another folder: refused and the folder it points at is left alone', async () => {
      const other = path.join(sub, 'other');
      fs.mkdirSync(other);
      fs.writeFileSync(path.join(other, 'index.html'), 'x');
      fs.writeFileSync(path.join(other, 'request.json'), '{"width":300,"height":300}');
      fs.mkdirSync(path.join(sub, 'app/dist'), { recursive: true });
      fs.symlinkSync(other, path.join(sub, 'app/dist/.la-shot'));
      const run = newRun(0);
      await take(run, fakeJail(''));
      expect(calls.length).toBe(0);
      expect(run.code).toBe(1);
      expect(fs.readdirSync(other).sort()).toEqual(['index.html', 'request.json']);
      expect(left()).toEqual([]);
    });
  });

  describe('the size limits are inclusive', () => {
    for (const [w, h] of [[200, 200], [4000, 4000]]) {
      test(`${w}x${h} is accepted`, async () => {
        request(JSON.stringify({ width: w, height: h }));
        await take(newRun(), fakeJail(''));
        expect(calls.length).toBe(1);
        expect([calls[0].width, calls[0].height]).toEqual([w, h]);
      });
    }
  });
});

describe('generated files agree with picture.ts', () => {
  const run = (what: string): string => {
    const r = Bun.spawnSync(['bun', path.join(__dirname, '../scripts/gen-picture.ts'), what]);
    expect(r.exitCode).toBe(0);
    return r.stdout.toString();
  };

  // catches: a policy edit that never reaches the file the helper hands to nsjail
  test('gen-picture kafel is exactly PICTURE_SECCOMP_POLICY', () => {
    expect(run('kafel')).toBe(PICTURE_SECCOMP_POLICY);
  });

  // catches: a Chrome flag changed in picture.ts while the helper keeps running the old list
  test('picture-chrome-args.h is what gen-picture header writes now', () => {
    expect(fs.readFileSync(path.join(__dirname, 'picture-chrome-args.h'), 'utf8')).toBe(run('header'));
  });

  test('the header carries every flag of jailCommand, and the size as the only format', () => {
    const header = fs.readFileSync(path.join(__dirname, 'picture-chrome-args.h'), 'utf8');
    const strings = [...header.matchAll(/^ {4}"(.*)"/gm)].map(m => m[1]);
    expect(strings).toEqual(picture.jailCommand(0, 0).map(a => (a === '--window-size=0,0' ? '--window-size=%d,%d' : a)));
  });
});

describe('helper client', () => {
  const shot = (n = 1): PictureShot => ({ reqDir: `/tmp/sandbox/a${n}/req`, outDir: `/tmp/sandbox/b${n}`, width: 900, height: 700, uid: 200007, gid: 200008 });
  const wire = () => {
    const to = new PassThrough();
    const from = new PassThrough();
    const sent: string[] = [];
    to.on('data', d => sent.push(d.toString()));
    return { to, from, sent };
  };
  const answer = (from: PassThrough, code: number, body: string) =>
    from.write(`${code} ${Buffer.byteLength(body)}\n${body}`);
  const tick = () => new Promise(r => setTimeout(r, 10));
  const UNAVAILABLE = 'la-shot: picture unavailable (helper not running)';

  test('writes one v1 line with the six values and returns the code and body', async () => {
    const w = wire();
    const pending = picture.helperClient(w)(shot());
    await tick();
    expect(w.sent.join('')).toBe('v1 /tmp/sandbox/a1/req /tmp/sandbox/b1 900 700 200007 200008\n');
    answer(w.from, 0, 'chrome said hi');
    expect(await pending).toEqual({ code: 0, log: 'chrome said hi' });
  });

  // catches: parsing the body per line or per chunk, and cutting at the first newline
  test('a body with newlines, Icelandic text and several chunks arrives whole', async () => {
    const w = wire();
    const pending = picture.helperClient(w)(shot());
    await tick();
    const body = 'lína 1\nÞórður vantar\n';
    const bytes = Buffer.from(`3 ${Buffer.byteLength(body)}\n${body}`);
    w.from.write(bytes.subarray(0, 3));
    await tick();
    w.from.write(bytes.subarray(3, 20));
    w.from.write(bytes.subarray(20));
    expect(await pending).toEqual({ code: 3, log: body });
  });

  test('a refusal (-1) is returned like any other answer', async () => {
    const w = wire();
    const pending = picture.helperClient(w)(shot());
    await tick();
    answer(w.from, -1, 'la-shot: refused: nope');
    expect(await pending).toEqual({ code: -1, log: 'la-shot: refused: nope' });
  });

  // catches: no mutex, two pictures sharing the one reply stream
  test('the second request is written only after the first is answered, and each gets its own answer', async () => {
    const w = wire();
    const ask = picture.helperClient(w);
    const first = ask(shot(1));
    const second = ask(shot(2));
    await tick();
    expect(w.sent.length).toBe(1);
    expect(w.sent[0]).toContain('/tmp/sandbox/a1/req');
    answer(w.from, 0, 'one');
    expect(await first).toEqual({ code: 0, log: 'one' });
    await tick();
    expect(w.sent.length).toBe(2);
    expect(w.sent[1]).toContain('/tmp/sandbox/a2/req');
    answer(w.from, 0, 'two');
    expect(await second).toEqual({ code: 0, log: 'two' });
  });

  // catches: a failed first request poisoning the queue so the second never settles
  test('a request that times out does not leave the one queued behind it hanging', async () => {
    const w = wire();
    const ask = picture.helperClient(w, 30);
    const first = ask(shot(1));
    const second = ask(shot(2));
    await expect(first).rejects.toThrow(/timed out/);
    await expect(second).rejects.toThrow(UNAVAILABLE);
  });

  // catches: waiting forever on a helper that never answers
  test('no answer in time: rejects with a timeout, and later requests fail at once', async () => {
    const w = wire();
    const ask = picture.helperClient(w, 30);
    const started = Date.now();
    await expect(ask(shot())).rejects.toThrow('la-shot: picture timed out after 0s (helper not answering)');
    expect(Date.now() - started).toBeLessThan(2000);
    w.sent.length = 0;
    await expect(ask(shot())).rejects.toThrow(UNAVAILABLE);
    expect(w.sent).toEqual([]);
  });

  // catches: a closed reply pipe leaving the request pending
  test('the reply pipe closing mid-request rejects with unavailable', async () => {
    const w = wire();
    const pending = picture.helperClient(w)(shot());
    await tick();
    w.from.end();
    await expect(pending).rejects.toThrow(UNAVAILABLE);
  });

  test('a pipe that was already closed answers unavailable without writing', async () => {
    const w = wire();
    const ask = picture.helperClient(w);
    w.from.end();
    await tick();
    await expect(ask(shot())).rejects.toThrow(UNAVAILABLE);
    expect(w.sent).toEqual([]);
  });

  test('the request pipe erroring rejects with unavailable', async () => {
    const w = wire();
    w.to.destroy();
    await tick();
    await expect(picture.helperClient(w)(shot())).rejects.toThrow(UNAVAILABLE);
  });

  test('no pipes at all (helper missing) answers unavailable', async () => {
    await expect(picture.helperClient(null)(shot())).rejects.toThrow(UNAVAILABLE);
  });

  // catches: reading a malformed head as a length and swallowing the next answer
  test('an answer with a garbled head rejects with unavailable', async () => {
    const w = wire();
    const pending = picture.helperClient(w)(shot());
    await tick();
    w.from.write('hello\n');
    await expect(pending).rejects.toThrow(UNAVAILABLE);
  });

  test('takePicture reports unavailable, fails the job, and leaves nothing behind', async () => {
    const sub = fs.mkdtempSync(path.join(os.tmpdir(), 'picture-job-'));
    const perJobUids = config.per_job_uids;
    (config as { per_job_uids: boolean }).per_job_uids = false; // not root here; see the takePicture block above
    try {
      const dir = path.join(sub, 'app/dist/.la-shot');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'index.html'), '<html></html>');
      fs.writeFileSync(path.join(dir, 'request.json'), '{"width":900,"height":700}');
      const run: NsJailResult = { stdout: '', stderr: '', code: 0, signal: null, output: '', memory: null, message: null, status: null, cpu_time: null, wall_time: 1 };
      await takePicture({ submissionDir: sub, identity, pkgdir: '/pkgs', memoryLimit: 1, outputMaxSize: 1 << 20, run }, picture.helperClient(null));
      expect(run.stdout).toBe(`${UNAVAILABLE}\n`);
      expect(run.code).toBe(1);
      expect(fs.readdirSync(path.join(sub, 'app/dist'))).toEqual([]);
    } finally {
      (config as { per_job_uids: boolean }).per_job_uids = perJobUids;
      fs.rmSync(sub, { recursive: true, force: true });
    }
  });

  // The API gets the helper's pipes as inherited fds 5 and 6 (real pipes, as bash makes them, not sockets: they are
  // reopened by path). Here two fifos opened read-write by sh stand in for them.
  function withFifos(script: string, extra: Record<string, string> = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fifos-'));
    const req = path.join(dir, 'req');
    const rep = path.join(dir, 'rep');
    Bun.spawnSync(['mkfifo', req, rep]);
    const env = { PATH: process.env.PATH ?? '', S: script, ...extra };
    const argv = ['sh', '-c', `exec ${process.execPath} -e "$S" 5<>${req} 6<>${rep}`];
    return { dir, req, rep, argv, env };
  }

  test('openHelperPipes reads and writes the inherited fds 5 and 6', async () => {
    const script = `
      import { helperClient, openHelperPipes } from ${JSON.stringify(path.join(__dirname, 'picture'))};
      const r = await helperClient(openHelperPipes())({ reqDir: '/r', outDir: '/o', width: 300, height: 400, uid: 1, gid: 2 });
      console.log(JSON.stringify(r));
      process.exit(0);`;
    const f = withFifos(script);
    // The helper holds the write end of the reply pipe for as long as it lives; without a writer the API's read sees EOF.
    const replyEnd = fs.openSync(f.rep, 'r+');
    const child = spawn(f.argv[0], f.argv.slice(1), { env: f.env, stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout!.on('data', d => (out += d));
    let requested = '';
    fs.createReadStream(f.req).on('data', d => {
      requested += d;
      if (requested.endsWith('\n')) {
        fs.writeSync(replyEnd, '0 2\nok');
      }
    });
    await new Promise<void>(resolve => child.on('close', () => resolve()));
    fs.closeSync(replyEnd);
    fs.rmSync(f.dir, { recursive: true, force: true });
    expect(requested).toBe('v1 /r /o 300 400 1 2\n');
    expect(JSON.parse(out)).toEqual({ code: 0, log: 'ok' });
  }, 30_000);

  // catches: bash-made fds 5 and 6 inherited by every process the API starts (tar, hosted apps, warmup shells)
  test('after openHelperPipes no child process inherits the helper pipes', () => {
    const script = `
      import { spawnSync } from 'node:child_process';
      import { openHelperPipes } from ${JSON.stringify(path.join(__dirname, 'picture'))};
      openHelperPipes();
      const ls = spawnSync('ls', ['/proc/self/fd'], { encoding: 'utf8' }).stdout.split('\\n').filter(Boolean).map(Number).sort();
      console.log(JSON.stringify(ls));
      process.exit(0);`;
    const f = withFifos(script);
    const r = Bun.spawnSync(f.argv, { env: f.env, stdio: ['ignore', 'pipe', 'inherit'] });
    fs.rmSync(f.dir, { recursive: true, force: true });
    // 0-2 are the child's own; 3 is the directory ls is reading. Anything else is a leak.
    const fds = JSON.parse(r.stdout.toString()) as number[];
    expect(fds.filter(fd => fd > 3)).toEqual([]);
  }, 30_000);

  test('openHelperPipes finds nothing when fds 5 and 6 are not open', async () => {
    const script = `import { openHelperPipes } from ${JSON.stringify(path.join(__dirname, 'picture'))}; console.log(String(openHelperPipes())); process.exit(0);`;
    const r = Bun.spawnSync(['bun', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
    expect(r.stdout.toString().trim()).toBe('null');
  }, 30_000);
});

describe('picture.cfg', () => {
  // catches: Chrome's thread creation failing (EAGAIN) because the cgroup allows fewer pids than rlimit_nproc
  test('cgroup_pids_max equals the helper rlimit_nproc', () => {
    const cfg = fs.readFileSync(path.join(__dirname, '../config/picture.cfg'), 'utf8');
    const helperSrc = fs.readFileSync(path.join(__dirname, 'picture-helper.c'), 'utf8');
    const pids = cfg.match(/^cgroup_pids_max:\s*(\d+)/m)?.[1];
    const nproc = helperSrc.match(/"--rlimit_nproc", "(\d+)"/)?.[1];
    expect(nproc).toBeDefined();
    expect(pids).toBe(nproc!);
  });
});
