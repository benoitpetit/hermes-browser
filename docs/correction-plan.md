# Hermes Browser correction plan

## 1. Baseline and purpose

This plan defines the remediation for the audit of **Hermes Browser 0.2.15**, commit `c14e0d12f703f11550068cafe646614c979ac00f` (`<owner>/<repo>`).

Execution evidence and current counts are maintained separately in `docs/implementation-status.md` and `docs/final-reconciliation.md`; numeric results quoted in this plan are audit-baseline or ratification history, not a current gate claim.

The audit found a broad and useful product, but also confirmed security, correctness, privacy, reliability, CI, release, and documentation gaps. The existing green checks are not sufficient evidence of closure: the current suite has 288 passing unit tests and a passing headless live E2E run, while several negative, concurrency, filesystem, and artifact-validation cases are missing.

This document is a **plan**, not an authorization to publish, deploy, rotate credentials, or change a shared Hermes installation. Implementation should happen in reviewed branches with the regression tests landed before or alongside each fix.

### Scope rules

- Preserve the 107-tool public registry unless a change is explicitly approved as breaking.
- Prefer additive schema changes. A removed/renamed field, a new required confirmation, or a changed execution semantic needs a migration note and the contract/versioning process in `docs/capabilities.md`.
- Treat page content, captured evidence, URLs, titles, and CDP data as untrusted input.
- Enforce security at every trust boundary, including nested workflow calls and the extension itself; do not rely only on MCP-client approval.
- Fail closed for paths, schemas, redaction, keys, and ambiguous targets.
- Bound memory, disk, time, event counts, and subprocesses **before** allocation or execution.
- Test behavior and artifacts, not source-code substrings.
- Keep generated files synchronized: `server/standalone.cjs`, schemas, versions, documentation, and changelog.
- Never use real credentials, private browser profiles, or real user files in tests.

### Ratified implementation decisions

- Upload/PDF inputs require `confirm:true` and explicit `HERMES_BROWSER_INPUT_ROOT` roots. Ratified limits are 20 upload files, 50 MiB/input, 200 MiB/upload batch, 500 PDF pages, 100 attachments, 100 MiB aggregate attachments, and 100 MiB PDF output.
- Scheduler creation/resume requires fresh confirmation; persisted jobs restore as `paused` and missed jobs never fire at startup.
- SEC-09 uses explicit attached/approved tabs for arbitrary tab operations; attach-on-demand is not the default.
- SEC-07 uses the documented accidental-corruption/casual-tampering threat model without HMAC; malicious-local-tamper evidence is out of scope.
- SEC-01/SEC-03/SEC-04 use `hermes-browser-tools/2` as an explicitly approved immediate security exception, documented in `docs/migration-v2.md`. The owner subsequently extended that explicit v2 exception to REL-04, REL-06, PRIV-03, and the REL-10 recovery contract in the same unpublished changeset.
- SEC-05 residual parent-directory TOCTOU is accepted with canonical revalidation, final-component no-follow, migrated writers, and mandatory review before 0.3.0; see `docs/accepted-risks.md`.
- REL-04 requires `confirm:true` only for new/updated visual baselines and annotations; read-only comparisons are unchanged. Visual images are bounded to 16,000,000 pixels and 64 MiB decoded bytes/image and compared in a worker.
- REL-06 limits each scheduler step to 65,536 serialized JSON characters at create and restore. Invalid persisted jobs remain visible as failed/quarantined, never execute or resume, and require explicit remove/purge/migration without silently rewriting the original data.
- REL-10 accepts colocated `state.key` only with strict 0700/0600 permissions and a documented limited-protection risk. Single-writer locking is required; stale-lock compare-and-unlink and PID-reuse limitations are accepted with fail-closed cleanup/documentation. After measuring a 4.27 s event-loop stall and 2.62 GiB peak RSS on the largest fixture, the owner requires asynchronous store/consumer APIs and off-event-loop JSON/crypto before REL-10 can close.
- REL-11 permits `trusted:true` only for 1:1 corroborated browser/CDP WebSocket evidence. Page-only, uncorrelated, and all WebTransport events remain `trusted:false`. Non-secret recovery metadata is persisted in `chrome.storage.session` for worker-restart restoration.
- PRIV-03 caps download verification at 100 MiB by default and maximum; `max_bytes` may only lower the cap. Hashing is streamed and MCP cancellation propagates through polling and hashing.
- PRIV-04 POSIX 0600/0700 controls are required, but the item remains open until Windows ACL/icacls behavior is implemented and validated in CI; no Windows equivalence is claimed.
- The owner subsequently approved one **`hermes-browser-tools/3` migration for SEC-08, SEC-09, SEC-10, SEC-11, the full local SEC-13 destructive-confirmation matrix, and the REL-13 `persist:false`/`output_dir` prohibition**, retaining all 107 tools and requiring migration notes plus at least one minor-release deprecation. V3 code/tests may land on this branch now, but tagging/release is deferred until at least one minor release containing the deprecation notice has been published; these items remain rollout-open. This is a new explicit decision and does not retroactively broaden the earlier v2 exception.
- SEC-08 uses an ephemeral debugging port and a random per-launch credential enforced by a loopback-only authenticating HTTP/WebSocket broker. A token file alone is not considered enforcement because Chrome's native CDP endpoints do not authenticate callers.
- SEC-10 initially pinned `rea-agents@6.7.0`, but its dependency tree introduced 12 advisories (5 moderate, 5 high, 2 critical) and failed the required audit gate. The owner subsequently approved exact `rea-agents@7.2.0`, whose synthetic isolated install passed `npm audit --audit-level=high` with zero vulnerabilities and whose registry signatures/SLSA attestation were verified. REA capture/input reads require explicit `HERMES_BROWSER_INPUT_ROOT`; reports use output roots; `browser_rea run` requires `confirm: true`. The core retains Node `>=20`; external REA execution supports only Node `^22.23.4 || ^24.22.1 || >=26.12.1` and fails with structured `REA_NODE_UNSUPPORTED` elsewhere. For installed plugins, explicit `--apply` now installs locked production dependencies with `npm ci --omit=dev --ignore-scripts --no-audit --no-fund` after root/lock validation; dry-run never executes it, and `--skip-dependencies` provides a core-only install with structured `REA_DEPENDENCIES_MISSING` for external REA actions.
- SEC-11 uses HTTP/HTTPS URL allowlists for the affected bookmark/window/history/import surfaces, with any import exception requiring its own input-policy test and documentation. Cookie operations are bound to the attached tab origin; cross-origin operations and profile-wide clearing require explicit `confirm: true`.
- SEC-13 local confirmation, destructive-operation, installer, `--force`/`--yolo`, and token-surface hardening is approved. The full local matrix requires `confirm:true` for persistent/irreversible effects, dry-run support for every confirmation-gated tool, worst-case annotations, and fresh confirmation before restored work re-arms. The 31 transient page-action tools, `browser_evaluate`/`browser_batch`/`browser_workflow`, and 22 read-only tools remain ungated; ratified automatic retention requires no per-file confirmation. Current external Hermes client approval semantics remain unverified and open until a tested client version and result are supplied.
- REL-13 rejects the 101st recording rather than evicting user data. It also ratifies 10,000 flattened/exported bookmark entries, an 8 MiB serialized bookmark export, 1 MiB per E2E log stream, 10,000 retained E2E CDP events, explicit-deletion retention for recordings, and owned temporary-directory cleanup after 24 hours. Automatic 30-day expiry is limited to newly registered capture bundles and exact watcher-owned files; caller-selected exports and overwritten/pre-existing files remain explicit-deletion-only and that export sub-item stays open. Traces are in-memory with the separate 15-minute TTL, not file artifacts. The owner approved an additive encrypted `artifacts` registry bounded at 10,000 records, 100,000 exact files, and 16 MiB serialized JSON, with no silent eviction and fail-closed crash/registration behavior. `persist:false` combined with `output_dir` is prohibited in v3; legacy leaked records quarantine without rewrite and old unregistered files are not backfilled or deleted.
- DOC-02 records 0.2.13 as an intentionally skipped, unpublished version. Evidence: no `v0.2.13` Git tag, no GitHub release, and no identified 0.2.13 commit; adjacent published releases are 0.2.12 and 0.2.14. No historical notes may be invented. The skip must carry `0.2.13 — intentionally skipped` status and distinct `VERSION_INTENTIONALLY_SKIPPED`; build/release refusal for that tag is nonzero and occurs before notes/assets. Missing tag, tag/version mismatch, and intentionally skipped version are automatable technical states; human tag authorization remains outside automation.
- CI-03 is ratified for Ubuntu, Windows, and macOS with Chrome stable and distinct core/REA Node jobs (core 20/22/24/26; REA only on `^22.23.4 || ^24.22.1 || >=26.12.1`). Chrome 116 was not ratified and remains unproven. Actual matrix results are required before claiming support.
- Sandbox CI must remove `--disable-namespace-sandbox`, retain the Linux setuid helper, and fail unless behavioral evidence proves the sandbox active; argument absence alone is insufficient.
- CI-04 authorizes hardening without signing: reviewed action SHAs, least-privilege permissions, Dependabot, ZIP allowlists, axe-core inventory, and SBOM. Exact SHAs require separate review before application; SLSA provenance/signing is deferred. The repository is private, and docs must not expose private URLs or sensitive data.
- CI-01 requires behavioral/runtime gates with exactly one named OS-GUI exception, `browser_downloads_show`; any additional exception needs fresh ratification.
- MAIN-01 uses additive standard Core Web Vitals fields while deprecating legacy `vitals.cls/lcp/inp` semantics. Extension `browser.trace` remains a deprecated alias to the unified tracer with 50,000 events, 64 MiB, 45 s stop, and 15 min TTL. Benchmarks use warmup + 10 runs, min/median/p95/max, RSS delta, event-loop delay, active handles, and Node/platform/CPU/CI metadata; wall-clock stays diagnostic until separate thresholds are ratified.
- **Round-7 update:** the owner removed `windows-latest` from the **core** job matrix; core is now Ubuntu/macOS on Node 20/22/24/26. The REA matrix remains Ubuntu/Windows/macOS on its pinned Node versions, and live Chrome remains Ubuntu/macOS only. Windows persisted state/audit reopen remains unsupported/open under the round-6 fail-closed decision; no skip or Windows core support claim is permitted. The owner also ratified the four exact action SHAs and a local deterministic CycloneDX SBOM without SLSA/signing.
- The remaining limits in the register below are ratified for this implementation. Capture screenshots are additionally capped at 6,000,000 decoded bytes, derived from the ratified 8,000,000-base64-character bridge bound.

