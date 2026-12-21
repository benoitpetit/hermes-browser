# finalizzze report - hermes_browser

Run: 2026-12-19 - branch `main` - mode: read-only - stack: JS/TS (package.json, Node 20+, Chrome)

Verdict: READY - checks green, no secret in the tree or history, A-Z re-audit clean; read-only report mode, no commit.

## Initial state

- Git: clean, `main` at `960541e` (`release: v0.2.10`); 103 tracked files, 0 untracked, 0 tracked-but-ignored.
- Structure: `src/`, `server/`, `extension/`, `scripts/`, `tests/`, `docs/`, `skills/`, plus ignored build outputs `dist/`, `hermes-browser-extension/`, `node_modules/`; no parasites, huge files, empty dirs, or tracked build artifacts.
- Docs: `README.md`, `LICENSE`, `CHANGELOG.md`, `CONTRIBUTING.md`, `SECURITY.md`; 9 files under `docs/`; README claims 86 tools and 0.2.10; `npm run check:versions` OK.
- Code/deps: 86 tools; no source TODO/FIXME; only 3 TODO comments inside the vendored `server/standalone.cjs` bundle and one package-lock integrity hash (not findings).
- Tests/CI: 156 unit tests; live E2E 49/49; `release.yml` and `test.yml` workflows; build, bundle check, capabilities check, and live test pass.
- Baseline: `npm test` exit 0 (156/156); `npm run check` exit 0 (PASS, 2 known warnings); `npm run test:live:headless` exit 0 (49/49).
- Secrets: `core/cli.js secret-scan --json --history`: 96 scanned, 7 skipped, 0 findings; history 0 findings.

## Plan

- [x] P0: none.
- [ ] P1: none.
- [ ] P2: no actionable item. The three TODO comments in `server/standalone.cjs` come from the vendored bundle, not application code; no fix required.

## Skipped

- `Clean`, `Code`, `Docs`, `Git`: read-only mode; the user explicitly asked for a report only. No edits, commits, quarantine, or dependency changes.

## Done per phase

### Audit

Full A-Z inventory: structure, git state, docs, code/dependencies, tests/CI, build health. Result: clean; no P0/P1/P2 actionable findings. Secrets clean (tree and history). Baseline green.

### Report

Final A-Z re-audit on the final tree: same clean result; the only untracked file is this report. No new findings. Report finalized; disposition: keep at the repo root (read-only mode).

### Clean / Code / Docs / Git

Not run (read-only mode; explicit report-only request).

## Functional fixes

None.

## Quarantine

n/a (read-only; no quarantine created).

## Remaining

### To fix

- None.

### To decide

- None.

## Verification

- tests: `npm test` -> 156/156 pass, 0 fail; `npm run check` -> PASS (0 hard failures, 2 known warnings); `npm run test:live:headless` -> 49/49 PASS.
- build/typecheck/lint: `npm run check` PASS (syntax, versions, bundle, capabilities); no dedicated typecheck script in the manifest.
- A-Z re-audit: clean; only `FINALIZZZE-REPORT.md` is untracked.
- README claims checked: 86 tools, 0.2.10, commands/paths; `npm run check:versions` OK; no mismatch.
- secrets: 0 findings in tree and history (96 scanned, 7 skipped); no full values printed.
- quarantine: n/a (read-only).
- git status: clean except `FINALIZZZE-REPORT.md` (read-only report, not committed).
- report disposition: keep at repo root.
- commits: 0 since `960541e`.

## Verdict

READY - read-only report mode. No code changes, no commit. The repository is clean and its checks pass; next actions (not performed): commit/keep the report, or request cleanup/fixes if you want them.

---

# finalizzze run 2026-12-20 (full, standard)

Run: 2026-12-20 - branch `finalizzze/2026-12-20` - mode: full - profile: standard - stack: JS/TS (package.json, Node 20+, Chrome MV3)

Verdict: READY - checks green (including repaired `validate:manifest`), secrets tree/history clean, A-Z re-audit clean, quarantine verified (core verdict: READY). Gates timed out; non-interactive defaults applied (quarantine kept, report kept, README kept, MIT kept, no CoC).

## Initial state (2026-12-20)

- Git: base `960541e` (`release: v0.2.10`, `main`); working branch `finalizzze/2026-12-20`; WIP commit `2c8d363` = 73 files (32 modified + 41 new) carrying the uncommitted 0.2.11 work; `FINALIZZZE-REPORT.md` excluded from the WIP commit and tracked with this ledger. Previous report (read-only run 2026-12-19) kept above; its Remaining list was empty.
- Stack: Node 20+ ESM package (`package.json`) with Chrome MV3 extension, MCP server, scripts and tests; version 0.2.11, 106 tools.
- Structure, docs, code, tests/CI, Baseline and secrets: filled by phase 1 (audit) below.

## Phase 1 - Audit (2026-12-20, read-only)

Scope: full A-Z pass on branch `finalizzze/2026-12-20` at `e13cc3b` (WIP `2c8d363`, base `960541e`). Skipped trees (never walked): `.git`, `node_modules`, `dist`, `vendor`, the absent `hermes-browser-extension/`, and the generated `server/standalone.cjs` bundle (excluded from dead-code/TODO heuristics). `gitleaks`/`trufflehog`: skipped (not installed; the core secret scan was used).

### Stack
- JS/TS: `package.json` (ESM, Node 20+), Chrome MV3 extension (`extension/`), MCP server (`server/server.mjs` + shipped bundle `server/standalone.cjs`), `src/`, `scripts/`, `tests/`, `docs/`, `skills/`. No workspace/monorepo manifests. Version 0.2.11, 106 MCP tools.

