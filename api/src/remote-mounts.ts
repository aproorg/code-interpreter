/* Remote mounts: read-only trees a caller describes in `remote_mounts`
 * (docs/remote-mounts/README.md). This module is pure policy plus the on-disk
 * tree builder; job.ts supplies the byte fetch and nsjail.ts binds the result. */
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

export const REMOTE_MOUNTS_INVALID_CODE = 'invalid_remote_mounts';
export const REMOTE_MOUNTS_ENV = 'CODEAPI_REMOTE_MOUNTS';
export const REMOTE_MOUNTS_NONCE_ENV = 'CODEAPI_REMOTE_MOUNTS_NONCE';
/* Where the hook directory appears inside the jail. Outside /mnt/data, so it is
 * never collected as output. */
export const REMOTE_MOUNTS_HOOK_DST = '/mnt/.codeapi-hook';
export const MAX_REMOTE_MOUNTS = 4;
export const MAX_REMOTE_MOUNT_ENTRIES = 5000;
export const MAX_REMOTE_MOUNT_LOADED_FILES = 64;
export const MAX_REMOTE_MOUNTS_REPORTED = 64;

const MOUNT_PATH_RE = /^\/mnt\/[a-z0-9][a-z0-9-]{0,30}$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const CACHE_KEY_RE = /^[0-9a-f]{64}$/;

export interface RemoteMountFile {
    id: string;
    storage_session_id: string;
    input_cache_key?: string;
    name?: string;
}
export interface RemoteMountEntry {
    path: string;
    type: 'file' | 'dir';
    size?: number;
    file?: RemoteMountFile;
}
export interface RemoteMount {
    path: string;
    entries: RemoteMountEntry[];
}

export class RemoteMountsError extends Error {
    readonly code = REMOTE_MOUNTS_INVALID_CODE;
}

function fail(message: string): never {
    throw new RemoteMountsError(message);
}

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateEntryPath(p: unknown, where: string): string {
    if (typeof p !== 'string' || p === '')
        fail(`${where}.path must be a non-empty string`);
    if (Buffer.byteLength(p) > 1024)
        fail(`${where}.path is longer than 1024 bytes`);
    if (p.includes('\\') || CONTROL_RE.test(p))
        fail(`${where}.path contains a forbidden character`);
    if (p.startsWith('/') || p.endsWith('/'))
        fail(`${where}.path must not start or end with "/"`);
    const segments = p.split('/');
    if (segments.length > 16) fail(`${where}.path is deeper than 16 levels`);
    for (const segment of segments) {
        if (segment === '' || segment === '.' || segment === '..')
            fail(`${where}.path has an invalid segment`);
        if (Buffer.byteLength(segment) > 255)
            fail(`${where}.path has a segment longer than 255 bytes`);
    }
    return p;
}

/** Validates the raw `remote_mounts` field; returns a normalized copy.
 * `inputFileCount` is the length of the request's `files[]`. */
