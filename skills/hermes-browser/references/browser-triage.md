# Page-dependent browser errors and the "different extension" error

Use this when a browser tool works on some pages but not others, especially `Cannot access a chrome-extension:// URL of different extension`.

## Core rule

A working plain page/example.com proves the bridge, extension, and debugger path are healthy. Do not restart the bridge, reload the extension, or re-pair the profile first when only the target page/frame fails. The failing target frame/tab is the suspect.

## Triage order

1. Fresh tab to the same URL/content. If it works, the old tab/frame or mapping was stale; continue in the fresh tab. If it fails, the content/page/frame is the suspect.
2. Minimal pages: plain page, then one feature at a time (text input/fill, click, checkbox, file input, drag, scroll) and a combination. If the minimal features work but the full page fails, the trigger is the full feature combination/page content or another extension/frame, not a global outage.
3. If plain pages also fail, the bridge/extension/target mapping is suspect: verify `browser_status`/`browser_tabs`; restart the known browser MCP server/bridge (never a second listener on 8766) or reload the extension in the user's actual browser/profile; retry once on a fresh tab.
4. If plain pages work and the target page/frame fails, suspect another extension injecting a frame or an old extension context. Disable non-target extensions in the user's profile (`chrome://extensions`) and reload the target extension, or test in a clean profile with only the target extension; confirm the target extension loads/connects before testing. Do not treat a temp/flag launch as the user's Chrome; label it an explicit opt-in.
5. If a fresh tab of the same content fails and minimal features work, the page content/frame is the suspect; inspect the page/frame tree and any injected extension frames, and test the content on a clean/only-target-extension profile if needed.

## What the error means

`Cannot access a chrome-extension:// URL of different extension` means the target frame/tab is owned by a different extension than the connected one (another extension frame, stale frame/tab, or stale mapping). It is not necessarily a bridge outage or a missing extension; verify with a plain page before assuming the bridge is down.

## Do not

- Do not repeat the same failing call in a loop; bisect first.
- Do not restart/reload/re-pair everything before proving the bridge is healthy with a plain page.
- Do not use a temp profile/headless/flag launch as the user's Chrome or as proof of the user's environment; explicit opt-in only.
