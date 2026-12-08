import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { config } from './config';
import type { NsJailResult } from './nsjail';
import { SECCOMP_POLICY, type execute } from './nsjail';
import * as picture from './picture';
import { PICTURE_SECCOMP_POLICY, derivePicturePolicy, takePicture } from './picture';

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
  test('differs from sandbox.cfg only by /dev/null rw and the /tmp size', () => {
    const base = lines(fs.readFileSync(path.join(__dirname, '../config/sandbox.cfg'), 'utf8'));
    const pic = lines(fs.readFileSync(path.join(__dirname, '../config/picture.cfg'), 'utf8'));
    expect(pic.length).toBe(base.length);
    const changed = base.map((l, i) => [i, l, pic[i]] as const).filter(([, a, b]) => a !== b);
    expect(changed.map(([, , b]) => b)).toEqual(['    rw: true', '    options: "size=256m"']);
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
    expect(picture.summary([], 'p').text).toBe('la-shot: no errors; picture p (read it to see the page)');
  });

  test('same Chrome flags', () => {
    expect(picture.chromeArgs('/tmp', '/mnt/data/shot.png', 'file:///mnt/in/index.html', 900, 700))
      .toEqual((shot as any).chromeArgs('/tmp', '/mnt/data/shot.png', 'file:///mnt/in/index.html', 900, 700));
  });
});

describe('takePicture', () => {
  type Opts = Parameters<typeof execute>[0];
  let sub: string;
  let calls: Opts[];
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

  beforeEach(() => {
    sub = fs.mkdtempSync(path.join(os.tmpdir(), 'picture-job-'));
    calls = [];
  });
  afterEach(() => fs.rmSync(sub, { recursive: true, force: true }));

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
    return async (o: Opts): Promise<NsJailResult> => {
      calls.push(o);
      if (writePicture) fs.writeFileSync(path.join(o.submissionDir, 'shot.png'), PNG);
      return { ...newRun(0), stderr: log, output: log };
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
    const tail = 'la-shot: no errors; picture /mnt/data/app/dist/shot.png (read it to see the page)\n';
    expect(run.stdout.startsWith('built\n')).toBe(true);
    expect(run.stdout.endsWith(tail)).toBe(true);
    expect(run.stdout).toContain('"hello"');
    expect(run.output.endsWith(tail)).toBe(true);
  });

  test('the jail is started with the picture rules, the page read-only and its own output folder', async () => {
    const real = fs.realpathSync(request(JSON.stringify({ width: 900, height: 700 })));
    await take(newRun(), fakeJail(''));
    const [o] = calls;
    expect(o.baseConfigPath).toBe(path.join(path.dirname(config.nsjail_config), 'picture.cfg'));
    expect(o.seccompPolicy).toBe(PICTURE_SECCOMP_POLICY);
    expect(o.maxOpenFiles).toBe(1024);
    expect(o.unlimitedAddressSpace).toBe(true);
    expect(o.maxProcesses).toBe(256);
    expect(o.timeout).toBe(30_000);
    expect(o.memoryLimit).toBe(123456789);
    expect(o.identity).toBe(identity);
    expect(o.extraBinds).toEqual([{ src: real, dst: '/mnt/in', rw: false }]);
    expect(o.submissionDir.startsWith(sub)).toBe(false);
    expect(o.command[0]).toBe('/usr/bin/chromium-headless-shell');
    expect(o.command).toContain('--window-size=900,700');
    expect(o.command).toContain('--screenshot=/mnt/data/shot.png');
    expect(o.command[o.command.length - 1]).toBe('file:///mnt/in/index.html');
    expect(o.envVars).toEqual({});
  });

  test('the output folder is gone afterwards', async () => {
    request();
    await take(newRun(), fakeJail(''));
    expect(fs.existsSync(calls[0].submissionDir)).toBe(false);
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
        expect(calls[0].command).toContain(`--window-size=${w},${h}`);
      });
    }
  });
});
