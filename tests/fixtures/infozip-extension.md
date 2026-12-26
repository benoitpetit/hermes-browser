# Synthetic Info-ZIP compatibility fixture

`infozip-extension.zip.base64` is the Base64 representation of a 507-byte archive created by **Info-ZIP Zip 3.0** from the synthetic entries returned by `validExtensionEntries()` in `tests/sec13-synthetic.mjs`.

- SHA-256: `1002432003759e2416427371afd0948c1b93ce8fe7855078969618d95f1d34f2`
- Entries: `icons/`, `icons/icon16.png`, `options.js`, and `manifest.json`
- Entry timestamps: fixed to `2000-01-01 00:00:00`
- Encoder command from the synthetic source directory: `zip -q -X -r <archive> .`
- No real extension, profile, credential, user file, or network resource was used.

The test decodes this reviewed fixture in memory, verifies its SHA-256, and passes the bytes through the real release-installer ZIP parser/extractor. This keeps Info-ZIP encoder compatibility evidence without requiring a `zip` executable on the test host.