### Contract impact register

| IDs | Contract/compatibility impact | Required handling |
|---|---|---|
| SEC-01 | New upload confirmation and source restrictions change previously accepted calls. | Behavior-changing: migration note and explicit approval; retain the tool name and document the new required field. |
| SEC-02 | Nested calls will enforce schemas and allowlists that were previously bypassed. The direct `browser_downloads_clear` schema **already requires** `all: true`; this is not a new direct-schema requirement. | Fix the bypass and version/migrate previously accepted nested plans; add extension defense-in-depth without changing the direct contract unnecessarily. |
| SEC-03 | Paused restore and reapproval change scheduler restart semantics. | Behavior-changing: migration and user reapproval of existing jobs. |
| SEC-04 | PDF input roots, confirmation, and size limits restrict previously accepted inputs. | Behavior-changing: migration note and explicit approval. |
| SEC-05 / REL-14 | `configuredOutputRoots()` currently defaults to `[cwd, os.tmpdir()]`; resource lookup also uses cwd. | Preserve documented output-root defaults unless a separate migration is approved. Remove cwd from **resource lookup** independently; do not silently remove cwd from output roots. |
| REL-04 | New visual-baseline/annotation confirmation changes write behavior. | Ratified: explicit v2 exception in the same unpublished changeset; migration note and confirmation tests required. |
| REL-06 | The 65,536-character step bound and visible quarantine reject or latch previously accepted persisted jobs. | Ratified: explicit v2 exception; create/restore boundary tests, raw-data preservation, and migration notes required. |
| PRIV-03 | Download hashes above 100 MiB are rejected instead of read without a bound. | Ratified: explicit v2 exception; `max_bytes` is additive and lower-only, with streaming/abort/path-redaction tests. |
| REL-10 | State recovery becomes a confirmed action and store/consumer APIs become asynchronous. | Ratified: explicit v2 exception for the recovery action; async migration, health, backup, and restart tests required. |
| SEC-08 | Ephemeral authenticated CDP and stable target IDs replace fixed-port and URL/title selection behavior. | Included in the explicitly approved v3 migration; document broker/credential setup and target-ID migration tests. |
| SEC-09 | Explicit-attach enforcement can change existing tab workflows. | Included in the explicitly approved v3 migration; require an explicit attached/approved tab for arbitrary operations and record compatibility/migration tests. |
| SEC-10 | Pinned local REA execution, explicit input roots, and per-action confirmation restrict previously accepted calls. | Included in the explicitly approved v3 migration; preserve offline pinned execution and document that ambient `REA_CLI` is removed/ignored and stripped, with no runtime npx fallback. |
| SEC-11 | Cookie-origin and URL-scheme restrictions reject previously accepted inputs. | Explicitly approved for the v3 migration, with scheme/origin tests and migration notes. |
| SEC-13 | Local approval/install/token policy changes affect operational behavior. Historical evidence is mixed: `CHANGELOG.md:107` says 0.2.8 intended no per-call browser approval, while `CHANGELOG.md:101` says 0.2.9 replaced the invalid `trusted` value with schema-valid `full`. | The full local destructive-confirmation matrix is explicitly included in v3 with deferred rollout. Verify current Hermes client semantics before changing external enforcement; record the tested client version, migration/communication plan, and actual approval behavior. Do not treat either historical changelog statement as proof of current enforcement. |
| REL-13 | Prohibiting `persist:false` with `output_dir` rejects previously accepted ephemeral file-output calls; exact artifact registry adds internal metadata. | Explicitly included in v3 for the prohibition, with migration tests and legacy-record quarantine. Other REL-13 bounds are internal unless they change a public schema. |
| Other IDs | Internal correctness, reliability, test, documentation, or additive hardening changes. | No contract bump by default; regenerate affected artifacts and document any user-visible change. |

A breaking change must normally follow the repository contract: a new `hermes-browser-tools` contract version, migration notes, and the required deprecation period (at least one minor release). Contract v2 is an explicitly approved immediate exception for SEC-01/SEC-03/SEC-04 because delaying those P0 fixes would leave local-file exposure and approval bypasses open. The owner explicitly extended that exception to REL-04, REL-06, PRIV-03, and the REL-10 recovery contract within the same unpublished changeset; see `docs/migration-v2.md`. The owner subsequently approved contract v3 for the SEC-08/SEC-09/SEC-10/SEC-11 behavior changes, the full local SEC-13 destructive-confirmation matrix, and the REL-13 `persist:false`/`output_dir` prohibition, with one migration and the normal deprecation period. Future breaking changes outside those ratified sets return to the normal deprecation rule. Do not bump the contract merely for an internal bug fix.

## 2. Priority model and delivery gates

| Priority | Meaning | Exit gate |
|---|---|---|
| **P0 — stop-ship** | Local-file exposure, approval bypass, path escape, audit-integrity failure | Every P0 reproduction fails closed; no high-risk action is reachable without its intended policy check; full regression suite passes. |
| **P1 — correctness and privacy** | Broken artifacts, unreliable automation, data loss, redaction leaks, resource leaks, and scheduler job-lifecycle cancellation (REL-07) | Artifact validation, restart/concurrency tests, privacy tests, and live E2E pass. |
| **P2 — platform hardening** | CDP, REA, attach policy, in-flight abort propagation (REL-12), resource self-location, CI/release supply chain | Threat-model decisions are recorded; platform tests and release gates pass. |
| **P3 — maintainability and documentation** | Monoliths, duplicate implementations, misleading docs, flaky developer experience | Ownership is clear, docs match code, links/checks pass, and no known audit item is untracked. |

Recommended implementation order: **Lot 0 → Lot 1 (P0) → Lot 2 (P1) → Lot 3 (P2) → Lot 4 (P2/P3)**. Lots within a phase may parallelize only when they do not share the same policy module or generated artifact.

### Suggested ownership and sequencing

Effort is relative (`S`/`M`/`L`), not a calendar commitment; confirm it after the Lot 0 inventory.

| Lot | Accountable owner | Effort | Dependencies |
|---|---|---|---|
| Lot 0 — regression harness | Developer experience + security reviewer | M | Audited baseline and isolated fixtures |
| Lot 1 — P0 boundaries | Security lead + browser runtime owner | L | Lot 0; SEC-05 path primitives before SEC-01/SEC-04 callers |
| Lot 2 — P1 reliability/privacy | Browser runtime + automation owners | L | Lot 1 policy helpers; artifact fixtures from Lot 0 |
| Lot 3 — P2 platform | Security lead + Chrome/CDP owner | M–L | SEC-09 policy decision; SEC-08 target identity before tracer changes |
| Lot 4 — CI/docs/maintainability | Developer experience + release owner | M | Behavior stable from Lots 1–3; avoid mixing with the P0 rewrite |

The section 8 **Status** column records audit evidence, not implementation progress. Every remediation item starts **planned** in the implementation tracker; change that separate delivery state only with links to PR/test evidence, and never mark an item done from a documentation edit alone.

### Limits register and ratification status

The values below are **ratified for this implementation**, except the Audit row which retains existing values unchanged. New limits require boundary and limit+1 behavioral evidence; an unratified new value keeps its affected item blocked rather than shipping an unbounded qualifier such as “appropriate” or “where possible.”

