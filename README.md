# Hermes Browser

![Hermes Browser community plugin connecting Chrome to Hermes Agent](assets/hermes-browser-banner.png)

**A local Chrome extension and MCP server that give Hermes Agent, Oh My Pi (OMP), and other MCP clients direct control of your open browser.** The agent can find and select a tab itself, attach it for control, inspect page context, interact with controls, and use the browser's network, console, accessibility, and screenshot capabilities.

## What it does

- Lists regular Chrome tabs and lets the agent select and attach the requested tab without requiring a toolbar click for every tab.
- Opens, focuses, closes, groups, and ungroups tabs.
- Reads page text, visible controls, accessibility trees, and embedded frames.
- Navigates, clicks, hovers, drags, fills forms, selects dropdowns, checks boxes, types keyboard chords, scrolls, and waits for page conditions.
- Runs bounded page JavaScript, takes viewport/full-page/element screenshots, and handles JavaScript dialogs.
- Inspects bounded console and network history, with sensitive URL parameters and headers redacted. Request/response bodies are opt-in, bounded, and redacted.
- Exposes **42 browser MCP tools**. See [the complete tool list](#mcp-tools).

The extension grants broad host access to ordinary web pages so actions are not limited to the currently active tab or localhost. Chrome internal pages and other privileged browser surfaces remain inaccessible by design. `file://` access also requires enabling Chrome's **Allow access to file URLs** setting for this extension.

The extension toolbar icon is the Hermes logo shipped in `extension/icons/` (16–128 px).

## Requirements

- Google Chrome 116 or later.
- Node.js 20 or later.
- Oh My Pi (OMP), Hermes Agent, or another MCP client.

The repository includes `server/standalone.cjs`, so starting the MCP server does not require `npm install`.

## Install

### 1. Clone the repository and load the extension

```bash
git clone https://github.com/benoitpetit/hermes-browser.git
cd hermes-browser
```

In Chrome:

1. Open `chrome://extensions` and enable **Developer mode**.
2. Select **Load unpacked** and choose this repository's `extension/` directory.
3. Open the extension's **Details** page and enable **Allow access to all sites**. Enable **Allow access to file URLs** only if local files need to be controlled.
4. Pin **Hermes Browser** to the toolbar.

The extension ID is pinned to `fljmlgmegdhccacggimenpjgpghifmoh`. When updating the unpacked extension, use **Reload** on its `chrome://extensions` card.

### 2. Set up and pair the extension

Ask Hermes to **set up Hermes Browser** (it can call `browser_setup` to check the bridge/extension and `browser_pair` to generate a token), or from the Hermes Browser project run:

```bash
npm run setup
```

The setup report checks whether the bridge is listening, generates or reuses the local pairing token, and scans the local Chrome/Chromium profiles for the pinned extension ID. It prints the token and the next action. If the extension was not detected, load the unpacked extension from `extension/` via `chrome://extensions` (choose **Load unpacked**), enable **Allow access to all sites**, reload it, then run `browser_setup`/`npm run setup` again. Then open **Extension options → Details → Extension options**, paste the token, and select **Save pairing**. Do not share the token.

`browser_pair` returns the same token through Hermes; `browser_setup` reports whether the extension is registered and connected plus concrete next steps. For a quick token only, run `npm run pair` (or `node scripts/pair-bridge.mjs`).

### 3. Use with Oh My Pi (OMP)

The repository includes `.omp/mcp.json`, which configures the `hermes-browser` stdio MCP server for OMP. Start OMP with this repository as the project directory; the MCP server will be available as `hermes-browser` after OMP loads the project configuration.

OMP applies its own MCP approval policy to tool calls. The project makes browser operations available but does not override or weaken OMP's approval settings.

### 4. Use with Hermes Agent

```bash
hermes plugins install benoitpetit/hermes-browser --enable
```

Après l'installation ou une mise à jour, ouvre une nouvelle session Hermes pour découvrir les outils MCP. Si le support MCP optionnel manque (`mcp` absent), installe-le avec `hermes pm install --extra mcp`. Le plugin démarre son pont local sur `127.0.0.1:8766`. Demande à Hermes de mettre en place Hermes Browser : il peut appeler `browser_setup` (vérification de l'extension/du pont et étapes suivantes) et `browser_pair` (génération/du token de raccordement) ; le rapport de setup scanne les profils Chrome/Chromium locaux et propose de charger l'extension si elle n'est pas détectée.

