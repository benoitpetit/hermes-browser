# Migration to `hermes-browser-tools/2`

Contract v2 is an **immediate security exception** to the normal one-minor-release deprecation period. The previous contract allowed arbitrary local file reads through upload/PDF inputs and allowed nested or restored automation to bypass tool schemas and approval boundaries. Leaving those behaviors available for another minor release would keep the P0 vulnerabilities open. The immediate break was explicitly approved for SEC-01/SEC-03/SEC-04 and subsequently extended by the owner to REL-04, REL-06, PRIV-03, and the REL-10 recovery contract within this same unpublished changeset.

This document changes the tool contract, not the package version. No tag, release, publication, or shared installation is created by the source change.

## Required client changes

### Local upload and PDF inputs

`browser_upload`, `browser_pdf_merge`, `browser_pdf_split`, `browser_pdf_bookmarks`, and `browser_pdf_attachments` now require `confirm: true`. Every source file must be a regular, non-symlink file under a root explicitly granted with `HERMES_BROWSER_INPUT_ROOT` (path-delimited on the host platform). Input roots are independent from `HERMES_BROWSER_OUTPUT_ROOT`; output roots still default to `[cwd, os.tmpdir()]` plus their configured entries.

```json
{
  "tab_id": 1,
  "ref": "e42",
  "files": ["/tmp/hermes-public-fixtures/upload.txt"],
  "confirm": true
}
```

Set a narrow root before calling the tool:

```bash
export HERMES_BROWSER_INPUT_ROOT=/tmp/hermes-public-fixtures
```

Approved starting limits are 20 upload files, 50 MiB per input file, 200 MiB per upload batch, 500 PDF pages, 100 PDF attachments, 100 MiB aggregate attachments, and 100 MiB PDF output. Sensitive locations and symlink escapes are rejected. Local input paths are omitted from recordings and audit previews.

### Scheduler creation and resume

`browser_schedule` with `action: "create"` now requires `confirm: true`. Call it first with `dry_run: true` and review `normalized_steps`. Persisted jobs restore as `paused`; missed one-shot and past-due recurring jobs do not fire at startup. Resume each required job explicitly:

```json
{
  "action": "resume",
  "job_id": "sched_1",
  "confirm": true
}
```

Resume revalidates every step and records fresh `approved_at`/`approved_by` metadata. An interrupted job resumes its workflow from step 0; review that behavior before approving it.

### Visual diff writes and image bounds

Read-only `browser_visual_diff` comparisons keep their existing call shape. Creating a missing baseline, setting `update_baseline:true`, or setting `annotations:true` now requires `confirm:true` after review. Inputs are limited to 16,000,000 pixels, 64 MiB decoded bytes/image, and 64 MiB encoded input/image; oversized input fails before decode or diff allocation. Comparison and annotation encoding run in a bounded worker.

```json
{
  "tab_id": 1,
  "baseline_path": "/tmp/hermes-public-fixtures/baseline.png",
  "update_baseline": true,
  "confirm": true
}
```

### Capture re-fetch and screenshot bound

`browser_capture_case` accepts the additive optional `allow_refetch:false` default. Page-side script/source-map re-fetch occurs only when it is explicitly `true`, uses bounded BYOB reads or fails closed, and emits a network/credential-side-effect warning. Captures remain limited to 100 MiB total, 500 scripts, and 100 source maps. Each screenshot is limited to 6,000,000 decoded bytes, derived from the 8,000,000-base64-character bridge bound. Existing calls do not need a new field unless they intentionally opt into re-fetch.

### Scheduler step bound, cancellation, and quarantine

Each scheduled step is limited to 65,536 serialized JSON characters (`JSON.stringify(step.params ?? {}).length`) at both create and restore. Invalid persisted records remain visible with `status:"failed"`, `quarantined:true`, a machine-readable reason, and `persistence_latched:true`; they never execute or resume. Automatic writes are suppressed while quarantine exists so raw evidence is not silently replaced. Explicit `remove` preserves every other raw record; `purge` intentionally clears the collection. `cancel_requested` is additive and reports a running job whose cancellation will settle without re-arming.

### Download verification bound

`browser_downloads_wait` verifies at most 100 MiB by default and maximum. The additive optional `max_bytes` accepts 1..100 MiB and may only lower the cap for one call. Hashing uses bounded streams and propagates MCP cancellation. `hash_error_code` is additive; local filenames and absolute paths are omitted from metadata and errors. Clients verifying larger files must download a smaller artifact or change the verification workflow rather than expecting an unbounded hash.

### State health and confirmed recovery

`browser_status` additively reports `state` and `consumers` health. When a collection is corrupt or cannot be decrypted, mutations fail closed and the original bytes are preserved. After backing up the state directory, an explicit recovery can be requested through the existing setup tool:

```json
{
  "action": "recover_state",
  "collection": "jobs",
  "confirm": true
}
```

`collection` is one of `jobs`, `recordings`, `watchers`, or `artifacts`. Recovery disposes active managers, preserves the original in a 0600 `*.corrupt-*` backup, installs an empty encrypted collection, and returns `restart_required:true`. Restart Hermes/MCP before creating new state; managers do not silently clear their degraded latch in the old process, and replay/scheduler/watcher mutations remain blocked. Store and consumer APIs are asynchronous; large JSON/AES work runs in a shared per-state-directory worker and FIFO queue. Main-thread structured cloning can still cause delay and peak memory remains substantial, so the measured residual in `docs/accepted-risks.md` is not claimed eliminated.

