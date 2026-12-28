# Changelog

All notable changes to this project are documented here.

## [Unreleased]

## [0.2.16]

### Added

- Added additive `core_web_vitals` (LCP/CLS/INP), bounded canonical `tracer.measure`, shared capture/result policies, and a repeatable one-warmup-plus-ten-run benchmark with RSS, event-loop, active-resource, and platform metadata. The latest local diagnostic report is published without introducing performance thresholds.
- Added an encrypted, bounded artifact registry for new capture bundles and exact watcher-owned files, with recovery, confirmed empty-record pruning, and sanitized health reporting.
- Added an ephemeral authenticating CDP broker, stable target identity, explicit tab-attach enforcement, and pinned offline `rea-agents@7.2.0` distribution.
- Exported the source tool schema as `hermes-browser-tools/3` with all 107 tools in preserved order; tag/release rollout remains deferred pending the required deprecation and migration window.
- Added reviewed release metadata, newest-first changelog validation, local Markdown file/anchor checks, and an explicit intentionally skipped `0.2.13` status with a dedicated refusal error.
- Pinned all GitHub Actions to the four owner-reviewed commit SHAs, scoped workflow token permissions, and added weekly npm/GitHub-Actions Dependabot updates without auto-merge.
- Added explicit extension/skill release allowlists with read-exclusive ZIP creation and preflight before `dist` deletion; release notes now derive validated plugin, skill, extension, and dependency commands from `release.json`.
- Added a deterministic local CycloneDX 1.6 SBOM with lockfile components and a hash-verified axe-core 4.14.1/MPL-2.0 inventory. The official minified file is byte-identical to npm, and the SBOM is included in release assets/checksums without claiming SLSA provenance or signing.
- Added fresh post-cleanup runtime invocation coverage with bounded 0600 reports that retain no tool arguments, ten behavioral capability suites, and structured registry/docs/schema drift gates; `browser_downloads_show` remains the only zero-invocation OS-GUI exception.
- Added explicit, validated legacy-audit migration through `HERMES_BROWSER_AUDIT_LEGACY_BASELINE=1`; nonempty anchorless logs are otherwise refused rather than automatically re-baselined.
- Configured Ubuntu/macOS core and Ubuntu/Windows/macOS REA workflow matrices after the round-7 owner decision removed Windows from core; active Chrome sandbox proof is bounded at 256 processes and 65,536 characters, with portable Node ZIP/checksum tooling and dual-platform synthetic fixtures. Live Chrome E2E remains Ubuntu/macOS only; actual hosted matrix results are still open.

### Changed