### Inventory (every line answered)
- Structure
  - Layout: readable (`src/`, `tests/`, `docs/`, `scripts/`, `extension/`, `server/`, `skills/`); root has 13 loose files (above the ~10 threshold), including `PLAN-0.2.11.md` and `ANALYSE-CAPACITES-POSSIBILITES.md` (design/plan docs) and `FINALIZZZE-REPORT.md` (report).
  - Parasites (`*.bak`, `*.old`, `*.orig`, `*~`, `*.tmp`, `*.log`, `.DS_Store`, `Thumbs.db`, `__pycache__`, `*.pyc`, `*.tsbuildinfo`, `.cache/`): clean.
  - Leftover temp: `.tmp-capability-check/` (ignored; holds `state.key`, hidden by the `*.key` ignore rule, and an empty `.hermes/hermes-browser/audit/` dir). Created on every run by `scripts/capability-check.mjs` (`homeDirectory: path.join(root, '.tmp-capability-check')`) and never removed.
  - Empty dirs: `.tmp-capability-check/.hermes/hermes-browser/audit` (inside the temp dir).
  - Suspicious names: clean.
  - Huge files (>10 MB, excluding vendored trees): clean.
  - Committed artifacts: `vendor/axe-core.min.js` (vendored runtime asset, referenced by `src/browser-tools.mjs`), `server/standalone.cjs` (intentional shipped bundle referenced by `mcp.json`), `docs/schemas/tools.schema.json` (generated contract, drift-checked by `check:schemas`) — intentional, not junk. Binary blobs: 7 legitimate images (`assets/hermes-browser-banner.png`, `assets/readme/*.webp`, `extension/icons/icon*.png`).
- Git
  - Repo present: yes; branch `finalizzze/2026-12-20`; clean after WIP (`2c8d363`) and report (`e13cc3b`); only `.finalizzze/` untracked (audit evidence).
  - Untracked: `.finalizzze/`. Tracked-but-ignored: none. Ignored-but-present: `.tmp-capability-check/`, `dist/` (built 0.2.11 release artifacts), `node_modules/`.
  - Merge markers: clean. Large objects: 1349 loose objects, 38.21 MiB, no pack (flag only; history contains several large `standalone.cjs` revisions).
- Docs
  - README: present, user-facing, consistent (106 tools, 0.2.11, MIT); all referenced `scripts/*.mjs` paths exist; command list matches package.json. LICENSE: MIT ("Copyright (c) 2026 Hermes Browser contributors"), consistent with README. CHANGELOG: present; `[0.2.11]` promoted; 0.2.1..0.2.11 ascending, then `[Unreleased]`, then `[0.2.0]` at the bottom (0.2.0 ordering leftover). CONTRIBUTING and SECURITY present; CODE_OF_CONDUCT absent (optional).
  - Markdown classification: standard (`README.md`, `CHANGELOG.md`, `CONTRIBUTING.md`, `SECURITY.md`, `docs/*` user/maintainer guides, `skills/*/SKILL.md` skills); design/plan (`PLAN-0.2.11.md`, `ANALYSE-CAPACITES-POSSIBILITES.md`); report (`FINALIZZZE-REPORT.md`).
  - Stale docs: `CONTRIBUTING.md` lines 23 and 49 still call the live suite "48-check" (outdated count). `docs/capabilities.md` mentions extension 0.2.10 intentionally (compatibility row).
  - Docs referencing missing files/commands: clean (all checked `scripts/*.mjs` paths exist; `check:full`, `test:live`, `setup`, `release` scripts exist).
- Code and dependencies
  - Dead-file candidates: clean (every tracked `src/`, `extension/`, `scripts/` and `server/server.mjs` basename is referenced elsewhere).
  - Unused deps: clean (`@modelcontextprotocol/sdk` subpath imports in `server/server.mjs`, `pdf-lib` in `src/browser-tools.mjs` + tests, `ws` in scripts, `zod` in server/src/scripts; devDeps: `esbuild` in the build/check scripts, `pixelmatch`+`pngjs` in `src/browser-tools.mjs` and tests).
  - Duplicate utilities: `redactUrl` exported by `extension/helpers.mjs` (full implementation with hash redaction) and `src/bridge-core.mjs` (simpler copy without hash redaction) — drift risk.
  - TODO/FIXME/HACK/XXX in application source: 0 (vendored/generated excluded). Commented-out code blocks: clean. Env files: none.
- Tests and CI
  - 48 `tests/*.test.mjs` files; runner `node --test tests/*.test.mjs` inside `npm test`. CI: `.github/workflows/test.yml` (audit, npm test, check + validate:manifest, sandbox helper, live headless, headed informational under Xvfb) and `.github/workflows/release.yml` (verify, build/assets, checksums, release).
  - CI coverage: the workflow runs the verify components explicitly but never invokes `npm run verify` (drift risk if verify changes). `validate:manifest` is currently red (see Baseline).

### Baseline (frozen)
- `npm test` -> exit 0 (247/247 pass; build, bundle, capabilities, coverage, docs, schema gates PASS).
- `npm run check` -> exit 0 (PASS, 0 hard failures, 2 known warnings).
- `npm run validate:manifest` -> exit 1: `AssertionError: Browser-control permissions are incomplete or unexpected` — actual permissions include `sessions` (added for `browser_sessions`), the expected array in `scripts/validate-manifest.mjs:12` lacks it. Pre-existing in the WIP snapshot; the CI step `npm run check && npm run validate:manifest` would fail.
- `npm run test:live:headless` -> exit 0 (full live E2E green: import/export, MCP resources/prompts, sessions restore, emulation presets, PDF bookmarks, downloads pause/resume/SHA-256, etc.).
- Evidence: `.finalizzze/checks-baseline.json`.

### Secrets
- `core/cli.js secret-scan --json --history` -> `.finalizzze/secrets.json`: 137 files scanned, 7 skipped, 0 tree findings, 0 history findings. No `file:line` to report.

### Summary
The repository is in good shape: clean structure outside two internal design/plan docs at the root and one leftover temp directory created by `capability-check`; a coherent README/CHANGELOG/LICENSE/version 0.2.11 with 106 documented tools; no dead files, no TODO/FIXME, no unused dependency, no env files, no secrets in tree or history. The only red check is `npm run validate:manifest` (missing `sessions` in the expected permissions array); `npm test`, `npm run check` and the live E2E are green. Remaining work is small and local: fix the manifest validator, remove/quarantine the two design/plan docs at the root (and the leftover temp dir), refresh two stale doc counts, align CI with `npm run verify`, and tidy two P2 items.

## Plan (2026-12-20)

