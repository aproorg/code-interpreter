import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import express from 'express';
import * as fsp from 'fs/promises';
import type { Server } from 'http';
import * as os from 'os';
import * as path from 'path';
import { loadPackage } from '../runtime';
import v2Router from './v2';

let server: Server;
let baseUrl: string;
let packageDir: string;
const language = 'remote-mounts-route';

beforeAll(async () => {
    packageDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rm-route-runtime-'));
    await fsp.writeFile(
        path.join(packageDir, 'pkg-info.json'),
        JSON.stringify({ language, version: '1.0.0', aliases: [] }),
    );
    loadPackage(packageDir);
    const app = express();
    app.use('/api/v2', v2Router);
    await new Promise<void>(resolve => {
        server = app.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address();
    baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
});

afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await fsp.rm(packageDir, { recursive: true, force: true });
});

const post = (remote_mounts: unknown) =>
    fetch(`${baseUrl}/api/v2/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            language,
            version: '1.0.0',
            files: [{ name: 'main.txt', content: 'x' }],
            remote_mounts,
        }),
    });

describe('POST /execute remote_mounts validation', () => {
    test('rejects /mnt/data with 400 invalid_remote_mounts before enqueue', async () => {
        const response = await post([{ path: '/mnt/data', entries: [] }]);
        expect(response.status).toBe(400);
        const body = (await response.json()) as {
            error: string;
            message: string;
        };
        expect(body.error).toBe('invalid_remote_mounts');
        expect(body.message).toContain('/mnt/data');
    });

    test('rejects a traversal entry path with 400', async () => {
        const response = await post([
            { path: '/mnt/drive', entries: [{ path: '../x', type: 'file' }] },
        ]);
        expect(response.status).toBe(400);
        expect(((await response.json()) as { error: string }).error).toBe(
            'invalid_remote_mounts',
        );
    });
});

describe('POST /execute remote_mounts limits and null', () => {
    const loaded = (n: number) => [{
        path: '/mnt/drive',
        entries: Array.from({ length: n }, (_, i) => ({
            path: `f${i}.txt`, type: 'file',
            file: { id: `m${i}`, storage_session_id: 's' },
        })),
    }];
    const postFiles = (refs: number, remote_mounts: unknown) =>
        fetch(`${baseUrl}/api/v2/execute`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                language, version: '1.0.0', remote_mounts,
                files: [
                    { name: 'main.txt', content: 'x' },
                    ...Array.from({ length: refs }, (_, i) => ({ id: `r${i}`, storage_session_id: 's', name: `r${i}.txt` })),
                ],
            }),
        });

    test('the injected source file does not count: 192 refs + 64 loaded = 256 is not rejected for remote_mounts', async () => {
        const response = await postFiles(192, loaded(64));
        const body = (await response.json().catch(() => ({}))) as { error?: string };
        expect(body.error).not.toBe('invalid_remote_mounts');
    }, 20_000);

    test('193 refs + 64 loaded = 257 is rejected with invalid_remote_mounts', async () => {
        const response = await postFiles(193, loaded(64));
        expect(response.status).toBe(400);
        expect(((await response.json()) as { error: string }).error).toBe('invalid_remote_mounts');
    });

    test('remote_mounts: null is treated as absent, [] stays a 400', async () => {
        const nullResponse = await post(null);
        const nullBody = (await nullResponse.json().catch(() => ({}))) as { error?: string };
        expect(nullBody.error).not.toBe('invalid_remote_mounts');
        const empty = await post([]);
        expect(empty.status).toBe(400);
        expect(((await empty.json()) as { error: string }).error).toBe('invalid_remote_mounts');
    }, 20_000);
});
