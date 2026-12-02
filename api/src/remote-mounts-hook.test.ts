import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    PYTHON_HOOK_SOURCE,
    REMOTE_MOUNTS_ENV,
    REMOTE_MOUNTS_NONCE_ENV,
    extractRemoteMountsRequired,
} from './remote-mounts';

const hasPython = spawnSync('python3', ['--version']).status === 0;
const NONCE = 'feedface';

let base: string;
let mount: string;
let hookDir: string;

beforeAll(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rm-hook-')));
    mount = path.join(base, 'mnt-drive');
    hookDir = path.join(base, 'hook');
    fs.mkdirSync(path.join(mount, 'sub'), { recursive: true });
    fs.mkdirSync(hookDir);
    fs.writeFileSync(
        path.join(hookDir, 'sitecustomize.py'),
        PYTHON_HOOK_SOURCE,
    );
    fs.writeFileSync(path.join(mount, 'sub', 'loaded.csv'), 'a,b\n1,2\n', {
        mode: 0o444,
    });
    fs.writeFileSync(path.join(mount, 'sub', 'loaded.json'), '{"k": 3}', {
        mode: 0o444,
    });
    fs.writeFileSync(path.join(mount, 'sub', 'stub.docx'), '', { mode: 0o600 });
    fs.truncateSync(path.join(mount, 'sub', 'stub.docx'), 4096);
    fs.chmodSync(path.join(mount, 'sub', 'stub.docx'), 0o000);
});

afterAll(() => {
    fs.chmodSync(path.join(mount, 'sub', 'stub.docx'), 0o600);
    fs.rmSync(base, { recursive: true, force: true });
});

function run(
    code: string,
    cwd = base,
): { stdout: string; stderr: string; status: number | null } {
    const result = spawnSync('python3', ['-c', code], {
        cwd,
        encoding: 'utf8',
        env: {
            PATH: process.env.PATH ?? '',
            PYTHONPATH: hookDir,
            [REMOTE_MOUNTS_ENV]: JSON.stringify([mount]),
            [REMOTE_MOUNTS_NONCE_ENV]: NONCE,
        },
    });
    return {
        stdout: result.stdout,
        stderr: result.stderr,
        status: result.status,
    };
}

const STUB = () => path.join(mount, 'sub', 'stub.docx');

describe.skipIf(!hasPython)('python sitecustomize hook', () => {
    test('loaded files read, listdir shows both, stub open raises the EACCES message', () => {
        const r = run(`
import os
print(open(${JSON.stringify(path.join(mount, 'sub', 'loaded.csv'))}).read().strip().replace("\\n", "|"))
print(sorted(os.listdir(${JSON.stringify(path.join(mount, 'sub'))})))
try:
    open(${JSON.stringify(STUB())})
except PermissionError as e:
    print("ERR", e.errno, e)
`);
        expect(r.status).toBe(0);
        const lines = r.stdout.trim().split('\n');
        expect(lines[0]).toBe('a,b|1,2');
        expect(lines[1]).toBe("['loaded.csv', 'loaded.json', 'stub.docx']");
        expect(lines[2]).toBe(
            `ERR 13 [Errno 13] ${STUB()} is not loaded yet; it is fetched for you and the code is run again`,
        );
    });

    test('opening a stub for write raises EACCES and is reported', () => {
        const r = run(`
try:
    open(${JSON.stringify(STUB())}, "w")
except PermissionError as e:
    print("ERR", e.errno)
`);
        expect(r.stdout.trim()).toBe('ERR 13');
        expect(
            extractRemoteMountsRequired([r.stderr], NONCE, new Set([STUB()]))
                .read,
        ).toEqual([STUB()]);
    });

    test('the stderr sentinel block lists exactly the stub and round-trips through the parser', () => {
        const r = run(`
try:
    open(${JSON.stringify(STUB())})
except PermissionError:
    pass
`);
        expect(r.stderr).toContain(
            `__CODEAPI_REMOTE_MOUNTS_V1_START__${NONCE}\n{"read": ["${STUB()}"]}\n__CODEAPI_REMOTE_MOUNTS_V1_END__${NONCE}\n`,
        );
        const parsed = extractRemoteMountsRequired(
            [r.stderr],
            NONCE,
            new Set([STUB()]),
        );
        expect(parsed.read).toEqual([STUB()]);
        expect(parsed.texts[0]).toBe('');
    });

    test('json, csv and pathlib reads of loaded files go through open and work; relative stub path is caught', () => {
        const r = run(
            `
import csv, json, pathlib
print(list(csv.reader(open("sub/loaded.csv"))))
print(json.load(open("sub/loaded.json")))
print(pathlib.Path("sub/loaded.csv").read_text().count("\\n"))
try:
    pathlib.Path("sub/stub.docx").read_bytes()
except PermissionError as e:
    print("ERR", e.filename if e.filename else "")
try:
    json.load(open("sub/stub.docx"))
except PermissionError:
    print("ERR2")
`,
            mount,
        );
        expect(r.status).toBe(0);
        expect(r.stdout).toContain("[['a', 'b'], ['1', '2']]");
        expect(r.stdout).toContain("{'k': 3}");
        expect(r.stdout).toContain('ERR2');
        expect(
            extractRemoteMountsRequired([r.stderr], NONCE, new Set([STUB()]))
                .read,
        ).toEqual([STUB()]);
    });

    test('no stub touched: no sentinel, and opens outside the mount and by fd are untouched', () => {
        const r = run(`
import os
fd = os.open(${JSON.stringify(path.join(mount, 'sub', 'loaded.json'))}, os.O_RDONLY)
os.close(fd)
open("/dev/null").close()
print(open(${JSON.stringify(path.join(mount, 'sub', 'loaded.json'))}).read())
`);
        expect(r.status).toBe(0);
        expect(r.stderr).toBe('');
    });

    test('opens under read-only system prefixes skip realpath; other paths, incl. symlinks into the mount, still resolve', () => {
        const link = path.join(base, 'link-to-mount');
        fs.symlinkSync(mount, link);
        try {
            const r = run(`
import os
calls = []
real = os.path.realpath
def counting(*a, **k):
    calls.append(a[0])
    return real(*a, **k)
os.path.realpath = counting
open("/etc/passwd").close()
print("system", len(calls))
try:
    open(${JSON.stringify(path.join(link, 'sub', 'stub.docx'))})
except PermissionError:
    print("symlink caught", len(calls))
`);
            expect(r.status).toBe(0);
            expect(r.stdout).toContain('system 0');
            expect(r.stdout).toContain('symlink caught 1');
        } finally {
            fs.unlinkSync(link);
        }
    });

    test('without the env vars the hook is inert', () => {
        const result = spawnSync(
            'python3',
            ['-c', `print(open(${JSON.stringify(STUB())}).read() == "")`],
            {
                cwd: base,
                encoding: 'utf8',
                env: { PATH: process.env.PATH ?? '', PYTHONPATH: hookDir },
            },
        );
        // Mode 0000 still denies a non-root caller, but with the kernel message and no sentinel.
        expect(result.stderr).not.toContain('__CODEAPI_REMOTE_MOUNTS');
        expect(result.stderr).not.toContain('is not loaded yet');
    });
});
