# Current State — Hermes Browser

Last updated: December 17, 2026. This document describes the repository state; there are no design or audit docs in this folder.

## Components

- Chrome Extension Manifest V3, stable ID `fljmlgmegdhccacggimenpjgpghifmoh`.
- Local MCP server on `127.0.0.1:8766`, protocol `hermes-browser-v1`, subprotocol `hb.<token>`.
- 43 browser-control tools, including `browser_upload`.
- Standalone server `server/standalone.cjs`, rebuilt and verified by `npm run check:bundle`.
- Live test script `scripts/live-e2e.mjs` (tracked).

## Current checks

- `npm test`: **102 passed, 0 failed**.
- `npm run check`: **OK**, including `check:bundle`: `server/standalone.cjs` matches a fresh build.
- `npm run test:live`: passes all 21 live checks, including scroll directions, multi-file upload, request/response bodies, downloads, network/console capture, frames, screenshot, tab grouping, and batch. The e2e uses a temporary profile/token and cleans up after itself.

## e2e coverage proven

- Loading the extension without `--no-sandbox`, detecting the profile, pairing the bridge, and controlling a tab.
- Filling and submitting a form with text, select, and checkbox fields.
- Simple click, double click, right click, modifier click, and `press` with a chord.
- Hovering a menu and clicking its item.
- Dragging a block onto a drop target.
- `scroll_to` bringing a control into view, and `browser_scroll` moving down/up with before/after `window.scrollY`.
- `wait` for text, element, delay, timeout, and ref.
- `dialog` for alert/confirm/prompt with `get`, `accept`, `dismiss`, and `prompt_text`.
- `browser_upload` setting two local files on a multi-file input.
- `browser_downloads` after clicking a real download link, including the download metadata.
- `browser_network_list`/`browser_network_get` after a real POST, including response and request bodies, plus `browser_console` from a real page log.
- Same-origin and cross-origin frames via `browser_frames` and `browser_snapshot` on the cross-origin frame.
- A viewport screenshot and tab grouping/ungrouping through `browser_tabs_group`/`browser_tabs_ungroup`.
- A 5-step `browser_batch` against the selected live tab.

## Remaining notes

- No known browser-control gaps in the current e2e; `browser_scroll` is proven down/up with before/after `window.scrollY`.
- The e2e uses a temporary profile and token, cleans up afterward, and does not pass `--no-sandbox`.

## Commands

```bash
npm test
npm run check
npm run test:live
```

## Git state

This commit includes: `extension/background.js`, `extension/helpers.mjs`, `tests/extension-helpers.test.mjs`, `scripts/live-e2e.mjs`, and `docs/current-state.md`. This commit records the current state.