export function validateRemoteMounts(
    value: unknown,
    opts: { inputFileCount: number; maxInputFiles: number },
): RemoteMount[] {
    if (!Array.isArray(value)) fail('remote_mounts must be an array');
    if (value.length < 1 || value.length > MAX_REMOTE_MOUNTS) {
        fail(`remote_mounts must contain 1 to ${MAX_REMOTE_MOUNTS} mounts`);
    }
    const seenMounts = new Set<string>();
    let totalEntries = 0;
    let loaded = 0;
    const out: RemoteMount[] = [];
    for (const [mi, rawMount] of value.entries()) {
        const where = `remote_mounts[${mi}]`;
        if (!isObject(rawMount)) fail(`${where} must be an object`);
        const mountPath = rawMount.path;
        if (
            typeof mountPath !== 'string' ||
            !MOUNT_PATH_RE.test(mountPath) ||
            mountPath === '/mnt/data'
        ) {
            fail(`${where}.path must match /mnt/<name> and not be /mnt/data`);
        }
        if (seenMounts.has(mountPath)) fail(`${where}.path is duplicated`);
        seenMounts.add(mountPath);
        if (!Array.isArray(rawMount.entries))
            fail(`${where}.entries must be an array`);
        totalEntries += rawMount.entries.length;
        if (totalEntries > MAX_REMOTE_MOUNT_ENTRIES) {
            fail(
                `remote_mounts has more than ${MAX_REMOTE_MOUNT_ENTRIES} entries`,
            );
        }
        const entries: RemoteMountEntry[] = [];
        const seenPaths = new Set<string>();
        const fileEntries = new Set<string>();
        const implied = new Set<string>();
        for (const [ei, raw] of rawMount.entries.entries()) {
            const ew = `${where}.entries[${ei}]`;
            if (!isObject(raw)) fail(`${ew} must be an object`);
            const p = validateEntryPath(raw.path, ew);
            if (seenPaths.has(p)) fail(`${ew}.path is duplicated`);
            seenPaths.add(p);
            if (raw.type !== 'file' && raw.type !== 'dir')
                fail(`${ew}.type must be "file" or "dir"`);
            const entry: RemoteMountEntry = { path: p, type: raw.type };
            if (raw.size !== undefined) {
                if (raw.type !== 'file')
                    fail(`${ew}.size is only allowed on files`);
                if (
                    typeof raw.size !== 'number' ||
                    !Number.isSafeInteger(raw.size) ||
                    raw.size < 0
                ) {
                    fail(`${ew}.size must be a non-negative safe integer`);
                }
                entry.size = raw.size;
            }
            if (raw.file !== undefined) {
                if (raw.type !== 'file')
                    fail(`${ew}.file is only allowed on files`);
                const f = raw.file;
                if (!isObject(f)) fail(`${ew}.file must be an object`);
                if (typeof f.id !== 'string' || f.id === '')
                    fail(`${ew}.file.id must be a non-empty string`);
                if (
                    typeof f.storage_session_id !== 'string' ||
                    f.storage_session_id === ''
                ) {
                    fail(
                        `${ew}.file.storage_session_id must be a non-empty string`,
                    );
                }
                if (
                    f.input_cache_key !== undefined &&
                    (typeof f.input_cache_key !== 'string' ||
                        !CACHE_KEY_RE.test(f.input_cache_key))
                ) {
                    fail(
                        `${ew}.file.input_cache_key must be a 64-character lowercase hex digest`,
                    );
                }
                entry.file = {
                    id: f.id,
                    storage_session_id: f.storage_session_id,
                    ...(typeof f.input_cache_key === 'string'
                        ? { input_cache_key: f.input_cache_key }
                        : {}),
                    ...(typeof f.name === 'string' ? { name: f.name } : {}),
                };
                loaded++;
            }
            if (raw.type === 'file') fileEntries.add(p);
            const segments = p.split('/');
            for (let i = 1; i < segments.length; i++)
                implied.add(segments.slice(0, i).join('/'));
            entries.push(entry);
        }
        for (const dir of implied) {
            if (fileEntries.has(dir))
                fail(
                    `${where} entry "${dir}" is a file and also a parent of another entry`,
                );
        }
        out.push({ path: mountPath, entries });
    }
    if (loaded > MAX_REMOTE_MOUNT_LOADED_FILES) {
        fail(
            `remote_mounts loads more than ${MAX_REMOTE_MOUNT_LOADED_FILES} files`,
        );
    }
    if (loaded + opts.inputFileCount > opts.maxInputFiles) {
        fail(
            `remote_mounts loaded files plus files[] exceed ${opts.maxInputFiles}`,
        );
    }
    return out;
}

/** Absolute in-jail paths of every stub (file entry without bytes) of the request. */
export function stubPaths(mounts: RemoteMount[]): Set<string> {
    const out = new Set<string>();
    for (const mount of mounts) {
        for (const entry of mount.entries) {
            if (entry.type === 'file' && !entry.file)
                out.add(`${mount.path}/${entry.path}`);
        }
    }
    return out;
}

const startMarker = (nonce: string): string =>
    `__CODEAPI_REMOTE_MOUNTS_V1_START__${nonce}`;
const endMarker = (nonce: string): string =>
    `__CODEAPI_REMOTE_MOUNTS_V1_END__${nonce}`;

/** Removes every sentinel block carrying `nonce` from `text` (blocks with any
 * other nonce stay) and returns the cleaned text plus the raw JSON payloads. */
function stripBlocks(
    text: string,
    nonce: string,
): { text: string; payloads: string[] } {
    const payloads: string[] = [];
    const re = new RegExp(
        `\\n?${startMarker(nonce)}\\n([^\\n]*)\\n${endMarker(nonce)}(?:\\n|$)`,
        'g',
    );
    const cleaned = text.replace(re, (_m, payload: string) => {
        payloads.push(payload);
        return '';
    });
    return { text: cleaned, payloads };
}

/** Strips this job's sentinel blocks from each text and returns the stub paths
 * they name: only stubs declared in this request, deduped, capped. */
