# Contributing

## Requirements

- Node.js 20 or newer.
- Google Chrome or Chromium for manifest/live checks.
- `npm ci` to install development dependencies (`@modelcontextprotocol/sdk`, `ws`, `zod`, `esbuild`).

## Development checks

```bash
npm ci
npm test
npm run check
npm run validate:manifest
npm run test:live:headless
```

- `npm test` rebuilds `server/standalone.cjs`, verifies the bundle and capability gates, and runs the unit test suite.
- `npm run check` runs syntax checks for every source/script/extension file plus the bundle and capability checks.
- `npm run check:full` runs the complete verification including MCP discovery on an isolated port, a temporary headless Chrome when needed, and a default Hermes agent check against the host gateway on port 8766. It never kills 8766; the host gateway must be running.
- `npm run test:live:headless` runs the 48-check live E2E suite against an isolated bridge (prefers port 8776 and falls back to a free loopback port).
- After changing `src/` or `server/`, run `npm run build` (or `npm test`, which builds first) and commit the updated `server/standalone.cjs`.
- Run `hermes plugins validate . --json` when changing plugin metadata, skills, or extension/options text.

## Test environment variables

- `CHROME_PATH`: Chrome/Chromium executable for live tests and the launcher scripts. It is auto-detected by default.
- `HERMES_LIVE_E2E_PORT`: preferred isolated port for the live suite (default `8776`).
- `HERMES_LIVE_KEEP=1`: keep the temporary live-E2E directory for debugging.
- `HERMES_HOME`: `check:full` uses a temporary isolated Hermes home for MCP discovery; do not point it at a live profile for tests.

## Repository script map

- `scripts/setup-launch.mjs` / `hermes-browser-setup`: interactive guided setup wizard.
- `scripts/setup-bridge.mjs`: non-interactive setup/check/rotation CLI (`src/setup-command.mjs`).
- `scripts/pair-bridge.mjs` (`npm run pair`): create/validate the pairing token; `--show-token` displays it.
- `scripts/launch-chrome.mjs` (`npm run launch:chrome`) and `scripts/chrome-launch.mjs`: Chrome launcher/helper with extension loading, debugging port readiness, optional pairing, and temporary-profile cleanup.
- `scripts/ci-chrome.mjs`: CI helper that probes Chrome/Chromium builds for DevTools readiness and extension loading, then prints the first usable path (used by the Checks workflow).
- `scripts/fetch-chrome-for-testing.mjs`: downloads and extracts a pinned, checksum-verified Chrome for Testing build as the CI fallback when system Chrome cannot load the extension or crashes.
- `scripts/capture-real-site.mjs`, `scripts/capture-rea.mjs`, `scripts/capture-rea-run.mjs`, `scripts/capture-rea-report.mjs`: real-site capture and REA handoff scripts.
- `scripts/live-e2e.mjs` (`npm run test:live` / `test:live:headless`): live 48-check browser E2E suite.
- `scripts/full-checkup.mjs` / `scripts/full-checkup-lib.mjs` (`npm run check:full`): complete repository/setup/live/agent verification.
- `scripts/capability-check.mjs`, `scripts/check-standalone-bundle.mjs`, `scripts/validate-manifest.mjs`: capability, bundle, and manifest gates.

## Conventions

- Keep all source strings, prompts, logs, comments, and documentation in English.
- Do not commit pairing tokens, `.env` files, captured evidence, or profile data.
- Do not add `--no-sandbox` to satisfy headless or CI runs.
- Keep browser-control changes bounded and redacted by default; add tests for new tools or behavior before changing code.
- Do not silently install or update extensions from the Chrome Web Store; unpacked/local extension install and reload are consent-gated.
- Keep documentation end-user focused and update the README tool table and capability checks when the tool set changes.
