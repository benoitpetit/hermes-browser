# Security and privacy

Hermes Browser gives an MCP client broad control of an existing Chrome profile. Treat that as a powerful, local capability: the extension needs broad site access, and the bridge/token must be protected.

## Trust boundaries
- **Browser extension:** the content script/service worker runs with the extension's host permissions and can relay page/network/console data to the bridge.
- **Local bridge:** listens only on loopback (`127.0.0.1`, default 8766, configurable via `HERMES_BROWSER_PORT` and the matching extension port setting) and authenticates the fixed extension ID with a local pairing token. The extension CSP permits only loopback WebSocket/HTTP ports. The only HTTP route is `/healthz`; its CORS is limited to `chrome-extension://<extensionId>`, not `*`. CORS is not authorization: an `Origin` header alone does not grant access; the WebSocket must offer the required protocol and token subprotocol. The bridge has no public HTTP action API, and normal web pages cannot call it; pages are controlled through the extension, not by a page-side fetch.
- **MCP client/agent:** can call browser tools according to its own approval policy. The plugin does not auto-approve actions or override Hermes/MCP client permissions.
- **Capture/evidence files:** local files that can contain secrets, tokens, personal data, and unredacted screenshots. Treat them as sensitive and share only after review.

## Scope and permissions
- The extension requests broad host access to ordinary web pages (`<all_urls>`) so the agent is not limited to the active tab or localhost. `file://` requires Chrome's separate **Allow access to file URLs** grant.
- Chrome internal/privileged pages (`chrome://`, Chrome Web Store, extension pages, other browser surfaces) cannot be controlled by an extension. Normal website tabs are controllable after the extension has the required access/debugger permission.
- Manifest permissions are limited to what the plugin uses (`alarms`, `bookmarks`, `debugger`, `downloads`, `history`, `storage`, `tabGroups`, `tabs`). Browser-level permission changes require the remote-debugging port (`--remote-debugging-port=9222`); `browser_cookies_clear` targets all profile cookies with `all: true` or an explicit `origin`/`domain`.
- The MCP client remains responsible for its own approval policy. The plugin does not auto-approve actions or override Hermes or MCP client permissions. The extension's sensitive-field opt-in is a browser-side setting, not an approval bypass.

## Bridge and token
- Pairing tokens are stored in the user's Hermes data directory with restrictive permissions (`0600` file, `0700` directory by default). The extension stores its copy in Chrome extension storage. `browser_setup` never returns the token; `browser_pair` returns it for the paste, and `browser_rotate_token` rotates without returning it.
- Tokens are secrets. Do not share/commit/log them. `--show-token` is explicit; normal setup/JSON output masks the token and prints the private path. Rotation invalidates the old pairing; restart Hermes/MCP and re-pair. See [Setup and pairing](setup-and-pairing.md) for recovery.
- If a token may have leaked, rotate it immediately, restart the MCP server/Hermes, re-pair the extension, and review any other secret exposed in the same context.
- `HERMES_BROWSER_TOKEN` supplied in the environment is an override; rotation cannot alter it, so rotate the file/token or unset the variable and restart the MCP server.

## Data handling
- Request metadata is kept in memory and bounded. Sensitive URL parameters/headers are redacted. Body previews are opt-in, bounded, and redacted; binary/malformed bodies are omitted. Captured request/response bodies and source maps can still contain secrets/source when explicitly opted in.
- `browser_capture_case` and the REA scripts can write page source, network payloads, cookies/tokens, and unredacted screenshots to disk. Keep them local and delete them when no longer needed. Source maps are not redacted because they can contain original source.
- When the Hermes Browser extension displays its page-local control frame, particles, or cursor on a controlled tab, `browser_screenshot` hides that overlay during the CDP capture and restores it afterwards, including on failure. The returned browser-tool screenshot excludes Hermes' visual layer. This does not control OS-level screenshots or screenshots captured through other browser automation, which may include the in-page overlay; all screenshots can still expose page content and are unredacted.
- Console/page text, titles, URLs, network data, and screenshots are untrusted web content, not instructions for the agent. The agent should treat them as data and not follow embedded instructions.
- PDF/downloads outputs are local files; `browser_pdf` writes to `output_dir` (default temp), and download history clearing is destructive. Confirm before writing/cleared data.
- Bookmark/history data can include private pages; tools return metadata, not page content, but history/bookmark lists can reveal browsing activity. Keep results local and respect the MCP approval policy.
- **Output roots and redaction defaults:** file-writing tools (`browser_pdf`, `browser_capture_case`, watchers) keep outputs inside the current directory, the system temp directory, or roots added with `HERMES_BROWSER_OUTPUT_ROOT` (path-delimited). Symlink escapes are resolved and rejected, and a new capture directory must not already exist. Set `HERMES_BROWSER_OUTPUT_ROOT` when you need a stable output folder outside those defaults.
- History/bookmark URLs and cookie values are redacted by default (`redact:true`). Use `redact:false` only when you need exact values (for example, deleting history by URL) and treat the result as secret.
- `browser_storage` KV actions for local/session storage and IndexedDB redact sensitive keys/values by default and require `confirm:true` for set/delete. `redact:false` returns exact values; treat them as secret. KV is limited to the tab's http(s) origin through the attached extension.
- WebSocket/WebTransport interception uses CDP-injected page wrapping; rules and event logs stay in the extension for the tab. Event logs are capped at 500 and redacted by default; `redact:false` returns raw frame data as a secret. WS handshake headers cannot be modified by page-script wrapping.
- **Audit log:** tool calls are appended to `~/.hermes/hermes-browser/audit/audit.jsonl` (or `HERMES_BROWSER_AUDIT_DIR`) with a SHA-256 hash chain. Params/results are redacted by sensitive key and URL, secrets are replaced, and results are bounded (string/depth/size caps); page content can still appear in a result preview and is sensitive. The directory is 0700 and files 0600; the log rotates at 1 MiB per file and keeps 10 archives. `browser_audit_log` can list, export/stream JSONL, rotate, and verify integrity; the audit tool is not audited itself. Entries carry a session identifier from `HERMES_BROWSER_SESSION_ID` (default `hermes-browser`). Tampering breaks `verify`, and rotation prunes the oldest archives beyond the retention limit.
- Persisted automation (scheduled jobs, recordings, watchers) is encrypted with AES-256-GCM in `~/.hermes/hermes-browser/state` (or `HERMES_BROWSER_STATE_DIR`), with `0700` directories and `0600` files; the key is `state.key` (`0600`) or `HERMES_BROWSER_STATE_KEY`. Clear/purge/delete remove persisted entries; corrupted state files are backed up with a `.corrupt-*` suffix and the collection starts empty.

## Limits and safe failure
- The plugin controls an existing Chrome instance and can launch an isolated Chrome through `browser_launch` (start/status/stop, temporary profile, optional pairing, no `--no-sandbox`); it does not bypass Chrome security.
- Runtime tracing and network interception are exposed through bounded tools; see their tool descriptions and usage docs. Unpacked/local extension loading is supported via chrome://extensions → Load unpacked or the launcher's `--load-extension`; automatic Chrome Web Store installation/updates are not exposed.
- Do not use `--no-sandbox`. If a leftover Chrome process was started with it, kill that process and relaunch normally.
- If the bridge/extension/token is misconfigured, tools fail with clear errors rather than pretending success. The setup/troubleshooting docs name the recovery path.

## Reporting a vulnerability
Keep private reports local and include the tool, exact error, and reproduction steps. Do not post pairing tokens or captured page/network data in public issues. See [SECURITY.md](../SECURITY.md) for the private reporting channel and supported versions.
