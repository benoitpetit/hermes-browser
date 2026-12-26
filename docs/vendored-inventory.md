# Vendored code and SBOM inventory

This inventory records provenance and redistribution notices for code shipped outside the npm dependency lockfile. It is a provenance/license record, **not** SLSA provenance, a signature, or proof that a hosted CI matrix has run.

## axe-core 4.14.1

- **Origin:** [dequelabs/axe-core](https://github.com/dequelabs/axe-core), tag `v4.14.1`, commit `c3f48c6357ceafa6677492091adbf89a72cad527`.
- **npm artifact:** `axe-core@4.14.1`, `https://registry.npmjs.org/axe-core/-/axe-core-4.14.1.tgz`.
- **npm integrity:** `sha512-FHfa+lmNjQZfJz1q8wKqIDwC6DExcHt/pkjNQb09a3NPjCKg2rhu5qb2S4r76ASyFNNtuFooJpZe37OgudVGtQ==`.
- **License:** Mozilla Public License 2.0 (`MPL-2.0`), as identified by the official tag's `package.json` and `LICENSE`.
- **Local modifications:** none. On 2026-12-25, `vendor/axe-core.min.js` was compared byte-for-byte with `package/axe.min.js` from the official npm tarball; `cmp` returned 0 and both files were 653,780 bytes.

| Shipped file | Role | Bytes | SHA-256 |
|---|---|---:|---|
| `vendor/axe-core.min.js` | Executable, with its original axe/MPL header | 653,780 | `29348999450cdf2849a8e70b7912fc2da85a849da39c0d0d5394f51d4a9ed95c` |
| `vendor/axe-core.LICENSE.txt` | Official MPL-2.0 license notice | 15,921 | `af175b9d96ee93c21a036152e1b905b0b95304d4ae8c2c921c7609100ba8df7e` |

The machine-readable source of these values is [`vendor/inventory.json`](../vendor/inventory.json). `scripts/sbom.mjs` refuses missing files, symlinks, unsafe paths, malformed metadata, and every SHA-256 mismatch before release assembly deletes `dist/`.

## Reviewed update path

1. Select an official `dequelabs/axe-core` release and its corresponding npm tarball; do not use an unverified mirror.
2. Review the release tag, commit, npm integrity, license, and redistribution notices.
3. Compare the new official `axe.min.js` with the proposed vendored file and record any local modification explicitly.
4. Update the executable, official license, `vendor/inventory.json`, tests, and this document together, including every version and SHA-256 value.
5. Run the focused SBOM tests and the full release verification. Never update the vendored executable silently or through an unauthenticated runtime fetch.

## CycloneDX release artifact

`scripts/build-release.mjs` uses the reviewed lockfile and the verified inventory to write **`sbom.cyclonedx.json`** (CycloneDX 1.6). The generator is local and deterministic: components are sorted and object keys canonicalized, so input object order does not change the output bytes. The only timestamp is the same `releasedAt` value written to `release.json`.

The SBOM is declared by `release.json`, represented as an asset with `kind: "sbom"`, and covered by `checksums.sha256`. If the optional `sbom` field is present, the installer requires the exact filename and matching asset. Legacy manifests without that field remain compatible. Checksums provide integrity comparison, not a signature; SLSA provenance and signing remain deferred.