| Area | Ratified bound | Basis / validation |
|---|---|---|
| Upload | 20 files (existing schema), 50 MiB/file, 200 MiB/batch | Pre-broker stat checks, canonical input roots, and extension defense-in-depth. |
| PDF | 50 MiB/input, 500 pages, 100 attachments (existing schema), 100 MiB aggregate attachments, 100 MiB/output | Real-PDF fixtures, sparse overflow fixtures, page/output helpers, and private writes. |
| Bridge | 8,000,000 characters and 8,000,000 UTF-8 bytes/response, then chunk or structured error | Keeps framed data below the 9 MiB WS payload limit, including multibyte content; unrelated pending commands remain usable. |
| Capture | 100 MiB total, 500 scripts, 100 source maps, existing body/DOM limits; 6,000,000 decoded screenshot bytes derived from 8,000,000 base64 characters | Incremental budgets, bounded renderer serialization/BYOB reads, malicious-page fixtures, and cleanup on overflow. |
| Visual diff | 16,000,000 pixels, 64 MiB decoded bytes/image, and 64 MiB encoded input/image | Header/stat checks before decode/allocation; two inputs plus diff covered in a bounded worker. |
| Scheduler | 100 jobs (existing), 50 steps/job, 65,536 serialized JSON characters/step at create and restore | Exact UTF-16 boundary tests; invalid persisted records remain visible/quarantined with raw-data preservation. |
| Recorder | 100 recordings, 50 steps/recording; the 101st is rejected, never evicted; 50 ms persistence debounce | Test exact limit/limit+1, visible legacy overflow, flush/close/stop/dispose, crash-window disclosure, and restart behavior. |
| Watcher | 10,000 deduplication keys, 10,000 events, and 10,000 exact retention-file inventory entries per watcher | Bounded LRU/ring storage and long-running tests; inventory overflow quarantines/degrades and disables that watcher’s retention without silent slicing or provenance loss. |
| Broker | 1,000 pending requests; existing 15 s command/45 s heartbeat defaults | Backpressure, timeout, actual command-response heartbeat, and responsiveness tests. |
| Bridge handshake | 1,000 unauthorized handshakes and existing 15 s authentication timeout; close 1013 at cap before challenge | Nonce/HMAC proof, replay rejection, slot release on settlement, and exact cap/limit+1 tests. |
| Workflow locks / cancellation | 256 idle tab-lock entries per runner, 60 s idle eviction, 250 ms abort grace | Busy entries may transiently exceed 256 to preserve per-tab serialization; idle eviction returns under the cap. Test overflow, eviction, abort, and honest `stillRunning`. |
| Download verification | 100 MiB default and maximum; optional `max_bytes` may only lower it | Pre-stat and mid-stream enforcement, bounded chunks, abort, and path-free errors. |
| Bookmarks | 10,000 flattened/exported entries and 8 MiB serialized export | Test exact limit/limit+1 and structured overflow before unbounded allocation. |
| E2E diagnostics | 1 MiB per log stream, 10,000 retained CDP events, 8 MiB direct-CDP event tail, 9 MiB stdout framing buffer, 64 KiB `/api/echo` body, 30 min global watchdog with exit code 3, and 6000 ms managed-stop MCP timeout (5000 ms launcher + 1000 ms transport) | Preserve legitimate 8 MiB bridge frames; test bounded buffers, dynamic ports, occupied-port recovery, watchdog, honest stop, and exact boundaries. |
| Retention | New registered capture bundles and exact watcher-owned files expire after 30 days; caller-selected/overwritten exports and recordings require explicit deletion; traces use the separate 15 min in-memory TTL; owned temporary directories become eligible after 24 h; activity scan depth 32 and 100,000 entries, failing closed above either bound | Exact registered files only, non-recursive unlink, identity/UID/root/symlink checks; test fresh/expired/foreign/lookalike/unverifiable fixtures and crash windows; ordinary unlink is not secure erasure. |
| Artifact registry | 10,000 artifact records, 100,000 exact files total, 16 MiB serialized registry JSON | No silent eviction; overflow globally disables registry retention and new registrations pending explicit confirmed recovery. Prune only records whose files are all confirmed removed/ENOENT; post-side-effect overflow reports `retention_registered:false` and retains the artifact. |
| Tracing | 50,000 events plus 64 MiB captured data, 1 MiB target-discovery body, and 32 retired-session tombstones | Enforce event/byte/body bounds, exact drop accounting, bounded tombstones, and TTL cleanup. |
| CDP / tracing time | 3 s target discovery, 5 s page connect, 20 s performance-command default/60 s maximum, 60 s axe, 45 s trace stop, 15 min trace TTL | Test timeout, late response, and TTL cleanup on supported Chrome. |
| CDP launch | Ephemeral port plus random per-launch credential enforced by a loopback-only authenticating HTTP/WebSocket broker; 4096-byte credential file; 1000 ms SIGTERM grace and 5000 ms total stop deadline | Test proof before credential disclosure, missing/wrong credentials, non-loopback refusal, unique credentials, stable target IDs, actual-exit supervision, and honest `stopped:false` on timeout. |
| Installer / Windows ACL | ZIP 32 MiB, 16 MiB/entry, 128 MiB total uncompressed, 4096 entries, 256 MiB/asset, 1 MiB manifest; `icacls` command timeout 10 s | Validate in memory before extraction/deletion; reject traversal/symlinks and unexpected ACL identities; real Windows CI evidence remains required. |
| Audit | Existing 1 MiB/file and 10 archives, unchanged | Test rotation and retention without breaking chain verification. |

### Accepted-risk register

A platform or library limitation does not close an item by itself. Before closure, record the ID, affected platforms, threat, rationale, compensating controls, accountable owner, review/expiry release, and verification evidence. Phrases such as “where supported,” “where practical,” and “where possible” are not acceptance criteria: implement the control, obtain an explicit accepted-risk decision, or keep the item blocked.

## 3. Lot 0 — Regression harness and baseline (mandatory first)

### Tasks

1. Create a remediation branch from the audited commit; do not reuse a published release tag.
2. Add a traceability test, fixture, or policy-decision record for every item in section 8. Each test must link to its ID in a comment or test name; policy items must link to the decision record instead.
3. Build isolated fixtures using temporary directories, fake brokers, fake CDP sockets, and synthetic PNG/PDF/files. Never use a real token, SSH key, cookie database, or user profile.
4. Record the baseline commands and results before changing behavior:

   ```bash
   npm run check
   npm test
   npm run validate:manifest
   npm audit --audit-level=high
   npm run test:live:headless
   ```

5. Add negative tests for the current audit reproductions first. They are expected to fail before the corresponding fix; do not weaken them to make the suite green.
6. Inventory the current tool schemas, annotations, confirmation behavior, output roots, and persistence formats so compatibility impacts are explicit.

### Acceptance criteria

- Every P0/P1 item has at least one behavioral regression test.
- Tests cover concurrent calls, malformed nested parameters, paths outside roots, symlinks, invalid artifacts, restart recovery, and sensitive-output permissions.
- The baseline and the new expected-failure list are documented in the remediation PR.

## 4. Lot 1 — P0 security and approval boundaries

### SEC-01 — Confine `browser_upload`

**Files:** `src/browser-tools.mjs`, `src/path-policy.mjs`, `extension/background.js`, `src/recorder.mjs`, tool documentation and security documentation.

**Required changes**

- Introduce a distinct **input-file policy**; do not reuse output-only roots implicitly.
- Require an explicit user-granted allowlist for upload sources and `confirm: true` for each upload or a clearly scoped batch.
- Reject sensitive locations and symlink escapes in both server and extension defense-in-depth layers.
- Change annotations to reflect the sensitive/external side effect.
- Redact or omit local paths from recordings, audit previews, errors, and returned metadata.
- Keep a small, explicit fixture upload path working for legitimate automation.

**Tests:** outside-root path, sensitive path, dangling symlink, missing confirmation, excessive file count/size, recording redaction, allowed temporary fixture, and live upload regression.

### SEC-02 — Validate and constrain every nested tool call

**Files:** `src/browser-tools.mjs`, `src/workflow.mjs`, `src/recorder.mjs`, `src/scheduler.mjs`, `extension/background.js`, `tests/workflow-concurrency.test.mjs`, `tests/dry-run-tools.test.mjs`.

**Notation:** `browser_downloads_clear` is the public MCP registry tool name; `browser.downloads_clear` is the bridge/extension method name. The audit reproduction nested the MCP tool with `{}` and observed the bridge method receive `{}`.

**Required changes**

- Route nested calls through one dispatcher that performs `inputSchema.safeParse` (or the equivalent schema validation) before invoking a handler.
- Apply explicit allowlists for manual workflows, recordings, and scheduled jobs. Exclude recursive workflows, control-plane operations, REA execution, arbitrary upload, and other high-risk actions unless separately approved.
- Bind the target tab **after** merging parameters; never allow `params.tab_id` to change the locked target.
- Propagate cancellation and approval context through nested calls.
- Preserve dry-run behavior for nested calls and prove that it cannot be bypassed.
- Add extension-side validation for destructive commands, starting with `browser.downloads_clear` requiring `all: true`; do not rely exclusively on server schemas.
- Reject unknown actions during both dry-run and real execution, and validate restored recordings/jobs with the same rules.

**Tests:** the audit’s nested MCP `browser_downloads_clear` with `{}` reaching bridge method `browser.downloads_clear` with `{}`, tab-ID override, invalid nested types, missing refinements, unknown/recursive actions, nested dry-run, same-tab concurrency, and scheduler-restored malicious steps.

