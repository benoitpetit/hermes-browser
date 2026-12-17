# Current State — Hermes Browser

Last updated: December 17, 2026. This document describes the repository state; there are no design or audit docs in this folder.

## Components

- Chrome Extension Manifest V3, stable ID `fljmlgmegdhccacggimenpjgpghifmoh`.
- Local MCP server on `127.0.0.1:8766`, protocol `hermes-browser-v1`, subprotocol `hb.<token>`.
- 43 browser-control tools, including `browser_upload`.
- Standalone server `server/standalone.cjs`, rebuilt and verified by `npm run check:bundle`.
- Live test script `scripts/live-e2e.mjs` (not tracked yet).

## Current checks

- `npm test`: **101 passed, 0 failed**.
- `npm run check`: **OK**, including `check:bundle`: `server/standalone.cjs` matches a fresh build.
- `npm run test:live`: the last run passed setup, form filling, clicks, tabs, upload, `fill_form`, hover, drag, `scroll_to`, wait, and dialog, then failed on `browser_downloads`, which returned `[]` after clicking the download link. The following blocks (network, console, screenshot, frames, tab group/ungroup, batch) are present but not reached.

## e2e coverage proven

- Loading the extension without `--no-sandbox`, detecting the profile, pairing the bridge, and controlling a tab.
- Filling and submitting a form with text, select, and checkbox fields.
- Simple click, double click, right click, modifier click, and `press` with a chord.
- Hovering a menu and clicking its item.
- Dragging a block onto a drop target.
- `scroll_to` bringing a control into view.
- `wait` for text, element, delay, timeout, and ref.
- `dialog` for alert/confirm/prompt with `get`, `accept`, `dismiss`, and `prompt_text`.
- `browser_upload` on a file input with a local file.

## Limits / not yet proven

- `browser_downloads` has not yet returned an entry after clicking the e2e download link; investigate before treating this action as proven live.
- The e2e steps for `network_get`, `console`, `screenshot`, `frames`, `tabs_group/ungroup`, and `batch` are written but not executed in the last run.
- `browser_scroll` up/down is not proven by the live e2e: the up/down test was removed because behavior was not stable. `scroll_to` is proven.
- The e2e uses a temporary profile and token, cleans up afterward, and does not pass `--no-sandbox`.

## Commands

```bash
npm test
npm run check
npm run test:live
```

## Git state

This commit includes: `README.md`, the previous diagnostic guide (deleted), `extension/background.js`, `package.json`, `server/standalone.cjs`, `src/browser-tools.mjs`, `tests/browser-tools.test.mjs`, and `docs/current-state.md`. `scripts/live-e2e.mjs` is included. This commit records the current state.