- Extracted the runtime, network-condition, browser-permission, emulation, history, window, bookmark, session, import-export, PDF, download-control, network-intercept, cookie, and storage tool domains plus shared tracing/capture/alias/URL-policy implementations while preserving all 107 tool contracts and order. `src/network-tools.mjs`, `extension/network-conditions.mjs`, `src/permission-tools.mjs`, `src/emulation-tools.mjs`, `extension/emulation.mjs`, `src/history-tools.mjs`, `src/http-only-url.mjs`, `extension/history.mjs`, `src/window-tools.mjs`, `extension/windows.mjs`, `src/bookmark-tools.mjs`, `extension/bookmarks.mjs`, `src/session-tools.mjs`, `extension/sessions.mjs`, `src/import-export-tools.mjs`, `src/pdf-tools.mjs`, `extension/pdf.mjs`, `src/download-tools.mjs`, `extension/downloads.mjs`, `src/network-intercept-tools.mjs`, `src/cookie-tools.mjs`, `src/storage-tools.mjs`, `extension/cookies.mjs`, `extension/storage-kv-handler.mjs`, and `extension/network-intercept.mjs` compose at the original registry/dispatch anchors, the MV3 modules are release-allowlisted, and generated bundles are freshness-checked. These slices preserve the existing server/MV3 transport ownership, including optional CDP argument arity, emulation warning/reset semantics, window geometry clamping and HTTP(S)-only URL policy with the about:blank default, bookmark query-versus-tree result shapes with the REL-13 10,000-entry bound enforced while flattening, session max_results clamping and list/restore action gates, import/export payload kinds with redaction defaults and REL-13 export bounds, PDF render normalization with pdf-lib merge/split/outline/attachment limits and aggregate boundary enforcement, download cancel/show/clear semantics with Number() coercion and the all:true guard, and exact `chrome.history`/`chrome.windows`/`chrome.bookmarks`/`chrome.sessions`/`chrome.debugger`/`chrome.downloads` receivers. Legacy `vitals.cls/lcp/inp` are deprecated without changing their meanings; strict MV3 transport ownership remains an explicit open residual under `MAIN-01-MV3-OWNER-01`.
- Completed the server tool-registry extraction: the remaining control-plane and inline-array domains now compose from per-domain modules — `src/workflow-tools.mjs`, `src/launch-tools.mjs`, `src/rea-tools.mjs`, `src/audit-log-tools.mjs`, `src/tab-groups-tools.mjs`, `src/extension-tools.mjs`, `src/record-tools.mjs`, `src/schedule-tools.mjs`, `src/batch-watch-tools.mjs`, `src/downloads-query-tools.mjs`, `src/pairing-tools.mjs`, `src/inspection-tools.mjs`, `src/action-tools.mjs`, `src/tabs-nav-tools.mjs`, and `src/status-setup-tools.mjs` — so all 107 tools live outside the `src/browser-tools.mjs` registration root (2,888 → 1,667 lines across this lot), which keeps only the shared orchestration (SEC-09 attach mirror, broker signal facade, recorder/SEC-13/audit/dry-run wrappers, retention and dispatch wiring) by design. Every slice was extracted verbatim except the disclosed lazy-getter/use-site transforms, through anchor-verified deterministic scripts with whole-file reverse proofs and preserved schemas, annotations, order, and wrappers; each passed its focused, related, post-build/static, build/freshness, and independent review gates (per-slice full-suite runs where cited; turns 22–32, no blocking findings), with final attempts green and the disclosed 4B-1 bridge-auth and 4B-3e launch-chrome flake sequences. Late or mutated bindings (scheduler, recorder, recoveryLatch, recoverState, pruneArtifactRegistry) are passed as lazy getters resolved at handler call time, and the recovery-latch reflection in `browser_status` is covered by a discriminating composition test. Strict MV3 transport ownership remains an explicit open residual under `MAIN-01-MV3-OWNER-01`; the lot-5 MV3 dispatch decomposition is recorded below.
- Completed the lot-5 MV3 dispatch decomposition: `extension/background.js` shrank from 2,863 to 2,298 lines after review hygiene, with eight new domain modules (`extension/page-query.mjs`, `extension/navigation.mjs`, `extension/actions.mjs`, `extension/observe.mjs`, `extension/batch.mjs`, `extension/tabs.mjs`, `extension/tab-groups.mjs`, and `extension/extension-misc.mjs`) plus the completed downloads domain. All 54 switch labels remain as thin delegations. Factory and real-dispatch tests cover dependency wiring, Chrome receivers, omitted-versus-defined CDP parameters, SEC-09/SEC-13 gates, shared maps and selected-tab state, batch confirmation, and dialog/network-body wrappers. The shared transport/event kernel remains in `background.js` by design, and strict MV3 transport ownership remains conserved under `MAIN-01-MV3-OWNER-01`.
- Expanded `npm run check` with a dynamic exactly-once source-module test: 32 previously omitted top-level modules are now checked, and missing, duplicate, or stale entries fail the gate.
- Changed isolated full-checkup MCP discovery to bind OS-assigned ephemeral port `0` instead of a fixed test port.
- Hardened upload/PDF input roots, nested-call policy, scheduler approval, destructive confirmation, cookie/URL scopes, isolated-world evaluation, and sensitive-output permissions.
- Made state, watcher, recorder, scheduler, capture, and cleanup APIs asynchronous and bounded, with fail-closed recovery and documented residual risks.
- Made bundle freshness precede every build and expanded `npm run verify` and the tagged release workflow to stop before assembly on any static, manifest, audit, unit/schema/docs/link, or blocking live-E2E failure.
- Replaced source-substring capability assurance with executed handler, extension, CDP, schema, and artifact behavior checks.
- Made required-audit initialization/write failures block startup or affected calls with sanitized `AUDIT_UNAVAILABLE`; explicit embedder `audit:false` remains the documented opt-out.
- Deferred pairing-token creation, WebSocket construction, health service, and the listening announcement until required state/audit readiness succeeds; occupied-port startup still creates no state.

