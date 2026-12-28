/* Remote mounts: copy-on-write trees a caller describes in `remote_mounts`
 * (docs/remote-mounts/README.md). This module is pure policy plus the on-disk
 * tree builder; job.ts supplies the byte fetch and nsjail.ts binds the result. */
import * as crypto from 'crypto';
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
        if stat.S_ISREG(st.st_mode) and (st.st_mode & 0o777) == 0:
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
    /** Copy-on-write binds for the jail: host source -> in-jail destination. */
    binds: Array<{ src: string; dst: string; rw?: boolean }>;
    mountPaths: string[];
    /** Per tree: declared entry paths and the sha256 of each loaded file at materialize time. */
    trees: Array<{
        src: string;
        /** `src` after realpath, taken once at materialize time (what /proc/self/fd must resolve under). */
        realSrc: string;
        dst: string;
        declared: Set<string>;
        hashes: Map<string, string>;
    }>;
}

/** Hands a mount dir or loaded file to the sandbox user (see Job.ownMountPath). */
export type OwnMountPath = (
    target: string,
    type: 'file' | 'directory',
) => Promise<void>;

export type FetchMountObject = (
    file: RemoteMountFile,
    signal?: AbortSignal,
) => Promise<Response>;

async function writeExclusive(
    file: string,
    mode: number,
    fill?: (handle: fsp.FileHandle) => Promise<void>,
    sparseSize?: number,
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
        if (sparseSize) {
            /* A declared size the filesystem cannot hold leaves an empty stub, not a failed run. */
            await handle.truncate(sparseSize).catch(e => {
                const code = (e as NodeJS.ErrnoException).code;
                if (code !== 'ERR_OUT_OF_RANGE' && code !== 'EFBIG') throw e;
            });
        }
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
    own?: OwnMountPath,
): Promise<MaterializedRemoteMounts> {
    const abortReason = (s: AbortSignal): Error =>
        s.reason instanceof Error ? s.reason : new Error('aborted');
    if (signal?.aborted) throw abortReason(signal);
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), ROOT_PREFIX));
    try {
        await fsp.chmod(root, 0o755);
        const hookDir = path.join(root, 'hook');
        await fsp.mkdir(hookDir, { mode: 0o700 });
        await writeExclusive(path.join(hookDir, 'sitecustomize.py'), 0o444, h =>
            h.writeFile(PYTHON_HOOK_SOURCE),
        );
        const mountDirs: string[] = [];
        const trees: MaterializedRemoteMounts['trees'] = [];
        const binds: MaterializedRemoteMounts['binds'] = [
            { src: hookDir, dst: REMOTE_MOUNTS_HOOK_DST },
        ];
        const downloads: Array<{
            file: RemoteMountFile;
            dest: string;
            rel: string;
            hashes: Map<string, string>;
        }> = [];

        for (const [i, mount] of mounts.entries()) {
            const tree = path.join(root, `m${i}`);
            await fsp.mkdir(tree, { mode: 0o700 });
            mountDirs.push(tree);
            binds.push({ src: tree, dst: mount.path, rw: true });
            const declared = new Set<string>();
            const hashes = new Map<string, string>();
            trees.push({
                src: tree,
                realSrc: await fsp.realpath(tree),
                dst: mount.path,
                declared,
                hashes,
            });
            const made = new Set<string>();
            const ensureDir = async (rel: string): Promise<void> => {
                if (made.has(rel)) return;
                const parent = path.posix.dirname(rel);
                if (parent !== '.') await ensureDir(parent);
                await fsp.mkdir(inside(tree, rel), { mode: 0o700 });
                made.add(rel);
                mountDirs.push(inside(tree, rel));
            };
            for (const entry of mount.entries) {
                if (entry.type === 'file') declared.add(entry.path);
                const parent = path.posix.dirname(entry.path);
                if (parent !== '.') await ensureDir(parent);
                if (entry.type === 'dir') {
                    await ensureDir(entry.path);
                } else if (entry.file) {
                    downloads.push({
                        file: entry.file,
                        dest: inside(tree, entry.path),
                        rel: entry.path,
                        hashes,
                    });
                } else {
                    await writeExclusive(
                        inside(tree, entry.path),
                        0o000,
                        undefined,
                        entry.size,
                    );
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
                    await download(job, controller.signal);
                } catch (error) {
                    failure ??= { error };
                    controller.abort(error);
                }
            }
        };
        const download = async (
            job: (typeof downloads)[number],
            s: AbortSignal,
        ): Promise<void> => {
            const response = await fetchObject(job.file, s);
            try {
                const digest = crypto.createHash('sha256');
                await writeExclusive(job.dest, 0o600, async h => {
                    let total = 0;
                    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
                        total += chunk.byteLength;
                        if (total > maxFileBytes)
                            throw new Error(
                                `Remote mount file exceeds ${maxFileBytes} bytes`,
                            );
                        digest.update(chunk);
                        await h.write(chunk);
                    }
                });
                job.hashes.set(job.rel, digest.digest('hex'));
            } catch (error) {
                await response.body?.cancel().catch(() => {});
                throw error;
            }
        };
        try {
            await Promise.all(
                Array.from(
                    {
                        length: Math.max(
                            1,
                            Math.min(concurrency, downloads.length),
                        ),
                    },
                    worker,
                ),
            );
        } finally {
            signal?.removeEventListener('abort', onAbort);
        }
        if (failure) throw failure.error;
        if (signal?.aborted) throw abortReason(signal);

        /* Mount trees are copy-on-write scratch: dirs and loaded files go to the
         * sandbox user (stubs stay 0000 and runner-owned). Only the hook dir is sealed. */
        if (own) {
            for (const dir of mountDirs) await own(dir, 'directory');
            for (const d of downloads) await own(d.dest, 'file');
        }
        await fsp.chmod(hookDir, 0o555);
        return { root, binds, mountPaths: mounts.map(m => m.path), trees };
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
export async function sweepRemoteMountTrees(
    dir: string = os.tmpdir(),
): Promise<number> {
    const names = await fsp.readdir(dir).catch(() => [] as string[]);
    let removed = 0;
    for (const name of names) {
        if (!name.startsWith(ROOT_PREFIX)) continue;
        await removeRemoteMounts(path.join(dir, name));
        removed++;
    }
    return removed;
}