### SEC-03 — Make scheduled execution an explicit approval boundary

**Files:** `src/scheduler.mjs`, `src/browser-tools.mjs`, `src/state-store.mjs`, scheduler tests and usage documentation.

**Required changes**

- Require confirmation when creating a job and display its normalized action list before activation.
- Restore persisted jobs as `paused` by default; require an explicit resume after restart.
- Do not immediately fire missed one-shot jobs or past-due recurring jobs during server startup.
- Apply the SEC-02 allowlist and schema validation to restored jobs.
- Record who/when a job was approved and make cancellation visible in status and audit events.

**Tests:** restart with past-due jobs, recurring jobs, paused resume, unauthorized action rejection, and confirmation/audit behavior.

### SEC-04 — Apply input policy and resource limits to PDF tools

**Files:** `src/browser-tools.mjs`, `src/path-policy.mjs`, PDF tests, `docs/tools.md`, `docs/security-and-privacy.md`.

**Required changes**

- Resolve every source PDF, merge input, and attachment through an input-path policy before reading.
- Add explicit confirmation for attachments and sensitive source files.
- Set file-size, page-count, attachment-count, and output-size limits; reject oversized files by filesystem metadata before `readFile`, and enforce parser-level bounds at the earliest available boundary. If a library cannot provide a pre-parse page count, record an accepted-risk decision and enforce the page limit immediately after parsing before further allocation.
- Validate the output path **before** requesting `Page.printToPDF` or doing other side effects.
- Use streaming for hashing and bounded buffers capped by the ratified PDF input/output limits for loading; measure peak allocation with the largest accepted fixture.
- Keep valid PDF merge/split/outline/attachment behavior covered by real-PDF tests.

**Tests:** the audit’s outside-root secret attachment must be rejected; oversized and malformed files must fail without excessive allocation; valid fixtures must still round-trip.

### SEC-05 — Repair canonical path handling and write confinement

**Files:** `src/path-policy.mjs`, all output/input callers, `tests/path-policy.test.mjs`, `tests/path-policy-integration.test.mjs`.

**Required changes**

- Fix the reversed missing-path suffix logic in `realpathDeep`.
- Resolve the nearest existing parent correctly and append missing components in their original order.
- Reject dangling symlinks and symlink escapes, including a symlink in the final component.
- Separate read roots from write roots and make the allowed roots explicit for sensitive operations, while preserving documented output defaults unless a migration is approved.
- Avoid check-then-write races with no-follow/atomic file opening on POSIX and the ratified Windows equivalent. On any platform where this cannot be enforced, record an accepted-risk decision and mitigate the remaining local-attacker limitation.
- Return and use one canonical path consistently; do not mix unresolved `path` and `realPath` accidentally.
- Apply the same symlink/mode discipline to token, state, audit, and key directories.

**Tests:** nested nonexistent paths, existing files/directories, parent and final symlinks, dangling links, relative paths, configured roots, overwrite rules, and portable Windows behavior.

### SEC-06 — Serialize audit writes and rotations

**Files:** `src/audit-log.mjs`, `src/browser-tools.mjs`, `tests/audit-log.test.mjs`.

**Required changes**

- Replace the unchanged `const queue = Promise.resolve()` with a real mutex or a reassigned promise chain.
- Serialize record, rotation, and integrity-sensitive state transitions; ensure errors do not permanently poison the queue.
- Keep sequence numbers, `prev_hash`, `lastHash`, byte counts, and file rotation consistent under parallel tool calls.
- Do not synchronously re-read the whole log on every status/list operation; cache verified head/sequence metadata and test behavior with the largest ratified log/archive fixture. Any compatibility exception requires an accepted-risk entry with a measured latency bound.

**Tests:** dozens/hundreds of parallel records, parallel workflow steps, rotation during writes, restart during recovery, and verification after every run.

### SEC-07 — Define and enforce the audit threat model

**Files:** `src/audit-log.mjs`, key/configuration documentation, audit tests, `docs/security-and-privacy.md`.

**Required changes**

- Check first-record linkage, contiguous sequence numbers, duplicate/out-of-order records, prefix/suffix truncation, and archive continuity.
- Ratify whether truncation detection is required. If yes, anchor the expected head outside the mutable log; if no, record an accepted-risk decision and document the undetected truncation cases.
- Ratify whether malicious-local-tamper detection is required. If yes, use HMAC/signatures with a key outside the audit directory or an OS keychain; if no, record an accepted-risk decision and document that the chain detects accidental corruption only, not a determined writer.
- Do not claim “tamper-proof” merely because SHA-256 hashes are present.

**Tests:** deleted first/last records, reordered records, recomputed hashes, archive deletion, and concurrent verification.

### P0 exit review

A reviewer must be able to rerun every original P0 reproduction and observe a safe rejection or a correctly constrained result. No P0 item may be closed only by a documentation edit.

## 5. Lot 2 — P1 correctness, privacy, and reliability

### REL-01 — Write real screenshot bytes and validate evidence

**Files:** `src/capture-case.mjs`, `tests/capture-case.test.mjs`, `scripts/live-e2e.mjs`, `docs/capture-and-rea.md`.

- Decode screenshot base64 with `Buffer.from(data, "base64")` before writing.
- Validate PNG/JPEG/WebP signatures and MIME consistency.
- Replace the test that currently expects base64 text with binary assertions.
- Make live E2E open/decode captured images rather than checking only file presence.
- Record screenshot byte sizes and hashes from the actual bytes.

### REL-02 — Make capture bounds real and align re-fetch behavior

**Files:** `src/capture-case.mjs`, `src/browser-tools.mjs`, capture tests, `docs/capabilities.md`, `docs/capture-and-rea.md`.

- Cap total HTML, script count, per-script bytes, source-map bytes, screenshot bytes, and total bundle bytes **during** capture, not only after all files are written.
- Abort cleanly and remove temporary data when a budget is exceeded.
- Either remove page-side re-fetching of script bodies/source maps or make it a separate, explicit opt-in with a clear network/credential warning.
- Correct the “never re-fetched” documentation to match the chosen behavior.
- Add malicious-page fixtures with many scripts, huge DOM, large maps, and oversized screenshots.

### REL-03 — Fix `browser_visual_diff` path handling

**Files:** `src/browser-tools.mjs`, `tests/visual-diff.test.mjs`.

- Use `current.realPath` consistently for `current_path` reads and copies.
- Add tests for existing baseline + existing current file, new baseline from `current_path`, annotations, and invalid images.
- Keep the no-`current_path` live capture path covered as a separate case.

### REL-04 — Add visual-diff confirmation and resource budgets

**Files:** `src/browser-tools.mjs`, visual-diff tests and tool documentation.

- Align implementation with the documented confirmation requirement for baseline updates and annotations.
- Reject excessive image dimensions/bytes before decode and before `Buffer.alloc(width * height * 4)`.
- Move CPU-heavy pixel comparison off the MCP event loop or use a bounded worker.
- Ensure temporary files and annotations have explicit private permissions and cleanup on every error path.

### REL-05 — Prevent oversized bridge messages and broker-wide failures

**Files:** `extension/background.js`, `server/server.mjs`, `src/bridge-broker.mjs`, `src/browser-tools.mjs`, bridge/PDF/bookmark tests.

- Add extension-side size limits for PDF, bookmark trees, and every other large response, with a safety margin below the WebSocket payload limit.
- Prefer chunked transfer for legitimately large artifacts; otherwise return a structured error without dropping the socket.
- Bound broker pending requests and apply backpressure/rate limits.
- Make heartbeat measure actual responsiveness rather than resetting indefinitely on any inbound message.
- Test that one oversized response does not reject unrelated pending commands.

### REL-06 — Correct scheduler persistence filtering

**Files:** `src/scheduler.mjs`, `tests/scheduler-persistence.test.mjs`, `tests/scheduler-tools.test.mjs`.

- Filter `persist: false` jobs in every write path, especially job creation.
- Validate restored job step counts, parameter sizes, statuses, and timestamps.
- Add mixed ephemeral/persistent jobs and restart tests.

### REL-07 — Make scheduler job-lifecycle cancellation honest

**Files:** `src/scheduler.mjs`, `src/workflow.mjs`, scheduler/workflow tests.

- Latch cancellation for running jobs and check it before every post-run transition and re-arm.
- Mark cancellation as requested immediately, keep the job `running` until the active execution actually settles, then transition it to `cancelled` without re-arming.
- Define behavior for delete/purge during an active run and prevent orphaned timers.
- Test cancel during a deferred run, recurring jobs, and restart after cancellation; assert both the final state and the absence of later execution.
- REL-07 owns scheduler job state and re-arm prevention only. Actual in-flight abort-signal propagation is REL-12/P2; do not report an action as aborted when only its scheduler state changed.

### REL-08 — Repair watcher error accounting

**Files:** `src/watch.mjs`, watcher tests.

- Use a reachable error threshold and cumulative consecutive-error accounting; do not reset the counter after each poll.
- Distinguish consecutive failures from total failures and expose the reason in status.
- Test permanent DOM/network/console/screenshot failures and recovery after a transient failure.