### Fixed

- The standalone launcher now treats Chrome or broker loss after readiness as an unexpected termination: `BrowserLauncher` notifies `onUnexpectedExit` once after cleanup and `scripts/launch-chrome.mjs` exits nonzero with a fixed sanitized message instead of remaining at a pending promise; stop-initiated exits do not notify.
- Fixed `browser_cookies_list` misreading the `Network.getCookies` response shape in the MV3 handler: `Array.isArray` was applied to the raw result, so the real Chrome object shape `{cookies:[...]}` always produced an empty stored list and only the isolated-world `document.cookie` fallback was ever surfaced — CDP/httpOnly cookies were invisible in listings. The handler now reads `cookies.cookies` when it is an array (still tolerating a raw array result) and keeps the SEC-12 isolated-world fallback whenever the CDP list is empty, so httpOnly cookies are listed with the usual redaction default and domain/path/name filters. A non-empty CDP list is returned exclusively, without merging `document.cookie`; the fallback runs only when the CDP list is empty or malformed.
- Bounded non-cooperative launcher starts and added a second-signal forced exit: `BrowserLauncher.start()` accepts a validated non-negative `startTimeoutMs` (server/CLI use 90,000 ms), cancels the request with a sanitized `LAUNCH_TIMEOUT` error, retains marked profile state until a late handle settles, and `scripts/launch-chrome.mjs` forces `exit(1)` on a second termination signal when cleanup is stuck. Focused tests cover late settlement, stop honesty, duplicate notifications, and the forced exit.
- Added an explicit malformed state-lock migration helper (`scripts/clear-malformed-state-lock.mjs --confirm`) that preserves the exact bytes in a private 0600 backup, refuses valid live/stale metadata and unsafe/oversized locks, and removes only the exact regular lock after an identity recheck. Store open now migrates legacy v1 envelopes to collection-bound v2 before `ready`, retries on the first successful later write if open-time migration fails, and classifies pre-publication write I/O as transient/non-recovery while leaving post-publication failures explicitly non-transient. Private directory creation no longer uses a path-based `chmod`; it captures the new identity and applies `fchmod(0700)` on the directory fd, and existing targets are not chmodded by path. Focused tests cover all of these paths.
- Corrected performance LCP candidate/finalization handling, standard versus legacy INP thresholds, observer/listener cleanup, include gating, broker deadlines, and honest summary/JSON truncation accounting. Impossible internal result bounds now fail explicitly rather than returning silent partial data.
- Fixed `browser_pair` returning a stale cached token after rotation. It now rereads the current token file while the launcher/handshake identity remains restart-bound; rotation guidance states that requirement explicitly.
- Armed standalone launcher SIGINT/SIGTERM cleanup before start/readiness and made it idempotent, closing the ready-output signal race. Immediate-signal tests prove normal exit and per-launch credential removal.
- Made launcher ownership and shutdown generation-safe across repeated/concurrent `onSpawn` callbacks and late final/error handles. Stop now collects every child/broker/credential, defers profile removal until finalization, and prevents same-child signal replay within one stop generation while preserving later explicit retry. A non-cooperative start is bounded by `startTimeoutMs` (default 0; 90,000 ms in server/CLI) with late-handle adoption and marked-state retention; a second SIGTERM/SIGINT forces a fixed sanitized nonzero exit; the post-readiness standalone pending-promise path is fixed. Real OS signal delivery/ordering, the default timeout as product behavior, and reentrant global-PID visibility remain documented residuals.
- Made workflow deadline/cancellation a real first-stop barrier before the abort-grace wait, preventing sibling work from starting or replacing the original stop index/error during backpressure. The intentionally soft busy-lock bound remains unchanged and documented.
- Serialized MV3 WebSocket interceptor lifecycle changes per tab and preserved one coherent session across live state, recovery storage, CDP resources, and event routing. Persisted-only recovery, stale snapshots, concurrent replacement/detach, strict old-resource cleanup, and resolved `exceptionDetails` now fail closed without forgetting recoverable identity; hostile descriptor traps and vanished-target limits remain open.
- Made audit write uncertainty sticky and fail-closed across later and already-queued calls. Rotation rollback now resets counters only after complete restoration, successful automatic rotation is included in later failure reporting, and primitive/post-publication errors no longer claim that no write occurred. Parent/cross-process/crash atomicity and browser+audit transactions remain open.
- Fixed MV3 worker recovery of exact tab↔CDP target mappings, explicit discarded-tab ID replacement, capture signal-facade recursion, WebSocket cleanup, and idempotent live launch cleanup.
- Corrected live fixtures to use explicit attached tab IDs and current post-restart selection rather than positional or stale tabs.
- Eliminated a reproduced SEC-13 handshake test timing flake by waiting with bounded condition polling for asynchronous WebCrypto and frame results; production handshake behavior is unchanged.
- Removed POSIX-only installer/release fixtures and literal `realpath` spelling comparisons while preserving symlink/junction rejection on every path component. Release guidance now uses Node checksum verification and in-memory ZIP extraction; Windows sync process discovery fails closed instead of silently missing `pgrep`.
- Hardened POSIX audit and output paths with exclusive no-follow creation, strict inode identity, descriptor-bound reads/appends, pre-publication rollback, and identity-checked prune backups. Replaced archive/journal/anchor objects and missing or `0:0` identities are preserved/refused rather than trusted or deleted.
- Updated artifact-skew fixtures for the real ACL dependency and required-readiness startup refusal; matching artifacts still complete encrypted state round-trips while skewed workers exit before MCP initialization or state mutation.

