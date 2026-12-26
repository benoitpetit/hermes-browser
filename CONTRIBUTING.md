# Contributing

By participating in this project, you agree to follow the [Code of Conduct](CODE_OF_CONDUCT.md). Report security issues privately as described in [SECURITY.md](SECURITY.md).

Hermes Browser is a local Chrome extension and MCP server. Keep browser-control changes bounded and redacted by default, and keep end-user documentation focused on the user's goal.

## Requirements
- Node.js 20 or newer.
- Chrome stable on Ubuntu/macOS is the CI target for manifest/live checks; other Chrome/Chromium versions and OS combinations are unproven.
- `npm ci` to install development dependencies (`@modelcontextprotocol/sdk`, `ws`, `zod`, `esbuild`).

## Development checks
```bash
npm ci
npm test
npm run check
npm run validate:manifest
npm run test:live:headless
```

- `npm test` checks bundle freshness before and after the build, rebuilds `server/standalone.cjs` and the visual-diff/state-store worker bundles, then runs bundle, capability, coverage, tool-docs, Markdown-link, schema, and unit-test gates.
- `npm run check` runs the listed JavaScript syntax checks, then version-sync, Markdown-link, bundle, and capability checks; it does not run unit or live tests.
- `npm run verify` stops at the first failure and runs, in order: bundle freshness before any build; `npm run check`; manifest validation; `npm audit --audit-level=high`; `npm test`; and blocking headless live E2E.
- `npm run check:versions` verifies the version across `package.json`, `plugin.json`, `extension/manifest.json`, `server/server.mjs`, the generated `server/standalone.cjs`, `docs/schemas/tools.schema.json`, and `skills/hermes-browser/SKILL.md`.
- `npm run check:full` runs repository tests/checks, manifest/plugin validation, live E2E, MCP discovery on an isolated bridge bound to port `0` (no fixed isolated port is needed for stdio discovery), then a Hermes browser-tool check against the host gateway on 8766. It uses the current `$HOME/.hermes` installation and never kills 8766; the host gateway and installed plugin must be available. Temporary headless Chrome is opt-in via `--allow-temp-chrome` or `HERMES_FULL_CHECKUP_ALLOW_TEMP_CHROME=1`.
- `npm run test:live:headless` runs the full live E2E suite against an isolated bridge bound to port `0`; the suite reads the actual loopback endpoint from the spawned server and uses a 30-minute watchdog with exit code 3.
- After changing `src/` or `server/`, run `npm run build` (or `npm test`, which includes the build and all test gates) and commit the updated `server/standalone.cjs`.
- Run `hermes plugins validate . --json` when changing plugin metadata, skills, or extension/options text.

## Releases
The distribution channel is Git/GitHub Releases; `package.json` is `private`, so the package is not published to npm. `package.json` is the release source of truth; `plugin.json`, `extension/manifest.json`, `server/server.mjs`, generated `server/standalone.cjs`, generated `docs/schemas/tools.schema.json`, and the main Hermes skill must match it.

- `npm run release -- patch|minor|major [--dry-run]` updates all version carriers, rebuilds `server/standalone.cjs`, regenerates `docs/schemas/tools.schema.json`, and promotes non-empty `CHANGELOG.md` `[Unreleased]` notes. It does not commit, tag, or push.
- `npm run release -- check --changelog --clean --tag` runs the full mirror check, requires the current changelog section, a clean tree, and an unused release tag.
- Create an annotated tag (`git tag -a vX.Y.Z -m "vX.Y.Z"`) after merging to `main`; pushing the tag runs the `Release` workflow, which verifies the tag, builds the extension/skills/standalone assets, checks checksums, and creates the GitHub release with generated notes.
- Published releases are immutable: if a release fails or needs changes, cut a new patch. Never move or replace a published release/tag.
- See [Releases and versioned installs](docs/releases.md) for asset, install, rollback, and troubleshooting details.

## Environment variables