export function extractRemoteMountsRequired(
    texts: string[],
    nonce: string,
    stubs: Set<string>,
): { texts: string[]; read: string[] } {
    const read = new Set<string>();
    const cleaned = texts.map(original => {
        const { text, payloads } = stripBlocks(original, nonce);
        for (const payload of payloads) {
            try {
                const parsed = JSON.parse(payload) as { read?: unknown };
                if (!Array.isArray(parsed.read)) continue;
                for (const p of parsed.read) {
                    if (typeof p === 'string' && stubs.has(p)) read.add(p);
                }
            } catch {
                /* malformed block: ignore */
            }
        }
        return text;
    });
    return {
        texts: cleaned,
        read: [...read].slice(0, MAX_REMOTE_MOUNTS_REPORTED),
    };
}

/* Audit hook injected as sitecustomize. Never raises except the EACCES for a
 * stub, and swallows its own errors. */
export const PYTHON_HOOK_SOURCE = `import atexit, errno, json, os, stat, sys

_hits = []
try:
    _mounts = [m.rstrip("/") for m in json.loads(os.environ.get("${REMOTE_MOUNTS_ENV}", "[]")) if isinstance(m, str)]
    _nonce = os.environ.get("${REMOTE_MOUNTS_NONCE_ENV}", "")
except Exception:
    _mounts, _nonce = [], ""


# Read-only system trees (imports, libraries): the sandbox user cannot plant a
# symlink there, so a path under one cannot reach a mount and skips realpath.
# Everything else (/mnt/data, /tmp, relative paths, ...) is resolved, so a
# symlink into a mount is still caught.
_SYSTEM_PREFIXES = ("/usr/", "/lib/", "/lib64/", "/opt/", "/etc/")


def _stub_path(path):
    try:
        if isinstance(path, int) or not isinstance(path, (str, bytes, os.PathLike)):
            return None
        p = os.path.normpath(os.path.join(os.getcwd(), os.fsdecode(os.fspath(path))))
        if not p.startswith(_SYSTEM_PREFIXES):
            p = os.path.realpath(p)
        if not any(p == m or p.startswith(m + "/") for m in _mounts):
            return None
        st = os.stat(p)
        if stat.S_ISREG(st.st_mode) and (st.st_mode & 0o777) == 0 and st.st_size == 0:
            return p
    except Exception:
        pass
    return None


def _audit(event, args):
    if event != "open" or not args:
        return
    p = _stub_path(args[0])
    if p is None:
        return
    if p not in _hits:
        _hits.append(p)
    raise PermissionError(errno.EACCES, p + " is not loaded yet; it is fetched for you and the code is run again")


def _report():
    try:
        if _hits and _nonce:
            err = sys.__stderr__
            err.write("\\n__CODEAPI_REMOTE_MOUNTS_V1_START__" + _nonce + "\\n" + json.dumps({"read": _hits}) + "\\n__CODEAPI_REMOTE_MOUNTS_V1_END__" + _nonce + "\\n")
            err.flush()
    except Exception:
        pass


if _mounts and _nonce:
    sys.addaudithook(_audit)
    atexit.register(_report)
`;

export interface MaterializedRemoteMounts {
    root: string;
    /** Read-only binds for the jail: host source -> in-jail destination. */
    binds: Array<{ src: string; dst: string }>;
    mountPaths: string[];
}

export type FetchMountObject = (
    file: RemoteMountFile,
    signal?: AbortSignal,
) => Promise<Response>;

async function writeExclusive(
    file: string,
    mode: number,
    fill?: (handle: fsp.FileHandle) => Promise<void>,
): Promise<void> {
    /* O_EXCL|O_NOFOLLOW: never reuse or follow anything already on disk. */
    const handle = await fsp.open(
        file,
        fs.constants.O_WRONLY |
            fs.constants.O_CREAT |
            fs.constants.O_EXCL |
            fs.constants.O_NOFOLLOW,
        0o600,
    );
    try {
        if (fill) await fill(handle);
        await handle.chmod(mode);
    } finally {
        await handle.close();
    }
}

const ROOT_PREFIX = 'codeapi-remote-mounts-';

/** Builds each mount tree under a fresh runner-owned dir outside any workspace.
 * Dirs and stubs are made first; loaded files are then fetched with at most
 * `concurrency` in flight. `signal` (and the first failure) abort every fetch. */
