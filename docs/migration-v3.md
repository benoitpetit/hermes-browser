# Hermes Browser tools contract v3 migration

## Status

**SOURCE IMPLEMENTED; ROLLOUT DEFERRED — v3 code and behavioral tests are on the remediation branch. No tag, release, push, publication, deployment, or shared-install change is authorized by this document.**

The owner approved one `hermes-browser-tools/3` migration for SEC-08, SEC-09, SEC-10, SEC-11, the full local SEC-13 destructive-confirmation matrix, and the REL-13 `persist:false`/`output_dir` prohibition. The 107-tool registry remains unchanged, including its exact order, and the exported public schema is `hermes-browser-tools/3`. Release is deferred until at least one minor release containing the deprecation notice has been published and the full migration window has elapsed. Fresh final gates, actual hosted platform results, and external-client evidence remain separate rollout requirements; source implementation alone does not close them.

Contract v2 and its earlier, separately ratified security exceptions remain documented in `docs/migration-v2.md`. V3 does not retroactively broaden that exception set.

## Required client migration

### SEC-08 — authenticated CDP and stable targets

- Start Chrome through the supported Hermes launcher. It uses native `remote-debugging-pipe` transport and supplies a loopback, ephemeral, proof-first authenticated HTTP/WebSocket broker with a random per-launch credential. The broker is launcher-owned and proves its protocol before any credential is sent or authenticated command is accepted; there is no native unauthenticated CDP TCP fallback.
- Connect CDP clients only through that launcher-owned broker; do not bypass it or disclose the credential before proof.
- Pass the stable `target_id` returned by the extension when a tool requires a page target. URL/title matching is not a supported v3 fallback.
- Missing, stale, ambiguous, or wrongly authenticated targets must fail closed. Update any automation that previously relied on fixed DevTools ports or duplicate URL/title selection.

### SEC-09 — explicit tab attachment

- Call `browser_select_tab` with `confirm: true` and obtain an attached/approved tab before arbitrary tab operations.
- Do not expect navigate, evaluate, close, group, upload, cookie, storage, tracing, or other arbitrary operations to attach an unapproved tab on demand.
- Re-select after detach or restart. Ambiguous tabs and duplicate IDs across profiles must not be resolved by URL/title heuristics.
- Enforcement is mirrored in `extension/tab-policy.mjs` and the server SEC-09 operation policy. The attach-matrix cross-product is not yet exhaustive and real-Chrome controls remain open; do not treat the migration guide alone as closure evidence.

### SEC-10 — pinned REA and explicit paths

- Install locked npm dependencies with `npm ci`; runtime REA execution uses exact `rea-agents@7.2.0` and must not invoke `npx -y` or fetch code from the network. Version 6.7.0 is not approved because its dependency tree fails the high/critical audit gate. Explicit installer `--apply` runs `npm ci --omit=dev --ignore-scripts --no-audit --no-fund` only after plugin/root/lock validation; dry-run prints without executing, and `--skip-dependencies` selects a core-only install whose external REA actions return `REA_DEPENDENCIES_MISSING`.
- The Hermes core retains Node `>=20`. External REA execution requires Node `^22.23.4 || ^24.22.1 || >=26.12.1`; unsupported versions receive structured `REA_NODE_UNSUPPORTED` rather than silently executing or raising the core minimum.
- Set `HERMES_BROWSER_INPUT_ROOT` to the explicit synthetic/user-approved roots containing REA capture and input directories. Output/report paths continue to use the configured output roots.
- Pass `confirm: true` for every `browser_rea` action (`index`, `plan`, `run`, `report`) and review the exact pinned executable and arguments before execution.
- `REA_CLI` is removed as an execution override, is ignored, and is stripped from child environments. Workflow, recorder, scheduler, page, and other untrusted parameters must never set it or alter child-environment variables; runtime `npx` is not a fallback.

### SEC-11 — URL schemes and cookie origins

