import { describe, expect, test } from 'bun:test';
import {
    gateRemoteMounts,
    RUNNER_MAX_INPUT_FILES,
    loadedRemoteMountFiles,
    relabelMountFileError,
    remoteMountsPresent,
    remoteMountsRequiredField,
    gateRemoteMountFiles,
    validateRemoteMounts,
    withAuthorizedMountFiles,
} from './remote-mounts';
import { FileRefAuthorizationError } from './file-authorization';

const file = {
    id: 'f1',
    resource_id: 'r1',
    storage_session_id: 's1',
    name: 'data.csv',
    kind: 'user' as const,
};
const mount = (entries: unknown[], path: unknown = '/mnt/google-drive') => ({
    path,
    entries,
});
const one = (entries: unknown[], path?: string) =>
    validateRemoteMounts([mount(entries, path)]);

function reject(value: unknown, reason: RegExp) {
    const r = validateRemoteMounts(value);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(reason);
}

describe('validateRemoteMounts accepts', () => {
    test('dirs, loaded files and stubs', () => {
        const r = one([
            { path: 'Testing', type: 'dir' },
            { path: 'Testing/data.csv', type: 'file', size: 99, file },
            { path: 'Testing/Tilboð.docx', type: 'file', size: 0 },
            { path: 'deep/implied/parent.txt', type: 'file' },
        ]);
        expect(r.ok).toBe(true);
        if (r.ok) {
            expect(r.mounts).toHaveLength(1);
            expect(r.mounts[0].entries).toHaveLength(4);
            expect(loadedRemoteMountFiles(r.mounts)).toEqual([file]);
        }
    });
    test('up to 4 mounts, mount with no entries', () => {
        const paths = ['/mnt/a', '/mnt/b', '/mnt/c', '/mnt/d'];
        expect(validateRemoteMounts(paths.map(p => mount([], p))).ok).toBe(
            true,
        );
    });
    test('boundary lengths: 255-byte segment, 1024-byte path, depth 16', () => {
        expect(one([{ path: 'a'.repeat(255), type: 'file' }]).ok).toBe(true);
        const p1024 = [
            ...Array(3).fill('a'.repeat(255)),
            'a'.repeat(254),
            'b',
        ].join('/');
        expect(Buffer.byteLength(p1024)).toBe(1024);
        expect(one([{ path: p1024, type: 'file' }]).ok).toBe(true);
        expect(
            one([{ path: Array(16).fill('d').join('/'), type: 'dir' }]).ok,
        ).toBe(true);
    });
    test('5000 entries and 64 loaded files', () => {
        const many = Array.from({ length: 5000 }, (_, i) => ({
            path: `f${i}`,
            type: 'file',
        }));
        expect(one(many).ok).toBe(true);
        const loaded = Array.from({ length: 64 }, (_, i) => ({
            path: `f${i}`,
            type: 'file',
            file,
        }));
        expect(one(loaded).ok).toBe(true);
    });
});

