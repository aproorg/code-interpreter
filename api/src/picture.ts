import * as fs from 'node:fs';
import * as path from 'node:path';
import { logger } from './logger';
import { buildArgs, type NsJailResult } from './nsjail';
import { SANDBOX_FILE_MODE } from './validation';
import {
  applySandboxPathPermissionsNoFollow,
  cleanupSandboxWorkspace,
  createSandboxWorkspace,
  type SandboxJobIdentity,
} from './workspace-isolation';

/* The job jail cannot run Chrome (it needs socketpair/sendmsg and a memfd_create that fails softly), so la-shot
 * leaves a request behind and the picture is taken here after the job, in a second jail with three
 * edits to the job policy. socket() of every family stays denied. The jail is started by sandbox-picture-helper
 * (api/src/picture-helper.c), not by this process: the API runs under a filter that denies socketpair, which
 * Chrome needs. The helper owns the nsjail flags; PICTURE_SECCOMP_POLICY is written to config/picture.kafel at image build. */
function swap(policy: string, from: string, to: string): string {
  if (policy.split(from).length !== 2) {
    throw new Error(`picture seccomp policy: expected exactly one ${JSON.stringify(from)} in the job policy`);
  }
  return policy.replace(from, () => to);
}

export function derivePicturePolicy(job: string): string {
  let p = swap(job, '\n    sendmsg, sendmmsg,', '');
  p = swap(p, ',\n    socketpair', '');
  p = swap(p, 'ptrace, memfd_create, personality,', 'ptrace, personality,');
  return swap(p, 'sched_setaffinity, vmsplice,', 'sched_setaffinity, vmsplice, memfd_create,');
}

/* The job policy as the job jail gets it (read from its args, as scripts/dump-seccomp-policy.ts does), so nsjail.ts stays untouched. */
export const JOB_SECCOMP_POLICY = ((args: string[]) => args[args.indexOf('--seccomp_string') + 1])(buildArgs({
  logPath: '/tmp/nsjail-picture.log', pkgdir: '/pkgs/bash/5.2.0', timeout: 1000, memoryLimit: -1, envVars: {},
  command: ['/bin/true'], identity: { slot: 0, uid: 65534, gid: 65534, perJobUid: false },
}));
export const PICTURE_SECCOMP_POLICY = derivePicturePolicy(JOB_SECCOMP_POLICY);

const CHROME = '/usr/bin/chromium-headless-shell';
const IN_DIR = '/mnt/in';
const SHOT_IN_APP = '/mnt/data/app/dist/shot.png';
const MIN_SIDE = 200;
const MAX_SIDE = 4000;
const MAX_REQUEST_BYTES = 1024;

/* Copies of the same names in app-kit/la-shot; picture.test.ts runs both on one input. */
export const chromeArgs = (tmp: string, shot: string, url: string, width: number, height: number): string[] => [
  '--no-sandbox', '--disable-gpu', '--no-first-run', '--no-zygote', '--disable-dev-shm-usage',
  `--user-data-dir=${path.join(tmp, 'profile')}`, `--crash-dumps-dir=${tmp}`,
  '--host-resolver-rules=MAP * ~NOTFOUND', '--proxy-server=http://0.0.0.0:1', '--proxy-bypass-list=<-loopback>',
  '--enable-logging=stderr', '--v=0', `--window-size=${width},${height}`, '--virtual-time-budget=3000',
  `--screenshot=${shot}`, url,
];

/* What the helper runs in the jail; api/src/picture-chrome-args.h is generated from this (scripts/gen-picture.ts). */
export const jailCommand = (width: number, height: number): string[] =>
  [CHROME, ...chromeArgs('/tmp', '/mnt/data/shot.png', `file://${IN_DIR}/index.html`, width, height)];

export const consoleLines = (log: string, url: string): string[] =>
  log.split('\n').filter(l => /CONSOLE|Uncaught/.test(l))
    .map(l => l.replace(/^\[[^\]]*\]\s*/, '').replace(url, 'index.html'));

