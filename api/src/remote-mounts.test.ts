import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    MAX_REMOTE_MOUNTS_REPORTED,
    RemoteMountsError,
    extractRemoteMountsRequired,
    materializeRemoteMounts,
    removeRemoteMounts,
    stubPaths,
    sweepRemoteMountTrees,
    validateRemoteMounts,
    type RemoteMount,
} from './remote-mounts';
import { renderJobConfigOverlay } from './nsjail';

const opts = { inputFileCount: 1, maxInputFiles: 50 };
const file = { id: 'a', storage_session_id: 's' };

function mounts(entries: unknown[], mountPath = '/mnt/google-drive'): unknown {
    return [{ path: mountPath, entries }];
}

function rejects(value: unknown, message: RegExp, o = opts): void {
    try {
        validateRemoteMounts(value, o);
    } catch (error) {
        expect(error).toBeInstanceOf(RemoteMountsError);
        expect((error as RemoteMountsError).message).toMatch(message);
        return;
    }
    throw new Error('expected validation to fail');
}

describe('validateRemoteMounts', () => {
    test('accepts a loaded file, a stub, and implied parents', () => {
        const out = validateRemoteMounts(
            mounts([
                { path: 'Testing', type: 'dir' },
                { path: 'Testing/data.csv', type: 'file', size: 99, file },
                { path: 'Testing/Tilboð.docx', type: 'file', size: 5 },
                { path: 'deep/er/x.txt', type: 'file' },
            ]),
            opts,
        );
        expect(out[0].entries).toHaveLength(4);
        expect([...stubPaths(out)].sort()).toEqual([
            '/mnt/google-drive/Testing/Tilboð.docx',
            '/mnt/google-drive/deep/er/x.txt',
        ]);
    });

    test.each([
        ['not an array', {}, /array/],
        ['empty', [], /1 to 4/],
        [
            'five mounts',
            [1, 2, 3, 4, 5].map(i => ({ path: `/mnt/m${i}`, entries: [] })),
            /1 to 4/,
        ],
        ['/mnt/data', [{ path: '/mnt/data', entries: [] }], /\/mnt\/data/],
        ['bad mount path', [{ path: '/mnt/Bad', entries: [] }], /must match/],
        [
            'nested mount path',
            [{ path: '/mnt/a/b', entries: [] }],
            /must match/,
        ],
        [
            'duplicate mount',
            [
                { path: '/mnt/a', entries: [] },
                { path: '/mnt/a', entries: [] },
            ],
            /duplicated/,
        ],
    ])('rejects %s', (_name, value, re) => rejects(value, re as RegExp));

    test.each([
        ['dotdot', '../x'],
        ['dot segment', 'a/./b'],
        ['empty segment', 'a//b'],
        ['leading slash', '/a'],
        ['trailing slash', 'a/'],
        ['backslash', 'a\\b'],
        ['NUL', 'a\u0000b'],
        ['control char', 'a\u001fb'],
        ['DEL', 'a\u007fb'],
        ['segment over 255 bytes', 'a'.repeat(256)],
        [
            'path over 1024 bytes',
            Array.from({ length: 6 }, () => 'a'.repeat(200)).join('/'),
        ],
        ['depth 17', Array.from({ length: 17 }, () => 'a').join('/')],
    ])('rejects entry path: %s', (_name, p) => {
        rejects(mounts([{ path: p, type: 'dir' }]), /path/);
    });

    test('accepts depth 16 and 255-byte segments', () => {
        validateRemoteMounts(
            mounts([
                {
                    path: Array.from({ length: 16 }, () => 'a').join('/'),
                    type: 'dir',
                },
            ]),
            opts,
        );
        validateRemoteMounts(
            mounts([{ path: 'é'.repeat(127), type: 'file' }]),
            opts,
        );
    });

    test('rejects duplicates, bad type, bad size, file-as-parent, file on dir', () => {
        rejects(
            mounts([
                { path: 'a', type: 'dir' },
                { path: 'a', type: 'file' },
            ]),
            /duplicated/,
        );
        rejects(mounts([{ path: 'a', type: 'link' }]), /type/);
        rejects(mounts([{ path: 'a', type: 'file', size: -1 }]), /size/);
        rejects(mounts([{ path: 'a', type: 'file', size: 1.5 }]), /size/);
        rejects(mounts([{ path: 'a', type: 'dir', size: 1 }]), /size/);
        rejects(
            mounts([
                { path: 'a', type: 'file' },
                { path: 'a/b', type: 'file' },
            ]),
            /parent/,
        );
        rejects(mounts([{ path: 'a', type: 'dir', file }]), /file/);
        rejects(
            mounts([{ path: 'a', type: 'file', file: { id: 'x' } }]),
            /storage_session_id/,
        );
    });

    test('rejects too many entries and too many loaded files', () => {
        const many = Array.from({ length: 5001 }, (_v, i) => ({
            path: `f${i}`,
            type: 'file',
        }));
        rejects(mounts(many), /5000/);
        const loaded = Array.from({ length: 65 }, (_v, i) => ({
            path: `f${i}`,
            type: 'file',
            file,
        }));
        rejects(mounts(loaded), /64/);
        const some = Array.from({ length: 10 }, (_v, i) => ({
            path: `f${i}`,
            type: 'file',
            file,
        }));
        rejects(mounts(some), /exceed 10/, {
            inputFileCount: 1,
            maxInputFiles: 10,
        });
    });
});

