import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as semver from 'semver';
import { Job } from './job';
import type { Runtime } from './runtime';

const runtime: Runtime = {
  language: 'bash', version: new semver.SemVer('5.2.0'), aliases: [], pkgdir: '/tmp', compiled: false, env_vars: {},
  timeouts: { compile: 5000, run: 5000 }, cpu_times: { compile: 5000, run: 5000 },
  memory_limits: { compile: 100_000_000, run: 100_000_000 }, max_process_count: 100, max_open_files: 100,
  max_file_size: 10_000_000, output_max_size: 1_000_000,
};

interface Internals { submissionDir: string; handleSessionFiles(): Promise<void>; sessionFiles: Array<{ name: string }>; generatedFiles: Array<{ name: string }> }

let ws: string;
beforeEach(async () => { ws = await fsp.mkdtemp(path.join(os.tmpdir(), 'pic-files-')); });
afterEach(async () => { await fsp.rm(ws, { recursive: true, force: true }); });

describe('the picture is a returned output file', () => {
  // catches: la-shot's app/dist/shot.png written by takePicture but never collected into the response files
  it('collects app/dist/shot.png from a workspace takePicture has written it to', async () => {
    const job = new Job({
      session_id: 'pic', runtime, files: [], args: [], stdin: '',
      timeouts: runtime.timeouts, cpu_times: runtime.cpu_times, memory_limits: runtime.memory_limits,
    });
    const i = job as unknown as Internals;
    i.submissionDir = ws;
    await fsp.mkdir(path.join(ws, 'app/dist'), { recursive: true });
    await fsp.writeFile(path.join(ws, 'app/dist/shot.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    await i.handleSessionFiles();
    expect(i.sessionFiles.map(f => f.name)).toEqual(['app/dist/shot.png']);
    expect(i.generatedFiles.map(f => f.name)).toEqual(['app/dist/shot.png']);
  });
});
