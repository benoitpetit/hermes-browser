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
| `docs/schemas/tools.schema.json` | Generated tool contract document; regenerate it after a version bump or tool-schema change. |
| `skills/hermes-browser/SKILL.md` | Main Hermes skill version example/current recovery guidance. |
| `CHANGELOG.md` | User-facing release notes; each release needs a `## [X.Y.Z]` section. |
| Git tag `vX.Y.Z` | Immutable release tag; the release workflow builds and publishes assets. |

Checks:

```bash
npm run check:versions
npm run release -- check --changelog --clean --tag
```

`npm run release -- patch`, `minor`, or `major` updates package/plugin/extension metadata, `server/server.mjs`, and the main Hermes skill, rebuilds `server/standalone.cjs`, regenerates `docs/schemas/tools.schema.json`, and promotes the current non-empty `[Unreleased]` changelog notes into the new version section. It does not commit, tag, or push. Use `--dry-run` first:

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

The `Release` workflow runs verification, builds the assets, checks checksums, and creates the GitHub release. Do not tag a commit that is not green on `main`; the release workflow runs unit/static checks, while the `Checks` workflow runs live E2E on pushes to `main` and pull requests targeting `main`.

## Release assets

Each release contains:

| Asset | Purpose |
|---|---|
| `hermes-browser-extension-<version>.zip` | Extension files for unpacked/load testing; unzip and load the folder. |
| `hermes-browser-skills-<version>.zip` | The two skill directories for manual install/copy. |
| `hermes-browser-standalone-<version>.cjs` | Bundled MCP server for standalone/debug use. |
| `release.json` | Machine-readable manifest: version, commit, plugin ref, skills/tap refs, asset URLs, checksums, and install data. |
| `checksums.sha256` | SHA-256 for the three binaries plus `release.json`. |

Useful latest-release URLs:

```text
https://github.com/benoitpetit/hermes-browser/releases/latest/download/release.json
https://github.com/benoitpetit/hermes-browser/releases/latest/download/checksums.sha256
```

The repository is private. Downloading assets requires GitHub access; the installer prefers `gh release download` when `gh` is installed and authenticated. Without `gh`, direct URLs work only for public releases. For a private release, use the installer with `gh` auth, or download the release with `gh release download <tag> --repo benoitpetit/hermes-browser --dir <dir>` and use `--release-dir <dir>`.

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
2. verifies every SHA-256;
3. installs/updates the plugin pinned to the release commit with `hermes plugins install --ref <commit> --force --enable <repo>`;
4. re-pins the skills tap to the release commit and installs both skills;
5. extracts the extension zip to `./hermes-browser-extension/<version>` (configurable with `--extension-dir`);
6. verifies the plugin/skill entries.

Useful options: `--release-dir <dir>` (use a local downloaded release), `--extension-dir <dir>`, `--skip-plugin`, `--skip-skills`, `--skip-extension`, `--repo <owner/repo>`.

The plugin is self-hosted and triggers a caution from Hermes' security scan, so `--force` is required for this repository. Review the scan output; do not use `--force` for unknown plugins. Hermes reports that Node dependencies are skipped, but the plugin ships a bundled `server/standalone.cjs`; the MCP server runs without `node_modules`. Run `npm ci` in the plugin directory only for development.

### Plugin manually

Get the commit from `release.json` (`commit`) or the release tag, then:

```bash
hermes plugins install --ref <commit> --force --enable benoitpetit/hermes-browser
```

This replaces an existing install of the same source. Restart Hermes/gateway afterwards. The plugin includes `skills/` in its plugin directory, but Hermes does not list plugin-local skills as installed skills; use the skill steps below when you need them managed as skills.

### Skills manually

Pin a tap to the release commit, then install both skills. Remove any previous tap for this repo (plain or commit-pinned) before re-adding:

```bash
hermes skills tap remove benoitpetit/hermes-browser || true
hermes skills tap remove benoitpetit/hermes-browser@<previous-commit> || true
hermes skills tap add benoitpetit/hermes-browser@<commit>
hermes skills install benoitpetit/hermes-browser/hermes-browser --yes
hermes skills install benoitpetit/hermes-browser/hermes-browser-setup --yes
```

The tap is immutable at that commit. `hermes skills update` may not move a pinned tap; use the new release commit/installer instead. The installer handles the remove/re-add and verification.

