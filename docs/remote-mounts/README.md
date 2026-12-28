# Remote mounts (copy-on-write folders from a caller's remote source)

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
  is _loaded_: its bytes appear at the path. Mounts are **copy-on-write**: code may modify loaded files and create new
  files and directories, but the remote source is never touched (see "Changes come back as outputs").
- A `file` entry **without** `file` is a _stub_: it is listed (name visible to `ls`/`os.listdir`), but reading it fails
  with `EACCES`. Python code gets a clear error, and the response reports the stub so the caller can load it and run again.

Response (only when the request had `remote_mounts`, and only when non-empty):

```json
"remote_mounts_required": { "read": ["/mnt/google-drive/Testing/Tilboð.docx"] }
```

Changes come back as outputs (only when the request had `remote_mounts`): after the run, on success or non-zero exit, the
runner compares the sha256 of each loaded file with its value at materialize time and walks the tree for new regular
files. Each changed or new file is uploaded as an ordinary output object (same upload path, same per-file size limit
and the same `max_output_files` cap, shared with `/mnt/data` outputs) and listed in `files[]` with the basename as
`name` plus:

```json
"remote_mount": { "path": "/mnt/google-drive/Testing/x.xlsx", "change": "modified" }
```

`change` is `modified` or `created`. Deleted files, symlinks, special files and directories are ignored (lstat, never
followed); file content is never read by name: each file is opened once (`O_NOFOLLOW|O_NONBLOCK`, must be regular,
`/proc/self/fd` must resolve under the tree's real root, else the parent-directory check off Linux) and hashed and
uploaded from that same fd, so a jail process that outlives the run cannot redirect the read; unchanged loaded files and stubs are never uploaded; names failing the entry-path rules are ignored. Requests
without `remote_mounts` never get this key (the service strips it). Saving back to the remote source is the caller's job.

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
  created with no-follow / exclusive semantics, no symlinks. Directories (`0700`) and loaded files (`0600`) are then
  handed to the sandbox user exactly like `/mnt/data` entries (same chown helper, per-job uid); stubs are sparse files (no data
  blocks) sized to the entry's declared `size`, so `ls -l` shows the real size (0 if none declared),
  mode `0000`, owned by the runner. Only the hook directory is sealed `0555`.
- Loaded bytes are fetched exactly like other input refs (file-server / egress gateway, or the pushed input cache on
  `lambda-microvm`), with the same size limits.
- Each tree is bind-mounted **read-write** (`nodev`, `nosuid`, `noexec`) into the jail at its `path`.
- Disk bound: trees live under the runner's temp dir, which is the same size-limited tmpfs (`size=1g` on `/tmp`,
  `entrypoint.sh`) that holds the per-job `/mnt/data` workspaces (`/tmp/sandbox`), so writes into a mount count against
  the same filesystem limit as `/mnt/data`; `rlimit_fsize` bounds each file. The post-run walk is bounded (20000
  entries, one budget shared by all trees of the job) and only files up to `max_file_size` are uploaded; larger ones are reported in `artifact_truncation`.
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
- Mounts are copy-on-write scratch; the remote source is never written by the sandbox. Stubs stay unreadable and
  unwritable (opening one for write raises `EACCES` and is reported like a read).
- A forged or tampered report can only name stubs the caller itself declared; the caller re-checks its own approvals
  before loading anything.

## Rollout

Deploy the runner and the egress gateway before the API/worker. An old gateway does not mask mount refs, so the runner
rejects the request with `scope_mismatch` (fails closed).
