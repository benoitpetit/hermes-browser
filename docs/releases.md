# Releases and versioned installs

Hermes Browser uses semantic versioning (`MAJOR.MINOR.PATCH`). GitHub Releases are the distribution point for versioned extension, skills, standalone server, checksums, and a machine-readable manifest. `package.json` is the release source of truth; every version carrier listed below must match it.

## Version sources

`package.json` is the release source of truth. `npm run check:versions` verifies every version carrier, including the generated standalone bundle, the generated tool schema, and the main Hermes skill; keep them in sync.

| Source | Purpose |
|---|---|
| `package.json` | npm/package version and release source of truth. |
| `plugin.json` | Hermes plugin metadata version. |
| `extension/manifest.json` | Chrome extension version. |
| `server/server.mjs` | MCP server version advertised during initialization. |
| `server/standalone.cjs` | Generated runtime bundle; rebuild it after changing the server source. |
| `server/visual-diff-worker.cjs`, `server/state-store-worker.cjs` | Generated runtime siblings required by the standalone bundle; rebuild and ship them with it. |
| `docs/schemas/tools.schema.json` | Generated tool contract document; regenerate it after a version bump or tool-schema change. |
| `skills/hermes-browser/SKILL.md` | Main Hermes skill version example/current recovery guidance. |
| `CHANGELOG.md` | User-facing release notes; each release needs a `## [X.Y.Z]` section, with `[Unreleased]` first and released versions newest-first. |
| `release-metadata.json` | Reviewed release-policy metadata, including intentional version skips and their factual reasons; it must agree with `CHANGELOG.md`. |
| Git tag `vX.Y.Z` | Immutable release tag; the release workflow builds and publishes assets. |

Checks:

```bash
npm run check:versions
npm run check:links
npm run release -- check --changelog --clean --tag
```

Version `0.2.13` is recorded as `0.2.13 — intentionally skipped` in both `CHANGELOG.md` and `release-metadata.json`: no tag, GitHub release, or identified commit exists, and no historical notes are invented. Requesting notes, a build, or a release for a skipped version fails nonzero with `VERSION_INTENTIONALLY_SKIPPED` before notes or assets are produced. Missing sections, empty sections, ordering errors, and changelog/metadata disagreements remain fatal.

`npm run release -- patch`, `minor`, or `major` updates package/plugin/extension metadata, `server/server.mjs`, and the main Hermes skill, rebuilds `server/standalone.cjs` and both worker siblings, regenerates `docs/schemas/tools.schema.json`, and promotes the current non-empty `[Unreleased]` changelog notes into the new version section. It does not commit, tag, or push. Use `--dry-run` first:

```bash
npm run release -- patch --dry-run
npm run release -- patch
```

After reviewing the diff, commit the versioned change on its working branch and push that branch. Open a PR when the Checks workflow is PR-gated; merge only through the normal review process. Do not tag or publish until the merged default-branch commit is green and the release has explicit authorization.

```bash
git add <reviewed-paths>
git commit -m "release: vX.Y.Z"
git push -u origin <branch>
```

Only after merge and release authorization:

```bash
git tag -a vX.Y.Z -m "vX.Y.Z"
git push origin vX.Y.Z
```

The `Release` workflow validates the clean tagged checkout, then runs `node scripts/release-pipeline.mjs --tag "$GITHUB_REF_NAME"` in the same job before any asset upload. The pipeline validates versions/changelog and runs bundle freshness, static checks, manifest validation, dependency audit, unit/schema/docs/link gates, and blocking headless live E2E before assembly. It stops at the first failure; only a fully green pipeline creates assets, which are then checksum-verified and published. Do not tag a commit that is not green on `main`.

For a local assembly with the same blocking gates, use `npm run build:release -- --tag vX.Y.Z`; the optional untagged local form is `npm run build:release`. These commands create local `dist/` assets only and do not tag, push, or publish. `scripts/build-release.mjs` is the internal assembly step, not a way to bypass verification.

## Release assets

Each release contains:

| Asset | Purpose |
|---|---|
| `hermes-browser-extension-<version>.zip` | Extension files for reviewed in-memory extraction and unpacked/load testing. |
| `hermes-browser-skills-<version>.zip` | The two skill directories for manual install/copy. |
| `hermes-browser-standalone-<version>.cjs` | Bundled MCP server for standalone/debug use. |
| `visual-diff-worker.cjs` | Required visual-diff worker sibling for the standalone server. |
| `state-store-worker.cjs` | Required encrypted-state worker sibling for the standalone server. |
| `sbom.cyclonedx.json` | Deterministic CycloneDX 1.6 inventory of npm and vendored components, including axe-core/MPL-2.0 provenance. |
| `release.json` | Machine-readable manifest: version, commit, plugin ref, skills/tap refs, asset URLs, checksums, install data, SBOM reference, and artifact family/version identity metadata. |
| `checksums.sha256` | SHA-256 for every release asset plus `release.json`. |

Extension and skill ZIPs contain only their reviewed allowlists. Missing listed inputs, symlinks, unsafe paths, unlisted files, and vendored-hash drift fail preflight before `dist/` is deleted; unlisted files are neither read nor packaged. See [Vendored code and SBOM](vendored-inventory.md) for origin, notices, hashes, and the manual update path.