### REL-09 — Centralize watcher cleanup

**Files:** `src/watch.mjs`, `extension/background.js`, watcher tests.

- Use one idempotent cleanup routine for explicit stop, duration, max-events, errors, server shutdown, and tab detach.
- Remove broker listeners, timers, extension event streams, and CDP interception state on every path.
- Roll back watcher insertion if startup fails.
- Bound `seenNetwork`/`seenConsole` with an LRU/ring policy and test long-running watchers.

### REL-10 — Fail safely on state corruption and key changes

**Files:** `src/state-store.mjs`, state/scheduler/recorder/watcher persistence tests, security documentation.

- Do not silently turn a decrypt failure into an empty active collection. Preserve the corrupt file, surface a clear error, and require an explicit recovery action.
- Distinguish wrong key, unsupported version, malformed JSON, and authentic corruption.
- Move the key to an external secret store/OS keychain on each supported platform. If a platform cannot provide one, record an accepted-risk decision and document that colocated `state.key` provides limited protection only.
- Add inter-process locking or single-writer enforcement and move synchronous encryption/writes off the event loop. If a synchronous compatibility path remains, record an accepted-risk decision with a measured event-loop-delay bound and test that bound under the largest ratified state fixture.
- Test wrong keys, corrupted files, concurrent writers, restart, and recovery without silent data loss.

### REL-11 — Restore WebSocket/WebTransport interception cleanly

**Files:** `extension/background.js`, `extension/ws-interceptor.mjs`, `tests/ws-interceptor.test.mjs`, live interception fixtures.

- Save original constructors, methods, listeners, and page state before wrapping.
- Inject and execute a restoration routine on clear/remove/uninstall/detach, including already-loaded pages.
- Remove new-document scripts, bindings, timers, and transformed streams.
- Prevent page scripts from forging trusted evidence events; use an isolated channel or authenticate event origin/session.
- Test clear/remove followed by new WebSocket/WebTransport connections without navigation.

### PRIV-01 — Make redaction fail closed and measurable

**Files:** `extension/helpers.mjs`, `src/bridge-core.mjs`, `src/audit-log.mjs`, redaction fuzz tests, all metadata-returning tools.

- Cover plain `token`, session headers, malformed URLs, encoded names/values, nested bodies, and unknown formats.
- Return a safe placeholder or omit unparseable sensitive input instead of returning it unchanged.
- Centralize URL/header/body redaction so tools cannot accidentally bypass it.
- Add property-based tests asserting both bounds and non-disclosure, not merely “returns a string.”
- Treat redaction as best-effort defense-in-depth and document that screenshots/source maps may remain sensitive.

### PRIV-02 — Remove raw metadata leaks

**Files:** `extension/background.js`, `src/browser-tools.mjs`, `src/runtime-trace.mjs`, related tests.

- Redact URLs in emulation, window creation, tracing, errors, and every returned tab/window object.
- Sanitize filesystem errors so absolute paths and sensitive filenames are not exposed unintentionally.
- Audit resources, prompts, logs, and audit previews for the same leaks.
- Add regression fixtures containing credentials and secret query parameters in titles, URLs, and errors.

### PRIV-03 — Stream download verification and sanitize path errors

**Files:** `src/browser-tools.mjs`, download tests, `docs/tools.md`.

- Hash downloads with `createReadStream` rather than whole-file `readFile`.
- Do not return the local download path in metadata or errors.
- Add size limits and cancellation to the polling/hash operation.
- Test completed, interrupted, missing, oversized, and unreadable downloads without exposing absolute paths.

### PRIV-04 — Enforce private permissions on sensitive outputs

**Files:** `src/browser-tools.mjs`, `src/watch.mjs`, `src/capture-case.mjs`, export/PDF writers, filesystem tests.

- Force `0600` files and `0700` directories for bookmarks/history exports, PDFs, watcher output, captures, and annotations, independent of umask.
- Use atomic private writes and test modes explicitly on POSIX. On Windows, remove inherited access and test with `icacls` that only the approved owner/system identities retain read/write access; if the supported filesystem cannot enforce this, record an accepted-risk decision rather than claiming equivalence.
- Verify permissions after create, overwrite, rotation, and error recovery, not only on the happy path; test every supported filesystem at create and overwrite.

### P1 exit review

- Every REL-01 through REL-11 and PRIV-01 through PRIV-04 row links to behavioral test evidence and an allowed-operation control; documentation-only closure is prohibited.
- Run the original audit reproductions and require the safe result: decodable artifacts, correct paths, persisted-job filtering, latched cancellation, watcher auto-stop/cleanup, explicit state-corruption errors, restored constructors, non-disclosing redaction/errors, streamed hashing, and private output permissions.
- Test every ratified resource bound at the exact limit and one unit above it; verify rejection/cleanup occurs before the prohibited allocation or write.
- Run at least 100 watcher start/stop/auto-stop/start-failure cycles and assert zero remaining broker listeners, extension listeners, timers, or dead watcher entries after each cycle.
- Run permission checks after create/overwrite/rotation/error recovery on POSIX and the ratified Windows ACL checks; run redaction fuzzing with secret canaries and require zero canary disclosures.
- Run restart/concurrency stress tests and the complete live E2E. A passing test that only checks file existence is not sufficient for REL-01/REL-02/PRIV-03/PRIV-04.

## 6. Lot 3 — P2 platform and trust hardening

### SEC-08 — Harden browser-level CDP

**Files:** `scripts/chrome-launch.mjs`, `src/browser-remote.mjs`, `src/runtime-trace.mjs`, `src/launcher.mjs`, launcher/CDP tests and security docs.

- Use an ephemeral debugging port and a per-launch credential enforced by a tightly scoped, loopback-only authenticating HTTP/WebSocket broker. Prevent bypass through a separate unauthenticated native CDP TCP endpoint (for example with `remote-debugging-pipe` where supported); if that bypass cannot be removed on a supported platform, keep SEC-08 open with an explicit residual rather than claiming the broker alone solves it.
- Pass stable target IDs from the extension instead of matching by URL/title.
- Reject ambiguous or stale targets and close sessions on error/timeout.
- Document and restrict `CHROME_EXTRA_ARGS`; prevent accidental exposure such as non-loopback debugging or disabled sandboxing.
- Validate behavior on supported Chrome versions, including default-profile remote-debugging restrictions, before claiming compatibility.

### SEC-09 — Resolve the tab-attach policy explicitly

**Files:** `extension/background.js`, `src/bridge-core.mjs`, `src/browser-tools.mjs`, usage/security docs, attach/detach tests.

Recommended default: require an explicit attached/approved tab for arbitrary tab operations; allow attach-on-demand only through a narrowly scoped, confirmed `browser_select_tab` flow. The Lot 3 policy record must choose one model before implementation; backward compatibility is an explicit decision, not an implicit exception.

- Apply the policy to close, close-many, group/ungroup, navigate, evaluate, upload, and browser-level operations.
- Produce an operation-by-operation attach matrix naming the enforcement point, required confirmation, and regression test for every tab operation. Enforce `requireAttached`/`assertAttachedTab` consistently, or document and approval-gate the intentional attach-on-demand model.
- Test unattached tabs, ambiguous tabs, detach during an action, and duplicate tab IDs across profiles; every matrix row must have a passing behavioral test or an approved policy exception.

### SEC-10 — Remove runtime REA supply-chain and path ambiguity

**Files:** `package.json`, `package-lock.json`, `src/rea.mjs`, `scripts/capture-rea-*.mjs`, `src/browser-tools.mjs`, REA tests/docs.

- Verify REA package ownership and provenance, then ship a pinned local dependency installed through the lockfile instead of runtime `npx -y`. Test the pinned path with network access blocked to prove that execution does not fetch code at runtime.
- The owner approved no external-CLI exception: execution uses only exact locked `rea-agents@7.2.0`; ambient `REA_CLI` is removed/ignored and stripped, and runtime `npx` is not a fallback. Display the exact pinned executable/arguments and preserve the reviewed version/integrity evidence.
- Apply input/output path policy to capture, REA, index, report, and output paths; test allowed fixtures and outside-root/symlink rejection at every entry point.
- Document `REA_CLI` as removed/ignored, and test that untrusted workflow/recorder/scheduler parameters and ambient environment values cannot select an executable or alter child-environment policy.

### SEC-11 — Restrict cookie and URL scopes

**Files:** `src/browser-tools.mjs`, `extension/background.js`, `extension/helpers.mjs`, cookie/bookmark/window tests.

- Validate cookie domain/path/origin against the attached tab or require explicit cross-origin confirmation.
- Apply the same origin check to cookie clearing and storage operations.
- Replace generic `z.string().url()` with scheme allowlists for bookmarks, windows, history, and imports; reject `javascript:`, `data:`, and other active content. Any exception requires a separately reviewed feature decision, scheme-specific tests, and documentation.
- Test Chrome’s actual enforcement as well as application-level validation, including direct, nested, restored, and imported calls; application rejection must not depend on Chrome version behavior.

### SEC-12 — Move sensitive evaluation out of the page main world

