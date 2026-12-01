import { describe, expect, test } from 'bun:test';
import type * as t from './types';
import { createPayload } from './payload';

function build(body: Partial<t.RequestBody>): t.PayloadBody {
    const req = {
        body: { lang: 'py', code: 'print(1)', ...body },
    } as unknown as t.AuthenticatedRequest;
    return createPayload({ req, isPyPlot: false, session_id: 'sess_1' });
}

const file = (id: string, name: string): t.RequestFile => ({
    id,
    resource_id: 'res',
    storage_session_id: `s_${id}`,
    name,
    kind: 'user',
});

describe('createPayload remote_mounts', () => {
    test("a request without remote_mounts yields exactly today's payload keys", () => {
        const payload = build({ files: [file('f1', 'a.csv')] });
        expect(Object.keys(payload).sort()).toEqual(
            [
                'files',
                'language',
                'run_memory_limit',
                'session_id',
                'version',
            ].sort(),
        );
        expect('remote_mounts' in payload).toBe(false);
    });

    test('remote_mounts: null yields no remote_mounts key', () => {
        const payload = build({ remote_mounts: null as unknown as undefined });
        expect('remote_mounts' in payload).toBe(false);
    });

    test('maps loaded refs to runner refs and keeps stubs and dirs', () => {
        const payload = build({
            remote_mounts: [
                {
                    path: '/mnt/google-drive',
                    entries: [
                        { path: 'T', type: 'dir' },
                        {
                            path: 'T/a.csv',
                            type: 'file',
                            size: 9,
                            file: file('f2', 'a.csv'),
                        },
                        { path: 'T/b.docx', type: 'file', size: 4 },
                    ],
                },
            ],
        });
        expect(payload.remote_mounts).toEqual([
            {
                path: '/mnt/google-drive',
                entries: [
                    { path: 'T', type: 'dir' },
                    {
                        path: 'T/a.csv',
                        type: 'file',
                        size: 9,
                        file: {
                            id: 'f2',
                            storage_session_id: 's_f2',
                            name: 'a.csv',
                        },
                    },
                    { path: 'T/b.docx', type: 'file', size: 4 },
                ],
            },
        ]);
        expect(JSON.stringify(payload.remote_mounts)).not.toContain(
            'resource_id',
        );
    });
});