Latest-release URL forms (replace the placeholders with the authorized repository):

```text
https://github.com/<owner>/<repo>/releases/latest/download/release.json
https://github.com/<owner>/<repo>/releases/latest/download/checksums.sha256
https://github.com/<owner>/<repo>/releases/latest/download/sbom.cyclonedx.json
```

The repository is private. Downloading assets requires GitHub access; the installer prefers `gh release download` when `gh` is installed and authenticated. Without `gh`, direct URLs work only for public releases. For a private release, use the installer with `gh` auth, or download the release with `gh release download <tag> --repo <owner>/<repo> --dir <dir>` and use `--release-dir <dir>`.

## Install or update

### One-command installer (source checkout)

From a checkout with `npm` dependencies available:

```bash
node scripts/install-release.mjs --version <version> --apply
# or the latest GitHub release:
node scripts/install-release.mjs --apply
```

Without `--apply` the script is a dry run. It:

1. fetches/downloads `release.json`, assets, and `checksums.sha256` (via `gh` when available);
2. verifies every SHA-256 and strictly validates artifact family/version metadata in new manifests; a legacy manifest without that metadata produces a clear warning and continues through the existing checksum/plugin flow rather than failing solely because the fields are absent;
3. installs/updates the plugin pinned to the release commit with `hermes plugins install --ref <commit> --enable <repo>` and verifies the reported version;
4. unless `--skip-dependencies` is present, validates the plugin/root/lock identities and runs `npm ci --omit=dev --ignore-scripts --no-audit --no-fund` with an argv array and `shell:false` in the validated plugin root;
5. re-pins the skills tap to the release commit and installs both skills;
6. validates and extracts the extension zip in memory to `./hermes-browser-extension/<version>` (configurable with `--extension-dir`), rejecting traversal, absolute paths, symlinks, special files, collisions, and bound violations before extraction/deletion;
7. verifies the plugin/skill entries.

Useful options: `--release-dir <dir>` (use a local downloaded release), `--extension-dir <dir>`, `--skip-plugin`, `--skip-skills`, `--skip-extension`, `--skip-dependencies`, `--repo <owner/repo>`. Remote dry-runs still download the artifacts needed for checksum verification; they never execute the plugin, extension, or npm installation steps.

The release installer never emits an ungated scanner bypass and rejects a caller-supplied `--force`. Review Plugin Guard output; unreviewed identities must be corrected or separately reviewed rather than bypassed. The core MCP server runs from the bundled `server/standalone.cjs` and its two worker siblings without `node_modules`. External REA is separate: the default `--apply` installs the exact locked production dependencies, while a plain plugin install or `--skip-dependencies` is core-only and external REA actions fail before execution with `REA_DEPENDENCIES_MISSING`. REA uses only local `rea-agents@7.2.0`, never runtime `npx`/`REA_CLI`, and requires Node.js `^22.23.4 || ^24.22.1 || >=26.12.1` (`REA_NODE_UNSUPPORTED` otherwise).

### Plugin manually

Get the commit from `release.json` (`commit`) or the release tag, then:

```bash
hermes plugins install --ref <commit> --enable <owner>/<repo>
```

This replaces an existing install of the same source. Restart Hermes/gateway afterwards. The plugin includes `skills/` in its plugin directory, but Hermes does not list plugin-local skills as installed skills; use the skill steps below when you need them managed as skills.

### Skills manually

Pin a tap to the release commit, then install both skills. Remove any previous tap for this repo (plain or commit-pinned) before re-adding:

```bash
hermes skills tap remove <owner>/<repo> || true
hermes skills tap remove <owner>/<repo>@<previous-commit> || true
hermes skills tap add <owner>/<repo>@<commit>
hermes skills install <owner>/<repo>/hermes-browser --yes
hermes skills install <owner>/<repo>/hermes-browser-setup --yes
```

The tap is immutable at that commit. `hermes skills update` may not move a pinned tap; use the new release commit/installer instead. The installer handles the remove/re-add and verification.

### Extension manually

Download all release assets into `dist/` from the matching source checkout, then verify and extract the extension with the reviewed in-memory installer:

```bash
node scripts/verify-release-checksums.mjs dist
node scripts/install-release.mjs --release-dir dist --extension-dir ./hermes-browser-extension --skip-plugin --skip-skills --skip-dependencies --apply
# chrome://extensions > Developer mode > Load unpacked > select hermes-browser-extension
```

For an update, extract the new version to a separate folder and load that folder; reload the extension after replacing an unpacked folder. The extension ID is pinned by the manifest key; a different folder/ID will not match the bridge allowlist. If Chrome reports an existing extension with the same ID, remove the old unpacked copy before loading the new one.

### Standalone (optional)

Download `hermes-browser-standalone-<version>.cjs`, `visual-diff-worker.cjs`, and `state-store-worker.cjs` into the **same directory**, verify all checksums, and run the standalone file with an MCP client configuration pointing to it. The two workers must keep those exact runtime names next to the bundle; the standalone file alone fails closed when the state worker is absent. This is useful for debugging/standalone MCP; the plugin path uses the same bundled files and must include all three generated artifacts. It does not include the Chrome extension.

