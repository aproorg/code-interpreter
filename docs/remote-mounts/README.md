# Remote mounts (read-only folders from a caller's remote source)

Status: feature, opt-in per request. Callers that never send `remote_mounts` (LibreChat today) see **no change at all**:
same payload to the runner, same nsjail arguments, same response keys.

## Why

A caller (vitinn-ui) links a chat project to a remote folder (SharePoint, Google Drive, the next source). Code the model
runs should see that folder at a fixed path, e.g. `/mnt/google-drive/Testing/report.xlsx`, so `ls`, `os.listdir`,
`glob`, `open` and pandas work with no path rewriting. The sandbox must never hold the remote source's credentials and
must never get network access for this: the **caller** reads the remote source as the signed-in viewer, applies its own
approvals, uploads the approved bytes through the normal `/upload` path, and references them here.

## Shape

`POST /v1/exec` accepts an optional top-level field:

```json
"remote_mounts": [
  {
    "path": "/mnt/google-drive",
    "entries": [
      { "path": "Testing", "type": "dir" },
      { "path": "Testing/data.csv", "type": "file", "size": 99,
        "file": { "id": "…", "resource_id": "…", "storage_session_id": "…", "name": "data.csv", "kind": "user" } },
      { "path": "Testing/Tilboð.docx", "type": "file", "size": 23817 }
    ]
  }
]
```

- `entries` describe the tree. Parent directories of any entry are implied.
- A `file` entry **with** `file` (a `RequestFile`, same schema, validation and authorization as top-level `files[]`)
  is _loaded_: its bytes appear at the path, read-only.
- A `file` entry **without** `file` is a _stub_: it is listed (name visible to `ls`/`os.listdir`), but reading it fails
  with `EACCES`. Python code gets a clear error, and the response reports the stub so the caller can load it and run again.

Response (only when the request had `remote_mounts`, and only when non-empty):

```json
"remote_mounts_required": { "read": ["/mnt/google-drive/Testing/Tilboð.docx"] }
```

## Rules (all enforced server-side; the runner re-checks)

- Validation failure: HTTP 400 `{ "error": "invalid_remote_mounts", "message": "<reason>" }`, before enqueue.
- 1..4 mounts. Mount `path` matches `^/mnt/[a-z0-9][a-z0-9-]{0,30}$`, is not `/mnt/data`, and is unique.
- At most 5000 entries per request (all mounts). Entry `path`: relative, `/`-separated, no empty, `.` or `..`
  segment, no leading or trailing `/`, no backslash, no NUL or control character (U+0000–U+001F, U+007F), each segment
  1..255 UTF-8 bytes, whole path ≤ 1024 UTF-8 bytes, depth ≤ 16. Duplicate paths are rejected. An entry cannot be a
  `file` and also a parent of another entry.
- `type` is `file` or `dir`. `size` (optional, `file` only) is a non-negative safe integer.
- `remote_mounts: null` is treated exactly like an absent key; `[]` is a 400.
- Loaded files: at most 64 per request, and loaded + top-level `files[]` ≤ 256 (the runner's default `max_input_files`; the
  service caps at `min(INPUT_MANIFEST_MAX_FILES, 256)`, the runner does not count the injected source file). Each goes
  through the same `authorizeRequestedFiles` check as `files[]` (a caller can only mount objects it may read).
- `remote_mounts` is accepted on `/v1/exec` only. The `remote-bridge` backend rejects it with 400
  `remote_mounts_unsupported` (fail closed). `http` and `lambda-microvm` support it.

## In the runner

- Per execution, the runner builds each mount tree in a fresh runner-owned directory **outside** the session
  workspace (so it is never collected as output, never checkpointed, and cleaned up after the job):
  directories `0555`, loaded files `0444`, stubs empty with mode `0000`; all owned by the runner, never the sandbox
  user; created with no-follow / exclusive semantics, no symlinks.
- Loaded bytes are fetched exactly like other input refs (file-server / egress gateway, or the pushed input cache on
  `lambda-microvm`), with the same size limits.
- Each tree is bind-mounted **read-only** (`nodev`, `nosuid`, `noexec`) into the jail at its `path`.
- Mount fetches use the job's abort signal and the prime concurrency setting; a failed or aborted job leaves no tree.
  On startup the runner removes leftover `codeapi-remote-mounts-*` trees in the temp dir.
- Python: when the request has `remote_mounts`, a runner-owned read-only `sitecustomize` directory is added to
  `PYTHONPATH` (so `python3` started from bash gets it too). It installs an audit hook (`sys.addaudithook`, cannot be
  removed by user code) that turns an `open` of a stub into `PermissionError(EACCES, "<path> is not loaded yet; …")`
  and, at interpreter exit, writes the stub paths it hit to stderr between execution-scoped sentinel lines.
- The runner strips those sentinel lines from stderr, keeps only paths that are stubs **of this request** (so a forged
  sentinel can request nothing new), de-duplicates, caps at 64, and returns them as `remote_mounts_required`.
- Other languages: a stub read fails with `EACCES` (no report). Callers answer shell looks themselves.

## Security notes

- No credentials, tokens or network paths enter the sandbox. Bytes only come from objects the caller uploaded and
  is authorized to read.
- Mounts are read-only; writes go to `/mnt/data` as before. Saving back to the remote source is the caller's job.
- A forged or tampered report can only name stubs the caller itself declared; the caller re-checks its own approvals
  before loading anything.

## Rollout

Deploy the runner and the egress gateway before the API/worker. An old gateway does not mask mount refs, so the runner
rejects the request with `scope_mismatch` (fails closed).
