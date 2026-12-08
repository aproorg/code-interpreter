import * as fs from 'node:fs';
import * as path from 'node:path';
import { config } from './config';
import { logger } from './logger';
import { execute, SECCOMP_POLICY, type NsJailResult } from './nsjail';
import { SANDBOX_FILE_MODE } from './validation';
import {
  applySandboxPathPermissionsNoFollow,
  cleanupSandboxWorkspace,
  createSandboxWorkspace,
  type SandboxJobIdentity,
} from './workspace-isolation';

/* The job jail cannot run Chrome (it needs socketpair/sendmsg and a memfd_create that fails softly), so la-shot
 * leaves a request behind and the picture is taken here after the job, in a second jail with three
 * edits to the job policy. socket() of every family stays denied. */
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

export const PICTURE_SECCOMP_POLICY = derivePicturePolicy(SECCOMP_POLICY);

const CHROME = '/usr/bin/chromium-headless-shell';
const IN_DIR = '/mnt/in';
const SHOT_IN_APP = '/mnt/data/app/dist/shot.png';
const TIME_LIMIT_MS = 30_000;
const MAX_OPEN_FILES = 1024;
/** Chrome's threads count against RLIMIT_NPROC; 64 (the job cap) fails pthread_create. */
const MAX_PROCESSES = 256;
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

export const consoleLines = (log: string, url: string): string[] =>
  log.split('\n').filter(l => /CONSOLE|Uncaught/.test(l))
    .map(l => l.replace(/^\[[^\]]*\]\s*/, '').replace(url, 'index.html'));

export function summary(found: string[], shot: string): { errors: number; text: string } {
  const bad = found.filter(l => /"(Uncaught|console\.error: )/.test(l)).length;
  return { errors: bad, text: `la-shot: ${bad ? `${bad} error(s)` : 'no errors'}; picture ${shot} (read it to see the page)` };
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
export async function takePicture(job: PictureJob, runJail: typeof execute = execute): Promise<void> {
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
  runJail: typeof execute,
): Promise<{ text: string; errors: number }> {
  const out = await createSandboxWorkspace(job.identity);
  try {
    const url = `file://${IN_DIR}/index.html`;
    let result: NsJailResult;
    try {
      result = await runJail({
        command: [CHROME, ...chromeArgs('/tmp', '/mnt/data/shot.png', url, req.width, req.height)],
        envVars: {},
        submissionDir: out.dir,
        pkgdir: job.pkgdir,
        timeout: TIME_LIMIT_MS,
        memoryLimit: job.memoryLimit,
        outputMaxSize: job.outputMaxSize,
        identity: job.identity,
        extraBinds: [{ src: fs.realpathSync(req.dir), dst: IN_DIR, rw: false }],
        baseConfigPath: path.join(path.dirname(config.nsjail_config), 'picture.cfg'),
        seccompPolicy: PICTURE_SECCOMP_POLICY,
        maxOpenFiles: MAX_OPEN_FILES,
        unlimitedAddressSpace: true,
        maxProcesses: MAX_PROCESSES,
      });
    } catch (err) {
      logger.warn({ err }, 'picture jail failed to start');
      return { text: `la-shot: picture failed to start: ${(err as Error).message}`, errors: 1 };
    }
    const log = result.stderr + result.stdout;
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