- [x] P0 `scripts/validate-manifest.mjs` expects permissions without `sessions` -> `npm run validate:manifest` exits 1 (CI step red) — owner: code — reversible: yes. DONE in `2755d90` (pre-existing failure repaired after user approval).
- [x] P0 Design/plan docs at the public root: `PLAN-0.2.11.md` and `ANALYSE-CAPACITES-POSSIBILITES.md` — owner: clean (quarantine or move out of the public tree) — reversible: yes. DONE: quarantined in `.finalizzze/quarantine/2026-12-20T03-23-20-4b23/`.
- [x] P1 Leftover `.tmp-capability-check/` at the root (ignored temp dir with `state.key`); add explicit ignore + clean it and make `scripts/capability-check.mjs` clean up (or use a temp dir outside the repo) — owner: clean + code — reversible: yes. DONE in `7be61a7` (script uses `os.tmpdir()` + exit cleanup; stale dir quarantined in the same run).
- [x] P1 Stale docs: `CONTRIBUTING.md` still says "48-check" live suite (lines 23, 49); update wording/count — owner: docs — reversible: yes. DONE in `71741d4` (count removed; script map and dev env notes refreshed; `HERMES_BROWSER_SESSION_ID` documented in README + security doc).
- [x] P1 CI alignment: `.github/workflows/test.yml` runs verify's components but not `npm run verify`; invoke verify (or keep exact parity) so gate drift is caught — owner: git — reversible: yes. DONE in `9688b54` (CI now runs `npm run verify`, then `npm run validate:manifest`; duplicate steps removed).
- [ ] P2 Duplicate `redactUrl` helpers (`extension/helpers.mjs` vs `src/bridge-core.mjs`, the latter without hash redaction) — owner: code — **To decide** (behaviour differs, not merged per protocol; see Code phase).
- [x] P2 CHANGELOG `[0.2.0]` remains after `[Unreleased]` at the bottom; normalize ordering — owner: docs — reversible: yes. DONE in `04f6caa` (order 0.2.0..0.2.11 then Unreleased).
- [ ] P2 `FINALIZZZE-REPORT.md` disposition (keep / move to docs / delete) at the report gate; `vendor/axe-core.min.js`, `server/standalone.cjs` and `docs/schemas/tools.schema.json` are intentional tracked assets (note only).

## Phase 2 - Clean (2026-12-20)

Batch 1 (quarantine): moved the two internal design/plan docs out of the public tree with the core quarantine tool:
- `PLAN-0.2.11.md` -> `.finalizzze/quarantine/2026-12-20T03-23-20-4b23/PLAN-0.2.11.md` (internal design/plan doc at the public root).
- `ANALYSE-CAPACITES-POSSIBILITES.md` -> `.finalizzze/quarantine/2026-12-20T03-23-20-4b23/ANALYSE-CAPACITES-POSSIBILITES.md` (internal analysis/design notes at the public root).
- Added `.finalizzze/` to `.gitignore` in the same commit (quarantine manifests and evidence stay local; tracked evidence files will be untracked in the Git phase).
- Commit: `clean: quarantine internal design and plan docs at root`.
- Checks after the batch: `npm test` 0, `npm run check` 0, `npm run validate:manifest` 1 (pre-existing Baseline failure), live 0 -> core compare `no-regression`.
- `.tmp-capability-check/` is gitignored; left to the Code phase (script cleanup) and Git phase (explicit ignore rule), per the clean-phase rule not to touch ignored trees.
- Structure, naming, parasites, empty dirs (other than the temp dir), huge files, binaries: no other cleanup needed.

## Phase 3 - Code (2026-12-20)

- Dead code: clean (no unreferenced source file; heuristic across `src/`, `extension/`, `scripts/`, `server/server.mjs`).
- Unused dependencies: clean (all runtime and dev dependencies have import/CLI sites; `@modelcontextprotocol/sdk` via subpath imports in `server/server.mjs`; `esbuild` via the build/check scripts; `pdf-lib` in `src/browser-tools.mjs` + tests; `pixelmatch`/`pngjs` in visual diff + tests).
- Duplicated utilities: `redactUrl` is exported by both `extension/helpers.mjs` (redacts secret params inside hash fragments, coerces non-strings with `String(value ?? '')`) and `src/bridge-core.mjs` (no hash redaction, returns `''` for non-strings). Behaviour is not identical, so the pair was left in place and listed under Remaining -> To decide (no silent behaviour change).
- Comment noise: clean (no TODO/FIXME/HACK/XXX in application source, no commented-out code blocks, no plan/design references in code, no debug `console.log` left in `extension/background.js`).
- Naming/consistency: clean.
- Bug fixes (each isolated with a commit):

| Commit | What was wrong | Test proving it |
|---|---|---|
| `2755d90` | `scripts/validate-manifest.mjs` expected the pre-0.2.11 permissions array without `sessions` (added for `browser_sessions`), so `npm run validate:manifest` exited 1 and the CI step would fail | `npm run validate:manifest` now exits 0 ("Manifest valid ..."); `npm test` 247/247 |
| `7be61a7` | `scripts/capability-check.mjs` used `.tmp-capability-check` inside the repo as automation state home and never cleaned it, leaving an ignored temp dir with `state.key` after every run | new assertion in `tests/capability-check.test.mjs` (`existsSync(root/.tmp-capability-check) === false`); the old script fails it, the fixed script uses `os.tmpdir()` and removes it on exit. Stale dir moved to `.finalizzze/quarantine/2026-12-20T03-23-20-4b23/.tmp-capability-check` (phase code). |

- Checks after the two fixes: `npm test` 0 (247/247), `npm run check` 0, `npm run validate:manifest` 0, live 0; core compare: `status: fixed` (`fixed: npm run validate:manifest`), no new failure.

## Phase 4 - Docs (2026-12-20)

Doc classification: README (user entry), CHANGELOG (releases), CONTRIBUTING/SECURITY (maintainer/security), `docs/*` (user/maintainer guides: installation, setup-and-pairing, usage, tools, capabilities, releases, security-and-privacy, capture-and-rea, troubleshooting, README index), `skills/*/SKILL.md` (agent instructions), `FINALIZZZE-REPORT.md` (this ledger, skipped). The internal design/plan docs were already quarantined in Phase 2.

