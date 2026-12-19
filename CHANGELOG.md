# Changelog

All notable changes to this project are documented here.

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

## [0.2.2]

### Fixed

- Removed install instructions from README to clear the plugin scan's false-positive critical injection; 0.2.1 plugin installs were blocked by that scan. 0.2.2 is the recommended install.

### Documentation

- Updated release examples to 0.2.2 and documented that 0.2.1 is superseded for plugin installs by 0.2.2.

## [0.2.3]

### Fixed

- Fixed `scripts/install-release.mjs` remote release path (missing `mkdtemp` import); published 0.2.2 assets now install with the fixed script. 0.2.3 includes the fix.

### Documentation

- Updated release examples to 0.2.3.

## [0.2.4]

### Fixed

- Fixed `scripts/install-release.mjs` latest-release download (`gh` requires `--pattern` when no tag is given), so `--apply` installs the latest release. 0.2.4 includes the fix.

### Documentation

- Updated release examples to 0.2.4.

## [0.2.5]

### Fixed

- Fixed `browser_screenshot` viewport scaling with `max_width`: CDP viewport metrics may expose only the visual viewport dimensions, which previously produced an incomplete `clip` and a `Failed to deserialize` error. The tool now scales from the visual viewport and returns a valid image.
- Increased the full-page screenshot bridge timeout to 30s so large full-page captures are less likely to fail at the default 15s.

### Documentation

- README no longer pins a current release or versioned install examples; release/install details stay in `docs/releases.md`.
- Agent skill now prefers Hermes Browser navigation and screenshots over Puppeteer/Playwright, and documents image-content screenshots for Hermes vision.
- Live E2E covers viewport plus `max_width` image output and dimensions.

## [0.2.6]

### Fixed

- Fixed `scripts/install-release.mjs` install verification: plugin-local skills such as `hermes-browser-setup` are present in the plugin but not listed by `hermes skills list`; verify the plugin skills folder instead of failing a successful install.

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

## [Unreleased]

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