describe('extractRemoteMountsRequired', () => {
    const stubs = new Set(['/mnt/x/a.txt', '/mnt/x/b.txt']);
    const nonce = 'abc123';
    const block = (n: string, payload: string): string =>
        `\n__CODEAPI_REMOTE_MOUNTS_V1_START__${n}\n${payload}\n__CODEAPI_REMOTE_MOUNTS_V1_END__${n}\n`;

    test('strips only this nonce, keeps foreign blocks untouched', () => {
        const forged = block('other', '{"read":["/mnt/x/a.txt"]}');
        const { texts, read } = extractRemoteMountsRequired(
            [
                `before${block(nonce, '{"read":["/mnt/x/a.txt"]}')}after${forged}`,
            ],
            nonce,
            stubs,
        );
        expect(texts[0]).toBe(`beforeafter${forged}`);
        expect(read).toEqual(['/mnt/x/a.txt']);
    });

    test('drops paths that are not stubs of this request, dedupes', () => {
        const { read } = extractRemoteMountsRequired(
            [
                block(
                    nonce,
                    '{"read":["/etc/passwd","/mnt/x/a.txt","/mnt/x/a.txt","/mnt/x/loaded.txt",7]}',
                ),
            ],
            nonce,
            stubs,
        );
        expect(read).toEqual(['/mnt/x/a.txt']);
    });

    test('ignores malformed JSON but still strips the block', () => {
        const { texts, read } = extractRemoteMountsRequired(
            [`x${block(nonce, '{not json')}y`],
            nonce,
            stubs,
        );
        expect(texts[0]).toBe('xy');
        expect(read).toEqual([]);
    });

    test('merges blocks across texts and caps the result', () => {
        const many = new Set(
            Array.from({ length: 100 }, (_v, i) => `/mnt/x/f${i}`),
        );
        const payload = JSON.stringify({ read: [...many] });
        const { read } = extractRemoteMountsRequired(
            [block(nonce, payload), block(nonce, payload)],
            nonce,
            many,
        );
        expect(read).toHaveLength(MAX_REMOTE_MOUNTS_REPORTED);
    });

    test('text without blocks is returned as is', () => {
        expect(extractRemoteMountsRequired(['plain'], nonce, stubs)).toEqual({
            texts: ['plain'],
            read: [],
        });
    });
});

