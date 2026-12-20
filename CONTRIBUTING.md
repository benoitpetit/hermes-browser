# Contributing

By participating in this project, you agree to follow the [Code of Conduct](CODE_OF_CONDUCT.md). Report security issues privately as described in [SECURITY.md](SECURITY.md).

Hermes Browser is a local Chrome extension and MCP server. Keep browser-control changes bounded and redacted by default, and keep end-user documentation focused on the user's goal.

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
- `npm run check` runs syntax checks for every source/script/extension file plus the bundle, capability, and version-sync checks.
- `npm run check:versions` verifies `package.json`, `plugin.json`, and `extension/manifest.json` share a semantic version.
- `npm run check:full` runs the complete verification including MCP discovery on an isolated port, a temporary headless Chrome when needed, and a default Hermes agent check against the host gateway on port 8766. It never kills 8766; the host gateway must be running.
- `npm run test:live:headless` runs the full live E2E suite against an isolated bridge (prefers port 8776 and falls back to a free loopback port).
- After changing `src/` or `server/`, run `npm run build` (or `npm test`, which builds first) and commit the updated `server/standalone.cjs`.
- Run `hermes plugins validate . --json` when changing plugin metadata, skills, or extension/options text.

## Releases
The distribution channel is Git/GitHub Releases; `package.json` is `private`, so the package is not published to npm. Versions live in `package.json`, `plugin.json`, and `extension/manifest.json` and must stay identical.

- `npm run release -- patch|minor|major [--dry-run]` bumps the three versions and promotes `CHANGELOG.md` `[Unreleased]` notes into the new section. It does not commit, tag, or push.
- `npm run release -- check --changelog --clean --tag` verifies versions, changelog, clean tree, and that the release tag does not exist.
- Create an annotated tag (`git tag -a vX.Y.Z -m "vX.Y.Z"`) after merging to `main`; pushing the tag runs the `Release` workflow, which verifies the tag, builds the extension/skills/standalone assets, checks checksums, and creates the GitHub release with generated notes.
- Published releases are immutable: if a release fails or needs changes, cut a new patch. Never move or replace a published release/tag.
- See [Releases and versioned installs](docs/releases.md) for asset, install, rollback, and troubleshooting details.

## Test environment variables
- `CHROME_PATH`: Chrome/Chromium executable for live tests and the launcher scripts. It is auto-detected by default.
- `HERMES_LIVE_E2E_PORT`: preferred isolated port for the live suite (default `8776`).
- `HERMES_LIVE_KEEP=1`: keep the temporary live-E2E directory for debugging.
- `HERMES_HOME`: `check:full` uses a temporary isolated Hermes home for MCP discovery; do not point it at a live profile for tests.
- Internal/CI-only variables are not user configuration: `CHROME_CANDIDATES` (`scripts/ci-chrome.mjs`), `GITHUB_REPOSITORY`/`GITHUB_SERVER_URL` (provided by GitHub Actions to `scripts/build-release.mjs`), and `LOCALAPPDATA`/`PROGRAMFILES` (Windows Chrome path detection in `scripts/chrome-launch.mjs`).

