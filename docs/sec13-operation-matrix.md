# SEC-13 local destructive-operation matrix

## Status

**Ratified for contract v3. Local behavioral implementation and evidence are tracked separately in [Implementation status](implementation-status.md); this matrix is not a current gate result. External-client verification, the real OS/Chrome matrix, and rollout remain open under [Migration v3](migration-v3.md).** This local matrix does not establish external Hermes client approval semantics.

## Rule

- Every write action not explicitly excepted below requires `confirm: true` and supports `dry_run`.
- Real execution without required confirmation fails before broker, filesystem, process, token, or other side effects. A dry-run may produce a side-effect-free plan without confirmation, but must report `confirm_required: true`; real direct, nested, restored, recording, and scheduled execution enforces the same gate.
- Annotations describe the worst-case action. Read-only actions of mixed tools remain read-only and ungated.
- Restored work requires fresh confirmation before it re-arms. Ratified automatic retention and audit-archive pruning require no confirmation per file.
- Server and extension enforce the policy independently where the extension exposes the operation.

## Explicitly ungated transient automation (31 tools)

`browser_navigate`, `browser_back`, `browser_forward`, `browser_reload`, `browser_stop`, `browser_click`, `browser_hover`, `browser_drag`, `browser_fill`, `browser_fill_form`, `browser_select`, `browser_check`, `browser_type`, `browser_press`, `browser_scroll`, `browser_scroll_to`, `browser_wait`, `browser_dialog`, `browser_tabs_focus`, `browser_activate_tab`, `browser_tabs_pin`, `browser_tabs_unpin`, `browser_tabs_move`, `browser_emulate`, `browser_clear_emulation`, `browser_network_conditions`, `browser_clear_network_conditions`, `browser_trace`, `browser_windows_open`, `browser_windows_focus`, `browser_windows_set_bounds`.

## Explicitly ungated read-only inventory (22 tools)

`browser_status`, `browser_tabs`, `browser_tabs_search`, `browser_snapshot`, `browser_frames`, `browser_find`, `browser_accessibility_snapshot`, `browser_accessibility_audit`, `browser_screenshot`, `browser_requests`, `browser_network_list`, `browser_network_get`, `browser_console`, `browser_downloads`, `browser_downloads_wait`, `browser_watch_events`, `browser_watch_status`, `browser_windows_list`, `browser_bookmarks_list`, `browser_history_list`, `browser_cookies_list`, `browser_performance`.

The performance profiler/trace actions are transient in-memory operations and remain in this approved exception. Trace start/stop is likewise in the transient exception above.

## Other explicit automation exceptions

`browser_evaluate`, `browser_batch`, and `browser_workflow` remain ungated as approved, while retaining truthful destructive annotations and available dry-run planning. This exception does not allow nested calls to bypass the target tool's own policy: a nested action that is itself confirmation-gated requires confirmation before real execution.

## Action-level read-only exceptions within mixed tools

- `browser_setup`: `status` is ungated; `recover_state` (including the `artifacts` collection) and `prune_artifact_registry` are confirmed. Pruning removes only records whose files are all confirmed absent and never evicts live provenance.
- `browser_extension`: `status` is ungated; `open_page`/`reload` and other write actions require `confirm:true`.
- `browser_launch`: `status` is ungated; start/stop are confirmed.
- `browser_record`: list/get/status/read-only inspection is ungated; start/stop/delete/replay and other writes are confirmed.
- `browser_schedule`: list/status/read-only inspection is ungated; create/resume/cancel/delete/purge are confirmed.
- `browser_watch_start` / `browser_watch_stop`: write actions are confirmed; events/status inspection is ungated.
- `browser_sessions`: list/read-only inspection is ungated; restore is confirmed.
- `browser_downloads`: list/wait inspection is ungated; cancel/pause/resume/show/clear are confirmed.
- `browser_network_intercept`: list/read-only inspection is ungated; set/clear/remove are confirmed.
- `browser_storage`: quota and KV list/get inspection are ungated; KV set/delete, clear, cache eviction, service-worker update/unregister/skip_waiting and other writes are confirmed.
- `browser_bookmarks_list` and `browser_history_list`: inspection is ungated; create/remove/import/export/delete writes are confirmed.
- `browser_cookies_list`: inspection is ungated; set/clear are confirmed for same-origin, cross-origin, and profile-wide scopes.
- `browser_visual_diff`: read-only comparison is ungated; new/updated baselines and annotations are confirmed.
- `browser_tab_groups`: list/read-only inspection is ungated; save/restore/delete/update/reorder are confirmed.
- `browser_audit_log`: verify/export/stream/read-only inspection is ungated; rotate is confirmed. Automatic archive pruning follows the existing retention policy.
- `browser_rea`: index/plan/run/report are confirmed because they write outputs or execute external code.

## Newly confirmed write surfaces (including the final ratification)

The rule includes, without limitation, close/close-many/windows-close, downloads clear/cancel/pause/resume/show, history delete/import/export, bookmarks create/remove/import/export, clear permissions/requests, storage writes, same-origin and cross-origin cookie set/clear, schedule cancel/delete, record delete and other recording writes, rotate/pair token, launch stop, tab-group save/restore/delete/update/reorder, sessions restore, REA index/plan/run/report, PDF render/merge/split/bookmarks/attachments, capture_case, watch start/stop, audit rotate, tab detach/open/duplicate/discard/restore/group/ungroup, and extension reload.

## Verification requirement

Every row requires behavioral evidence for allowed and denied calls, zero side effects on denial, accurate annotations/schema/dry-run output, and direct plus applicable nested/batch/workflow/recording/scheduler/restored paths. The 107-tool registry and tool names remain unchanged. Implementation evidence is tracked in `docs/implementation-status.md`; no row is closed by this document alone.

## Current evidence boundary

Current behavioral counts, live-run provenance, and open residuals are maintained in [Implementation status](implementation-status.md); this matrix does not duplicate hardcoded counts or temporary log paths. The ledger distinguishes current gates from historical evidence. This matrix alone does not establish external Hermes client approval semantics, support for other OS/Chrome versions, or v3 rollout.