### Documentation

- Synchronized user-facing documentation with actual confirmation, pairing, MV3, launcher, sandbox, dynamic-port, and support-matrix behavior; private repository names are placeholders. Published CWV semantics, benchmark evidence, and the remaining MAIN-01/external residuals without claiming hosted CI, real Windows, external-client, or rollout proof.
- Added the correction plan, current implementation evidence, accepted/open risk registers, SEC-13 operation matrix, and v2/v3 migration notes; external client, real OS/Chrome matrix, and rollout evidence remain explicitly open.

## [0.2.15]

### Changed

- The bundled `hermes-browser` skill now opens with a quick-start path, session/cleanup rules, and explicit no-`browser_title` guidance; its references and demo fixture are shipped with the plugin.
- Capability and package-layout checks now verify that every bundled skill reference resolves.
- Version checks and the release helper now cover `package-lock.json` and sync it before building; installed-plugin sync no longer excludes the removed internal report.

### Fixed

- Removed the internal FINALIZZZE audit report from the repository and rebuilt the release artifacts.

## [0.2.14]

### Added

- `browser_tabs_detach` to detach a tab and stop its overlay/animations (107 tools total).
- `include_overlay` on `browser_screenshot` for development/verification captures; the overlay stays hidden by default and is restored in `finally`.
- Smoother cursor motion (distance-aware Bézier path, 220-720 ms) and action feedback for clicks, selection, focus, input, scroll, drag, file, capture, and key presses.
- Stepped drag (12 steps x 32 ms) for `browser.drag` and workflow/batch drag steps.

### Changed

- Cursor/overlay cleanup now cancels timers and animation frames; the idle cursor remains visible between actions.
- Docs and skills corrected: `browser_record` and `browser_schedule` are persisted by default in encrypted server state, 107 tools, detach guidance, and `include_overlay`.
- Version mirrors stay synchronized across the package, plugin, extension, server, schema, and skills.