describe('validateRemoteMounts rejects', () => {
    test('non-array, empty, >4 mounts, non-object mount', () => {
        reject(null, /array/);
        reject({}, /array/);
        reject([], /1\.\.4/);
        reject(
            ['/mnt/a', '/mnt/b', '/mnt/c', '/mnt/d', '/mnt/e'].map(p =>
                mount([], p),
            ),
            /1\.\.4/,
        );
        reject(['x'], /object/);
        reject([{ path: '/mnt/a' }], /entries/);
    });
    test('mount path regex, /mnt/data, duplicates', () => {
        for (const p of [
            '/mnt/',
            '/mnt/A',
            '/mnt/-a',
            '/mnt/a/b',
            'mnt/a',
            '/mnt/' + 'a'.repeat(32),
            '/tmp/a',
            5,
        ]) {
            reject([mount([], p)], /mount path/);
        }
        expect(
            validateRemoteMounts([mount([], '/mnt/' + 'a'.repeat(31))]).ok,
        ).toBe(true);
        reject([mount([], '/mnt/data')], /\/mnt\/data/);
        reject([mount([], '/mnt/a'), mount([], '/mnt/a')], /duplicate mount/);
    });
    test('entry path traversal and shape', () => {
        const bad = [
            '..',
            'a/../b',
            '.',
            'a/./b',
            '/abs',
            'a/',
            'a//b',
            '',
            'a\\b',
            'a\0b',
            'a\nb',
            'a\x7fb',
            'a\x1fb',
        ];
        for (const p of bad)
            reject([mount([{ path: p, type: 'file' }])], /entry path/);
        reject([mount([{ path: 5, type: 'file' }])], /entry path/);
    });
    test('segment, path and depth limits', () => {
        reject([mount([{ path: 'a'.repeat(256), type: 'file' }])], /segment/);
        reject([mount([{ path: 'é'.repeat(128), type: 'file' }])], /segment/);
        const p1025 = [...Array(4).fill('a'.repeat(255)), 'b'].join('/');
        reject([mount([{ path: p1025, type: 'file' }])], /1024/);
        reject(
            [mount([{ path: Array(17).fill('d').join('/'), type: 'dir' }])],
            /depth/,
        );
    });
    test('duplicates and file-as-parent', () => {
        reject(
            [
                mount([
                    { path: 'a', type: 'dir' },
                    { path: 'a', type: 'dir' },
                ]),
            ],
            /duplicate entry/,
        );
        reject(
            [
                mount([
                    { path: 'a', type: 'file' },
                    { path: 'a/b', type: 'file' },
                ]),
            ],
            /parent/,
        );
        reject(
            [
                mount([
                    { path: 'a/b', type: 'file' },
                    { path: 'a', type: 'file' },
                ]),
            ],
            /parent/,
        );
        reject(
            [
                mount([
                    { path: 'a/b/c', type: 'file' },
                    { path: 'a/b', type: 'dir' },
                    { path: 'a', type: 'file' },
                ]),
            ],
            /parent/,
        );
    });
    test('entry limit across mounts', () => {
        const many = Array.from({ length: 2501 }, (_, i) => ({
            path: `f${i}`,
            type: 'file',
        }));
        reject([mount(many, '/mnt/a'), mount(many, '/mnt/b')], /5000/);
    });
    test('loaded file limit', () => {
        const loaded = Array.from({ length: 65 }, (_, i) => ({
            path: `f${i}`,
            type: 'file',
            file,
        }));
        reject([mount(loaded)], /64/);
    });
    test('size must be a safe non-negative integer on files only', () => {
        for (const size of [
            -1,
            1.5,
            NaN,
            Infinity,
            '5',
            Number.MAX_SAFE_INTEGER + 1,
            null,
        ]) {
            reject([mount([{ path: 'a', type: 'file', size }])], /size/);
        }
        expect(
            one([{ path: 'a', type: 'file', size: Number.MAX_SAFE_INTEGER }])
                .ok,
        ).toBe(true);
        reject([mount([{ path: 'a', type: 'dir', size: 1 }])], /size/);
    });
    test('type and file field', () => {
        reject([mount([{ path: 'a', type: 'symlink' }])], /type/);
        reject([mount([{ path: 'a' }])], /type/);
        reject([mount([{ path: 'a', type: 'dir', file }])], /file/);
        reject([mount([{ path: 'a', type: 'file', file: 'x' }])], /file/);
        reject([mount([{ path: 'a', type: 'file', file: null }])], /file/);
        reject([mount(['x'])], /entry/);
    });
});

describe('helpers', () => {
    test('withAuthorizedMountFiles swaps in the authorized refs in order', () => {
        const r = one([
            { path: 'a', type: 'file', file },
            { path: 'b', type: 'file' },
            { path: 'c', type: 'file', file },
        ]);
        if (!r.ok) throw new Error('setup');
        const auth = [
            { ...file, id: 'A' },
            { ...file, id: 'C' },
        ] as never;
        const out = withAuthorizedMountFiles(r.mounts, auth);
        expect(loadedRemoteMountFiles(out).map(f => f.id)).toEqual(['A', 'C']);
        expect(out[0].entries[1].file).toBeUndefined();
    });
    test('remoteMountsRequiredField passes through only when requested and non-empty', () => {
        const req = { read: ['/mnt/x/a'] };
        expect(remoteMountsRequiredField(true, req)).toEqual({
            remote_mounts_required: req,
        });
        expect(remoteMountsRequiredField(false, req)).toEqual({});
        expect(remoteMountsRequiredField(true, { read: [] })).toEqual({});
        expect(remoteMountsRequiredField(true, undefined)).toEqual({});
        expect(remoteMountsRequiredField(true, { read: 'x' })).toEqual({});
    });
    test('gateRemoteMountFiles keeps a well-formed remote_mount only when requested', () => {
        const rm = { path: '/mnt/g/a.txt', change: 'created' };
        const files = [
            { id: '1', name: 'a.txt', remote_mount: rm },
            { id: '2', name: 'b.txt', remote_mount: { path: 5, change: 'created' } },
            { id: '3', name: 'c.txt', remote_mount: { path: '/mnt/g/c', change: 'deleted' } },
            { id: '4', name: 'd.txt' },
        ] as never;
        const on = gateRemoteMountFiles(true, files) as Array<Record<string, unknown>>;
        expect(on.map(f => f.remote_mount)).toEqual([rm, undefined, undefined, undefined]);
        expect(on.every((f, i) => i === 0 || !('remote_mount' in f))).toBe(true);
        const off = gateRemoteMountFiles(false, files) as Array<Record<string, unknown>>;
        expect(off.some(f => 'remote_mount' in f)).toBe(false);
        expect(off.map(f => f.id)).toEqual(['1', '2', '3', '4']);
    });
});