README claims checked against the source (read-only, before editing):
- Tool names/count (106) and version 0.2.11: `check-tool-docs` PASS, `check-version --changelog` OK; README says 106 tools and 0.2.11; MIT matches LICENSE.
- 0 missing relative markdown links across README/CONTRIBUTING/SECURITY/CHANGELOG/docs; all referenced `scripts/*.mjs` paths exist.
- Env keys in source vs docs: 22 keys; 6 were missing. Documented `HERMES_BROWSER_SESSION_ID` in the README configuration table and in `docs/security-and-privacy.md`; the other 5 are internal/CI/OS-only (`CHROME_CANDIDATES`, `GITHUB_REPOSITORY`, `GITHUB_SERVER_URL`, `LOCALAPPDATA`, `PROGRAMFILES`) and are now listed as such in CONTRIBUTING's test-env section.
- Scripts not mentioned in docs: 5 new scripts (`check-tool-coverage.mjs`, `check-tool-docs.mjs`, `clean.mjs`, `export-schemas.mjs`, `verify.mjs`); added to the CONTRIBUTING script map.
- Contradictory/stale phrases: `CONTRIBUTING.md` lines 23 and 49 still said "48-check" live suite -> count removed ("full live E2E suite"). `docs/releases.md` "There is no automatic downgrade." is a valid statement, kept.

Docs changes (commits):
- `71741d4` `docs: document session id env and refresh contributor script map` (README.md, CONTRIBUTING.md, docs/security-and-privacy.md).
- `04f6caa` `docs: order CHANGELOG releases chronologically` (CHANGELOG.md: 0.2.0 now first, 0.2.1..0.2.11 ascending, `[Unreleased]` last).
- Checks after the batch: `check-tool-docs` PASS; `check-version --changelog` OK (0.2.11, section present).

Docs gate (timed out, no answer; safest non-interactive defaults applied and recorded):
- README: kept as is (verified consistent; no rewrite).
- License: kept MIT (existing); no license change.
- CODE_OF_CONDUCT.md: not added (optional); listed in Remaining -> To decide.

## Phase 5 - Git (2026-12-20)

- `.gitignore` rebuilt and merged with the JS/generic template (commit `822be61`), sections: dependencies, build/test output, finalizzze, env/secrets, logs/temp, OS, editors. Kept existing custom rules (`hermes-browser-extension/`, `*.pem`, `*.key`, `*.bak`, `*.swo`, `*.tmp`, `!.env.example`); added `.finalizzze/`, `.tmp-capability-check/` (safety for old capability-check runs), `.tsbuildinfo`, `npm-debug.log*`, `.idea/`, `.vscode/`.
- `.gitattributes` added (same commit): `* text=auto`, LF for `*.mjs`/`*.js`, binary for png/webp/ico/gif/jpg/jpeg, linguist flags for `package-lock.json`, `server/standalone.cjs`, `vendor/**`. No tracked file needed renormalization (`git status` clean after the add).
- CI aligned (commit `9688b54`): `.github/workflows/test.yml` now runs `npm run verify` (check + tests/gates + live headless) after Chrome selection, then `npm run validate:manifest`; the earlier separate `npm test`, `check` and `live headless` steps were removed (no duplicate runs); the headed Xvfb step stays informational. `npm test` after the change: PASS, 247/247.
- Untracking: gate timed out twice, safest default applied (nothing untracked without confirmation). `git ls-files -ci --exclude-standard` lists `.finalizzze/checks-baseline.json`, `.finalizzze/checks-config.json`, `.finalizzze/secrets.json` (tracked in `1e12f2a` before `.finalizzze/` was ignored). Kept tracked; listed in Remaining -> To decide. Command when confirmed: `git rm --cached -- .finalizzze/checks-baseline.json .finalizzze/checks-config.json .finalizzze/secrets.json && git commit -m "chore: untrack ignored finalizzze evidence"`.
- Secrets re-check: `core/cli.js secret-scan --history` -> 136 file(s) scanned, 7 skipped, 0 finding(s); history findings 0 (`gitleaks`/`trufflehog` not installed; core scan used).
- Branch and commits: default branch `main`; working branch `finalizzze/2026-12-20`; base `960541e`; 13 commits from `2c8d363` (wip) to `9688b54` (ci), grouped by phase and readable (`wip:`, `chore:`, `clean:`, `fix:`, `docs:`, `ci:`).
- Remote: `origin https://github.com/benoitpetit/hermes_browser.git`; nothing pushed, tagged or released.

### Pre-push checklist (printed, never executed)
- [x] checks green (247/247 unit/gates; check, validate:manifest and live E2E green; Baseline fixed)
- [ ] final A-Z re-audit recorded in the report (phase 6)
- [x] no secrets in tracked files (tree 0, history 0)
- [x] .gitignore covers the stack
- [x] nothing tracked that should be ignored (3 `.finalizzze/` evidence files untracked in `8b235f8`)
- [x] README claims verified against source, LICENSE present (MIT), no design/plan/spec doc at the root (internal docs quarantined; report disposition decided at the report gate)
- [x] branch name and commit messages readable
- [x] remote configured; the push stays the user's decision (never executed)

## Final report (2026-12-20)

Run: 2026-12-20 - branch `finalizzze/2026-12-20` - mode: full - profile: standard - stack: JS/TS (Node 20+ ESM, Chrome MV3 extension, MCP server)

Verdict: READY (core verdict `READY`; checks green, Baseline repaired with user approval, secrets tree and history clean, A-Z re-audit clean, quarantine verified; gate timeouts resolved with the safest non-interactive defaults and the pending choices listed under "To decide").

### Initial state
- Git: `main` at `960541e` (`release: v0.2.10`), dirty tree with the uncommitted 0.2.11 work (32 modified tracked files + 42 untracked). Working branch `finalizzze/2026-12-20` created; WIP committed as `2c8d363` (73 files, `FINALIZZZE-REPORT.md` excluded).
- Structure: `src/`, `extension/`, `server/`, `scripts/`, `tests/` (48 test files), `docs/`, `skills/`, `vendor/`, `.github/`; root had 13 loose files including design/plan docs; 106 MCP tools; version 0.2.11; LICENSE MIT; README/CHANGELOG/CONTRIBUTING/SECURITY present.
- Baseline: `npm test` -> 0 (247/247), `npm run check` -> 0, `npm run validate:manifest` -> 1 (expected permissions array lacked `sessions`), `npm run test:live:headless` -> 0. Secrets: 137 files scanned, 0 findings; history 0 findings.
- Previous run (2026-12-19, read-only): Remaining list empty; its report is kept above.