- Use HTTP/HTTPS URLs for affected bookmark, window, history, and import surfaces. `javascript:`, `data:`, and other active or ambiguous schemes are rejected unless a separately reviewed exception is documented and tested.
- Bind cookie set/clear/storage operations to the attached tab origin. Cross-origin operations and profile-wide clearing require explicit `confirm: true` and must pass both server and extension policy checks.
- Update direct, nested workflow, recorder, scheduler, restored, and imported calls together; validating only the direct MCP schema is insufficient.
- Bookmark import accepts HTTP(S) URLs only. `file:` entries are rejected at server import rather than failing later in `failed[]`.

### SEC-12 — isolated sensitive evaluation

- Storage KV, cookie fallback, and server-side axe injection/run/cleanup use isolated-world contexts. Main-world monkey patches must not forge their results.
- `browser.evaluate` visibility is unchanged from contract v2: it already used the extension isolated world. SEC-12 does not silently move arbitrary page evaluation to a new world.

### SEC-13 — local destructive-confirmation matrix

- Persistent or irreversible effects require `confirm: true`. This includes the previously ungated close/clear/delete operations and the internal storage, cookie, scheduler, and recorder holes, as well as the ratified one-shot token, launch, tab-group, session, download, REA, export/import, PDF, capture, watcher, and audit-rotation actions.
- Every confirmation-gated tool supports `dry_run`; dry-run output must not claim `confirm_required` without enforcing the real execution gate. Annotations describe the worst-case action.
- Direct, nested batch/workflow, recording, scheduler, restored, and imported paths enforce the same policy. Restored work requires fresh confirmation before it re-arms.
- The 31 transient page-action tools, `browser_evaluate`, `browser_batch`, `browser_workflow`, and the 22 read-only tools remain ungated. Ratified automatic retention does not require confirmation per file.
- This local matrix does not establish how an external Hermes client approves calls. Current client semantics remain unverified until a tested client version and result are recorded.

### REL-13 — watcher output and artifact retention

- `persist: false` can no longer be combined with `output_dir`. Ephemeral watchers are memory-only; file output requires a persistent watcher. Migrate existing calls before v3 rollout.
- Legacy leaked ephemeral records are quarantined with original bytes preserved and zero restore writes. Existing unregistered output files are not backfilled or automatically deleted.
- New capture bundles and exact watcher-owned files use the encrypted `artifacts` registry and exact-file, non-recursive 30-day expiry. Registry bounds are 10,000 records, 100,000 files, and 16 MiB serialized JSON; overflow globally disables retention and new registrations pending explicit confirmed recovery. `browser_setup action:"recover_state"` accepts `collection:"artifacts"`; `action:"prune_artifact_registry"` with `confirm:true` prunes only records whose files are all confirmed removed/absent—live provenance is never evicted and the latch remains if surviving records still exceed capacity.
- Caller-selected or overwritten exports and recordings remain explicit-deletion-only. Automatic export expiry remains open. Traces are in-memory and use the separate 15-minute TTL.
- Crash-before-registration retains the artifact with `retention_registered: false` and degraded health. Registry corruption, identity mismatch, symlinks, foreign ownership, or recovery latch disables deletion. Ordinary unlink is not secure erasure.

## Deprecation and rollout gate

1. Publish the v2 deprecation notice and this migration guide in at least one minor release.
2. Allow users at least that full minor-release window to migrate automation and explicit roots/attachments.
3. Release v3 enforcement only after that window and after the complete unit/live/security gates pass.
4. Keep server and extension versions matched; do not mix partial artifact sets.
5. Do not tag, push, publish, install into a shared Hermes location, or rotate credentials without separate explicit authorization.

## Verification evidence

Evidence is added only from behavioral tests and real runtime gates. Source substrings, documentation edits, or a green registry count alone do not close any item. Current implementation evidence and open residuals are tracked in `docs/implementation-status.md` and `docs/accepted-risks.md`.