describe('gateRemoteMounts', () => {
    const value = [mount([{ path: 'a', type: 'file', file }])];
    const base = { value, backend: 'http', topLevelFiles: 0, maxInputFiles: 512 };

    test('accepts on http and lambda-microvm', () => {
        expect(gateRemoteMounts(base).ok).toBe(true);
        expect(gateRemoteMounts({ ...base, backend: 'lambda-microvm' }).ok).toBe(true);
    });
    test('remote-bridge fails closed, before validating', () => {
        expect(gateRemoteMounts({ ...base, backend: 'remote-bridge', value: 'junk' })).toEqual({
            ok: false,
            body: { error: 'remote_mounts_unsupported' },
        });
    });
    test('a validation failure is invalid_remote_mounts with the reason', () => {
        const r = gateRemoteMounts({ ...base, value: [] });
        expect(r).toMatchObject({ ok: false, body: { error: 'invalid_remote_mounts' } });
        if (!r.ok) expect(r.body.message).toMatch(/1\.\.4/);
    });
    test('loaded + top-level files share the input-file limit', () => {
        expect(gateRemoteMounts({ ...base, maxInputFiles: 100, topLevelFiles: 99 }).ok).toBe(true);
        const r = gateRemoteMounts({ ...base, maxInputFiles: 100, topLevelFiles: 100 });
        expect(r).toMatchObject({ ok: false, body: { error: 'invalid_remote_mounts' } });
    });
    test("never exceeds the runner's default max_input_files, even when the service limit is higher", () => {
        expect(RUNNER_MAX_INPUT_FILES).toBe(256);
        // base has 1 loaded file: 255 + 1 = 256 accepted, 256 + 1 = 257 rejected.
        expect(gateRemoteMounts({ ...base, topLevelFiles: 255 }).ok).toBe(true);
        const r = gateRemoteMounts({ ...base, topLevelFiles: 256 });
        expect(r).toMatchObject({ ok: false, body: { error: 'invalid_remote_mounts' } });
    });
    test('null is treated exactly like absent, [] stays a 400', () => {
        expect(remoteMountsPresent(null)).toBe(false);
        expect(remoteMountsPresent(undefined)).toBe(false);
        expect(remoteMountsPresent([])).toBe(true);
        expect(gateRemoteMounts({ ...base, value: null })).toEqual({ ok: true, mounts: undefined });
        expect(gateRemoteMounts({ ...base, value: null, backend: 'remote-bridge' })).toEqual({ ok: true, mounts: undefined });
        expect(gateRemoteMounts({ ...base, value: [] }).ok).toBe(false);
    });
});

describe('relabelMountFileError', () => {
    const mounts = [
        mount([{ path: 'x', type: 'file' }, { path: 'a', type: 'file', file }]),
        mount([{ path: 'b', type: 'file', file }], '/mnt/other'),
    ] as never;
    const err = (index: number) => new FileRefAuthorizationError(400, `files[${index}].id is invalid`, 'invalid_input', { index });

    test('names the mount entry for indexes past the top-level files', () => {
        expect((relabelMountFileError(err(2), mounts, 2) as Error).message).toBe('remote_mounts[0].entries[1].file.id is invalid');
        expect((relabelMountFileError(err(3), mounts, 2) as Error).message).toBe('remote_mounts[1].entries[0].file.id is invalid');
    });
    test('leaves top-level indexes and other errors alone', () => {
        const top = err(1);
        expect(relabelMountFileError(top, mounts, 2)).toBe(top);
        const other = new Error('boom');
        expect(relabelMountFileError(other, mounts, 2)).toBe(other);
    });
});