### Plan (validated at the audit gate: whole plan, repair the pre-existing failure)
- [x] P0 `scripts/validate-manifest.mjs` missing `sessions` permission -> `validate:manifest` exit 1 (code) - `2755d90`.
- [x] P0 Design/plan docs at the public root: `PLAN-0.2.11.md`, `ANALYSE-CAPACITES-POSSIBILITES.md` (clean) - `677fb40`, quarantined.
- [x] P1 Leftover `.tmp-capability-check/` + cleanup in `scripts/capability-check.mjs` (clean + code) - `7be61a7`, stale dir quarantined.
- [x] P1 Stale docs: "48-check" in `CONTRIBUTING.md`; script map and env notes refreshed (docs) - `71741d4`.
- [x] P1 CI alignment: workflow now runs `npm run verify` + `npm run validate:manifest` (git) - `9688b54`.
- [x] P2 Duplicate `redactUrl` helpers (`extension/helpers.mjs` vs `src/bridge-core.mjs`) - resolved in `2af69a0` (shared helper re-exported; hash redaction + non-string cases tested).
- [x] P2 CHANGELOG `[0.2.0]` ordering (docs) - `04f6caa`.
- [x] P2 `FINALIZZZE-REPORT.md` disposition - decided: kept at the repo root (see Decisions).

### Skipped
- None of the phases were skipped.
- Checks skipped inside the audit: vendored/generated trees not walked (`.git`, `node_modules`, `dist`, `vendor`, `server/standalone.cjs`); external secret scanners `gitleaks`/`trufflehog` not installed (core `secret-scan --history` used).
- Gates that timed out (no answer) resolved with the documented safest defaults: Docs gate (README kept, MIT kept, no CODE_OF_CONDUCT), Git untracking gate (nothing untracked), Quarantine gate (kept), Report gate (kept). Pending user choices are in "To decide".

### Done per phase
- Audit: full A-Z inventory, Baseline frozen in `.finalizzze/checks-baseline.json`, secrets in `.finalizzze/secrets.json`, plan with 2 P0 / 3 P1 / 3 P2.
- Clean: quarantined the 2 internal design/plan docs into `.finalizzze/quarantine/2026-12-20T03-23-20-4b23/`; `.finalizzze/` added to `.gitignore`.
- Code: fixed `validate-manifest.mjs` (sessions permission); moved capability-check state to `os.tmpdir()` with exit cleanup; added regression assertion in `tests/capability-check.test.mjs`; deleted/archived the leftover temp dir; dead code, unused deps, comment noise, naming: clean.
- Docs: README verified against source (no rewrite); documented `HERMES_BROWSER_SESSION_ID`, refreshed CONTRIBUTING script map and dev-env note; removed the stale "48-check" claim; CHANGELOG ordered 0.2.0..0.2.11 then Unreleased; license MIT kept.
- Git: `.gitignore` rebuilt with sections, `.gitattributes` added, CI runs `npm run verify` + `validate:manifest`, secrets re-scanned (tree + history 0), untracking of 3 `.finalizzze/` evidence files left pending confirmation.
- Report: final A-Z re-audit clean, machine report in `.finalizzze/report.json`, this section.

### Functional fixes

| Commit | What was wrong | Test proving it |
|---|---|---|
| `2755d90` | Manifest validator expected permissions without `sessions` (added for `browser_sessions`) -> `npm run validate:manifest` failed | `npm run validate:manifest` exits 0; `npm test` 247/247 |
| `7be61a7` | `scripts/capability-check.mjs` left `.tmp-capability-check/` with `state.key` in the repo root after every run | new assertion in `tests/capability-check.test.mjs` (`existsSync(root/.tmp-capability-check) === false`); passes only with the fix |

### Quarantine

| Path | Reason | Phase | Disposition |
|---|---|---|---|
| `PLAN-0.2.11.md` | internal design/plan doc at the public root | clean | kept |
| `ANALYSE-CAPACITES-POSSIBILITES.md` | internal analysis/design notes at the public root | clean | kept |
| `.tmp-capability-check/` | leftover temporary state directory created by capability-check | code | kept |

Quarantine dir: `.finalizzze/quarantine/2026-12-20T03-23-20-4b23/` (3 entries verified, 0 issues).

### Remaining

#### To fix
- None.

#### To decide
- Untrack the 3 tracked-but-ignored evidence files (gate timed out; no untracking done): `git rm --cached -- .finalizzze/checks-baseline.json .finalizzze/checks-config.json .finalizzze/secrets.json && git commit -m "chore: untrack ignored finalizzze evidence"`.
- `CODE_OF_CONDUCT.md`: optional, not added (docs gate timed out).
- Duplicate `redactUrl` helpers (`extension/helpers.mjs` vs `src/bridge-core.mjs`): behaviour differs (the bridge-core copy lacks hash-fragment redaction and non-string coercion); decide whether to merge or document the intentional divergence.
- Quarantine disposition (`keep` default applied): purge or restore the 3 entries if you prefer.
- Report disposition (`keep` at the root default applied): move to `docs/` or delete if you prefer.
- Intentional tracked generated/vendored files (note only): `vendor/axe-core.min.js`, `server/standalone.cjs`, `docs/schemas/tools.schema.json`; git history has 1349 loose objects / 38.21 MiB (flag only, no pack).

### Verification
- tests: `npm test` -> PASS, 247/247; `npm run check` -> PASS; `npm run validate:manifest` -> PASS; `npm run test:live:headless` -> PASS (full live E2E). Baseline compare: `status: fixed` (`fixed: npm run validate:manifest`), 0 new failures, 0 missing checks.
- build/bundle/typecheck/lint: `npm run build` (inside `npm test`) and bundle check PASS; syntax checks PASS (`npm run check`).
- A-Z re-audit (final tree): clean - 147 tracked files; 12 root files (no design/plan doc at root; only the report ledger); 0 parasites; 0 empty dirs; 0 `.tmp-capability-check`; no untracked files; merge markers clean; 0 TODO/FIXME/HACK/XXX in app source; 0 env files; 48 test files; CI runs `npm run verify` + `validate:manifest`; `.gitattributes` present; secrets final scan 136 files scanned, 7 skipped, 0 tree findings, 0 history findings.
- README claims checked: 106 tool entries (`check-tool-docs` PASS), 22 env keys (0 undocumented), 27 scripts (0 undocumented), 27 script path refs (all exist), 63 relative links (all exist), version 0.2.11 and MIT license consistent.
- secrets: none - tree 0 findings (136 files scanned), history 0 findings (`secret-scan --history`; gitleaks/trufflehog unavailable).
- quarantine: 3 entries verified (`quarantine verify` -> 0 issue), all dispositioned `kept`.
- git status: clean on `finalizzze/2026-12-20`; `dist/`, `node_modules/`, `.finalizzze/` ignored (the 3 evidence files were untracked in the Decisions step).
- report disposition: kept at the repo root (gate timed out; default).
- commits: 19 since `960541e` (WIP `2c8d363` .. decisions commit; see Decisions below).