export interface RemoteMountChange {
    hostPath: string;
    /** Absolute in-jail path, e.g. /mnt/google-drive/Testing/x.xlsx. */
    mountPath: string;
    name: string;
    change: 'modified' | 'created';
    size: number;
    /** Verified fd (see openMountFile) the upload must read from; the caller closes it.
     * Absent when the file was readable by no one (modified, unhashable) or past the handle budget. */
    handle?: fsp.FileHandle;
}

/* Bounds the post-run walk across ALL trees of a job: 5000 declared entries plus room for new ones. */
const MAX_CHANGE_WALK_ENTRIES = 20000;

/** Resolves an open fd to the real path it points at, or undefined when unknown. */
export type FdPathResolver = (fd: number) => string | undefined;

const procFdPath: FdPathResolver = fd => {
    try {
        return fs.readlinkSync(`/proc/self/fd/${fd}`);
    } catch {
        return undefined; // no /proc/self/fd (non-Linux dev machines)
    }
};

/** True/false when the fd resolves inside/outside `root`; undefined when it cannot be resolved. */
export function fdInsideRoot(
    fd: number,
    root: string,
    resolve: FdPathResolver = procFdPath,
): boolean | undefined {
    const real = resolve(fd);
    return real === undefined ? undefined : real.startsWith(`${root}/`);
}

/** The ONE way a mount file's content is read. Opens without following a final symlink
 * and without blocking on a FIFO, requires a regular file, and ties the fd to the tree
 * (/proc/self/fd must resolve under `realSrc`; without /proc, the parents-are-real-dirs
 * check). The caller hashes and uploads from the returned handle and closes it; the name
 * is never trusted again. */
export async function openMountFile(
    tree: { src: string; realSrc: string },
    rel: string,
    resolve: FdPathResolver = procFdPath,
): Promise<fsp.FileHandle> {
    const handle = await fsp.open(
        path.join(tree.src, rel),
        fs.constants.O_RDONLY |
            fs.constants.O_NOFOLLOW |
            fs.constants.O_NONBLOCK,
    );
    try {
        if (!(await handle.stat()).isFile())
            throw Object.assign(new Error('not a regular file'), {
                code: 'ENOTREG',
            });
        const inside = fdInsideRoot(handle.fd, tree.realSrc, resolve);
        if (
            inside === false ||
            (inside === undefined && !(await parentsAreRealDirs(tree.src, rel)))
        )
            throw Object.assign(new Error('file is outside the mount tree'), {
                code: 'EOUTSIDE',
            });
        return handle;
    } catch (error) {
        await handle.close().catch(() => {});
        throw error;
    }
}

async function sha256Handle(handle: fsp.FileHandle): Promise<string> {
    const digest = crypto.createHash('sha256');
    for await (const chunk of handle.createReadStream({
        start: 0,
        autoClose: false,
    }))
        digest.update(chunk as Buffer);
    return digest.digest('hex');
}

/** True when every directory between `src` and `rel`'s last component is a real
 * directory: lstat/O_NOFOLLOW only guard the last component, and the sandbox user
 * can swap a parent for a symlink to a host path. */
async function parentsAreRealDirs(src: string, rel: string): Promise<boolean> {
    const parts = rel.split('/').slice(0, -1);
    let dir = src;
    for (const part of parts) {
        dir = path.join(dir, part);
        const st = await fsp.lstat(dir).catch(() => undefined);
        if (!st?.isDirectory()) return false;
    }
    return true;
}