export function summary(found: string[], shot: string): { errors: number; text: string } {
  const bad = found.filter(l => /"(Uncaught|console\.error: )/.test(l)).length;
  return { errors: bad, text: `la-shot: ${bad ? `${bad} error(s)` : 'no errors'}; picture ${shot} (it is shown to you with this result)` };
}

function lstat(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

type Request = { dir: string; width: number; height: number } | { dir: string; refusal: string };

/* The folder is written by the job's own code, so nothing in it is trusted. `app` and `dist` must be plain
 * folders or the job did not ask (and we never walk through a link); everything below is checked, not followed. */
function inspect(submissionDir: string): Request | null {
  const dist = path.join(submissionDir, 'app/dist');
  for (const p of [path.join(submissionDir, 'app'), dist]) {
    if (!lstat(p)?.isDirectory()) return null;
  }
  const dir = path.join(dist, '.la-shot');
  const st = lstat(dir);
  if (!st) return null;
  const refuse = (why: string): Request => ({ dir, refusal: `la-shot: picture request refused: ${why}` });
  if (!st.isDirectory()) return refuse('.la-shot is not a plain folder');
  for (const name of ['index.html', 'request.json']) {
    if (!lstat(path.join(dir, name))?.isFile()) return refuse(`${name} is missing or not a plain file`);
  }
  const file = path.join(dir, 'request.json');
  if (fs.statSync(file).size > MAX_REQUEST_BYTES) return refuse('request.json is too big');
  let body: unknown;
  try {
    body = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return refuse('request.json is not JSON');
  }
  const { width, height } = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  for (const [name, v] of [['width', width], ['height', height]] as const) {
    if (typeof v !== 'number' || !Number.isInteger(v) || v < MIN_SIDE || v > MAX_SIDE) {
      return refuse(`${name} must be a whole number from ${MIN_SIDE} to ${MAX_SIDE}`);
    }
  }
  return { dir, width: width as number, height: height as number };
}

export interface PictureShot {
  reqDir: string;
  outDir: string;
  width: number;
  height: number;
  uid: number;
  gid: number;
}
export interface PictureResult {
  code: number;
  log: string;
}
export type PictureRunner = (shot: PictureShot) => Promise<PictureResult>;

export class PictureUnavailable extends Error {}
const UNAVAILABLE = 'la-shot: picture unavailable (helper not running)';
/* The helper kills its jail at 35 s and always answers; this only fires for a helper that is hung. A hair longer
 * than the helper's own limit so a reply sent at 35 s is not raced. */
const HELPER_TIMEOUT_MS = 40_000;
const REQUEST_FD = 5;
const REPLY_FD = 6;

export interface HelperPipes {
  to: NodeJS.WritableStream;
  from: NodeJS.ReadableStream;
}

/* One picture at a time (the helper answers in order). A pipe that closes, errors, times out or speaks out of
 * turn is never reused: the next request is answered "unavailable" at once instead of hanging. */
export function helperClient(pipes: HelperPipes | null, timeoutMs = HELPER_TIMEOUT_MS): PictureRunner {
  let buf = Buffer.alloc(0);
  let broken = pipes === null;
  let wake: (() => void) | null = null;
  const poke = (): void => wake?.();
  const close = (): void => {
    broken = true;
    poke();
  };
  pipes?.from.on('data', (d: Buffer | string) => {
    buf = Buffer.concat([buf, Buffer.from(d)]);
    poke();
  });
  for (const ev of ['end', 'close', 'error']) {
    pipes?.from.on(ev, close);
    pipes?.to.on(ev, close);
  }

  function parse(): PictureResult | null {
    const nl = buf.indexOf(10);
    if (nl < 0) return null;
    const head = /^(-?\d+) (\d+)$/.exec(buf.subarray(0, nl).toString('latin1'));
    if (!head) {
      broken = true;
      return null;
    }
    const end = nl + 1 + Number(head[2]);
    if (buf.length < end) return null;
    const result = { code: Number(head[1]), log: buf.subarray(nl + 1, end).toString('utf8') };
    buf = buf.subarray(end);
    return result;
  }

  async function ask(shot: PictureShot): Promise<PictureResult> {
    if (broken || !pipes) throw new PictureUnavailable(UNAVAILABLE);
    const line = `v1 ${shot.reqDir} ${shot.outDir} ${shot.width} ${shot.height} ${shot.uid} ${shot.gid}\n`;
    return new Promise<PictureResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        broken = true;
        wake = null;
        reject(new PictureUnavailable(`la-shot: picture timed out after ${Math.round(timeoutMs / 1000)}s (helper not answering)`));
      }, timeoutMs);
      wake = () => {
        const result = parse();
        if (!result && !broken) return;
        clearTimeout(timer);
        wake = null;
        if (result) resolve(result);
        else reject(new PictureUnavailable(UNAVAILABLE));
      };
      pipes.to.write(line, err => {
        if (err) close();
      });
    });
  }

  let queue: Promise<unknown> = Promise.resolve();
  return shot => {
    const run = queue.then(() => ask(shot));
    queue = run.catch(() => undefined);
    return run;
  };
}