Runtime/user-configurable variables are documented in the [README configuration table](README.md#configuration) and [Security and privacy](docs/security-and-privacy.md). Additional development/checkup variables:

- `CHROME_PATH`: Chrome/Chromium executable for live tests and launcher scripts; auto-detected by default.
- `HERMES_LIVE_E2E_PORT`: legacy preferred-port helper input. The current live-E2E bridge always binds port `0` and discovers its actual endpoint, so no fixed port override is needed.
- `HERMES_LIVE_KEEP=1`: keep the temporary live-E2E directory for debugging.
- `HERMES_FULL_CHECKUP_ALLOW_TEMP_CHROME=1`: explicitly allow temporary headless Chrome when no active extension is connected in `check:full` (equivalent to `--allow-temp-chrome`).
- `HERMES_BROWSER_PLUGIN_ROOT`: override the installed plugin path used by `check:full` and `install:official`.
- `HERMES_BROWSER_BACKUP_DIR`: override the backup directory used by `install:official`.
- `HOME`: selects the Hermes installation root used by `check:full`; it is not an `HERMES_HOME` setting.
- `CHROME_CANDIDATES` and `CHROME_EXTRA_ARGS`: CI Chrome probe inputs; `GITHUB_REPOSITORY` and `GITHUB_SERVER_URL` are supplied by GitHub Actions to release packaging. Windows browser discovery also reads `LOCALAPPDATA`, `LocalAppData`, `PROGRAMFILES`, and `ProgramFiles(x86)` as platform environment values, not project configuration.

## Repository script map

The npm command surface is in `package.json`; `npm run` lists it. The source scripts are grouped here so every script entry has an owner/purpose:

- Setup/runtime: `setup-launch.mjs` (interactive `hermes-browser-setup`), `setup-bridge.mjs` (`npm run setup`), `pair-bridge.mjs` (`pair`), `launch-chrome.mjs` (`launch:chrome`), `chrome-launch.mjs` (shared launcher), and `ci-chrome.mjs` (runner Chrome probe).
- Build and verification: `verify.mjs` (`verify`); `benchmark.mjs` (`benchmark`, repeatable diagnostic measurements); `full-checkup.mjs` / `full-checkup-lib.mjs` (`check:full`); `capability-check.mjs` (`check:capabilities`); `check-standalone-bundle.mjs` (`check:bundle`); `check-version.mjs` (`check:versions`); `validate-manifest.mjs` (`validate:manifest`); `check-tool-coverage.mjs` (`check:coverage`); `check-tool-docs.mjs` (`check:docs`); `export-schemas.mjs` (`export:schemas`/`check:schemas`); and `expected-tools.mjs` (canonical tool registry used by checks).
- Browser tests/evidence: `live-e2e.mjs` (`test:live` / `test:live:headless`), `capture-real-site.mjs`, and `capture-rea.mjs`, `capture-rea-run.mjs`, `capture-rea-report.mjs` (capture, index, execute, report).
- Release/install: `release.mjs` (`release`), `build-release.mjs` (`build:release`), `release-notes.mjs` (`release:notes`), `install-release.mjs` (`install:release`), `install-official.mjs` (`install:official` / `install:official:apply`), and `sync-installed-plugin.mjs` (`sync:plugin` / `check:installed`).
- Cleanup: `clean.mjs` (`clean`) removes ignored build/test outputs (`dist/`, `hermes-browser-extension/`, `coverage/`).

`npm test`, `npm run check`, and `npm run verify` are not interchangeable: unit/live tests are not part of `npm run check`, and manifest validation, dependency audit, and live E2E require the broader verify gate.

## Conventions
- Keep all source strings, prompts, logs, comments, and documentation in English.
- Do not commit pairing tokens, `.env` files, captured evidence, or profile data.
- Do not add `--no-sandbox` to satisfy headless or CI runs.
- Keep browser-control changes bounded and redacted by default; add tests for new tools or behavior before changing code.
- Do not silently install or update extensions from the Chrome Web Store; unpacked/local extension install and reload require `confirm:true`.
- Treat the code source as the source of truth. If a document contradicts the code, correct the document (or report the gap); do not change code to satisfy prose.
- Keep documentation end-user focused and update `docs/tools.md` and capability checks when the tool set changes.
- Keep `package.json`, `plugin.json`, and `extension/manifest.json` on the same semantic version, and add a `CHANGELOG.md` section before a release.
- Do not publish the npm package (`private: true`); use Git tags/GitHub Releases for distribution.

## Documentation
- `README.md` is the user-facing entry point: what it is, requirements, install/quickstart, usage, configuration, troubleshooting, development, and links to detailed guides. Keep it concise; put depth in `docs/`.
- `docs/` holds user guides and the tool reference; `docs/tools.md` is the complete 107-tool reference, grouped by area.
- `docs/releases.md` documents tags/assets, the release installer, pinned plugin/skills/extension installs, rollback, troubleshooting, and the maintainer release process.
- Maintainer/agent skills live in `skills/`; keep them operational and avoid duplicating README prose.
- Update `docs/tools.md` and capability checks when tools change; update `CHANGELOG.md` for user-visible changes.
- Run a Markdown link/anchor check after documentation changes, and keep internal links/anchors valid.

## Known limitations
- The self-hosted plugin can trigger a Hermes Plugin Guard caution. The official installer derives `--force` only from exact reviewed stable scanner identities; caller-supplied `--force`/`--yolo` has no authority and unreviewed identities block installation.
- Automated runs do not install or update extensions from the Chrome Web Store; unpacked/local extension install and reload remain confirmation-gated (`confirm:true`).
- `browser_downloads_show` opens an OS GUI and is intentionally not exercised by the automated live E2E.
- Hermes' plugin guard reports two reviewed false positives: `read_secrets_file` for the single-line vendored axe-core bundle and `setuid_setgid` for the CI Chrome sandbox helper. The checkup allowlist is exact; any other or moved finding remains a failure.
- The Checks workflow retains the Linux setuid `chrome-sandbox` helper beside the resolved Chrome/Chromium binary and requires active sandbox proof from behavioral evidence; argument absence alone is insufficient. It never forces `--disable-namespace-sandbox`. A missing helper or missing/failed active sandbox proof fails the run.