All three generated artifacts carry the compiled-in `hermes-browser` family and package version. The state worker refuses a missing or mismatched startup handshake before registering its operation handler. The visual worker refuses a mismatched startup handshake, stamps every success/error response, and the parent refuses a missing or mismatched response identity before using any result (`VISUAL_WORKER_VERSION_MISMATCH`). Thus replacing only one visual artifact cannot silently mix comparison implementations. State startup failures use the structured `STATE_WORKER_VERSION_MISMATCH` cause.

New `release.json` files carry top-level `artifactFamily`/`artifactVersion` and per-asset `artifactVersion`; missing required runtime metadata or any mismatch fails closed before installation. Older manifests with neither top-level field remain supported with a warning and the existing checksum verification. This compatibility path does not claim artifact-identity validation for legacy manifests; matching runtime handshakes still apply when the artifacts are executed.

## Verify

```bash
node scripts/verify-release-checksums.mjs dist
hermes plugins show hermes-browser
hermes skills list
```

Then check `browser_setup`/`browser_status` in Hermes. The bundled standalone server and workers are the core runtime even if Hermes skips Node dependencies. For external REA, verify that the reviewed installer completed the locked production dependency step; a core-only install returns `REA_DEPENDENCIES_MISSING` until reinstalled without `--skip-dependencies`. A skills tap/provenance should point at the release commit.

## Rollback

There is no automatic downgrade. Install the previous release/tag/commit with the same pinned commands:

- Plugin: `hermes plugins install --ref <previous-commit> --enable <repo>`, subject to the same reviewed Plugin Guard gate; do not add an ungated `--force`.
- Skills: remove the current tap(s), add a tap pinned to the previous commit, and reinstall both skills.
- Extension: extract the previous release zip and load that folder; reload/remove the old unpacked extension if needed.
- Restart Hermes/gateway and re-run `browser_setup`/`browser_status`.

For the first GitHub release there may be no previous release; roll back to the prior commit/source or a newly patched release.

## Release process (maintainers)

1. Ensure the intended release commit is green with `npm run verify`, which stops at the first failure and runs bundle freshness before any build, `npm run check`, manifest validation, `npm audit --audit-level=high`, `npm test`, and blocking headless live E2E in that order.
2. Add user-facing notes under `CHANGELOG.md` → `[Unreleased]`.
3. Run `npm run release -- patch` (or `minor`/`major`; use `--dry-run` first) and review all synchronized version carriers, generated standalone bundle and worker siblings, changelog, and docs.
4. Commit the release metadata, push the branch, and open a PR if the checks workflow is PR-gated. Merge only through the repository's normal review process; do not tag until the merged default-branch commit has green blocking CI.
5. Create and push annotated tag `vX.Y.Z` only after the explicit release authorization for this project. The Release workflow verifies the clean checkout and tag/version/changelog, runs the complete verify pipeline including blocking live E2E, builds the extension/skills/standalone assets only after every gate passes, verifies checksums, and creates the GitHub release with generated notes.
6. Inspect the release, download `release.json`/`checksums.sha256`, and smoke-test the installer against the published release (or a local `--release-dir`).
7. If the workflow fails before publishing, fix and use a new patch release. If a release was published, do not rewrite/replace assets; cut a new patch. Moving a tag after publication is not a release process.

The workflow itself runs unit/static/schema/docs/link/manifest/audit gates and blocking headless live E2E before assembly; it does not rely on a separate `Checks` run as a substitute. Keep the tagged commit green on `main`. Hosted workflow results remain external evidence and are not claimed from local tests.

## Troubleshooting

- **Plugin install blocked/scan caution:** Review the findings and stop on unreviewed identities. The official installer can activate `--force` only for its exact reviewed stable scanner identities; a caller-supplied `--force`/`--yolo` is not authorization.
- **Skipped Node dependencies:** The bundled `server/standalone.cjs` and its two worker siblings still run the core MCP server. External REA needs the reviewed installer's locked production dependency step; core-only installs return `REA_DEPENDENCIES_MISSING`. Do not work around this with runtime `npx` or `REA_CLI`.
- **Skill tap not found/old:** Remove both `<owner>/<repo>` and `<owner>/<repo>@<commit>` taps, add the new pinned tap, and reinstall both skills. The installer does this and verifies the installed names.
- **Checksum mismatch:** Do not install. Re-download from the release, verify `gh`/`curl` auth for the private repo, and report a persistent mismatch.
- **Release already exists:** The workflow fails rather than overwriting it. Cut a new patch release; do not move/publish over an existing release.
- **Extension archive invalid:** Do not extract it manually. The installer validates and extracts entries in memory and rejects traversal, absolute paths, symlinks, special files, collisions, encryption, ZIP64, and size/count violations; an external `unzip` command is not required.
- **Private repo downloads:** Use `gh` authenticated (the installer prefers it) or `gh release download`; direct public URLs will return 404 for private assets.