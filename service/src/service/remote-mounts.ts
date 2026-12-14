import type * as t from '../types';
import { FileRefAuthorizationError } from './file-authorization';

/* Pure validation of POST /exec `remote_mounts` (docs/remote-mounts/README.md,
 * "Rules"). Loaded-file refs are only shape-checked as plain objects here; the
 * caller runs them through `authorizeRequestedFiles` with the top-level files. */

export const MAX_REMOTE_MOUNTS = 4;
export const MAX_REMOTE_MOUNT_ENTRIES = 5000;
export const MAX_REMOTE_MOUNT_LOADED_FILES = 64;
const MAX_SEGMENT_BYTES = 255;
const MAX_PATH_BYTES = 1024;
const MAX_DEPTH = 16;
const MOUNT_PATH_RE = /^\/mnt\/[a-z0-9][a-z0-9-]{0,30}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

export type RemoteMountsValidation =
    | { ok: true; mounts: t.RemoteMount[] }
    | { ok: false; reason: string };

const fail = (reason: string): { ok: false; reason: string } => ({
    ok: false,
    reason,
});

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function entryPathError(path: unknown): string | undefined {
    if (typeof path !== 'string' || path === '')
        return 'entry path must be a non-empty string';
    if (CONTROL_RE.test(path))
        return 'entry path must not contain NUL or control characters';
    if (path.includes('\\')) return 'entry path must not contain a backslash';
    if (path.startsWith('/') || path.endsWith('/')) {
        return 'entry path must be relative with no leading or trailing "/"';
    }
    if (Buffer.byteLength(path) > MAX_PATH_BYTES) {
        return `entry path must not exceed ${MAX_PATH_BYTES} bytes`;
    }
    const segments = path.split('/');
    if (segments.some(s => s === '' || s === '.' || s === '..')) {
        return 'entry path must not contain empty, "." or ".." segments';
    }
    if (segments.some(s => Buffer.byteLength(s) > MAX_SEGMENT_BYTES)) {
        return `entry path segment must not exceed ${MAX_SEGMENT_BYTES} bytes`;
    }
    if (segments.length > MAX_DEPTH)
        return `entry path depth must not exceed ${MAX_DEPTH}`;
    return undefined;
}

function validateEntry(e: unknown): t.RemoteMountEntry | string {
    if (!isPlainObject(e)) return 'each entry must be an object';
    const pathError = entryPathError(e.path);
    if (pathError) return pathError;
    const path = e.path as string;
    if (e.type !== 'file' && e.type !== 'dir')
        return `entry type of ${path} must be "file" or "dir"`;
    const entry: t.RemoteMountEntry = { path, type: e.type };
    if (e.size !== undefined) {
        if (e.type !== 'file') return `entry size is only valid on files (${path})`;
        if (
            typeof e.size !== 'number' ||
            !Number.isSafeInteger(e.size) ||
            e.size < 0
        ) {
            return `entry size of ${path} must be a non-negative safe integer`;
        }
        entry.size = e.size;
    }
    if (e.file !== undefined) {
        if (e.type !== 'file') return `entry file is only valid on files (${path})`;
        if (!isPlainObject(e.file)) return `entry file of ${path} must be an object`;
        entry.file = e.file as unknown as t.RequestFile;
    }
    return entry;
}

/** Entries of one mount: unique paths, no file used as a parent. */
function validateEntries(entries: unknown[]): t.RemoteMountEntry[] | string {
    const seen = new Set<string>();
    const out: t.RemoteMountEntry[] = [];
    for (const e of entries) {
        const entry = validateEntry(e);
        if (typeof entry === 'string') return entry;
        if (seen.has(entry.path)) return `duplicate entry path ${entry.path}`;
        seen.add(entry.path);
        out.push(entry);
    }
    const filePaths = new Set(out.filter(e => e.type === 'file').map(e => e.path));
    for (const { path } of out) {
        const parts = path.split('/');
        for (let i = 1; i < parts.length; i++) {
            if (filePaths.has(parts.slice(0, i).join('/'))) {
                return `entry ${path} has a file as its parent`;
            }
        }
    }
    return out;
}

export function validateRemoteMounts(value: unknown): RemoteMountsValidation {
    if (!Array.isArray(value)) return fail('remote_mounts must be an array');
    if (value.length < 1 || value.length > MAX_REMOTE_MOUNTS) {
        return fail(`remote_mounts must contain 1..${MAX_REMOTE_MOUNTS} mounts`);
    }
    let totalEntries = 0;
    for (const m of value) {
        if (isPlainObject(m) && Array.isArray(m.entries))
            totalEntries += m.entries.length;
    }
    if (totalEntries > MAX_REMOTE_MOUNT_ENTRIES) {
        return fail(
            `remote_mounts allows at most ${MAX_REMOTE_MOUNT_ENTRIES} entries in total`,
        );
    }

    const mounts: t.RemoteMount[] = [];
    const mountPaths = new Set<string>();
    for (const m of value) {
        if (!isPlainObject(m)) return fail('each mount must be an object');
        const { path: mountPath, entries } = m;
        if (typeof mountPath !== 'string' || !MOUNT_PATH_RE.test(mountPath)) {
            return fail(`mount path must match ${MOUNT_PATH_RE.source}`);
        }
        if (mountPath === '/mnt/data')
            return fail('mount path must not be /mnt/data');
        if (mountPaths.has(mountPath))
            return fail(`duplicate mount path ${mountPath}`);
        mountPaths.add(mountPath);
        if (!Array.isArray(entries))
            return fail(`entries of ${mountPath} must be an array`);
        const out = validateEntries(entries);
        if (typeof out === 'string') return fail(out);
        mounts.push({ path: mountPath, entries: out });
    }
    if (loadedRemoteMountFiles(mounts).length > MAX_REMOTE_MOUNT_LOADED_FILES) {
        return fail(
            `remote_mounts allows at most ${MAX_REMOTE_MOUNT_LOADED_FILES} loaded files`,
        );
    }
    return { ok: true, mounts };
}

