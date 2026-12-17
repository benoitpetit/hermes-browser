# Capture and REA

`browser_capture_case` creates a bounded, point-in-time evidence bundle for reverse-engineering/debugging. It is not a replayable HAR or a full page archive. Screenshots are unredacted and may contain visible sensitive data; treat the output directory as sensitive.

## Capture bundle

`browser_capture_case` writes a new directory containing:

- `manifest.json` — status, bounds, counts, warnings/errors, file hashes, and redaction notes.
- `network.json` / `network.har` — request/response metadata and an optional HAR.
- `console.json` — bounded console messages/errors.
- `dom/` — serialized DOM/control data, chunked when large.
- `scripts/` — page/inline scripts, and `scripts/sourcemaps/` when source maps are opted in.
- `screenshots/` — viewport/full-page/element screenshots (not redacted).

Bodies are opt-in: `include_bodies` with `include_request_body`/`include_response_body`, bounded by `max_body_chars`/`max_bodies`/network/console/DOM limits. `include_source_maps` fetches referenced maps into `scripts/sourcemaps/`; maps can contain original source and are not redacted. The tool does not overwrite an existing directory. A partial bundle is still useful; the manifest records failed sections/warnings instead of pretending success.

Start with a simple capture, then add bodies/source maps only when needed:

```text
browser_capture_case
  output_dir: /local/path/evidence
  include_bodies: false
  include_source_maps: false
  max_dom_chars: 30000
  network_limit: 200
  console_limit: 200
```

The exact limits/defaults are documented in the tool schema and the README tool table. Keep captures local; they can contain page source, tokens, personal data, and network payloads.

## REA handoff: index

```bash
node scripts/capture-rea.mjs <capture-dir> --out rea-index.json
# or: npm run capture-rea -- <capture-dir> --out rea-index.json
```

The index (`hermes-browser-rea-handoff/1`) records status, counters, scripts with `file`/`sha256`/`bytes`/`sourceMapFile`/`sourceMapError`, network, console, DOM, and warnings. It validates the bundle and does not analyze the app. Use its paths with the REA JavaScript application and web network capture tools. Source maps/screenshots remain sensitive.

## REA handoff: run and report

Dry run (prints the plan, writes nothing):

```bash
node scripts/capture-rea-run.mjs <capture-dir> --out-dir <rea-dir>
```

Real run:

```bash
node scripts/capture-rea-run.mjs <capture-dir> --out-dir <rea-dir> --run
```

It runs `analyze-javascript-application` on `scripts/` and `inspect-web-network-capture` on `network.har`, captures stdout/stderr/hashes, and writes `summary.json` with status `complete`/`partial`. Use `--force` to replace a non-empty output directory, `--rea-bin`/`REA_CLI` to override the pinned `npx -y rea-agents@6.7.0` command, and `--json` for machine-readable output. On failure, inspect the evidence/summary; a partial result is better than a silent success.

Consolidated report:

```bash
node scripts/capture-rea-report.mjs <rea-dir> --out report.json
```

It projects app/network summary views with `inspect-analysis-view`, writes `app-summary.json`/`network-summary.json` and `report.json`, and reports `partial` if a view fails. The report contains summary evidence/metadata, not raw source, but keep it local.

## Real-site capture

```bash
node scripts/capture-real-site.mjs --url https://example.com --out /tmp/evidence
# headless:
node scripts/capture-real-site.mjs --headless --url https://example.com --out /tmp/evidence
```

This starts a temporary Chrome profile/extension, captures a bundle, runs the REA pass/report, and prints the run directory. It requires external network access and is not part of `npm test` because the target is external/non-reproducible. Sites requiring login, uploads, downloads, or unusual certificates may need manual setup and are not fully covered by the automated path.

## Limits and safety

- Capture is point-in-time; the watcher is bounded polling, not a CDP event stream.
- Bodies/source maps are opt-in; source maps are not redacted because they can contain original source.
- HAR is evidence, not a replayable archive; network data may be sensitive.
- Keep bundles/REA evidence local; do not commit them. The repo's GitHub documentation is end-user only and does not include captures/specs/plans.
- If a capture is partial, fix the specific section/limits and recapture rather than claiming the bundle is complete.