**Files:** `extension/background.js`, `extension/storage-kv.mjs`, `src/runtime-trace.mjs`, storage/cookie/accessibility tests.

- Use the existing isolated-world mechanism for storage KV, cookie fallback, axe injection, and every other sensitive evaluation on each supported Chrome version. If a specific API cannot run there, disable that path or record an accepted-risk decision; do not silently fall back to the main world.
- Do not expose trusted bindings or secrets to page scripts.
- Test monkey-patched page globals and forged binding calls on every supported Chrome version; require rejection or evidence authentication in each case.

### SEC-13 — Align approval, install, and token surfaces

**Files:** `plugin.json`, `scripts/sync-installed-plugin.mjs`, `scripts/install-official.mjs`, `scripts/install-release.mjs`, `server/server.mjs`, `extension/options.js`, security docs.

- Reconcile the historical approval claims before editing policy: `CHANGELOG.md:107` says 0.2.8 changed trust so browser tools would not require per-call approval; `CHANGELOG.md:101` says 0.2.9 replaced the invalid `trusted` value with schema-valid `full`. These entries establish historical intent only. Verify and record current Hermes client enforcement for each supported client version in section 9.
- Inventory every destructive tool and enforce a consistent local confirmation/annotation/dry-run policy across direct, nested, restored, and scheduled calls; do not rely solely on `trust: "full"` or an external client.
- Remove or explicitly justify the `--yolo` verification path and align it with the verified client semantics and actual documentation. Until that verification lands, do not claim either that the plugin auto-approves or that it never does.
- Review the `--force` install flow and make scanner bypasses impossible without documented review; test that an unreviewed scanner finding blocks installation.
- Minimize `/healthz` disclosure. Inventory token exposure in logs, DOM, clipboard, process listings, and handshake messages; eliminate each exposure or record an accepted-risk decision naming the exact exposed field, recipient, and retention.
- Validate release manifests and installer paths before recursive deletion/extraction; test latest-release download URLs, archive traversal, symlink entries, and deletion-root mismatch cases.

**Tests:** a destructive-operation matrix covering every direct/nested/scheduled path, current-client approval tests with the tested Hermes version recorded, installer scanner-bypass/negative fixtures, and token-canary checks for every inventoried exposure surface.

### REL-12 — Repair tracing, cancellation, and long-running operations

**Files:** `src/runtime-trace.mjs`, `src/workflow.mjs`, `src/browser-tools.mjs`, `server/server.mjs`, `src/recorder.mjs`, related tests.

- Separate CDP discovery/connect timeouts from per-command timeouts and apply the ratified **CDP / tracing time** row in section 2, including explicit axe and trace-stop deadlines; test each deadline with a deferred response and a late response.
- Add the ratified trace-session TTL/auto-stop and byte-based as well as event-based bounds; test expiry while idle and during an active command.
- Consolidate the duplicate extension/server tracing implementations and clean up profiling/tracing on detach.
- Propagate MCP cancellation through workflow, replay, capture, visual diff, downloads wait, CDP requests, and subprocesses. REL-12/P2 owns this in-flight abort propagation; REL-07/P1 owns scheduler job state only.
- Make workflow timeout/cancel semantics honest: an in-flight action must either be aborted or explicitly reported as still running while its lock is held. If a transport cannot abort, record an accepted-risk decision and test the honest status/lock behavior.
- Evict unused tab-lock entries and avoid module-global lock leakage between independent runners.

### REL-13 — Bound remaining resource and cleanup paths

**Files:** `src/recorder.mjs`, `src/capture-case.mjs`, `src/browser-tools.mjs`, `src/bridge-broker.mjs`, `src/cleanup.mjs`, `scripts/live-e2e.mjs`.

- Cap recorder count using the ratified recorder limit and debounce/async-persist recordings instead of rewriting all state synchronously per step; reject the 101st without eviction, keep legacy overflow visible, and test limit, limit+1, flush, and restart.
- Bound bookmark flattening, broker pending maps, log buffers, E2E logs, and temporary artifacts with named values in the limits register; test each at its exact boundary and one unit above it.
- Narrow cleanup prefixes and verify ownership/age before deleting temporary directories; include visual-diff temporary directories and prove that lookalike-prefix, foreign-owner, and too-new directories survive.
- Add a global E2E watchdog and dynamic port allocation for all test servers; test an occupied port and a hung fixture to prove both behaviors.
- Define retention/deletion for recordings, captures, traces, watcher output, exports, and temporary artifacts. Use the ratified encrypted exact-file registry for new captures and watcher-owned files, non-recursive unlink, strict restore quarantine, and no backfill. Prohibit `persist:false` with `output_dir` in v3 and quarantine leaked legacy records. Caller-selected/overwritten exports remain explicit-deletion-only and that sub-item stays open; traces use the in-memory TTL. Test expired-item deletion and crash/registration windows, and document that ordinary unlink is not secure erasure; if secure erasure is required but unavailable, record an accepted-risk decision rather than claiming it.

### REL-14 — Self-locate runtime resources

**Files:** `server/server.mjs`, `src/browser-tools.mjs`, `src/capture-case.mjs`, `src/rea.mjs`, `scripts/chrome-launch.mjs`, package-layout tests.

- Resolve `extension/`, `vendor/`, `scripts/`, and plugin roots from `import.meta.url` or an explicit validated plugin root, not the caller’s arbitrary cwd.
- Preserve the documented `[cwd, os.tmpdir()]` output-root defaults unless a separate migration is approved; remove cwd only from implicit **resource lookup**, not silently from output policy.
- Test standalone startup and tool discovery from a different working directory.

### Lot 3 exit review

- Record an approved threat-model/policy decision for SEC-08 through SEC-13 and REL-12 through REL-14. Every accepted risk has the complete register entry defined in section 2; an unwritten decision keeps the item open.
- Prove CDP negative behavior: missing/wrong credentials and non-loopback or sandbox-disabling launch arguments are rejected, and duplicate URL/title targets cannot select the wrong stable target ID.
- Execute every row of the SEC-09 attach matrix for attached, unattached, ambiguous, detached-during-action, and duplicate-ID cases; require the policy-selected result in each cell.
- Run the pinned REA path with network access blocked and require identical successful fixture output; run cancellation tests with deferred CDP/subprocess work and require either confirmed abortion or an honest still-running state with the lock held until settlement.
- Test trace TTL and every ratified resource bound at the boundary and one unit above it; verify cleanup of foreign/lookalike directories does not occur and standalone startup/tool discovery succeeds from at least two different working directories.
- Current local Lot 3 evidence is 1720/1720 unit tests, 150/150 capability checks, clean manifest/docs/schema/bundle/audit gates, and 76 PASS / 0 FAIL in real hostile Chromium 159 with natural exit and unchanged canaries (`docs/implementation-status.md`). This does not close the non-exhaustive attach cross-product, real OS/Chrome/default-profile matrix, external Hermes client behavior, explicit REL-10/REL-11/REL-13 residuals, or deferred v3 rollout.

## 7. Lot 4 — CI, release, documentation, and maintainability

### CI-01 — Replace textual assurance with behavioral evidence

**Files:** `scripts/expected-tools.mjs`, `scripts/check-tool-coverage.mjs`, `scripts/capability-check.mjs`, `scripts/check-tool-docs.mjs`, `scripts/live-e2e.mjs`, meta-tests.

- Record the set of tools actually invoked by live E2E and diff it at runtime against the canonical registry.
- Keep explicit OS-GUI exceptions, but report them separately from executed coverage.
- Replace source-substring capability/docs checks with schema, behavior, link, and artifact validation.
- Remove meta-tests that merely regex other tests/source files; retain only checks that exercise behavior.

### CI-02 — Fix build and release gates

**Files:** `package.json`, `scripts/verify.mjs`, `.github/workflows/test.yml`, `.github/workflows/release.yml`, `scripts/check-standalone-bundle.mjs`.

- Run bundle freshness before any build that could overwrite the committed artifact.
- Make `npm test` and `npm run verify` non-tautological and document their exact coverage.
- Require static checks, dependency audit, manifest validation, unit tests, schema/docs checks, and blocking live E2E before release assets are created.
- Align tag/changelog verification with the documented release command and exercise `--tag` in the tagged-release dry-run; test that a missing, mismatched, or unapproved tag fails before assets are created.
- Rebuild and verify `server/standalone.cjs` after every source change; prove the freshness gate fails against an intentionally stale bundle fixture before running any build.

### CI-03 — Reduce flakiness and expand the support matrix

**Files:** `.github/workflows/*`, `scripts/live-e2e.mjs`, `scripts/ci-chrome.mjs`, `tests/perf-budget.test.mjs`, package test scripts.

- Test the minimum and current LTS Node versions and each intended OS/Chrome combination in CI; remove or explicitly mark unsupported any combination that does not run, and align support claims with the actual matrix.
- Allocate all ports dynamically and add a global watchdog; test with an occupied port and a deliberately hung fixture.
- Replace wall-clock/pixel-only assertions with deterministic state/postcondition checks. Any genuinely visual assertion that remains needs a documented threshold, repeated-run evidence, and an explicit quarantine/accepted-risk decision.
- Run the Windows jobs without shell-glob or `/bin/sh`-only assumptions; any unchanged platform-specific script needs an accepted-risk entry and a tested alternative.
- Make scanner allowlists identity-based rather than dependent on a workflow line number; test that moving a line does not change the decision and that a different identity is rejected.
- Rework the setuid/namespace-sandbox CI setup with the security owner; do not silently weaken the sandbox to make tests pass, and test that the intended sandbox remains active.