export async function materializeRemoteMounts(
    mounts: RemoteMount[],
    fetchObject: FetchMountObject,
    maxFileBytes: number,
    signal?: AbortSignal,
    concurrency = 1,
): Promise<MaterializedRemoteMounts> {
    const abortReason = (s: AbortSignal): Error =>
        s.reason instanceof Error ? s.reason : new Error('aborted');
    if (signal?.aborted) throw abortReason(signal);
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), ROOT_PREFIX));
    try {
        await fsp.chmod(root, 0o755);
        const hookDir = path.join(root, 'hook');
        await fsp.mkdir(hookDir, { mode: 0o700 });
        await writeExclusive(path.join(hookDir, 'sitecustomize.py'), 0o444, h => h.writeFile(PYTHON_HOOK_SOURCE));
        const dirs: string[] = [hookDir];
        const binds: MaterializedRemoteMounts['binds'] = [
            { src: hookDir, dst: REMOTE_MOUNTS_HOOK_DST },
        ];
        const downloads: Array<{ file: RemoteMountFile; dest: string }> = [];

        for (const [i, mount] of mounts.entries()) {
            const tree = path.join(root, `m${i}`);
            await fsp.mkdir(tree, { mode: 0o700 });
            dirs.push(tree);
            binds.push({ src: tree, dst: mount.path });
            const made = new Set<string>();
            const ensureDir = async (rel: string): Promise<void> => {
                if (made.has(rel)) return;
                const parent = path.posix.dirname(rel);
                if (parent !== '.') await ensureDir(parent);
                await fsp.mkdir(inside(tree, rel), { mode: 0o700 });
                made.add(rel);
                dirs.push(inside(tree, rel));
            };
            for (const entry of mount.entries) {
                const parent = path.posix.dirname(entry.path);
                if (parent !== '.') await ensureDir(parent);
                if (entry.type === 'dir') {
                    await ensureDir(entry.path);
                } else if (entry.file) {
                    downloads.push({ file: entry.file, dest: inside(tree, entry.path) });
                } else {
                    await writeExclusive(inside(tree, entry.path), 0o000);
                }
            }
        }

        const controller = new AbortController();
        const onAbort = (): void => controller.abort(signal!.reason);
        signal?.addEventListener('abort', onAbort, { once: true });
        if (signal?.aborted) onAbort(); // aborted during setup, before the listener existed
        let failure: { error: unknown } | undefined;
        let next = 0;
        const worker = async (): Promise<void> => {
            while (!controller.signal.aborted) {
                const job = downloads[next++];
                if (!job) return;
                try {
                    await download(job.file, job.dest, controller.signal);
                } catch (error) {
                    failure ??= { error };
                    controller.abort(error);
                }
            }
        };
        const download = async (file: RemoteMountFile, dest: string, s: AbortSignal): Promise<void> => {
            const response = await fetchObject(file, s);
            try {
                await writeExclusive(dest, 0o444, async h => {
                    let total = 0;
                    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
                        total += chunk.byteLength;
                        if (total > maxFileBytes)
                            throw new Error(`Remote mount file exceeds ${maxFileBytes} bytes`);
                        await h.write(chunk);
                    }
                });
            } catch (error) {
                await response.body?.cancel().catch(() => {});
                throw error;
            }
        };
        try {
            await Promise.all(
                Array.from({ length: Math.max(1, Math.min(concurrency, downloads.length)) }, worker),
            );
        } finally {
            signal?.removeEventListener('abort', onAbort);
        }
        if (failure) throw failure.error;
        if (signal?.aborted) throw abortReason(signal);

        /* Deepest first so a parent is sealed only after its children. */
        for (const dir of dirs.sort((a, b) => b.length - a.length))
            await fsp.chmod(dir, 0o555);
        return { root, binds, mountPaths: mounts.map(m => m.path) };
    } catch (error) {
        await removeRemoteMounts(root);
        throw error;
    }
}

/** Resolves `rel` under `tree` and refuses anything that leaves it. */
function inside(tree: string, rel: string): string {
    const resolved = path.resolve(tree, rel);
    if (!resolved.startsWith(tree + path.sep))
        throw new Error('Remote mount path escapes its tree');
    return resolved;
}

async function unseal(dir: string): Promise<void> {
    await fsp.chmod(dir, 0o700).catch(() => {});
    for (const dirent of await fsp
        .readdir(dir, { withFileTypes: true })
        .catch(() => [])) {
        if (dirent.isDirectory()) await unseal(path.join(dir, dirent.name));
    }
}

/** Removes a tree built by materializeRemoteMounts (sealed 0555 dirs included). */
export async function removeRemoteMounts(root: string): Promise<void> {
    await unseal(root);
    await fsp.rm(root, { recursive: true, force: true });
}

/** Startup sweep: removes `codeapi-remote-mounts-*` trees a crashed runner left in `dir`. */
export async function sweepRemoteMountTrees(dir: string = os.tmpdir()): Promise<number> {
    const names = await fsp.readdir(dir).catch(() => [] as string[]);
    let removed = 0;
    for (const name of names) {
        if (!name.startsWith(ROOT_PREFIX)) continue;
        await removeRemoteMounts(path.join(dir, name));
        removed++;
    }
    return removed;
}
