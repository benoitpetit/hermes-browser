# Changelog

All notable changes to this project are documented here.

## [0.2.15]

### Changed

- The bundled `hermes-browser` skill now opens with a quick-start path, session/cleanup rules, and explicit no-`browser_title` guidance; its references and demo fixture are shipped with the plugin.
- Capability and package-layout checks now verify that every bundled skill reference resolves.
- Version checks and the release helper now cover `package-lock.json` and sync it before building; installed-plugin sync no longer excludes the removed internal report.

### Fixed

- Removed the internal FINALIZZZE audit report from the repository and rebuilt the release artifacts.

## [Unreleased]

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