/** Loaded-file refs in mount/entry order (the order `withAuthorizedMountFiles` expects). */
export function loadedRemoteMountFiles(
    mounts: t.RemoteMount[],
): t.RequestFile[] {
    return mounts.flatMap(m =>
        m.entries.flatMap(e => (e.file ? [e.file] : [])),
    );
}

/** Replaces each loaded ref, in order, with its authorized/normalized counterpart. */
export function withAuthorizedMountFiles(
    mounts: t.RemoteMount[],
    authorized: t.RequestFile[],
): t.RemoteMount[] {
    let i = 0;
    return mounts.map(m => ({
        path: m.path,
        entries: m.entries.map(e =>
            e.file ? { ...e, file: authorized[i++] } : { ...e },
        ),
    }));
}

/** Loaded refs of a runner payload, in the same order as the payload entries. */
export function payloadRemoteMountFiles(
    payload: t.PayloadBody,
): t.PayloadFileRef[] {
    return (payload.remote_mounts ?? []).flatMap(m =>
        m.entries.flatMap(e => (e.file ? [e.file] : [])),
    );
}

/** Response passthrough: only when the request had mounts and the runner reported stubs. */
export function remoteMountsRequiredField(
    requested: boolean,
    raw: unknown,
): { remote_mounts_required?: { read: string[] } } {
    if (!requested || !isPlainObject(raw) || !Array.isArray(raw.read))
        return {};
    const read = raw.read.filter((p): p is string => typeof p === 'string');
    return read.length > 0 ? { remote_mounts_required: { read } } : {};
}

/** Response passthrough for copy-on-write outputs: `remote_mount` survives only
 * when the request had mounts and the value is well formed; otherwise it is dropped. */
export function gateRemoteMountFiles<T extends object>(
    requested: boolean,
    files: T[],
): T[] {
    return files.map(file => {
        const { remote_mount: raw, ...rest } = file as T & { remote_mount?: unknown };
        if (
            requested &&
            isPlainObject(raw) &&
            typeof raw.path === 'string' &&
            (raw.change === 'modified' || raw.change === 'created')
        ) {
            return { ...rest, remote_mount: { path: raw.path, change: raw.change } } as T;
        }
        return rest as T;
    });
}

/* The runner's default SANDBOX_MAX_INPUT_FILES. The service cannot read the
 * runner's setting, so a request must fit this to never be rejected after enqueue. */
export const RUNNER_MAX_INPUT_FILES = 256;

/** `null` means absent, exactly like an omitted key; `[]` is present (and invalid). */
export function remoteMountsPresent(value: unknown): boolean {
    return value != null;
}

/** Rewrites `files[N]` in an authorization error whose N points past the
 * top-level files into the `remote_mounts[i].entries[j].file` it came from. */
export function relabelMountFileError(
    error: unknown,
    mounts: t.RemoteMount[],
    topLevelFiles: number,
): unknown {
    if (!(error instanceof FileRefAuthorizationError)) return error;
    const index = error.context.index;
    if (typeof index !== 'number' || index < topLevelFiles) return error;
    const where = mounts.flatMap((m, mi) =>
        m.entries.flatMap((e, ei) => (e.file ? [`remote_mounts[${mi}].entries[${ei}].file`] : [])),
    )[index - topLevelFiles];
    if (!where) return error;
    return new FileRefAuthorizationError(
        error.status,
        error.message.replace(`files[${index}]`, where),
        error.reason,
        error.context,
    );
}

export type RemoteMountsGate =
    | { ok: true; mounts: t.RemoteMount[] | undefined }
    | { ok: false; body: { error: string; message?: string } };

/** Everything POST /exec checks about `remote_mounts` before authorizing files. */
export function gateRemoteMounts(args: {
    value: unknown;
    backend: string;
    topLevelFiles: number;
    maxInputFiles: number;
}): RemoteMountsGate {
    if (!remoteMountsPresent(args.value)) return { ok: true, mounts: undefined };
    if (args.backend === 'remote-bridge') {
        return { ok: false, body: { error: 'remote_mounts_unsupported' } };
    }
    const result = validateRemoteMounts(args.value);
    const invalid = (message: string): RemoteMountsGate => ({
        ok: false,
        body: { error: 'invalid_remote_mounts', message },
    });
    if (!result.ok) return invalid(result.reason);
    const cap = Math.min(args.maxInputFiles, RUNNER_MAX_INPUT_FILES);
    if (args.topLevelFiles + loadedRemoteMountFiles(result.mounts).length > cap) {
        return invalid(`files and loaded remote_mounts files together allow at most ${cap}`);
    }
    return { ok: true, mounts: result.mounts };
}