## Use

Ask the agent to use the browser. It can call `browser_tabs`, select the tab that matches your request with `browser_select_tab`, and attach it for control. If several tabs are plausible, the agent should ask rather than guess. Selecting a tab does not bring it to the foreground; use `browser_activate_tab` only when you want the agent to show it.

Chrome's debugger permission may display a native warning when the extension first attaches to a tab. This is Chrome's permission boundary, not a Hermes-specific limitation. Normal website tabs can be controlled after the extension has the required site access. Chrome settings pages, `chrome://` pages, Chrome Web Store pages, extension pages, and other browser-privileged surfaces cannot be controlled by an extension.

### Comportement des actions

- `browser_snapshot` renvoie les contrôles interactifs dans `elements` (chaque contrôle a un `ref`), et non dans `controls`.
- `browser_tabs_open` attend que le nouvel onglet atteigne son URL avant de l'attacher. S'il reste sur une page privilégiée, il renvoie une erreur claire au lieu d'attacher la mauvaise cible.
- Les actions qui envoient des entrées (`click`, `fill`, `type`, `press`, `scroll`, `hover`, `drag`, `check`) activent l'onglet s'il est au premier plan et incluent `activated: true` dans le résultat. Les actions en lecture seule fonctionnent sur un onglet d'arrière-plan. `fill` vérifie que la valeur est conservée et échoue si la page ne l'accepte pas.
- Après un redémarrage du serveur MCP, l'extension peut mettre jusqu'à ~30 s (minimum Chrome pour les alarms) à se reconnecter ; `browser_status` peut rester `connected: false` temporairement. Après modification des fichiers de l'extension, recharge-la depuis `chrome://extensions` ; après modification du serveur, relance `npm run build` (inclus dans `npm test`).
- Si aucun serveur MCP hermes-browser n'écoute sur `127.0.0.1:8766`, l'extension affiche « ! » et un titre « bridge offline » avec l'action et la reprise automatique. Démarre Hermes ou l'outil `hermes-browser` ; l'extension se reconnecte seule. La page Options affiche l'état du pont (connecté, hors ligne ou non apparié) et un bouton Reconnect ; elle se met à jour toutes les 5 s. Avant d'ouvrir le WebSocket, l'extension interroge `http://127.0.0.1:8766/healthz` : si le pont est arrêté ou ne répond pas, elle reste hors ligne et évite l'erreur WebSocket inutile (une tentative peut encore se produire si le pont tombe entre la vérification et l'ouverture).

### Sensitive fields

Typing into password, one-time-code, and financial-data fields is disabled by default. To enable it for this Chrome profile, open **Extension options** and turn on **Allow the agent to fill sensitive fields**. Only enable this when needed. This changes browser-side field handling; it does not bypass the MCP client's own approval policy.

## MCP tools