New state locks are fully written to a private temporary file and atomically published with a no-replace hard link, preventing new empty/partial lock files. A legacy malformed lock remains fail-closed and untouched in normal store open; after confirming that no live owner exists, migrate it explicitly with `node scripts/clear-malformed-state-lock.mjs --confirm` (the original bytes are preserved in a private 0600 backup, and well-formed live/stale locks are refused). Power-loss durability/fsync and inactive `.tmp` debris remain out of scope.

New state envelopes use format `version: 2` with AES-GCM additional authenticated data domain-separated by collection. Jobs, recordings, watchers, and artifacts ciphertext therefore cannot be swapped or have their collection field forged without authentication failing. Legacy `version: 1` envelopes remain decrypt-only and migrate to v2 automatically during store open, before `ready`, through the same serialized queue; a failed open-time migration leaves the original bytes and `health.legacy_collections` until a later successful write retries it. Until they migrate, they are not collection-bound and are listed there. A swap of legacy v1 files is therefore not detectable before migration; this residual is narrowed to the pre-open/failed-migration window and is not covered by the colocated-key or stale-lock acceptances. Invalid or duplicate recorder/watcher records and malformed persisted entries are quarantined without rewriting the original bytes; the first valid unique record remains read-only, health exposes `quarantined_records`, and mutations remain blocked until confirmed recovery and restart. Transient read I/O errors are distinguished from proven corruption and retried in a bounded way; persistent transient failures require retry/restart rather than destructive recovery. Pre-publication write I/O is classified transient and leaves the original bytes untouched, while post-publication failures are not falsely classified; automatic write retry and uncertain post-publication outcomes remain open in `docs/accepted-risks.md`.

### Interception evidence semantics

WebSocket interception results additively distinguish `trusted:false` page-attested events from `trusted:true` events correlated 1:1 with browser-generated CDP Network evidence. Uncorrelated, replayed, modified, binary, pre-install, and all WebTransport events remain untrusted. Worker-restart recovery persists only non-secret session metadata in `chrome.storage.session`; it restores cleanup but does not resume interception rules.

### Nested automation

Workflow, recording, and scheduler steps now enforce the target tool schemas, context-specific allowlists, and locked tab IDs. Recursive workflows, control-plane operations, REA, arbitrary upload, and other high-risk actions are not available as nested steps. Use the corresponding direct tool with its required confirmation instead. `browser_downloads_clear` requires `all: true` at both server and extension boundaries.

### Audit integrity

The audit directory now contains `audit-head.json` (0600), an anchor for the retained prefix, head, generation, and current byte count. Verification detects accidental prefix/suffix truncation, archive deletion, duplicate/out-of-order sequences, and broken hashes. Startup and new writes fail closed on a mismatch. A new empty audit directory receives an initial baseline automatically.

A **nonempty legacy log without an anchor is refused by default**; it is never silently re-baselined. After backing up and reviewing the evidence, a legitimate legacy migration requires an explicit one-restart opt-in with `HERMES_BROWSER_AUDIT_LEGACY_BASELINE=1` (or `allowLegacyBaseline:true` for direct module callers). The opt-in first validates hashes, sequence/linkage, and all non-anchor integrity checks; an invalid chain is not given a new anchor. Earlier truncation cannot be reconstructed, so migration does not prove that the legacy history is complete.

Audit logging is required by default. Initialization or write failure blocks startup or the affected call with sanitized `AUDIT_UNAVAILABLE`, and subsequent calls remain blocked while the failure is latched. Embedders may explicitly compose `createBrowserTools` with `audit:false` as the documented opt-out; this is not a per-call flag and is not a way to ignore a failed required audit. A browser action and its audit append are not a distributed transaction: if corruption begins after preflight, the action may already have occurred before the write failure is surfaced.

Hashes and the anchor are unkeyed. They detect accidental corruption and casual tampering, not a determined local writer able to recompute both. Do not describe the log as tamper-proof.

## Migration steps

1. Back up encrypted automation state and audit evidence. Do not delete corrupt state or logs to make migration appear clean.
2. If a nonempty legacy audit log has no `audit-head.json`, review the backup and decide whether its history is legitimate. Only then set `HERMES_BROWSER_AUDIT_LEGACY_BASELINE=1` for one monitored restart; unset it afterward. Startup still refuses an invalid chain, and a missing anchor otherwise remains a hard stop.
3. Update the MCP server and Chrome extension together.
4. Configure narrow `HERMES_BROWSER_INPUT_ROOT` entries for legitimate fixtures or document workflows.
5. Update clients to send `confirm: true` only after user review. Use scheduler `dry_run` and inspect `normalized_steps`; add confirmation to visual baseline/annotation writes.
6. Regenerate and review `docs/schemas/tools.schema.json` with `npm run export:schemas`.
7. List restored jobs, inspect their normalized actions and any quarantine reasons, and resume only valid jobs still required with fresh confirmation. Use explicit remove/purge only after preserving raw evidence.
8. Review capture re-fetch opt-ins and download verification sizes; keep download hashes at or below 100 MiB and local paths out of logs.
9. Back up state before any `recover_state` call, preserve the resulting `*.corrupt-*` file, and restart after recovery.
10. Run unit, integration, schema, and live E2E checks with synthetic fixtures only.

## Rollback

Use a matching backup of the previous server, extension, and contract-v1 client. Preserve the state and audit backups, keep jobs paused, and do not remove `audit-head.json` or corrupt evidence. Contract-v1 clients must not be used with the v2 server because required confirmations and nested-policy enforcement are intentional security boundaries.

Future breaking changes outside the explicitly ratified SEC-01/SEC-03/SEC-04, REL-04, REL-06, PRIV-03, and REL-10 recovery set return to the normal rule: a new contract version (v3) and a documented deprecation period of at least one minor release unless another explicit exception is approved.