### Fixed

- `browser_scroll_to` now verifies the post-scroll target and handles page and nested scrollers without blindly replaying timed-out actions.
- Hardened live E2E recovery and bridge socket replacement against stale messages and duplicate side effects.
- Screenshot capture now fails closed if the overlay cannot be hidden, and interrupted drags release at the last confirmed pointer position.
- Added regression coverage for browser overlays, scroll recovery, bridge reconnects, and live E2E helpers.

## [0.2.13] — intentionally skipped

- Intentionally skipped and unpublished: no `v0.2.13` tag, GitHub release, or identified 0.2.13 commit exists. Adjacent published releases are 0.2.12 and 0.2.14; no historical release notes are invented.

## [0.2.12]

### Added

- Visual overlay while the agent controls a tab: an animated `#E9C503` viewport frame and particles, with a persistent idle cursor and smooth, one-shot click/focus effects. `browser_screenshot` hides the overlay for capture and restores it afterwards.
- Live visual overlay integration test (`scripts/fixtures/visual.html`) covering viewport, full-page, and element screenshots before/after click, fill, drag, hover, and scroll_to.

### Fixed

- `browser_screenshot` temporarily hides the Hermes in-page overlay before CDP capture and restores its previous visibility in `finally`, including on capture failure, so returned screenshots are not contaminated by the visual layer.
- `browser_screenshot` element (`ref`) captures now clip to the element's document position (including scrolled sections and off-viewport regions) instead of the document origin; viewport `max_width` captures include the current scroll offset.
- Visual overlay setup no longer redeclares globals when re-evaluated in the persistent isolated world, so the frame, target, and cursor update on every action instead of staying stale after the first one.
- `browser_scroll_to` highlights the target at its post-scroll position.
- Mouse input (click, fill/type, select/check, drag and matching batch steps) now sends the CDP `buttons` bitmask on mouse events; headed Chrome ignored clicks whose `mousePressed` had no button state while hover and headless tests still passed.

## [0.2.11]

### Added

- Tool registry, coverage and documentation gates plus a single `npm run verify` pipeline: `scripts/expected-tools.mjs`, `check-tool-coverage` (with the explicit OS-GUI exception for `browser_downloads_show`), `check-tool-docs`, `check:schemas`, capability checks, unit tests and live E2E.
- Encrypted automation state (AES-256-GCM, 0600), configurable output-path policy, coherent redaction/PII handling (cookies, history and bookmarks are redacted by default), and structured error codes.
- Append-only, hash-chained audit log with rotation, export/stream and integrity verification, exposed through `browser_audit_log` and wired to every tool call.
- Dry-run planning for `browser_batch`, `browser_workflow`, `browser_record` replay and destructive tools: returns the planned actions without executing or echoing secrets.
- WebSocket/WebTransport interception controls, storage key/value inspection, and service-worker/cache management (`browser_storage`: SW update/skipWaiting/unregister, Cache Storage eviction/clear, dry-run plans).
- Workflow/replay/watcher progress notifications and structured errors.
- `browser_performance` (metrics, CPU profile, trace/stop), `browser_accessibility_audit` using vendored axe-core 4.14.1 (isolated page session, cleanup, no page HTML/text), and `browser_visual_diff` (0600 baselines, tolerance, severity, annotations).
- `browser_downloads_wait` terminal-state, size and SHA-256 verification; `browser_downloads_pause`/`browser_downloads_resume`; PDF tools `browser_pdf_merge`, `browser_pdf_split`, `browser_pdf_bookmarks` (nested outline) and `browser_pdf_attachments` (pdf-lib).
- Advanced window/tab controls: `browser_windows_set_bounds`, `browser_tabs_discard`, `browser_tabs_restore`, `browser_tabs_search`, `browser_sessions` (list/restore recently closed tabs), plus `browser_tab_groups` `update`/`reorder` actions.
- Extended emulation in `browser_emulate`/`browser_clear_emulation`: viewport/UA/locale/timezone/geolocation, script-execution disable/enable, idle state, feature warnings, cleared-items reporting, and presets (`iphone_13`, `pixel_7`, `ipad_mini`, `desktop_1080p`).
- Bookmarks/history JSON import/export (`browser_bookmarks_export`/`browser_bookmarks_import`, `browser_history_export`/`browser_history_import`) with redaction by default, redacted dry-run plans, bounded imports and http(s)/file URL validation.
- MCP resources `hermes-browser://status`, `hermes-browser://tabs`, `hermes-browser://snapshot`, `hermes-browser://tabs/{tab_id}/snapshot` and prompts `browser_investigate_page`, `browser_workflow`.
- JSON Schema export of all tools in `docs/schemas/tools.schema.json` (contract `hermes-browser-tools/1`) with `npm run export:schemas` and drift-checked `check:schemas`.
- `npm run clean` for ignored artifacts, deterministic redaction/validation fuzz tests, performance budget tests, and CI dependency audit plus contract/schema/docs gates (headed live E2E informational).

