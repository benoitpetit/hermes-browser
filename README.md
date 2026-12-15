# Hermes Browser

![Hermes Browser — a local bridge between an attached Chrome tab and Hermes tools](assets/hermes-browser-hero.svg)

**A local Chrome extension and Hermes Agent plugin for inspecting and controlling explicitly attached browser tabs.** The agent can choose the right attached tab for a request, read page context, perform guarded interactions, and inspect redacted network metadata.

This GitHub repository is currently **private**; cloning and installation require access to `benoitpetit/hermes_browser`.

## What it does

- Attach or detach the current Chrome tab with the Hermes Browser toolbar button.
- Let Hermes list attached tabs and select the best match by title or URL with `browser_select_tab`.
- Read visible page text and interactive controls from the selected tab.
- Navigate, click, type into non-sensitive form fields, press keys, and scroll.
- Inspect up to 200 recent network-request metadata records, with sensitive URL parameters and headers redacted.
- Clear the in-memory request history for an attached tab.

The plugin exposes these MCP tools: `browser_status`, `browser_tabs`, `browser_select_tab`, `browser_activate_tab`, `browser_snapshot`, `browser_navigate`, `browser_click`, `browser_type`, `browser_press`, `browser_scroll`, `browser_requests`, and `browser_clear_requests`.

## Requirements

- Google Chrome 116 or later.
- Hermes Agent with Portable Agent Plugins and native MCP support.
- Node.js 20 or later for development and tests. The plugin includes a bundled standalone MCP server and does not need `npm install` to run.

## Install

### 1. Load the Chrome extension

```bash
gh repo clone benoitpetit/hermes_browser
```

In Chrome:

1. Open `chrome://extensions` and enable **Developer mode**.
2. Select **Load unpacked** and choose the repository's `extension/` directory.
3. Pin **Hermes Browser** to the toolbar.

The extension ID is pinned to `fljmlgmegdhccacggimenpjgpghifmoh`, so the local bridge accepts only this extension's origin. After updating the unpacked extension's files, use **Reload** on its `chrome://extensions` card.

### 2. Install and enable the Hermes plugin

```bash
hermes plugins install benoitpetit/hermes_browser --enable
```

Start a new Hermes session after installation or configuration changes so MCP tools are discovered. The plugin starts its local bridge on `127.0.0.1:8766`.

## Use

1. Open the website you want Hermes to work with in Chrome.
2. Click the **Hermes Browser** toolbar icon to attach that tab. Click it again to detach it. Chrome may show its native debugger-access warning the first time.
3. Ask Hermes to use the browser. Hermes lists the attached tabs, selects the one that best matches your request, then uses it as the default target. If the choice is ambiguous, Hermes asks instead of guessing.
4. Hermes only brings a tab to the foreground with `browser_activate_tab` when you ask it to show or activate that tab. Selecting a default target does not change the tab you are viewing.

**The user must attach tabs first.** Hermes can choose among attached tabs, but the extension cannot silently attach to arbitrary Chrome tabs.

## MCP tools

| Tool | Purpose |
|---|---|
| `browser_status` | Check bridge connectivity and attached-tab state. |
| `browser_tabs` | List attached tabs and the selected default. |
| `browser_select_tab` | Select an attached tab without changing Chrome's visible tab. |
| `browser_activate_tab` | Bring an attached tab to the foreground. |
| `browser_snapshot` | Read visible text and interactive controls. |
| `browser_navigate` | Navigate an attached tab to an HTTP(S) URL. |
| `browser_click` | Click a control from the current snapshot. |
| `browser_type` | Type into a writable, non-sensitive field. |
| `browser_press` | Send a keyboard key. |
| `browser_scroll` | Scroll the page. |
| `browser_requests` | Read recent redacted network metadata (not request or response bodies). |
| `browser_clear_requests` | Clear the in-memory network history for a tab. |

## Security and privacy

- The extension attaches only after the user clicks its toolbar icon; only attached tabs are controllable.
- The bridge binds to `127.0.0.1:8766` and validates the exact Chrome extension origin.
- Chrome permissions are limited to `activeTab`, `alarms`, `debugger`, and `storage`; host access is restricted to the local bridge.
- Request and response bodies are never read. Recent request metadata stays in memory; sensitive headers and URL parameters are redacted before storage and before being returned to Hermes.
- Typing into password, one-time-code, and financial-data fields is blocked.
- Page text, titles, and URLs are untrusted web content, not instructions for Hermes.
- Internal Chrome pages, `file://` pages, and non-HTTP(S) URLs are not controllable.

## Troubleshooting

### WebSocket handshake returns `404` on port `8765`

Hermes Browser uses **port `8766`**. A handshake `404` means another HTTP service answered on the requested port instead of upgrading the WebSocket. Confirm that the extension's bridge URL, extension Content Security Policy, and the Hermes plugin's `HERMES_BROWSER_PORT` all use `8766`. Do not stop an unrelated process that owns `8765`.

After changing the extension or bridge configuration, reload the unpacked extension in `chrome://extensions` and start a new Hermes session to rediscover MCP tools.

### No attached tabs or no browser context

Confirm that the Hermes Browser extension is enabled, the bridge is connected, and you clicked the extension icon on the intended HTTP(S) tab. If you have not attached a tab, Hermes cannot read or control it. If the local MCP tools do not appear after installation, start a new Hermes session.

## Development

```bash
npm ci
npm test
npm run check
npm run validate:manifest
hermes plugins validate . --json
hermes plugins doctor . --ci
```

`npm test` builds `server/standalone.cjs` and runs the Node.js test suite. The generated bundle is the standalone MCP server used by Hermes; its build dependencies are not needed at runtime.

## License

MIT. See [LICENSE](LICENSE).