/** Loaded files are checked first by their known path (so a modification is
 * found whatever the walk does), then each tree is walked with lstat only
 * (symlinks, special files and dirs are never followed or reported) for new
 * regular files. Stubs, deleted files and names failing the entry-path rules
 * are ignored. A loaded file whose path (or a parent) became a symlink or
 * special file is skipped and `onTruncated(mountPath, 'unreadable')` is called.
 * Content is only ever read through openMountFile's verified fd (never from a
 * walked name); the walk yields names and lstat types only. A file that cannot
 * be opened for permissions counts as modified without a handle (the caller
 * cannot upload it); one whose hash read fails is unreadable. Up to
 * `maxHandles` (default 0) changes carry their open handle (the caller closes them).
 * Hashing is streamed and not size-capped; the caller rejects an oversized
 * modified file. The walk cap is one budget across all trees; a walk cut
 * short by it calls `onTruncated` with the mount path and 'max_files'. */
export async function findRemoteMountChanges(
    state: MaterializedRemoteMounts,
    onTruncated?: (
        mountPath: string,
        reason: 'max_files' | 'unreadable',
    ) => void,
    resolve?: FdPathResolver,
    maxHandles = 0,
): Promise<RemoteMountChange[]> {
    const out: RemoteMountChange[] = [];
    let visited = 0;
    let kept = 0;
    try {
        for (const tree of state.trees) {
            const reported = new Set<string>();
            const report = (
                rel: string,
                size: number,
                change: 'modified' | 'created',
                handle?: fsp.FileHandle,
            ): boolean => {
                if (reported.has(rel)) return false;
                reported.add(rel);
                out.push({
                    hostPath: path.join(tree.src, rel),
                    mountPath: `${tree.dst}/${rel}`,
                    name: path.basename(rel),
                    change,
                    size,
                    handle,
                });
                return true;
            };
            /* Opens through the verified fd, hashes from it when `original` is
             * given, and keeps the handle on the change while budget remains. */
            const readOne = async (
                rel: string,
                original?: string,
            ): Promise<void> => {
                const mountPath = `${tree.dst}/${rel}`;
                let handle: fsp.FileHandle;
                try {
                    handle = await openMountFile(tree, rel, resolve);
                } catch (error) {
                    const code = (error as NodeJS.ErrnoException).code;
                    if (code === 'ENOENT') return;
                    if (
                        original !== undefined &&
                        (code === 'EACCES' || code === 'EPERM')
                    ) {
                        const st = await fsp
                            .lstat(path.join(tree.src, rel))
                            .catch(() => undefined);
                        if (st?.isFile()) report(rel, st.size, 'modified');
                        return;
                    }
                    onTruncated?.(mountPath, 'unreadable');
                    return;
                }
                let keep = false;
                try {
                    if (
                        original !== undefined &&
                        (await sha256Handle(handle)) === original
                    )
                        return;
                    const size = (await handle.stat()).size;
                    keep =
                        report(
                            rel,
                            size,
                            original === undefined ? 'created' : 'modified',
                            kept < maxHandles ? handle : undefined,
                        ) && kept < maxHandles;
                    if (keep) kept++;
                } catch {
                    onTruncated?.(mountPath, 'unreadable');
                } finally {
                    if (!keep) await handle.close().catch(() => {});
                }
            };
            for (const [rel, original] of tree.hashes)
                await readOne(rel, original);
            if (visited > MAX_CHANGE_WALK_ENTRIES) {
                onTruncated?.(tree.dst, 'max_files');
                continue;
            }
            const stack: string[] = [''];
            walk: while (stack.length > 0) {
                const relDir = stack.pop()!;
                const dir = await fsp
                    .opendir(path.join(tree.src, relDir))
                    .catch(() => undefined);
                if (!dir) continue;
                try {
                    for await (const dirent of dir) {
                        if (++visited > MAX_CHANGE_WALK_ENTRIES) {
                            onTruncated?.(tree.dst, 'max_files');
                            break walk;
                        }
                        const name = dirent.name;
                        const rel = relDir ? `${relDir}/${name}` : name;
                        try {
                            validateEntryPath(rel, 'entry');
                        } catch {
                            continue;
                        }
                        const st = await fsp
                            .lstat(path.join(tree.src, rel))
                            .catch(() => undefined);
                        if (!st) continue;
                        if (st.isDirectory()) {
                            stack.push(rel);
                            continue;
                        }
                        if (!st.isFile()) continue;
                        if (tree.hashes.has(rel) || tree.declared.has(rel))
                            continue;
                        if (kept < maxHandles) await readOne(rel);
                        else report(rel, st.size, 'created');
                    }
                } finally {
                    await dir.close().catch(() => {});
                }
            }
        }
    } catch (error) {
        for (const c of out) await c.handle?.close().catch(() => {});
        throw error;
    }
    return out;
}