describe('materializeRemoteMounts', () => {
    const roots: string[] = [];
    afterEach(async () => {
        for (const r of roots.splice(0)) await removeRemoteMounts(r);
    });

    const tree: RemoteMount[] = [
        {
            path: '/mnt/google-drive',
            entries: [
                { path: 'Testing', type: 'dir' },
                { path: 'Testing/data.csv', type: 'file', file },
                { path: 'Testing/stub.docx', type: 'file' },
                { path: 'a/b/c.txt', type: 'file', file },
            ],
        },
    ];
    const fetchBytes = async (): Promise<Response> =>
        new Response('a,b\n1,2\n');

    test('builds dirs 0555, loaded 0444, stubs empty 0000, no symlinks', async () => {
        const m = await materializeRemoteMounts(tree, fetchBytes, 1000);
        roots.push(m.root);
        const bind = m.binds.find(b => b.dst === '/mnt/google-drive')!;
        const stat = (rel: string) => fs.lstatSync(path.join(bind.src, rel));
        expect(stat('Testing').mode & 0o777).toBe(0o555);
        expect(stat('a/b').mode & 0o777).toBe(0o555);
        expect(fs.lstatSync(bind.src).mode & 0o777).toBe(0o555);
        expect(stat('Testing/data.csv').mode & 0o777).toBe(0o444);
        expect(
            fs.readFileSync(path.join(bind.src, 'Testing/data.csv'), 'utf8'),
        ).toBe('a,b\n1,2\n');
        const stub = stat('Testing/stub.docx');
        expect(stub.mode & 0o777).toBe(0);
        expect(stub.size).toBe(0);
        for (const rel of [
            'Testing',
            'Testing/data.csv',
            'Testing/stub.docx',
            'a/b/c.txt',
        ]) {
            expect(stat(rel).isSymbolicLink()).toBe(false);
        }
        expect(m.binds.find(b => b.dst === '/mnt/.codeapi-hook')).toBeDefined();
    });

    test('removeRemoteMounts deletes the sealed tree', async () => {
        const m = await materializeRemoteMounts(tree, fetchBytes, 1000);
        await removeRemoteMounts(m.root);
        expect(fs.existsSync(m.root)).toBe(false);
    });

    const leftovers = (): string[] =>
        fs.readdirSync(os.tmpdir()).filter(n => n.startsWith('codeapi-remote-mounts-'));

    test('a file over the size limit fails and leaves nothing behind', async () => {
        const before = leftovers();
        await expect(
            materializeRemoteMounts(tree, async () => new Response('x'.repeat(50)), 10),
        ).rejects.toThrow(/exceeds/);
        expect(leftovers()).toEqual(before);
    });

    test('an abort during setup fetches nothing and leaves no tree', async () => {
        const before = leftovers();
        let fetches = 0;
        const many: RemoteMount[] = [
            {
                path: '/mnt/google-drive',
                entries: [
                    { path: 'stub.docx', type: 'file' },
                    ...[1, 2, 3, 4, 5].map(i => ({ path: `f${i}.csv`, type: 'file' as const, file })),
                ],
            },
        ];
        const controller = new AbortController();
        const pending = materializeRemoteMounts(
            many,
            async () => {
                fetches++;
                return new Response('x');
            },
            1000,
            controller.signal,
        );
        controller.abort(new Error('cancelled'));
        await expect(pending).rejects.toThrow(/cancelled/);
        expect(fetches).toBe(0);
        expect(leftovers()).toEqual(before);
    });

    test('a failed fetch removes the partial tree', async () => {
        const before = leftovers();
        await expect(
            materializeRemoteMounts(
                tree,
                async () => {
                    throw new Error('boom');
                },
                1000,
            ),
        ).rejects.toThrow('boom');
        expect(leftovers()).toEqual(before);
    });
});

describe('renderJobConfigOverlay with remote mounts', () => {
    test('without binds the overlay is exactly the historical /mnt/data block', () => {
        expect(renderJobConfigOverlay('/w/dir')).toBe(
            [
                '',
                '# Per-job submission workspace bind. Dynamic because the source path',
                '# rotates every execution. noexec/nosuid/nodev block the audit pattern',
                '# of `chmod +x /mnt/data/x.sh && /mnt/data/x.sh` — neither user code',
                '# nor any helper can run a binary from the writable scratch dir.',
                'mount {',
                '    src: "/w/dir"',
                '    dst: "/mnt/data"',
                '    is_bind: true',
                '    rw: true',
                '    noexec: true',
                '    nosuid: true',
                '    nodev: true',
                '}',
                '',
            ].join('\n'),
        );
        expect(renderJobConfigOverlay('/w/dir', [])).toBe(
            renderJobConfigOverlay('/w/dir'),
        );
    });

    test('with binds: read-only nodev/nosuid/noexec mounts at the mount paths', () => {
        const out = renderJobConfigOverlay('/w/dir', [
            { src: '/t/m0', dst: '/mnt/google-drive' },
            { src: '/t/hook', dst: '/mnt/.codeapi-hook' },
        ]);
        expect(out).toContain(
            '    dst: "/mnt/data"\n    is_bind: true\n    rw: true',
        );
        expect(out).toContain(
            'mount {\n    src: "/t/m0"\n    dst: "/mnt/google-drive"\n    is_bind: true\n    rw: false\n    noexec: true\n    nosuid: true\n    nodev: true\n}',
        );
        expect(out).toContain(
            '    src: "/t/hook"\n    dst: "/mnt/.codeapi-hook"\n    is_bind: true\n    rw: false',
        );
    });
});