### Extension manually

Download `hermes-browser-extension-<version>.zip`, verify it, unzip, and load the folder:

```bash
curl -L -o extension.zip \
  https://github.com/benoitpetit/hermes-browser/releases/download/v<version>/hermes-browser-extension-<version>.zip
sha256sum -c checksums.sha256   # after downloading the checksums asset too
unzip -q extension.zip -d hermes-browser-extension
# chrome://extensions > Developer mode > Load unpacked > select hermes-browser-extension
```

For an update, extract the new version to a separate folder and load that folder; reload the extension after replacing an unpacked folder. The extension ID is pinned by the manifest key; a different folder/ID will not match the bridge allowlist. If Chrome reports an existing extension with the same ID, remove the old unpacked copy before loading the new one.

### Standalone (optional)

Download `hermes-browser-standalone-<version>.cjs` and run it with an MCP client configuration pointing to that file. This is useful for debugging/standalone MCP; the plugin path uses the same bundled file. It does not include the Chrome extension.

## Verify

```bash
sha256sum -c checksums.sha256
hermes plugins show hermes-browser
hermes skills list
```

Then check `browser_setup`/`browser_status` in Hermes. A plugin install may report skipped Node dependencies; the bundled standalone server is the runtime. A skills tap/provenance should point at the release commit.

## Rollback

There is no automatic downgrade. Install the previous release/tag/commit with the same pinned commands:

- Plugin: `hermes plugins install --ref <previous-commit> --force --enable <repo>`.
- Skills: remove the current tap(s), add a tap pinned to the previous commit, and reinstall both skills.
- Extension: extract the previous release zip and load that folder; reload/remove the old unpacked extension if needed.
- Restart Hermes/gateway and re-run `browser_setup`/`browser_status`.

For the first GitHub release there may be no previous release; roll back to the prior commit/source or a newly patched release.

## Release process (maintainers)

1. Ensure the intended release commit is green: `npm test`, `npm run check`, `npm run validate:manifest`, and live E2E for runtime changes.
2. Add user-facing notes under `CHANGELOG.md` → `[Unreleased]`.
3. Run `npm run release -- patch` (or `minor`/`major`; use `--dry-run` first) and review all synchronized version carriers, generated standalone bundle, changelog, and docs.
4. Commit the release metadata, push the branch, and open a PR if the checks workflow is PR-gated. Merge only through the repository's normal review process; do not tag until the merged default-branch commit has green blocking CI.
5. Create and push annotated tag `vX.Y.Z` only after the explicit release authorization for this project. The Release workflow verifies the tag/version/changelog, runs static/unit checks, builds the extension/skills/standalone assets, verifies checksums, and creates the GitHub release with generated notes.
6. Inspect the release, download `release.json`/`checksums.sha256`, and smoke-test the installer against the published release (or a local `--release-dir`).
7. If the workflow fails before publishing, fix and use a new patch release. If a release was published, do not rewrite/replace assets; cut a new patch. Moving a tag after publication is not a release process.

The workflow runs unit/static checks; live E2E runs in `Checks` on pushes to `main` and pull requests targeting `main`. Keep the tagged commit green on `main`.

## Troubleshooting

- **Plugin install blocked/scan caution:** This self-hosted plugin triggers a caution; `--force` is required for it. Review the findings. If the verdict is dangerous, do not force it.
- **Skipped Node dependencies:** Expected for this plugin; the bundled `server/standalone.cjs` runs the MCP server. Use `npm ci` in the plugin directory only for development.
- **Skill tap not found/old:** Remove both `benoitpetit/hermes-browser` and `benoitpetit/hermes-browser@<commit>` taps, add the new pinned tap, and reinstall both skills. The installer does this and verifies the installed names.
- **Checksum mismatch:** Do not install. Re-download from the release, verify `gh`/`curl` auth for the private repo, and report a persistent mismatch.
- **Release already exists:** The workflow fails rather than overwriting it. Cut a new patch release; do not move/publish over an existing release.
- **`unzip` missing:** Install `unzip` or extract the zip with your archive tool; the installer requires `unzip` for the extension asset.
- **Private repo downloads:** Use `gh` authenticated (the installer prefers it) or `gh release download`; direct public URLs will return 404 for private assets.