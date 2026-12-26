# Capture and REA

`browser_capture_case` creates a bounded, point-in-time evidence bundle for inspecting a page and collecting evidence. It is not a replayable HAR or a full page archive. Screenshots are unredacted and may contain visible sensitive data; treat the output directory as sensitive.

## Quick start
1. Capture with `browser_capture_case` (an MCP tool; schema in [MCP tools](tools.md)). Start minimal:
   ```text
   browser_capture_case
     output_dir: /local/path/evidence
     include_bodies: false
     include_source_maps: false
     max_dom_chars: 30000
     network_limit: 200
     console_limit: 200
   ```
   The tool writes a new directory and returns a path/warnings/error. It does not run the REA pass.
2. Index the bundle:
   ```bash
   node scripts/capture-rea.mjs <capture-dir> --out rea-index.json
   # or: npm run capture-rea -- <capture-dir> --out rea-index.json
   ```
3. Run the REA pass (dry run first, then `--run`):
   ```bash
   node scripts/capture-rea-run.mjs <capture-dir> --out-dir <rea-dir>
   node scripts/capture-rea-run.mjs <capture-dir> --out-dir <rea-dir> --run --confirm
   ```
4. Produce the consolidated report:
   ```bash
   node scripts/capture-rea-report.mjs <rea-dir> --out report.json
   ```
5. Review `manifest.json`/warnings and the summary before sharing or deleting the bundle.

## Capture bundle
`browser_capture_case` writes a new directory containing:

- `manifest.json` — status, bounds, counts, warnings/errors, file hashes, and redaction notes.
- `network.json` / `network.har` — request/response metadata and an optional HAR.
- `console.json` — bounded console messages/errors.
- `dom/` — serialized DOM/control data, chunked when large.
- `scripts/` — page/inline scripts, and `scripts/sourcemaps/` when source maps are opted in.
- `screenshots/` — viewport/full-page/element screenshots. They are not redacted and may contain visible sensitive page data. When captured through Hermes Browser's screenshot path, the Hermes in-page visual overlay is hidden before the CDP capture and restored afterwards, including on failure; external/OS capture methods are outside that guarantee.

Bodies are opt-in: `include_bodies` with `include_request_body`/`include_response_body`, bounded by `max_body_chars`/`max_bodies`/network/console/DOM limits. `include_source_maps` fetches referenced maps into `scripts/sourcemaps/`; maps can contain original source and are not redacted. The tool does not overwrite an existing directory. A partial bundle is still useful; the manifest records failed sections/warnings instead of pretending success.

Keep captures local; they can contain page source, tokens, personal data, and network payloads. If a capture is partial, fix the specific section/limits and recapture rather than claiming the bundle is complete.

## REA handoff: index
```bash
node scripts/capture-rea.mjs <capture-dir> --out rea-index.json
# or: npm run capture-rea -- <capture-dir> --out rea-index.json
```

The index (`hermes-browser-rea-handoff/1`) records status, counters, scripts with `file`/`sha256`/`bytes`/`sourceMapFile`/`sourceMapError`, network, console, DOM, and warnings. It validates the bundle and does not analyze the app. Use its paths with the REA JavaScript application and web network capture tools. Source maps/screenshots remain sensitive.

## REA handoff: run and report
Dry run (prints the steps, writes nothing):

```bash
node scripts/capture-rea-run.mjs <capture-dir> --out-dir <rea-dir>
```

Real run:

```bash
node scripts/capture-rea-run.mjs <capture-dir> --out-dir <rea-dir> --run --confirm
```

It runs `analyze-javascript-application` on `scripts/` and `inspect-web-network-capture` on `network.har`, captures stdout/stderr/hashes, and writes `summary.json` with status `complete`/`partial`. Real execution requires `--run --confirm`; use `--force` to replace a non-empty output directory and `--json` for machine-readable output. REA executes only the exact local `rea-agents@7.2.0` production dependency: runtime `npx`, network-fetched code, and ambient `REA_CLI` overrides are not used. External run/report requires Node.js `^22.23.4 || ^24.22.1 || >=26.12.1`; unsupported runtimes return `REA_NODE_UNSUPPORTED`, and a core-only/missing installation returns `REA_DEPENDENCIES_MISSING` with reviewed-installer remediation. On failure, inspect the evidence/summary; a partial result is better than a silent success.

Consolidated report:

```bash
node scripts/capture-rea-report.mjs <rea-dir> --out report.json
# machine-readable result: add --json
```

It projects app/network summary views with `inspect-analysis-view`, writes `app-summary.json`/`network-summary.json` and `report.json`, and reports `partial` if a view fails. The report contains summary evidence/metadata, not raw source, but keep it local.

## Real-site capture
```bash
node scripts/capture-real-site.mjs --url https://example.com --out /tmp/evidence
# headless:
node scripts/capture-real-site.mjs --headless --url https://example.com --out /tmp/evidence
```

This starts a temporary Chrome profile/extension, captures a bundle, runs the REA pass/report, and prints the run directory. It requires external network access and is optional. Sites requiring login, uploads, downloads, or unusual certificates may need manual setup and are not fully covered by the automated path.

## Sensitivity review
Before sharing a bundle, review:

- The manifest for paths, counts, warnings, and redaction notes.
- Network metadata for URLs/query parameters, cookies, authorization headers, and other secrets; bodies/source maps are opt-in and can contain secrets/source.
- Console and script content for embedded credentials, tokens, or personal data.
- Screenshots, which are not redacted and may contain visible sensitive data.

Delete bundles/evidence when no longer needed; keep them local and do not commit them. If a bundle contains secrets you did not intend to capture, rotate any exposed credentials and treat the bundle as compromised.

## Limits and safety
- Capture is point-in-time; the watcher supports bounded polling or bounded CDP event-stream mode.
- Bodies/source maps are opt-in; source maps are not redacted because they can contain original source.
- HAR is evidence, not a replayable archive; network data may be sensitive.
- Keep bundles/REA evidence local; do not commit them.
- The REA pass is local/offline and pinned to `rea-agents@7.2.0`; it does not use runtime `npx`, network-fetched code, or `REA_CLI`. Install locked production dependencies with the reviewed installer (or `npm ci` in a source checkout) before run/report.
- If a capture is partial, fix the specific section/limits and recapture rather than claiming the bundle is complete.