## Repository script map
- `scripts/setup-launch.mjs` / `hermes-browser-setup`: interactive guided setup wizard.
- `scripts/setup-bridge.mjs`: non-interactive setup/check/rotation CLI (`src/setup-command.mjs`).
- `scripts/pair-bridge.mjs` (`npm run pair`): create/validate the pairing token; `--show-token` displays it.
- `scripts/launch-chrome.mjs` (`npm run launch:chrome`) and `scripts/chrome-launch.mjs`: Chrome launcher/helper with extension loading, debugging port readiness, optional pairing, and temporary-profile cleanup.
- `scripts/ci-chrome.mjs`: CI helper that probes Chrome/Chromium builds for DevTools readiness and extension loading, then prints the first usable path. The Checks workflow sets `CHROME_EXTRA_ARGS=--disable-namespace-sandbox` and ensures the setuid sandbox helper is executable, because the runner blocks user namespaces.
- `scripts/capture-real-site.mjs`, `scripts/capture-rea.mjs`, `scripts/capture-rea-run.mjs`, `scripts/capture-rea-report.mjs`: real-site capture and REA handoff scripts.
- `scripts/live-e2e.mjs` (`npm run test:live` / `test:live:headless`): full live browser E2E suite.
- `scripts/full-checkup.mjs` / `scripts/full-checkup-lib.mjs` (`npm run check:full`): complete repository/setup/live/agent verification.
- `scripts/capability-check.mjs`, `scripts/check-standalone-bundle.mjs`, `scripts/validate-manifest.mjs`: capability, bundle, and manifest gates.
- `scripts/expected-tools.mjs`, `scripts/check-tool-coverage.mjs`, `scripts/check-tool-docs.mjs`, `scripts/export-schemas.mjs`: canonical tool registry, live-coverage and docs drift gates, and the JSON Schema export (`docs/schemas/tools.schema.json`, `npm run export:schemas` / `check:schemas`).
- `scripts/verify.mjs` (`npm run verify`): aggregated gate (check + tests/gates + live E2E headless). `scripts/clean.mjs` (`npm run clean`): removes the git-ignored build/test artifacts (`dist/`, `hermes-browser-extension/`, `coverage/`).
- `scripts/check-version.mjs`, `scripts/release.mjs`, `scripts/build-release.mjs`, `scripts/release-notes.mjs`, `scripts/install-release.mjs`: version sync, release prep/build/notes, and release installer.

## Conventions
- Keep all source strings, prompts, logs, comments, and documentation in English.
- Do not commit pairing tokens, `.env` files, captured evidence, or profile data.
- Do not add `--no-sandbox` to satisfy headless or CI runs.
- Keep browser-control changes bounded and redacted by default; add tests for new tools or behavior before changing code.
- Do not silently install or update extensions from the Chrome Web Store; unpacked/local extension install and reload are consent-gated.
- Treat the code source as the source of truth. If a document contradicts the code, correct the document (or report the gap); do not change code to satisfy prose.
- Keep documentation end-user focused and update `docs/tools.md` and capability checks when the tool set changes.
- Keep `package.json`, `plugin.json`, and `extension/manifest.json` on the same semantic version, and add a `CHANGELOG.md` section before a release.
- Do not publish the npm package (`private: true`); use Git tags/GitHub Releases for distribution.

## Documentation
- `README.md` is the user-facing entry point: what it is, requirements, install/quickstart, usage, configuration, troubleshooting, development, and links to detailed guides. Keep it concise; put depth in `docs/`.
- `docs/` holds user guides and the tool reference; `docs/tools.md` is the complete 106-tool reference, grouped by area.
- `docs/releases.md` documents tags/assets, the release installer, pinned plugin/skills/extension installs, rollback, troubleshooting, and the maintainer release process.
- Maintainer/agent skills live in `skills/`; keep them operational and avoid duplicating README prose.
- Update `docs/tools.md` and capability checks when tools change; update `CHANGELOG.md` for user-visible changes.
- Run a Markdown link/anchor check after documentation changes, and keep internal links/anchors valid.

## Known limitations
- The self-hosted plugin triggers a caution from Hermes' security scan; its install/update commands use `--force` after review. Do not use `--force` for unknown plugins.
- Automated runs do not install or update extensions from the Chrome Web Store; unpacked/local extension install and reload remain consent-gated.
- `browser_downloads_show` opens an OS GUI and is intentionally not exercised by the automated live E2E.
- The Checks workflow relies on a setuid `chrome-sandbox` helper for Chromium. It installs Google Chrome's helper beside the resolved Chromium binary and forces `--disable-namespace-sandbox` because the runner blocks unprivileged user namespaces. If the runner image changes the Chromium path or no helper is available, the workflow fails early with a clear message; revisit the helper setup then.