### Fixed

- Live E2E reliability: script-execution checks observe the page DOM counter (evaluation runs in the isolated world), downloads wait verifies the completed byte count and SHA-256, capture triggers a fresh `/api/echo` request, axe output no longer carries rule descriptions containing markup, and `browser_tab_groups` forwards `name`/`color`/`tab_order`/`tab_id`.
- Chrome replacing a discarded tab with a new placeholder tab id is now handled: discard returns the surviving ids and the server remaps `agentTabIds`, so restore and subsequent grouping work.
- `browser.history.add` naming fixed so history import reaches the extension.
- Tool count 86 -> 106; README, docs/tools.md, docs/README.md, CONTRIBUTING.md, the skill, capability checks and the canonical registry updated together.
- CHANGELOG version ordering corrected (0.2.7-0.2.10 in order).

### Deferred (no target release assigned)

- Per-site host permissions, real cross-browser support (Edge/Brave/Firefox), extension i18n/accessibility, and remote/multi-browser bridge. Headed/Edge CI coverage remains informational; headless Chromium is the blocking gate.

## [0.2.10]

### Added

- `browser_tabs_group` now defaults to agent-only tabs (tabs created by Hermes in this session), auto emoji/color from `task`, and collapsed groups; `agent_only:false` explicitly includes existing tabs. Live E2E covers default/emoji/collapsed behavior.

### Documentation

- Skill/docs now document the agent-owned group workflow and the no-display/no-focus rule.

## [0.2.9]

### Fixed

- Changed the Hermes plugin trust value to `full`, the value accepted by Hermes' plugin schema (`untrusted` or `full`), so 0.2.9 installs; 0.2.8 used the invalid `trusted` value.

## [0.2.8]

### Changed

- Plugin server trust changed from `untrusted` to `trusted` so browser tools do not require per-call approval; terminal/shell approvals remain.
- Documented the gateway-owned background bridge on `127.0.0.1:8766`, the do-not-start-a-second-bridge rule, and the bridge/extension/approval recovery flow in the skills and docs.

## [0.2.7]

### Fixed

- Fixed installer verification crash: use the imported `homedir` instead of the undefined `os` namespace; 0.2.7 includes the fix.

## [0.2.6]

### Fixed

- Fixed `scripts/install-release.mjs` install verification: plugin-local skills such as `hermes-browser-setup` are present in the plugin but not listed by `hermes skills list`; verify the plugin skills folder instead of failing a successful install.

## [0.2.5]

### Fixed

- Fixed `browser_screenshot` viewport scaling with `max_width`: CDP viewport metrics may expose only the visual viewport dimensions, which previously produced an incomplete `clip` and a `Failed to deserialize` error. The tool now scales from the visual viewport and returns a valid image.
- Increased the full-page screenshot bridge timeout to 30s so large full-page captures are less likely to fail at the default 15s.

### Documentation