describe('materializeRemoteMounts abort, concurrency and body draining', () => {
    const many = (n: number): RemoteMount[] => [
        {
            path: '/mnt/google-drive',
            entries: Array.from({ length: n }, (_, i) => ({
                path: `f${i}.txt`,
                type: 'file' as const,
                file: { id: `id${i}`, storage_session_id: 's' },
            })),
        },
    ];
    let tmp: string;
    let prevTmp: string | undefined;
    beforeEach(() => {
        prevTmp = process.env.TMPDIR;
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rm-abort-'));
        process.env.TMPDIR = tmp;
    });
    afterEach(() => {
        if (prevTmp === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = prevTmp;
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    test('an already aborted signal stops before any fetch and leaves no tree', async () => {
        const controller = new AbortController();
        controller.abort(new Error('job aborted'));
        let fetched = 0;
        await expect(
            materializeRemoteMounts(many(3), async () => { fetched++; return new Response('x'); }, 100, controller.signal),
        ).rejects.toThrow('job aborted');
        expect(fetched).toBe(0);
        expect(fs.readdirSync(tmp)).toEqual([]);
    });

    test('aborting mid-flight stops in-flight fetches promptly and leaves no tree', async () => {
        const controller = new AbortController();
        let started = 0;
        const hang = (_f: unknown, signal?: AbortSignal): Promise<Response> =>
            new Promise((_resolve, reject) => {
                started++;
                signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
            });
        const run = materializeRemoteMounts(many(6), hang, 100, controller.signal, 3);
        await new Promise(r => setTimeout(r, 20));
        const t0 = performance.now();
        controller.abort(new Error('job aborted'));
        await expect(run).rejects.toThrow('job aborted');
        expect(performance.now() - t0).toBeLessThan(500);
        expect(started).toBe(3);
        expect(fs.readdirSync(tmp)).toEqual([]);
    });

    test('fetches at most `concurrency` files at once', async () => {
        let inFlight = 0;
        let peak = 0;
        const fetchSlow = async (): Promise<Response> => {
            inFlight++;
            peak = Math.max(peak, inFlight);
            await new Promise(r => setTimeout(r, 10));
            inFlight--;
            return new Response('x');
        };
        const m = await materializeRemoteMounts(many(8), fetchSlow, 100, undefined, 3);
        await removeRemoteMounts(m.root);
        expect(peak).toBe(3);
    });

    test('a failing file aborts its siblings', async () => {
        const seen: Array<AbortSignal | undefined> = [];
        const fetchObject = async (f: { id: string }, signal?: AbortSignal): Promise<Response> => {
            seen.push(signal);
            if (f.id === 'id0') throw new Error('boom');
            await new Promise(r => setTimeout(r, 50));
            return new Response('x');
        };
        await expect(materializeRemoteMounts(many(3), fetchObject, 100, undefined, 3)).rejects.toThrow('boom');
        expect(seen.every(sig => sig?.aborted)).toBe(true);
        expect(fs.readdirSync(tmp)).toEqual([]);
    });

    test('a file that fails to write cancels its response body', async () => {
        let cancelled = false;
        const body = new ReadableStream<Uint8Array>({
            pull(c) { c.enqueue(new Uint8Array(50)); },
            cancel() { cancelled = true; },
        });
        await expect(
            materializeRemoteMounts(many(1), async () => new Response(body), 10),
        ).rejects.toThrow(/exceeds/);
        expect(cancelled).toBe(true);
    });
});

describe('sweepRemoteMountTrees', () => {
    test('removes sealed leftover trees by prefix and leaves other entries', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rm-sweep-'));
        try {
            const stale = path.join(dir, 'codeapi-remote-mounts-abc');
            fs.mkdirSync(path.join(stale, 'm0', 'sub'), { recursive: true });
            fs.writeFileSync(path.join(stale, 'm0', 'sub', 'f'), 'x', { mode: 0o444 });
            for (const d of [path.join(stale, 'm0', 'sub'), path.join(stale, 'm0'), stale]) fs.chmodSync(d, 0o555);
            fs.mkdirSync(path.join(dir, 'unrelated'));
            expect(await sweepRemoteMountTrees(dir)).toBe(1);
            expect(fs.readdirSync(dir)).toEqual(['unrelated']);
            expect(await sweepRemoteMountTrees(path.join(dir, 'missing'))).toBe(0);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