### Pre-push checklist
- [x] checks green (247/247; check, manifest, live E2E; Baseline repaired)
- [x] final A-Z re-audit recorded
- [x] no secrets in tracked files (tree + history 0)
- [x] `.gitignore` covers the stack
- [x] nothing tracked that should be ignored (3 `.finalizzze/` evidence files untracked in `8b235f8`)
- [x] README claims verified, LICENSE MIT present, no design/plan doc at the root
- [x] branch name and commit messages readable
- [x] remote configured (`origin`), push NOT executed (user decision)

## Verification (machine)

- generated: 2026-12-20T02:33:42.358Z
- verdict: READY
- checks: fixed
- secrets: tree 0 finding(s), history 0 finding(s)
- quarantine: 1 run(s), 3 entries
- repo: finalizzze/2026-12-20 @ 6921fbb

## Decisions (2026-12-20, user: "finalise et tranche pour le reste a decider")

All remaining "To decide" items were resolved and committed on the branch:
- Untracked the 3 tracked-but-ignored evidence files (`8b235f8`): `.finalizzze/checks-baseline.json`, `.finalizzze/checks-config.json`, `.finalizzze/secrets.json`; the files stay on disk (ignored). `git ls-files -ci --exclude-standard` is now empty.
- `CODE_OF_CONDUCT.md` added (Contributor Covenant 2.1, enforcement through GitHub private reporting/owner; `00f0d24`) and linked from `CONTRIBUTING.md`.
- Duplicate `redactUrl` resolved (`2af69a0`): `src/bridge-core.mjs` now re-exports the shared `extension/helpers.mjs` implementation (hash-fragment redaction and non-string coercion covered by new assertions in `tests/bridge-core.test.mjs`); `server/standalone.cjs` rebuilt.
- Quarantine disposition: kept (3 entries verified, hashes OK, in `.finalizzze/quarantine/2026-12-20T03-23-20-4b23/`).
- Report disposition: kept at the repo root (`FINALIZZZE-REPORT.md`).
- README kept as verified; license kept MIT.

Verification after the decisions: `npm test` PASS 247/247, `npm run check` PASS, `npm run validate:manifest` PASS, `npm run test:live:headless` PASS; Baseline compare `fixed`; core verdict `READY`. Git status clean; 19 commits since `960541e`. The user authorized the merge to `main`, the push and the `v0.2.11` release: merge, push, tag `v0.2.11`, GitHub Release workflow.

## Post-release CI fix (2026-12-20)

- The first Checks run on `main` failed at `ci-chrome.mjs` on a runner flake (all four Chrome candidates failed the options-page probe in that run); a re-run got past it and exposed a real race in the live E2E: `Another debugger is already attached to the tab with id: ...` after the item 16 discard/restore sequence.
- Fix (`06a5be1`): `extension/background.js` now detaches the debugger before `chrome.tabs.discard` (previously the tab was dropped from `attachedTabs` without detaching, leaving a stale Chrome debugger session), and `attachActiveTab` retries once after detaching when Chrome reports an already-attached debugger.
- Proof: `npm test` 247/247; `npm run test:live:headless` run twice locally, 64 PASS each, exit 0; Checks and Release workflows on the fixed commit verified green on GitHub.
- Release `v0.2.11` was re-cut on the fixed commit (`06a5be1`) before any consumer picked it up: the just-published GitHub release/tag were deleted and recreated from the fixed tree; the Release workflow rebuilt the assets and checksums from the fixed tag.
- Second CI fix after the re-cut (`v0.2.11` re-run): the `main` Checks run passed the debugger step and failed in the extended emulation block with `{"code":-32000,"message":"Locale override is only available to trusted clients"}` from the runner's `/usr/bin/chromium` (older Chromium than the local Chrome 159). `extension/background.js` now tolerates `Emulation.setLocaleOverride` and `Emulation.setIdleOverride` when Chrome restricts them to trusted clients: it records a warning, keeps `navigator.language` driven by `accept_language` (verified on a live page), and `browser_clear_emulation` ignores the same restriction. The duplicate emulation cleanup/PASS lines in `scripts/live-e2e.mjs` were removed.
- Proof: `npm test` 247/247; two consecutive `npm run test:live:headless` runs locally, 63 PASS each, exit 0; tag `v0.2.11` re-cut again on the fixed commit and both Checks and Release workflows verified green.
- Third CI cycle: the runner's Chromium also restricts `Emulation.setTimezoneOverride` (`Timezone override is only available to trusted clients`). The same tolerant handling now covers timezone and geolocation (warning recorded, values reported as applied only when they really are), `browser_clear_emulation` ignores the same restriction, and `scripts/live-e2e.mjs` checks the real page timezone/geolocation only when the Chrome build allows the override (and asserts the tool does not claim an unapplied override).
- Subsequent CI cycles on the runner's Chromium uncovered additional robustness races, all fixed on `main`: the live `callTool` timeout now names the tool (`70d3d8c`); `browser_batch`/fill retries once when the value is not retained (`faf218c`); `captureScreenshot` activates a background tab for the capture, waits for its viewport size to settle, and restores the previously active tab (`ecb3d2f`, `b98c6df`); the Chrome probe step retries up to 3 times on runner flakes (`c18457f`).
- Result: the `Checks` workflow on `main` is green (`b98c6df` and the report commit that follows), the Release workflow re-cut and published `v0.2.11` from the final commit, and the assets/checksums were re-verified.

