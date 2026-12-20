# Hermes Browser documentation

User-facing documentation for the local Chrome extension and MCP server that give Hermes Agent and other MCP clients control of a Chrome browser.

The plugin exposes 106 MCP tools. Start with the main [README](../README.md) for the product overview and quick start; this index maps the detailed guides.

## Start here
- [Installation](installation.md) — requirements, Hermes plugin vs. source checkout, loading the extension, headless use, and verification.
- [Setup and pairing](setup-and-pairing.md) — setup in Hermes or a shell, token creation/reuse, rotation, recovery, and re-pairing.
- [Usage](usage.md) — choosing/controlling tabs, actions, sensitive fields, browser-level controls, windows/bookmarks/history/PDF/downloads, watchers/workflows, headless, and limits.

## Reference
- [Releases and versioned installs](releases.md) — tags, release assets, installer, pinned plugin/skills/extension, rollback, and maintainer release steps.
- [MCP tools](tools.md) — the complete 106-tool reference, grouped by area.
- [Capabilities and limits](capabilities.md) — what is shipped in 0.2.11, known limits, and deferred items.
- [Capture and REA](capture-and-rea.md) — evidence bundles, REA index/run/report, real-site captures, and safety.
- [Security and privacy](security-and-privacy.md) — permissions, token storage, redaction, untrusted content, and approval boundaries.
- [Troubleshooting](troubleshooting.md) — bridge/port issues, extension detection, token recovery, missing tools, headless, and updates.

## Project
- [Contributing](../CONTRIBUTING.md) — development setup, checks, script map, test environment variables, and conventions.
- [Security policy](../SECURITY.md) — private vulnerability reporting and scope.
- [Changelog](../CHANGELOG.md) — release history.

## Quick start
1. Install the plugin: `hermes plugins install --force --enable benoitpetit/hermes-browser`. This self-hosted plugin triggers a caution from Hermes' security scan; `--force` is required for it. Review the scan output.
2. Run the setup wizard: `hermes-browser-setup` (or `node ~/.hermes/plugins/hermes-browser/scripts/setup-launch.mjs` if the bin is not on PATH).
3. Load the bundled extension in Chrome if needed, then paste the token into **Extension options → Save pairing**.
4. Ask the agent to use the browser; start with `browser_setup`/`browser_status` if anything is offline.

After an update: `hermes plugins update hermes-browser`, open a new session, reload the unpacked extension, and re-check with `browser_setup`/`browser_status`. For a versioned install/update/rollback, use `node scripts/install-release.mjs --apply` from a checkout (or the pinned commands in [Releases](releases.md)).
