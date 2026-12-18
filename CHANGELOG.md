# Changelog

All notable changes to this project are documented here.

## [Unreleased]

### Documentation

- Reorganized the README and `docs/` into user-facing guides, a consolidated 86-tool reference, and project/development material; no runtime behavior changes.
- Kept the README concise and moved the tool list to `docs/tools.md`.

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