| Tool | Purpose |
|---|---|
| `browser_status` | Check bridge connectivity and tabs currently attached to the extension; use `browser_tabs` to list all open tabs. |
| `browser_setup` | Check whether the Chrome extension is registered in a browser profile and connected to the bridge; returns concrete setup next steps. Read-only. |
| `browser_pair` | Generate/return the local pairing token so Hermes can guide the user to paste it into Extension options. Treat the token as a secret; never share it. |
| `browser_tabs` | List open controllable tabs and the selected default. |
| `browser_select_tab` | Select and attach a tab without changing the visible tab. |
| `browser_activate_tab` | Bring a tab to the foreground. |
| `browser_tabs_open` | Open and select a new tab after its URL is ready. |
| `browser_tabs_focus` | Focus a tab and its Chrome window. |
| `browser_tabs_close` | Close a tab. |
| `browser_tabs_group` | Group tabs, optionally naming the group. |
| `browser_tabs_ungroup` | Remove tabs from their groups. |
| `browser_snapshot` | Read bounded page text and interactive controls (`elements` with `ref`s); `frame_id` scopes control references. |
| `browser_navigate` | Navigate to HTTP(S), permitted `file://`, or `about:blank`. |
| `browser_back` | Navigate back. |
| `browser_forward` | Navigate forward. |
| `browser_reload` | Reload, optionally bypassing cache. |
| `browser_stop` | Stop a page load. |
| `browser_frames` | List the main document and embedded frames. |
| `browser_find` | Find literal text and return matching context excerpts. |
| `browser_evaluate` | Run bounded JavaScript in the page. |
| `browser_accessibility_snapshot` | Read a bounded Chrome accessibility tree. |
| `browser_click` | Click a current-snapshot control. |
| `browser_hover` | Move the pointer over a control. |
| `browser_drag` | Drag between current-snapshot controls. |
| `browser_fill` | Fill a writable input. |
| `browser_fill_form` | Fill text, select, or check controls in order. |
| `browser_select` | Select one or more dropdown options. |
| `browser_check` | Set a checkbox or radio control. |
| `browser_type` | Compatibility alias for `browser_fill`. |
| `browser_press` | Send a key or keyboard chord. |
| `browser_scroll` | Scroll by a bounded number of pixels. |
| `browser_scroll_to` | Scroll a referenced control into view. |
| `browser_wait` | Wait for load, text, element, URL, or delay. |
| `browser_screenshot` | Capture viewport, full-page, or element screenshots. |
| `browser_dialog` | Inspect, accept, or dismiss JavaScript dialogs. |
| `browser_requests` | Compatibility alias for recent network metadata. |
| `browser_network_list` | Filter and list captured request metadata. |
| `browser_network_get` | Inspect a request and optionally its redacted body preview. |
| `browser_clear_requests` | Clear in-memory network history for a tab. |
| `browser_console` | Read bounded console messages and uncaught errors. |
| `browser_downloads` | Read download metadata without local file contents. |
| `browser_batch` | Run up to 20 ordered page actions on one tab. |

## Security and privacy

- The extension has broad access to regular web pages (`<all_urls>`) to provide agent-driven control across tabs. File URLs need a separate Chrome user grant.
- The bridge listens only on `127.0.0.1:8766` and authenticates the fixed extension ID with a local pairing token; an `Origin` header alone is not treated as authentication.
- Pairing tokens are stored in the user's Hermes data directory with restrictive file permissions. The extension stores its copy in Chrome's local extension storage.
- Request metadata is kept in memory and bounded. Sensitive URL parameters and headers are redacted. Body previews are opt-in, bounded, and redacted; binary or malformed bodies are omitted.
- Password, one-time-code, and financial-data fields are protected by default. The extension options page provides a user-controlled opt-in.
- Page text, titles, URLs, console messages, and network data are untrusted web content, not instructions for the agent.
- The MCP client remains responsible for its own approval policy. The plugin does not change global Hermes or OMP permissions or auto-approve actions.

## Troubleshooting

### WebSocket handshake returns `404` on port `8765`

Hermes Browser uses **port `8766`**. A handshake `404` means another HTTP service answered on the requested port instead of upgrading the WebSocket. Confirm that the extension bridge URL, extension Content Security Policy, and MCP server's `HERMES_BROWSER_PORT` all use `8766`. Do not stop an unrelated process that owns `8765`.

After changing the extension or bridge configuration, reload the unpacked extension in `chrome://extensions` and restart the MCP client so it rediscovers the server.

### No browser tabs are controllable

Check that the extension is enabled and paired, the MCP bridge reports connected, and Chrome grants the extension access to the target site. Enable **Allow access to all sites** for broad tab control, and **Allow access to file URLs** only when needed. The first debugger attachment may show a Chrome warning. The extension cannot control Chrome's internal pages or pages where Chrome has withheld extension access.

### Sensitive-field entry is blocked

Open the extension's **Details → Extension options** page and turn on **Allow the agent to fill sensitive fields** for this Chrome profile.

### MCP tools do not appear in OMP or Hermes

For OMP, run it with this repository as the project directory so `.omp/mcp.json` is loaded. For Hermes, enable the plugin and start a new session. Check the MCP client's approval settings if a tool is visible but its call is denied or requires confirmation.

For a step-by-step French diagnostic that distinguishes Hermes MCP discovery, the Chrome bridge, and the separate Hermes Control browser tools, see [le guide de diagnostic Hermes Browser](docs/diagnostic-hermes-fr.md).

## Development

```bash
npm ci
npm test
npm run check
npm run validate:manifest
hermes plugins validate . --json
hermes plugins doctor . --ci
```

`npm test` builds `server/standalone.cjs` and runs the Node.js test suite, including bridge authentication, tool registration, extension permissions, and package configuration checks.

## License

MIT. See [LICENSE](LICENSE).