### CI-04 — Harden release and installer supply chain

**Files:** `.github/workflows/*`, `scripts/build-release.mjs`, `scripts/install-release.mjs`, `scripts/install-official.mjs`, `scripts/release-notes.mjs`, dependency configuration.

- Pin GitHub Actions to reviewed commit SHAs and scope `permissions` to the minimum per job.
- Add an SBOM and reviewed provenance metadata; checksums downloaded from the same source are not a signature. SLSA provenance/signing is deferred by the latest ratification and must not be claimed as implemented.
- Use explicit extension/skill file allowlists rather than zipping arbitrary local files.
- Validate manifest versions, asset names, paths, and archive entries before installation or recursive deletion.
- Add Dependabot/Renovate and keep runtime-fetched tools out of the unaudited path.
- Inventory vendored code, including axe-core, with origin, version, license notice, local modifications, and update path; include the inventory in the SBOM and verify redistribution notices. This is a provenance/license check, not an asserted violation.
- Derive release notes from `release.json` rather than hardcoded skill names, and test that the generated skill/install commands match that metadata.

### DOC-01 — Synchronize every user-facing claim

**Files:** `README.md`, `docs/*.md`, `CONTRIBUTING.md`, `SECURITY.md`, `skills/hermes-browser/*`.

Update all affected claims, including:

- actual live coverage versus referenced coverage;
- capture re-fetching, bounds, screenshot format, and sensitivity;
- upload/PDF/REA path and approval rules;
- attach-on-demand versus explicit attach;
- confirmation and dry-run behavior for every destructive tool;
- CDP requirements, target selection, `CHROME_EXTRA_ARGS`, and multi-user limitations;
- state-key storage and corruption recovery;
- the `sessions` permission and actual manifest permissions;
- the security guide’s content-script description versus the actual MV3 service-worker-only manifest;
- the exact contents of `npm run verify` and `npm run check`;
- public versus private repository wording and installer/`--force`/`--yolo` behavior;
- historical trust/approval claims versus verified current behavior: `CHANGELOG.md:107` records the 0.2.8 intent that browser tools would not require per-call approval, while `CHANGELOG.md:101` records the 0.2.9 schema-compatibility change from invalid `trusted` to `full`. Mark both as historical until the current-client test in section 9 establishes actual enforcement.

### DOC-02 — Repair release notes and documentation hygiene

**Files:** `CHANGELOG.md`, `scripts/release.mjs`, `scripts/release-notes.mjs`, `tests/capability-check.test.mjs`, documentation tests.

- Move `[Unreleased]` above the latest released version and test newest-first promotion.
- Reconcile the absent `[0.2.13]` section between `[0.2.14]` and `[0.2.12]` using the owner-confirmed intentional skip: no `v0.2.13` tag, GitHub release, or identified commit exists, and the adjacent published releases are 0.2.12 and 0.2.14. Encode that factual reason in release metadata; do not invent historical notes.
- Encode intentional version skips in release metadata. When `release-notes.mjs` is called for a version marked skipped, it must exit nonzero with distinct `VERSION_INTENTIONALLY_SKIPPED` / `intentionally skipped` error rather than the generic missing-section error; build/release must refuse that tag nonzero before note/asset generation. An absent section without skip metadata remains fatal. Test skipped, missing, empty, and valid sections.
- Remove hardcoded developer-home paths and stale internal-report references.
- Add Markdown link/anchor validation and per-tool documentation-entry checks.
- Add a changelog entry for each user-visible remediation and regenerate all version carriers at release time.

### MAIN-01 — Reduce complexity without changing behavior accidentally

**Files:** `src/browser-tools.mjs`, `extension/background.js`, `src/runtime-trace.mjs`, `scripts/live-e2e.mjs`, performance tests.

- Split tool registration/handlers by domain and extension dispatch by capability, with shared schemas and policy helpers.
- Remove duplicate tracing/metric implementations and define one owner per protocol path.
- Correct or rename non-standard Core Web Vitals estimates (CLS session windows, INP interaction selection, LCP candidate handling).
- Replace wall-clock micro-budgets with repeatable benchmarks and resource-usage assertions.
- Preserve a compatibility test suite while refactoring; do not combine the P0 security fixes with a large unverified rewrite.

### Lot 4 exit review

- Generate live coverage from runtime invocation evidence and diff it against the canonical 107-tool registry. Every registry tool must appear in the invoked set or have a named approved exception; an intentionally uncalled non-exception tool must fail the gate, and source substrings must not count as coverage.
- Prove CI-02 with negative dry-runs: a stale bundle, missing dependency audit, failed manifest/schema/docs check, failed unit test, or failed blocking live E2E each prevents release-asset creation. Exercise tagged and untagged release paths, including `--tag` mismatch cases.
- Show the actual CI matrix results for every claimed Node/OS/Chrome combination, plus passing occupied-port, hung-watchdog, scanner-identity, and sandbox-active tests. Unsupported combinations are removed from support claims rather than left implied.
- Verify reviewed action SHAs, minimum permissions, SBOM generation, vendored-code/license inventory, and installer negative fixtures for traversal, symlinks, manifest mismatch, and deletion-root mismatch. Do not claim deferred SLSA provenance/signing.
- Pass Markdown link/anchor and per-tool documentation checks for all 107 tools. Verify newest-first changelog promotion, the documented 0.2.13 reconciliation, and release-note tests for valid, missing, empty, and intentionally skipped versions.
- Run the compatibility suite before and after MAIN-01 refactoring and compare behavior/artifact fixtures; publish repeatable benchmark methodology and resource-usage results rather than a single wall-clock micro-budget.

## 8. Master traceability matrix

The following IDs are the closure checklist. The status vocabulary is limited to:

- **Confirmed** — a reproduced defect or a directly established implementation, configuration, or documentation fact.
- **Confirmed risk** — a code-path, design, or hardening risk established by inspection; exploitability or impact may depend on the environment and is stated in the finding.
- **Policy decision required** — observed behavior needs an explicit trust, consent, or compatibility choice before implementation.
- **Conditional** — a hypothesis requiring the validation in section 9 before choosing the final implementation.

Environment dependence and evidence limits belong in the finding column, not in ad-hoc status labels.

| ID | Finding / inconsistency | Status | Primary lot |
|---|---|---|---|
| SEC-01 | Arbitrary local paths in `browser_upload`; no confirm/root policy; paths recorded | Confirmed | Lot 1 |
| SEC-02 | Nested workflow calls bypass schemas, tab locking, dry-run/approval assumptions | Confirmed | Lot 1 |
| SEC-03 | Persisted jobs can auto-execute without a fresh approval moment | Confirmed risk | Lot 1 |
| SEC-04 | PDF inputs/attachments read outside roots and without size bounds | Confirmed | Lot 1 |
| SEC-05 | Nested path reversal, dangling-symlink escape, check/write race | Confirmed | Lot 1 |
| SEC-06 | Audit queue does not serialize concurrent records/rotations | Confirmed | Lot 1 |
| SEC-07 | Unkeyed audit chain and undetected prefix/suffix truncation | Confirmed | Lot 1 |
| REL-01 | Capture writes base64 text into `.png` files | Confirmed | Lot 2 |
| REL-02 | Capture limits are post-hoc; script/DOM bounds and re-fetch docs are inconsistent | Confirmed | Lot 2 |
| REL-03 | `visual_diff.current_path` passes an object as a filesystem path | Confirmed | Lot 2 |
| REL-04 | Visual baseline/annotation confirmation and PNG resource bounds are missing | Confirmed | Lot 2 |
| REL-05 | Large PDF/bookmark responses can exceed WS payload and drop all pending calls; impact depends on response size | Confirmed risk | Lot 2 |
| REL-06 | `persist: false` scheduler jobs can be persisted | Confirmed | Lot 2 |
| REL-07 | Running scheduler jobs cannot be cancelled and can re-arm | Confirmed | Lot 2 |
| REL-08 | Watcher error threshold/reset prevents reliable auto-stop | Confirmed | Lot 2 |
| REL-09 | Watcher auto-stop/start failure leaks listeners, streams, or dead entries | Confirmed | Lot 2 |
| REL-10 | Wrong state key/corruption silently produces empty collections | Confirmed | Lot 2 |
| REL-11 | WS/WebTransport uninstall does not restore already-loaded pages | Confirmed risk | Lot 2 |
| PRIV-01 | Plain tokens, malformed URLs, and some session headers evade redaction | Confirmed | Lot 2 |
| PRIV-02 | Emulation/window/error paths can return raw URLs, titles, or local paths | Confirmed | Lot 2 |
| PRIV-03 | Download hashing reads whole files and leaks paths in errors | Confirmed | Lot 2 |
| PRIV-04 | Sensitive exports/PDF/watcher outputs do not enforce private modes | Confirmed | Lot 2 |
| SEC-08 | Browser CDP lacks application authentication and uses ambiguous URL/title target matching; impact is environment-dependent | Confirmed risk | Lot 3 |
| SEC-09 | Attach-on-demand and arbitrary tab operations conflict with the documented consent model | Policy decision required | Lot 3 |
| SEC-10 | REA uses runtime `npx -y` and unrestricted local paths | Confirmed risk | Lot 3 |
| SEC-11 | Cookie scope and active URL schemes are not constrained consistently; Chrome impact requires validation | Confirmed risk | Lot 3 |
| SEC-12 | Sensitive storage/cookie/binding evaluation is exposed to main-world page scripts | Confirmed risk | Lot 3 |
| SEC-13 | Historical trust/approval claims and current install/token surfaces are not reconciled; current client enforcement remains conditional | Confirmed | Lot 3 |
| REL-12 | Trace timeout/target/TTL and cancellation behavior are incomplete | Confirmed | Lot 3 |
| REL-13 | Recorder, broker, bookmark, cleanup, E2E resource bounds, and retention/deletion behavior are incomplete | Confirmed risk | Lot 3 |
| REL-14 | Runtime resources depend on `process.cwd()`; official `mcp.json` mitigates one path | Confirmed | Lot 3 |
| CI-01 | Coverage/docs/capability gates rely on source substrings | Confirmed | Lot 4 |
| CI-02 | Bundle check order and release verification are incomplete | Confirmed | Lot 4 |
| CI-03 | CI matrix, fixed ports, timing/pixel assertions, and sandbox setup need revision; flakiness impact is not measured | Confirmed risk | Lot 4 |
| CI-04 | Release actions, signatures, installer validation, vendored-code provenance, and dependency update policy need hardening | Confirmed risk | Lot 4 |
| DOC-01 | Several docs claims drift from implementation | Confirmed | Lot 4 |
| DOC-02 | `[Unreleased]` is misplaced, `[0.2.13]` is absent, release-note skip handling is undefined, and documentation hygiene checks are weak | Confirmed | Lot 4 |
| MAIN-01 | Monolithic dispatch, duplicate tracing, and non-standard performance metrics | Confirmed | Lot 4 |