## finalizzze run 2026-12-21 (full, standard)

Run: 2026-12-21 - branch `finalizzze/2026-12-21` - mode: full - profile: standard - stack: JS/TS (Node 20+ ESM, Chrome MV3 extension, MCP server)

Verdict: READY (core verdict `READY`; local checks and hosted CI are green on `b8632a1`; PR merge and the post-merge `main` CI remain release gates).

## Initial state (2026-12-21)

- User scope: complete Finalizzze pass, comprehensive docs update, prepare version 0.2.12, repair issues, verify CI, commit/push, then merge the PR and create v0.2.12. Follow-up scope added continuous particles while the frame is visible, a clean frame entrance, cursor arrival/edge parking, visual cleanup on manual tab detach, and native Hermes Desktop MCP compatibility. The user explicitly requested a full project documentation update, including the README.
- Git: base `d91a6816b4c10c56f17fff7829bd9b70601cfd7e` (`main`, tracking `origin/main`); working branch `finalizzze/2026-12-21`; WIP snapshot `7302acb` (`wip: snapshot current 0.2.11 work`), 18 paths, 1,928 insertions / 94 deletions; report ledger excluded from WIP and kept tracked separately.
- Stack/version at snapshot: package `0.2.11`; Chrome MV3 extension, Node 20+ ESM; no workspace manifest observed yet (verify in audit).
- Snapshot scope: all 18 dirty paths explicitly covered by the user's "commit all" instruction; no `.finalizzze/` evidence files included.
- Pre-snapshot secrets: `core/cli.js secret-scan --json --history` -> 145 scanned, 7 skipped, tree findings 0, history findings 0 (2026-12-21).
- Phase 1 Audit: baseline `npm run verify` PASS (59.3 s), `npm run validate:manifest` PASS (154 ms), `npm audit --audit-level=high` PASS (0 vulnerabilities); secret scan 145 files scanned / 7 skipped / 0 tree findings / 0 history findings. Inventory: 27 root entries, 51 test files, 10 Markdown files under `docs/` including its index, 2 GitHub workflows; no env/backup/temp/cache parasites, tracked ignored files, merge markers, or source TODO/FIXME/HACK/XXX. No suspect unused dependencies found. No workspace/monorepo manifest is present.
- Audit findings/plan: fix stale tool-count/version and overlay/privacy claims; verify docs against the source, scripts, manifest, and CI; correct stale maintainer commands and version literals; move release notes to 0.2.12 and reconcile capability/deferred-work claims; add tests where a runtime behavior is modified; rerun the full verification/audit and report the exact CI outcome.
- Phase 2 Clean: no current clear parasite files or misplaced items; no quarantine moves. `.finalizzze/`, generated `dist/`, `node_modules/`, vendored assets, and the prior verified quarantine remain untouched. Ambiguous/prior-kept items are preserved. `git diff --check` and `npm run check` PASS (148 hard capability checks; 0 hard failures, 2 documented warnings).
- Phase 3 Code: no provably dead code or unused dependencies found. Fixed a release-helper drift: the 0.2.11 bump helper changed package/plugin/manifest/changelog but omitted `server/server.mjs`, the standalone build, and the current Hermes skill; it now updates the source/skill, rebuilds the bundle, and validates versions. Added a regression test for stale generated bundle versions and changed `release -- check` to run the full version checker (including server source/bundle, skill, and optional changelog) rather than checking manifests alone. The 0.2.12 overlay adds a 220 ms eased frame fade, continuous edge-particle motion (paused for screenshot captures and disabled/reduced for `prefers-reduced-motion`), a one-shot cursor entrance, and eased parking at the nearest screen edge after actions without adding an automation wait. Manual toolbar detachment cleans the overlay before CDP release; a regression test covers that ordering. The live E2E screenshot path is temp-scoped, waits for hidden-overlay paint before capture, refreshes references after scroll settles, and keeps visual-diff severity probes on a fixed-size page. Added native-Hermes Desktop MCP installation guidance and regression checks around the portable `com.nousresearch.hermes` manifest. Verified `npm run verify` PASS (263/263 unit tests; 148/148 hard capability checks; live headless E2E including direct overlay screenshots and reduced-motion behavior), `npm run validate:manifest` PASS, `npm run release -- check --changelog` PASS for 0.2.12, and `npm audit --audit-level=high` PASS (0 vulnerabilities).

## Final A-Z re-audit and report completion (2026-12-21)

### Phase 4 — Docs

- Updated `README.md` to correct the tool count to 106, the capability matrix version to 0.2.12, describe the persistent overlay and screenshot exclusion, and link native Hermes Desktop setup. Updated `CHANGELOG.md`, `CONTRIBUTING.md`, `docs/README.md`, capability/usage/security/capture/release guides, `docs/tools.md`, the generated tool schema, both project Hermes skills, and workflow comments to reflect the current runtime, visual overlay/screenshot behavior, 106 tools, and 0.2.12 version mirrors. Added guidance for the native Hermes Desktop app: install the portable MCP plugin in the active gateway profile, distinguish local from remote gateways, and verify tool discovery.
- The user subsequently authorized a full documentation update; the prior README approval gate is resolved. README claims now agree with the verified 106-tool / 0.2.12 tree and clarify that MCP screenshots omit the overlay, while direct OS desktop captures may include it. Full README correction and claim-by-claim verification are complete.
- Local Markdown/file links and anchors: 69 checked across 18 tracked Markdown files; 0 broken.

### Phase 5 — Git

- `.gitignore` already excludes `.finalizzze/`; generated `dist/` and `node_modules/` remain ignored and untouched. No untracked paths, tracked-but-ignored paths, tracked env/key files, or whitespace errors remain. No history rewrite, tag, or release was performed.
- The version-preparation and release-helper commits use the working branch / PR guidance; they do not instruct maintainers to push `main` or tag before approval.
- Branch audit before merge: `finalizzze/2026-12-20`, `docs/user-coherence-e2e`, `docs/readme-illustrations`, `feat/hermes-browser-setup-token-docs`, and `feat/setup-docs-token-recovery` are all ancestors of `origin/main` (0 unique commits each). Only `finalizzze/2026-12-21` remains unmerged; its 15 commits, including the overlay screenshot fix, are scoped to PR #1, so merging that PR loses no branch work.

