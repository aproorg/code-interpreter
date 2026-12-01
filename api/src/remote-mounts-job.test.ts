import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as semver from 'semver';
import { Job } from './job';
import * as nsjail from './nsjail';
import type { NsJailResult } from './nsjail';
import type { Runtime } from './runtime';
import { materializeRemoteMounts, type RemoteMount } from './remote-mounts';

interface JobInternals {
    submissionDir: string;
    remoteMountsState:
        | Awaited<ReturnType<typeof materializeRemoteMounts>>
        | undefined;
    remoteMountsNonce: string;
    collectRemoteMountsRequired: (
        results: Array<NsJailResult | undefined>,
    ) => string[];
    walkDir: (
        dir: string,
        depth: number,
        input: Map<string, unknown>,
    ) => Promise<unknown>;
    generatedFiles: Array<{ id: string; name: string; path: string }>;
    sessionFiles: Array<Record<string, unknown>>;
    handleSessionFiles: () => Promise<void>;
    artifactTruncation: { reasons: Record<string, number> } | undefined;
}

const runtime: Runtime = {
    language: 'python',
    version: new semver.SemVer('3.11.0'),
    aliases: [],
    pkgdir: '/tmp',
    compiled: false,
    env_vars: {},
    timeouts: { compile: 5000, run: 5000 },
    cpu_times: { compile: 5000, run: 5000 },
    memory_limits: { compile: 100_000_000, run: 100_000_000 },
    max_process_count: 100,
    max_open_files: 100,
    max_file_size: 10_000_000,
    output_max_size: 1_000_000,
};

const mounts: RemoteMount[] = [
    {
        path: '/mnt/google-drive',
        entries: [
            {
                path: 'Testing/data.csv',
                type: 'file',
                file: { id: 'a', storage_session_id: 's' },
            },
            { path: 'Testing/stub.docx', type: 'file' },
        ],
    },
];

function makeJob(remote_mounts?: RemoteMount[]): Job {
    return new Job({
        session_id: 'rm-test',
        runtime,
        files: [],
        args: [],
        stdin: '',
        timeouts: { compile: 5000, run: 5000 },
        cpu_times: { compile: 5000, run: 5000 },
        memory_limits: { compile: 100_000_000, run: 100_000_000 },
        ...(remote_mounts ? { remote_mounts } : {}),
    });
}

function result(stderr: string): NsJailResult {
    return {
        stdout: '',
        stderr,
        code: 0,
        signal: null,
        output: stderr,
        memory: null,
        message: null,
        status: null,
        cpu_time: null,
        wall_time: 1,
    };
}

let workspace: string;
beforeEach(async () => {
    workspace = await fsp.mkdtemp(path.join(os.tmpdir(), 'rm-job-ws-'));
});
afterEach(async () => {
    await fsp.rm(workspace, { recursive: true, force: true });
});

