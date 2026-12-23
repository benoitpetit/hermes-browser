# Demo/verification fixture

Use a local static page to exercise overlay/action feedback without touching the user's sites. The fixture is a starter, not a test suite: copy `templates/demo-fixture.html`, adjust the labels/content, and drive it with the Hermes Browser tools.

## Fixture elements

- Text input + submit button: fill/click, caret and click feedback.
- Checkbox: check/uncheck.
- Pulse button: repeated clicks and a counter.
- Hover button: hover/leave.
- Text input for keys: type and press.
- File input: upload a small local file.
- Scrollable box with up/down controls: inner scroll track.
- Draggable card: drag with `from_rect`/`to_rect` centers.
- Footer button: page scroll to the bottom.
- A log element: confirms that the page handled the action.

## Action order

1. Preflight: `browser_status`, then `browser_tabs`. Open a fresh agent-only tab to the fixture URL; detach any attached user tabs first, because the overlay follows every attached tab (see **Choose and attach a target tab**, step 8).
2. Take a fresh `browser_snapshot` and use its refs. Re-snapshot after any page change or when refs expire; do not reuse refs across navigation.
3. Fill the name field, click submit, check the box, click pulse, hover the hover button, type in the keys field, upload a small file, drag the card, and scroll the inner box and the page. For the drag, read the card rect with `browser_evaluate`, then use its center as `from_rect` and a clear target center as `to_rect`.
4. Confirm the page result (log/output/text) after the action; a successful tool call is not proof the page handler ran.
5. Capture with `browser_screenshot` `include_overlay: true` only for dev/verification. Default screenshots hide the overlay and restore it in `finally`; a still image shows the overlay/frame/cursor, not the motion. For motion, drive a bounded action and capture at multiple points if the tooling supports it, or describe the sequence instead of claiming a video.
6. Clean up: close agent tabs/window, detach user tabs, and audit with `browser_tabs`/`browser_windows_list`.

## Pitfalls

- The overlay is attached-tab scoped: selecting a demo tab does not detach a user tab. If feedback appears on the user's window, that tab is still attached; detach it explicitly.
- Refs expire when the page navigates or the DOM changes; take a fresh snapshot rather than guessing.
- If page commands fail while `browser_status`/`browser_tabs` answer, treat it as a stale control-plane/target state: make one refresh/re-pair/restart attempt, re-run status/tabs, then retry once. If it still fails, report the exact blocker; do not loop identical calls.
- `include_overlay: true` is a dev/verification opt-in; it must not become the default for normal captures.