### Phase 6 — Report / A-Z

- Re-audit: 27 root entries; 153 tracked files; 51 test files; 18 tracked Markdown files. No active parasite files or source TODO/FIXME/HACK/XXX markers found outside the generated standalone bundle; no workspace manifest or tracked env/key file found. No documentation findings remain.
- `npm run verify` on the current local tree: PASS; 264/264 unit tests, 148/148 hard capability checks, 106/106 tool coverage (1 explicit OS-GUI exception), docs/schema/bundle checks pass, and the live headless E2E passes. Local screenshots omit and restore the overlay. Artifact from CI run #50813217877 shows 155 yellow antialias pixels in content but 0 at the frame edge; the direct overlay image has 4,340 yellow edge pixels. The E2E assertions now distinguish text antialiasing from the frame.
- `npm run validate:manifest`: PASS. `npm audit --audit-level=high`: PASS, 0 vulnerabilities. `npm run release -- check --changelog`: PASS for 0.2.12 and all checked version carriers, including `docs/schemas/tools.schema.json`.
- Core check comparison: `same` against the recorded baseline. Core verdict: READY. Hosted CI run #50816200132 passed on `b8632a1` (2m14s); PR merge and the post-merge `main` CI remain release gates. Current Hermes app session itself successfully called `mcp__hermes_browser__browser_status` and `browser_tabs`; status reported `connected: true`, extension `0.2.12`, and one attached/selected tab. This verifies tool access in the active app session, not a separate remote gateway/profile.
- Secret scan via the Finalizzze core: 145 files scanned, 7 skipped, 0 tree findings; history scan completed with 0 findings and was not truncated. `gitleaks` is not installed. Quarantine verification: 3/3 entries verified, all retained with disposition `kept`; no prior-run quarantine was moved, restored, or purged.
- Report disposition: keep `FINALIZZZE-REPORT.md` at the repository root (the unanswered disposition gate uses the documented keep default).

## Functional fixes in this run

| Commit | Finding / change | Evidence |
|---|---|---|
| `18c7d91` | Release version checks omitted generated / distributed mirrors. | Release-check and stale-mirror regression tests; full version checker. |
| `1572729` | User and maintainer guides did not consistently reflect current capabilities and runtime behavior. | 69 local doc links/anchors resolve; docs/tool coverage checks pass. |
| `e221d35` | Release helper suggested pushing `main` / tagging instead of preparing a branch for review. | Regression test asserts branch push guidance and no tag suggestion. |
| `fcae4ab` | Prepared the 0.2.12 version and changelog release section. | `npm run release -- check --changelog` PASS. |
| `6e0e269` | Generated JSON tool schema was a missed version mirror. | Schema drift test and `npm run check:versions` PASS. |
| `bd26625` | Changed overlay capture hiding from `visibility:hidden` to `display:none !important`, preserving the previous display value/priority. | The screenshot itself was clean; a later CI artifact showed the old color-count assertion was a false positive. |
| `c8ac5a8` | Added CI artifact upload and bounded yellow-pixel coordinates for failed screenshot captures. | Artifact from #50813217877 established that the 155 pixels were inside page content, with 0 frame-edge pixels; visible overlay had 4,340 edge pixels. |
| `18ef8a6` | Changed E2E screenshot checks to distinguish frame-edge pixels from subpixel text antialiasing. | Uses a 500-pixel overall tolerance only for viewport capture and a 100-pixel edge threshold for viewport/full-page/section; targeted tests and full local verification pass. |
| `b8632a1` | Removed total-yellow limits from full-page and section captures, where large page text can exceed the viewport threshold without indicating an overlay. | Targeted screenshot/capability tests pass 7/7; hosted CI run #50816200132 passed on this commit. |

## Remaining

### To fix

- No known functional issue remains from the screenshot check; the CI detector now ignores subpixel text color fringes and checks the frame perimeter. Hosted CI run #50816200132 passed on `b8632a1`.

### To decide / verify

- Resolved: the screenshot-threshold failures from runs #50807504362, #50811426086, and #50814785034 were fixed by edge-band assertions; run #50816200132 passed on `b8632a1`. PR #1 merged as `6e2fef7`, the post-merge `main` CI run #50817558793 passed, tag `v0.2.12` (`e06f9f1`) was pushed, and the GitHub Release was published with its assets/checksums verified. The installed plugin was synced to `0.2.12` and verified (106 tools, bridge ok, extension `0.2.12`).

## Pre-push checklist (before report commit)

- Working branch: `finalizzze/2026-12-21`; base: `d91a6816b4c10c56f17fff7829bd9b70601cfd7e` (`main`).
- Local verification and core baseline comparison are green; secret tree/history scans are clean; quarantine is verified.
- The user explicitly authorized pushing this branch, merging the PR after green CI, and creating v0.2.12. README corrections are included under the user's comprehensive documentation scope.

## Release v0.2.12 (2026-12-21)

- Merge: PR #1 merged to `main`; merge commit `6e2fef779aa968b6ebcf0376baf2da0deabef971`.
- CI: post-merge `main` run #50817558793 passed (including live headless E2E and the visual overlay/capture suites).
- Tag and release: annotated tag `v0.2.12` (`e06f9f122815819e69dda767e2341fa6407b8a39`) pushed to origin; GitHub Release v0.2.12 published with `hermes-browser-extension-0.2.12.zip`, `hermes-browser-skills-0.2.12.zip`, `hermes-browser-standalone-0.2.12.cjs`, `release.json`, `checksums.sha256`, and `release-notes.md`.
- Verification: `sha256sum -c checksums.sha256` passes for every asset; `release.json` records commit `6e2fef7` and the three build assets; the extension and skills zips pass `unzip -t`.
- Plugin compatibility: the installed plugin was synced to 0.2.12 (`hermes plugins list` shows `hermes-browser 0.2.12 enabled`), `npm run check:installed` passes (106 tools, bridge ok, extension `0.2.12`), and the portable `com.nousresearch.hermes` manifest path remains covered by the plugin/sync checks.
- Remaining release gate: none for v0.2.12. Future cuts should merge the branch, confirm green `main` CI for that exact head, then tag and publish with `scripts/release.mjs`/`build-release.mjs`, verifying checksums and the installed plugin afterwards.