describe('Job remote mounts', () => {
    it('keeps mount files out of output collection and out of the workspace', async () => {
        const job = makeJob(mounts);
        const internals = job as unknown as JobInternals;
        const state = await materializeRemoteMounts(
            mounts,
            async () => new Response('x'),
            1000,
        );
        internals.remoteMountsState = state;
        internals.submissionDir = workspace;
        await fsp.writeFile(path.join(workspace, 'out.txt'), 'generated');

        expect(path.relative(workspace, state.root).startsWith('..')).toBe(
            true,
        );
        await internals.walkDir(workspace, 0, new Map());
        expect(internals.generatedFiles.map(f => f.name)).toEqual(['out.txt']);

        await job.cleanup();
        expect(fs.existsSync(state.root)).toBe(false);
    });

    it("strips this job's report and returns only declared stubs", () => {
        const job = makeJob(mounts);
        const internals = job as unknown as JobInternals;
        const nonce = internals.remoteMountsNonce;
        const stub = '/mnt/google-drive/Testing/stub.docx';
        const block = `\n__CODEAPI_REMOTE_MOUNTS_V1_START__${nonce}\n${JSON.stringify({ read: [stub, '/mnt/google-drive/Testing/data.csv'] })}\n__CODEAPI_REMOTE_MOUNTS_V1_END__${nonce}\n`;
        const run = result(`oops${block}`);
        expect(internals.collectRemoteMountsRequired([undefined, run])).toEqual(
            [stub],
        );
        expect(run.stderr).toBe('oops');
        expect(run.output).toBe('oops');
    });

    it('without remote_mounts nothing is touched: no state, no report, stderr unchanged', () => {
        const job = makeJob();
        const internals = job as unknown as JobInternals;
        const forged = `\n__CODEAPI_REMOTE_MOUNTS_V1_START__\n{"read":["/mnt/x/y"]}\n__CODEAPI_REMOTE_MOUNTS_V1_END__\n`;
        const run = result(forged);
        expect(internals.collectRemoteMountsRequired([run])).toEqual([]);
        expect(run.stderr).toBe(forged);
        expect(internals.remoteMountsState).toBeUndefined();
    });

    it('creates the crypto nonce only when the request has remote_mounts', () => {
        expect((makeJob() as unknown as JobInternals).remoteMountsNonce).toBe('');
        expect((makeJob(mounts) as unknown as JobInternals).remoteMountsNonce).toMatch(/^[0-9a-f]{32}$/);
    });

    describe('safeCall env and nsjail options', () => {
        const calls: Array<Record<string, unknown>> = [];
        let spy: ReturnType<typeof spyOn>;
        beforeEach(() => {
            calls.length = 0;
            spy = spyOn(nsjail, 'execute').mockImplementation((async (opts: Record<string, unknown>) => {
                calls.push(opts);
                return result('');
            }) as never);
        });
        afterEach(() => spy.mockRestore());

        const call = async (job: Job): Promise<Record<string, unknown>> => {
            (job as unknown as JobInternals).submissionDir = workspace;
            await job.safeCall('run', [], 1000, 1000, 100_000_000);
            return calls[0];
        };

        it('without remote_mounts: no CODEAPI_REMOTE_MOUNTS env, PYTHONPATH untouched, no read-only binds', async () => {
            const job = new Job({
                session_id: 'rm-test', runtime: { ...runtime, env_vars: { PYTHONPATH: '/opt/x' } },
                files: [], args: [], stdin: '',
                timeouts: runtime.timeouts, cpu_times: runtime.cpu_times, memory_limits: runtime.memory_limits,
            });
            const opts = await call(job);
            const env = opts.envVars as Record<string, string>;
            expect(Object.keys(env).filter(k => k.startsWith('CODEAPI_REMOTE_MOUNTS'))).toEqual([]);
            expect(env.PYTHONPATH).toBe('/opt/x');
            expect(opts.extraBinds).toBeUndefined();
        });

        it('with remote_mounts: env, hook path and read-only binds are set', async () => {
            const job = makeJob(mounts);
            const internals = job as unknown as JobInternals;
            const state = await materializeRemoteMounts(mounts, async () => new Response('x'), 1000);
            internals.remoteMountsState = state;
            try {
                const opts = await call(job);
                const env = opts.envVars as Record<string, string>;
                expect(env.CODEAPI_REMOTE_MOUNTS).toBe(JSON.stringify(['/mnt/google-drive']));
                expect(env.CODEAPI_REMOTE_MOUNTS_NONCE).toBe(internals.remoteMountsNonce);
                expect(env.PYTHONPATH).toBe('/mnt/.codeapi-hook');
                expect(opts.extraBinds).toEqual(state.binds);
            } finally {
                await job.cleanup();
            }
        });
    });

    describe('copy-on-write outputs', () => {
        const build = async (job: Job): Promise<string> => {
            const internals = job as unknown as JobInternals;
            const state = await materializeRemoteMounts(mounts, async () => new Response('x'), 1000);
            internals.remoteMountsState = state;
            internals.submissionDir = workspace;
            return state.binds.find(b => b.dst === '/mnt/google-drive')!.src;
        };

        it('reports exactly the modified and the created file with remote_mount, basename and shared ids', async () => {
            const job = makeJob(mounts);
            const internals = job as unknown as JobInternals;
            const src = await build(job);
            fs.writeFileSync(path.join(src, 'Testing/data.csv'), 'changed');
            fs.writeFileSync(path.join(src, 'Testing/new.txt'), 'n');
            await fsp.writeFile(path.join(workspace, 'out.txt'), 'generated');
            await internals.handleSessionFiles();
            const withMount = internals.sessionFiles.filter(f => f.remote_mount);
            expect(withMount.map(f => [f.name, f.remote_mount, f.storage_session_id]).sort()).toEqual([
                ['data.csv', { path: '/mnt/google-drive/Testing/data.csv', change: 'modified' }, 'rm-test'],
                ['new.txt', { path: '/mnt/google-drive/Testing/new.txt', change: 'created' }, 'rm-test'],
            ]);
            expect(internals.sessionFiles.find(f => f.name === 'out.txt')!.remote_mount).toBeUndefined();
            expect(internals.generatedFiles.map(f => f.id).sort()).toEqual(
                internals.sessionFiles.map(f => f.id as string).sort(),
            );
            await job.cleanup();
        });

        it('shares the max output files cap with /mnt/data outputs and records truncation', async () => {
            const { config } = await import('./config');
            const job = makeJob(mounts);
            const internals = job as unknown as JobInternals;
            const src = await build(job);
            const saved = config.max_output_files;
            config.max_output_files = 2;
            try {
                await fsp.writeFile(path.join(workspace, 'out.txt'), 'generated');
                fs.writeFileSync(path.join(src, 'a.txt'), '1');
                fs.writeFileSync(path.join(src, 'b.txt'), '2');
                await internals.handleSessionFiles();
                expect(internals.generatedFiles).toHaveLength(2);
                expect(internals.artifactTruncation?.reasons.max_files).toBeGreaterThan(0);
            } finally {
                config.max_output_files = saved;
                await job.cleanup();
            }
        });

        it('rejects a mount file over the per-file size limit', async () => {
            const job = makeJob(mounts);
            const internals = job as unknown as JobInternals;
            const src = await build(job);
            fs.writeFileSync(path.join(src, 'big.txt'), Buffer.alloc(runtime.max_file_size + 1));
            await internals.handleSessionFiles();
            expect(internals.generatedFiles).toHaveLength(0);
            expect(internals.artifactTruncation?.reasons.size).toBe(1);
            await job.cleanup();
        });

        it('without remote_mounts no entry carries remote_mount', async () => {
            const job = makeJob();
            const internals = job as unknown as JobInternals;
            internals.submissionDir = workspace;
            await fsp.writeFile(path.join(workspace, 'out.txt'), 'generated');
            await internals.handleSessionFiles();
            expect(internals.sessionFiles).toHaveLength(1);
            expect('remote_mount' in internals.sessionFiles[0]).toBe(false);
        });
    });
});