## 9. Conditional validation and policy backlog (do not close by assumption)

These items are risks, hypotheses, or policy choices, not all reproduced exploits. Assign an owner and record an evidence-backed result before changing behavior or closing the related matrix row. A decision to accept a risk must use the register in section 2.

| Item | Required validation or decision |
|---|---|
| SEC-09 attach policy (Lot 3) | **Decision recorded:** explicit attached/approved tabs, included in contract v3. Complete the operation-by-operation attach matrix before enforcement changes; attach-on-demand is not the default. |
| MV3 service-worker suspension | Test active debugger/Fetch/interception state across worker idle termination and restart on each supported Chrome version. |
| Chrome default-profile debugging | Verify remote-debugging behavior on the oldest and newest supported Chrome versions; update requirements/docs from evidence. |
| DNS rebinding/loopback access | Test browser and non-browser clients against bridge and CDP endpoints, including Host/Origin handling. |
| Cookie domain enforcement | Verify current Chrome behavior for tab-scoped `Storage.setCookies` and `clearDataForOrigin`; retain application-level checks regardless. |
| `trust: "full"` semantics (Lot 3) | Test current Hermes client approval behavior and record the client version/result. Historical evidence only: `CHANGELOG.md:107` states the 0.2.8 intent to remove per-call browser approval; `CHANGELOG.md:101` states that 0.2.9 replaced invalid `trusted` with schema-valid `full`. Neither proves current enforcement. |
| REA package provenance | **Decision evidence recorded:** version 6.7.0 was rejected after 12 dependency advisories. The owner approved exact `rea-agents@7.2.0`: isolated audit passed with zero vulnerabilities; 181 registry signatures and 46 attestations verified. Its SLSA attestation identifies `morluto/rea` `release/7.2.0`, commit `b945c9c83362fc49e12082378d09f77b2a386544`, matching the remote release tag. Pin through the lockfile, prove offline execution, and gate unsupported Node versions with `REA_NODE_UNSUPPORTED`; do not execute unverified code during validation. |
| Archive extraction | Test every supported `unzip` implementation for traversal and symlink entries. Any failure blocks release until a safe extractor is integrated; traversal cannot be waived as accepted risk. |
| Multi-profile bridge | Decide whether one broker should support multiple extension profiles; currently a newer socket supersedes the previous one. Record the chosen isolation and migration behavior. |
| Visual/performance flakiness | Measure repeated CI runs before changing thresholds; retain deterministic postcondition checks and document any remaining visual quarantine. |
| 0.2.13 release history (Lot 4) | **Decision recorded:** intentionally skipped/unpublished by owner confirmation. No tag, GitHub release, or identified commit exists; adjacent releases are 0.2.12 and 0.2.14. Encode the skip and factual reason without inventing notes. |
| Data retention/secure deletion (Lots 2–3, hardening hypothesis) | **Policy recorded:** prudent encrypted exact-file registry for new captures and watcher-owned files; caller-selected/overwritten exports and recordings remain explicit-deletion-only, traces use in-memory TTL, and temporary cleanup uses ownership/age checks. `persist:false` with `output_dir` is prohibited in v3. Crash-before-registration retains artifacts with degraded health; no backfill or secure-erasure claim. Export automatic expiry remains open. |
| Vendored-code license/provenance (Lot 4, hardening hypothesis) | Inventory `vendor/` and other vendored code, including origin, version, license, notices, and local modifications; include them in the SBOM and verify redistribution obligations. No license violation is asserted by this audit. |

## 10. Test and acceptance matrix

Every remediation PR must include the relevant rows below, not just a green existing suite.

| Test family | Minimum evidence |
|---|---|
| Security regression | Original audit exploit/reproduction now fails closed; allowed legitimate fixture still works. |
| Schema/policy | Direct and nested calls enforce the same schemas and target binding; context-specific allowlists/confirmations are explicit, tested, and cannot be bypassed. |
| Filesystem | Nested paths, relative paths, symlinks, dangling links, outside roots, overwrite rules, modes, and cleanup. |
| Concurrency | Parallel MCP calls, workflow steps, audit writes/rotation, same-tab locking, scheduler cancel/restart. |
| Privacy | Secret query parameters, credentials, headers, bodies, titles, errors, recordings, exports, and logs. |
| Artifact validity | PNG/JPEG/WebP decoding, real PDF parsing, HAR/JSON parsing, hashes and byte counts. |
| Persistence | Wrong key, corruption, unsupported version, ephemeral/persistent mix, paused restore, and recovery. |
| Browser integration | Headless and headed supported Chrome, frames, uploads, downloads, CDP targets, attach/detach, and interception cleanup. |
| CI/release | Minimum/current Node, intended OSes, dynamic ports, bundle freshness, SBOM/reviewed provenance metadata, installer dry-run/apply tests, and actual matrix results. SLSA signing/provenance attestations are deferred. |

## 11. Required final verification commands

Run from the repository root after implementation, with no real user profile or credentials:

```bash
npm ci
npm run check
npm test
npm run validate:manifest
npm run check:schemas
npm audit --audit-level=high
npm run test:live:headless
npm run verify
```

Additionally run the new security/concurrency/filesystem suites explicitly, the supported OS/Node matrix, and the installer/release dry-runs. `npm run verify` must be fixed first so that it includes the intended manifest and release gates rather than merely printing a broad success message.

## 12. Rollout, compatibility, and rollback

1. **Land tests and policy helpers first.** Review the normalized action/path/approval matrices before changing handlers.
2. **Deploy P0 as a security patch.** If new required confirmations or removed capabilities change the public contract, use the project’s minor/major deprecation process and migration notes instead of silently breaking users.
3. **Rotate exposed credentials only if there is evidence of exposure.** Do not rotate tokens merely as a routine part of the code patch.
4. **Pause existing scheduled jobs during migration.** Export or back up state, then resume only after users reapprove normalized jobs.
5. **Rebuild generated artifacts.** Update `server/standalone.cjs`, schemas, version mirrors, extension assets, and documentation together.
6. **Rollback:** revert the remediation branch/artifact, restore the prior plugin from a verified backup, pause jobs, and preserve audit/evidence files for investigation. Do not delete corrupt state or logs to make a rollback appear clean.
7. **No publication by default.** Tagging, pushing, installing into a shared Hermes gateway, and releasing assets require separate explicit approval.

## 13. Definition of done

The remediation is complete only when:

- every row in section 8 is linked to a merged change or an explicitly accepted, documented risk decision;
- every validation or policy item in section 9 has an evidence-backed outcome;
- all original audit reproductions have regression tests and safe results;
- unit, integration, live E2E, concurrency, filesystem, privacy, and artifact checks pass;
- documentation describes the actual behavior and limitations;
- generated files and versions are synchronized;
- no secrets, private profiles, captured evidence, or temporary artifacts are committed;
- a second reviewer has attempted to prove the P0 fixes wrong, including nested-call and symlink cases.
