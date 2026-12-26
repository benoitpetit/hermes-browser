# Hermes Browser documentation

User-facing documentation for the local Chrome extension and MCP server that give Hermes Agent and other MCP clients control of a Chrome browser.

The plugin exposes 107 MCP tools. Start with the main [README](../README.md) for the product overview and quick start; this index maps the detailed guides.

## Start here
- [Installation](installation.md) — requirements, Hermes plugin vs. source checkout, loading the extension, headless use, and verification.
- [Setup and pairing](setup-and-pairing.md) — setup in Hermes or a shell, token creation/reuse, rotation, recovery, and re-pairing.
- [Usage](usage.md) — choosing/controlling tabs, actions, sensitive fields, browser-level controls, windows/bookmarks/history/PDF/downloads, watchers/workflows, headless, and limits.

## Reference
- [Releases and versioned installs](releases.md) — tags, release assets, installer, pinned plugin/skills/extension, rollback, and maintainer release steps.
- [Vendored code and SBOM](vendored-inventory.md) — axe-core origin, MPL-2.0 notices, hashes, update path, and the deterministic CycloneDX release artifact.
- [Migration to tool contract v3](migration-v3.md) — authenticated CDP, explicit attach, pinned offline REA, local destructive confirmation, watcher output, and the deferred rollout gate.
- [Migration to tool contract v2](migration-v2.md) — confirmed local inputs, scheduler reapproval, nested-policy changes, and the separate immediate security exception.
- [MCP tools](tools.md) — the complete 107-tool reference, grouped by area.
- [Implementation status](implementation-status.md) — current behavioral evidence, integration gates, and open residuals.
- [Final 38-ID reconciliation](final-reconciliation.md) — per-finding behavioral tests, dated gate results, and every residual that remains open.
- [Capabilities and limits](capabilities.md) — what is shipped in 0.2.15, known limits, and deferred items.
- [Benchmark methodology](benchmarks.md) — warmup plus 10 measured runs, resource metadata, and diagnostic-only wall-clock reporting.
- [Capture and REA](capture-and-rea.md) — evidence bundles, REA index/run/report, real-site captures, and safety.
- [Security and privacy](security-and-privacy.md) — permissions, token storage, redaction, untrusted content, and approval boundaries.
- [Troubleshooting](troubleshooting.md) — bridge/port issues, extension detection, token recovery, missing tools, headless, and updates.

## Project
- [Contributing](../CONTRIBUTING.md) — development setup, checks, script map, test environment variables, and conventions.
- [Correction plan](correction-plan.md) — prioritized remediation lots, traceability matrix, regression gates, and rollout/rollback criteria.
- [Accepted risks](accepted-risks.md) — explicitly approved residual risks, compensating controls, owners, and review criteria.
- [Security policy](../SECURITY.md) — private vulnerability reporting and scope.
- [Changelog](../CHANGELOG.md) — release history.

## Quick start
1. Replace `<owner>/<repo>` with the authorized private repository and authenticate appropriately, then install the plugin with `hermes plugins install --enable <owner>/<repo>`, subject to Plugin Guard review. Do not bypass unreviewed findings with caller-supplied `--force`/`--yolo`; from a reviewed checkout, use `node scripts/install-official.mjs --apply` for the exact-identity scanner gate.
2. Run the setup wizard: `hermes-browser-setup` (or `node ~/.hermes/plugins/hermes-browser/scripts/setup-launch.mjs` if the bin is not on PATH). Token display/clipboard copy is opt-in, not default.
3. Load the bundled extension in Chrome if needed, explicitly reveal or approve copying the token, then paste it into **Extension options → Save pairing**.
4. Ask the agent to use the browser; start with `browser_setup`/`browser_status` if anything is offline.

After an update: `hermes plugins update hermes-browser`, open a new session, reload the unpacked extension, and re-check with `browser_setup`/`browser_status`. For a versioned install/update/rollback, use `node scripts/install-release.mjs --apply` from a checkout (or the pinned commands in [Releases](releases.md)).