export function openHelperPipes(): HelperPipes | null {
  try {
    fs.fstatSync(REQUEST_FD);
    fs.fstatSync(REPLY_FD);
  } catch {
    return null;
  }
  /* bash hands the pipes over as fds that are not close-on-exec, so every child this process starts (tar, a hosted
   * app, a warmup shell) would inherit them. Reopen them as close-on-exec fds and close the originals. */
  const request = fs.openSync(`/proc/self/fd/${REQUEST_FD}`, 'w');
  const reply = fs.openSync(`/proc/self/fd/${REPLY_FD}`, 'r');
  fs.closeSync(REQUEST_FD);
  fs.closeSync(REPLY_FD);
  return {
    to: fs.createWriteStream('', { fd: request, autoClose: false }),
    from: fs.createReadStream('', { fd: reply, autoClose: false }),
  };
}

let helper: PictureRunner | undefined;
const viaHelper: PictureRunner = shot => (helper ??= helperClient(openHelperPipes()))(shot);

interface PictureJob {
  submissionDir: string;
  identity: SandboxJobIdentity;
  pkgdir: string;
  memoryLimit: number;
  outputMaxSize: number;
  /* The job's own result; the report is appended to it. */
  run: NsJailResult;
}

/* Takes the picture a job asked for (see app-kit/la-shot), after the job and before its files are collected. Writes
 * app/dist/shot.png, appends la-shot's report to the job output, fails the job when the page has errors. A job that
 * left no request is not touched. The request folder is always deleted so it is never returned as an output file. */
export async function takePicture(job: PictureJob, runJail: PictureRunner = viaHelper): Promise<void> {
  const found = inspect(job.submissionDir);
  if (!found) return;
  const { run } = job;
  let text: string;
  let errors = 1;
  try {
    ({ text, errors } = 'refusal' in found
      ? { text: found.refusal, errors: 1 }
      : await photograph(job, found, runJail));
  } finally {
    fs.rmSync(found.dir, { recursive: true, force: true });
  }
  run.stdout += `${text}\n`;
  run.output += `${text}\n`;
  if (errors > 0 && run.code === 0) run.code = 1;
}

async function photograph(
  job: PictureJob,
  req: { dir: string; width: number; height: number },
  runJail: PictureRunner,
): Promise<{ text: string; errors: number }> {
  const out = await createSandboxWorkspace(job.identity);
  try {
    const url = `file://${IN_DIR}/index.html`;
    let result: PictureResult;
    try {
      result = await runJail({
        reqDir: fs.realpathSync(req.dir),
        outDir: out.dir,
        width: req.width,
        height: req.height,
        uid: job.identity.uid,
        gid: job.identity.gid,
      });
    } catch (err) {
      if (err instanceof PictureUnavailable) return { text: err.message, errors: 1 };
      logger.warn({ err }, 'picture jail failed to start');
      return { text: `la-shot: picture failed to start: ${(err as Error).message}`, errors: 1 };
    }
    const log = result.log;
    const reported = consoleLines(log, url);
    const taken = path.join(out.dir, 'shot.png');
    if (!lstat(taken)?.isFile()) {
      const tail = `la-shot: Chrome made no picture (exit ${result.code})\n${log.slice(-2000)}`;
      return { text: [...reported, tail].join('\n'), errors: 1 };
    }
    const dest = path.join(job.submissionDir, 'app/dist/shot.png');
    fs.rmSync(dest, { force: true });
    fs.copyFileSync(taken, dest, fs.constants.COPYFILE_EXCL);
    await applySandboxPathPermissionsNoFollow(dest, job.identity, SANDBOX_FILE_MODE, 'file');
    const done = summary(reported, SHOT_IN_APP);
    return { text: [...reported, done.text].join('\n'), errors: done.errors };
  } finally {
    await cleanupSandboxWorkspace(out);
  }
}