- README no longer pins a current release or versioned install examples; release/install details stay in `docs/releases.md`.
- Agent skill now prefers Hermes Browser navigation and screenshots over Puppeteer/Playwright, and documents image-content screenshots for Hermes vision.
- Live E2E covers viewport plus `max_width` image output and dimensions.

## [0.2.4]

### Fixed

- Fixed `scripts/install-release.mjs` latest-release download (`gh` requires `--pattern` when no tag is given), so `--apply` installs the latest release. 0.2.4 includes the fix.

### Documentation

- Updated release examples to 0.2.4.

## [0.2.3]

### Fixed

- Fixed `scripts/install-release.mjs` remote release path (missing `mkdtemp` import); published 0.2.2 assets now install with the fixed script. 0.2.3 includes the fix.

### Documentation

- Updated release examples to 0.2.3.

## [0.2.2]

### Fixed

- Removed install instructions from README to clear the plugin scan's false-positive critical injection; 0.2.1 plugin installs were blocked by that scan. 0.2.2 is the recommended install.

### Documentation

- Updated release examples to 0.2.2 and documented that 0.2.1 is superseded for plugin installs by 0.2.2.

## [0.2.1]

### Added

- GitHub release workflow (`v*.*.*` tags) that verifies versions/changelog, builds versioned extension/skills/standalone assets, checks SHA-256 checksums, and creates the GitHub release.
- Machine-readable `release.json` plus versioned extension/skills/standalone assets, and a one-command installer (`node scripts/install-release.mjs`) for plugin/skills/extension updates with checksum verification and rollback guidance.
- Version-sync check (`npm run check:versions`) and release helpers (`scripts/release.mjs`, `scripts/build-release.mjs`, `scripts/release-notes.mjs`, `scripts/install-release.mjs`), plus `docs/releases.md`.

### Documentation

- Reorganized the README and `docs/` into user-facing guides, a consolidated 86-tool reference, and project/development material; no runtime behavior changes.
- Kept the README concise and moved the tool list to `docs/tools.md`.
- Documented pinned release installs, the private-repo `gh` download requirement, the self-hosted plugin scan/`--force` behavior, skipped Node dependencies (bundled standalone), skills tap re-pinning, extension ID/reload behavior, and rollback.

### Changed

- Plugin install examples now use `--force` because this self-hosted plugin triggers a Hermes security-scan caution; review the scan before forcing.

### Fixed

- CI live E2E now forces Chrome's setuid sandbox helper when the runner blocks user namespaces, selects a build that starts DevTools and exposes the extension pairing form, and uses a free debug port instead of a hardcoded one.

## [0.2.0]

### Added

- Local Chrome MV3 extension and MCP server with 86 browser-control tools.
- One-command onboarding (`hermes-browser-setup`) with Chrome/Chromium detection, extension install prompt, clipboard token handoff, options opening, and connection wait.
- Tab selection/attachment, page interaction, screenshots, frames, console/network inspection, and bounded evidence capture.
- Native REA handoff tools and capture-REA index/run/report scripts.
- Polling and CDP event-stream watchers, bounded one-shot workflows, action recording/replay, and in-memory workflow scheduling.
- Permissions, device emulation, network conditions, cookies, network interception, runtime CPU/tracing, storage inspection, saved tab groups, and consent-gated extension management.
- Isolated headless Chrome launch (`browser_launch`) with portable Chrome detection and optional extension pairing.
- Observability via bridge health, extension identity/version, last heartbeat, disconnect reason, and counters.

### Changed

- Pairing tokens are private by default, rotated explicitly, and never returned by setup status checks.
- Unpacked/local extension loading and updates are documented and supported without silent Web Store automation.
- Bridge port, debug endpoint, Chrome executable, and REA CLI are configurable through environment variables.

### Fixed

- Bridge port isolation for live tests and full checkup without killing the host bridge.
- CSP/loopback validation, extension reload/reconnect handling, and origin-scoped cookie clearing.
- Portable Chrome path resolution and automatic cleanup of stale temporary capture/test directories.
