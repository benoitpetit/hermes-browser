# Analyse intégrale — Hermes Browser 0.2.10

Date : 2026-12-19
Périmètre : dépôt `/home/ben/workspace/hermes_browser`, branche `main`, tag `v0.2.10` (`960541e`)
Mode : lecture + exécution des tests existants. Aucun fichier de code modifié, aucun commit.

## 1. Synthèse exécutive

Hermes Browser est un plugin local Chrome/MCP composé de trois parties : une extension Chrome MV3 qui attache des onglets via l'API `chrome.debugger`, un serveur MCP Node qui expose 86 outils et relaie les commandes à l'extension, et un ensemble de scripts de capture/REA plus une extension standalone bundlée.

Le projet est mature et cohérent : l'inventaire d'outils correspond à la doc (86), les versions sont synchronisées, le build standalone est reproductible, les tests unitaires et le live E2E passent, et le modèle de sécurité (token d'appairage, origin exacte, protocole WebSocket, permissions étroites, champs sensibles par défaut bloqués) est soigné.

Les grandes forces sont la couverture browser-level (permissions, émulation, réseau, stockage, cookies, tracing, interception), l'automatisation bornée (batch, workflow, enregistrement/replay, planification, watchers) et l'orientation preuve/REA (captures redactées, HAR, index et rapport).

Les principales faiblesses sont moins des bugs que des manques de fonctionnalité et de persistance : pas de stockage clé-valeur lisible/écriture, pas d'interception WebSocket, pas de réparation/import HAR, pas de persistance des jobs/recordings/watchers, pas de réduction des permissions d'hôte, et une politique de rédaction incohérente entre le réseau (redacté) et l'historique/signets/groupes (non redacté). Le modèle est séquentiel et mono-onglet par appel, avec un état majoritairement en mémoire.

Verdict : projet prêt à utiliser tel quel ; les améliorations ci-dessous sont des évolutions priorisées, pas des correctifs bloquants.

## 2. Le projet en bref

- Objectif : donner à Hermes Agent (ou tout client MCP) le contrôle direct d'une instance Chrome locale : onglets, lecture de page, actions, réseau/console, preuves, automatisation et contrôles au niveau navigateur.
- Cible : Chrome 116+ (Chromium visé), Node.js 20+, MCP. Le live E2E utilisé ici tourne sur Chromium headless.
- Stack : JavaScript/ESM, MCP SDK 1.32.2, `ws` 8.23.2, Zod 4.6.7, esbuild 0.28.2 (dev), Node 20+.
- Taille : ~14 700 lignes de code (`src`, `server`, `extension`, `scripts`, `tests`), ~1 250 lignes de docs, 24 fichiers de tests, 86 outils MCP.
- Distribution : plugin Hermes, extension chargée décompressée, standalone `server/standalone.cjs`, releases versionnées avec checksums, installer et rollback.
- Convention forte : local-first, boucle locale (`127.0.0.1:8766`), token d'appairage, pas de cloud, pas d'installation silencieuse depuis le Chrome Web Store.

Structure principale :

```
src/            logique MCP : outils, broker, auth, capture, watchers, workflow, scheduler, trace, launcher
server/         serveur HTTP/WS de bridge + transport stdio MCP
extension/      service worker, helpers, page controls, frame targets, request log, options
scripts/        setup, lancement Chrome, E2E live, capture/REA, releases, checks
tests/          24 suites unitaires (node:test)
docs/           installation, usage, outils, capture/REA, sécurité, dépannage, releases, contributio
skills/         compétences Hermes pour l'agent
dist/           artifacts de build ignorés par git (actuellement des restes 0.2.2)
```

## 3. Architecture et flux de données

### 3.1 Composants

1. **Extension Chrome (MV3)** : `background.js` (service worker), `helpers.mjs`, `page-controls.mjs`, `frame-targets.mjs`, `request-log.mjs`, `options.html/js`.
   - Attache/détache un onglet via `chrome.debugger` (permission `debugger`).
   - Active `Page`, `Runtime`, `Network`, `Accessibility` pour l'onglet attaché.
   - Expose un point de terminaison interne de commandes (`browser.*`) appelé par le serveur MCP sur le WebSocket.
   - Maintient les références de contrôle (`ref` + index + fingerprint), le journal requêtes, la console, les règles d'interception, les traces et les dialogues en mémoire.
   - Les onglets attachés sont persistés dans `chrome.storage.session` et reconstruits au redémarrage de l'extension ; la sélection est réconciliée.
2. **Serveur MCP (`server/server.mjs`)** :HTTP/WS de bridge sur `127.0.0.1:8766`, transporteur stdio MCP, enregistrement des 86 outils, gestion des images de capture d'écran (limite 8 Mo), arrêt propre SIGINT/SIGTERM.
3. **Broker (`src/bridge-broker.mjs`)** : unique connexion extension, corrélation des requêtes, timeout par défaut 15 s (30 s pour `browser_screenshot` plein écran), heartbeat 45 s, compteurs, déconnexion propre. Les erreurs remontent en texte MCP (pas de codes d'erreur stables au client).
4. **CDP navigateur (`src/browser-remote.mjs`, `src/runtime-trace.mjs`)** : pour les outils « niveau navigateur », le serveur se connecte directement au port de debug distant Chrome (défaut `http://127.0.0.1:9222`) via `/json/version` et WebSocket. Cela donne un second client CDP, indépendant de l'extension : permissions, émulation, conditions réseau, stockage, cookies, tracing.
5. **Scripts** : capture de cas, index/run/report REA, capture de site réel, lancement Chrome isolé, setup/appairage, releases/checksums.

### 3.2 Flux principal

```
Hermes / client MCP
   └─ MCP stdio (server/standalone.cjs ou server/server.mjs)
        └─ BridgeBroker (WebSocket 127.0.0.1:8766, protocole hermes-browser-v1 + sous-proto hb.<token>)
             └─ Extension service worker (chrome.debugger sur l'onglet)
                  └─ CDP cible : Page / Runtime / Network / Accessibility / Emulation / Storage / etc.
```

Pour les outils de niveau navigateur, le serveur peut aussi parler directement au CDP browser-level de Chrome (port 9222) sans passer par l'extension. C'est pourquoi ces outils exigent Chrome lancé avec `--remote-debugging-port=9222` ; sans lui, ils retournent une erreur claire « CDP unavailable ». Les outils d'extension fonctionnent quand même avec l'extension attachée.

### 3.3 États et persistance

| État | Emplacement | Survit à un rechargement de l'extension ? | Survit à un redémarrage du serveur MCP ? | Confidentialité |
|---|---|---|---|---|
| Onglets attachés / onglet sélectionné | `chrome.storage.session` | Oui (recréation au démarrage) | Oui (côté extension) | URLs redactées dans les broadcasts |
| Journal requêtes, console, règles d'interception, traces, dialogues | Mémoire du service worker | Non | Oui (jusqu'à fermeture du navigateur/extension) | Métadonnées redactées ; corps opt-in |
| Références de contrôle | Mémoire du service worker | Non | Oui | Peu sensible |
| Enregistrements d'actions (`browser_record`) | Mémoire du serveur | Oui (côté serveur) | Non | Peuvent contenir du texte saisi |
| Watchers (`browser_watch_*`) | Mémoire du serveur | Oui (côté serveur), mais le watcher s'arrête après erreurs si l'extension est indisponible | Non | Événements, éventuellement captures |
| Jobs planifiés (`browser_schedule`) | Mémoire du serveur | Oui (côté serveur), mais les étapes échouent si l'extension est indisponible | Non | Peuvent contenir des actions/params |
| Groupes d'onglets sauvegardés | `chrome.storage.local` (extension) | Oui | Oui | URLs brutes, peuvent contenir des secrets dans les query params |
| Token d'appairage | Fichier 0600 dans un répertoire 0700 (ou env) | Oui | Oui | Secret ; jamais retourné par `browser_setup` |

## 4. Capacités réellement disponibles (86 outils)

Le décompte documenté et vérifié est : 4 setup/pairing, 13 onglets, 5 lecture, 20 actions page, 6 réseau/console/preuve, 8 automatisation, 12 contrôles navigateur, 14 fenêtres/signets/historique/PDF/téléchargements, 1 groupes d'onglets sauvegardés, 3 lancement/extension/REA = 86.

| Domaine | Outils | Comportements et limites observés | Preuve |
|---|---|---|---|
| Setup / appairage (4) | `browser_status`, `browser_setup`, `browser_rotate_token`, `browser_pair` | Bridge sur loopback, token 64 hex, fichier 0600 dans 0700, rotation sans retour du token, `browser_setup` en lecture seule, guidance de récupération | Tests auth/setup/wizard, live pair/rotate |
| Onglets (13) | `browser_tabs`, `browser_select_tab`, `browser_activate_tab`, `browser_tabs_open`, `browser_tabs_focus`, `browser_tabs_close`, `browser_tabs_pin/unpin`, `browser_tabs_duplicate`, `browser_tabs_move`, `browser_tabs_close_many`, `browser_tabs_group/ungroup` | Sélection sans changer l'onglet visible, ouverture avec attente d'URL, fermeture par lots 1–100, déplacement fenêtre/index (-1 = fin), groupement par défaut limité aux onglets créés par Hermes avec emoji/color/collapsed (depuis 0.2.10), `agent_only:false` pour les onglets existants | Live E2E (groupes, pin/dupliquer/déplacer/fermer) |
| Groupes sauvegardés (1) | `browser_tab_groups` | Sauve/liste/restaure/supprime des groupes nommés (titre/couleur/URLs) dans le stockage extension, 50 groupes / 100 onglets max, restauration dans un nouveau groupe | Live E2E |
| Lecture (5) | `browser_snapshot`, `browser_frames`, `browser_find`, `browser_evaluate`, `browser_accessibility_snapshot` | Snapshot borné (texte + contrôles avec `ref`), frames same-origin/cross-origin, recherche texte, JS borné dans un monde isolé (100 000 caractères), arbre d'accessibilité 500 noms max (plafond 2 000) | Live E2E (frames cross-origin, snapshot) |
| Actions page (20) | `browser_navigate/back/forward/reload/stop`, `browser_click/hover/drag/fill/fill_form/upload/select/check/type/press/scroll/scroll_to/wait/screenshot/dialog` | Clic/flip/hover/drag par coordonnées de rect, vérification de la valeur après `fill`, fallback DOM pour checkbox/radio, upload de fichiers avec vérification de rétention, attente bornée (30 s), captures viewport/plein écran/élément (PNG/JPEG/WebP, `max_width`, 8 Mo, 30 s plein écran), dialogues JS. Champs sensibles (mot de passe, OTP, données financières) bloqués par défaut, opt-in par profil dans les options de l'extension | Live E2E (batch, formulaire, upload, captures, dialogues) |
| Réseau / console / preuve (6) | `browser_requests`, `browser_network_list`, `browser_network_get`, `browser_clear_requests`, `browser_console`, `browser_capture_case` | Métadonnées redactées (URL, en-têtes sensibles), corps uniquement en opt-in et bornés (20 000 car.), filtres URL/type, console par niveau, capture ponctuelle redactée (manifest, HAR, console, DOM, frames, scripts, captures) avec corps/source maps opt-in, pas d'écrasement de dossier | Live E2E (capture + REA, nettoyage) |
| Automatisation (8) | `browser_batch`, `browser_watch_start/stop/events/status`, `browser_workflow`, `browser_record`, `browser_schedule` | Batch 20 actions ordonnées sur un onglet, arrêt à la première erreur ; workflow 50 étapes, retries 0–3, `continue_on_error`, délai ; enregistrement 50 étapes + replay ; planification mémoire 100 jobs, 1–100 exécutions, intervalle ≥ 1 s, max 24 h, one-shot/récurrent ; watchers polling (250 ms–10 s) ou événements CDP, 0–24 h, 10–10 000 événements, JSONL + captures optionnelles | Live E2E (workflow, scheduler, enregistrement/replay, watchers) |
| Contrôles navigateur (12) | `browser_set_permission`, `browser_clear_permissions`, `browser_emulate`, `browser_clear_emulation`, `browser_network_conditions`, `browser_clear_network_conditions`, `browser_trace`, `browser_network_intercept`, `browser_storage`, `browser_cookies_list/set/clear` | Permissions par origine (liste fermée), émulation viewport/échelle/mobile/tactile/taille écran, conditions réseau (offline/latence/throughput), CPU profile ou tracing CDP borné, interception Fetch 20 règles / 200 Ko (mock/block/redirect/continue), stockage quota/cache/SW + clear avec `confirm`, cookies liste/définition/effacement (profil ou origine) | Live E2E (permissions, interception, tracing, stockage, cookies) |
| Fenêtres / signets / historique / PDF / téléchargements (14) | `browser_downloads`, `browser_windows_list/open/focus/close`, `browser_bookmarks_list/create/remove`, `browser_history_list/delete`, `browser_pdf`, `browser_downloads_cancel/show/clear` | Fenêtres avec géométrie/état/incognito, signets arbre ou recherche, historique filtré (texte/temps, 100–1000), PDF depuis l'onglet attaché avec options d'impression, téléchargements en métadonnées uniquement (pas de contenu ni de chemin), annulation/ouverture/clear | Live E2E (fenêtres, signets, historique, PDF ; `downloads_show` volontairement non couvert — GUI OS) |
| Lancement / extension / REA (3) | `browser_launch`, `browser_extension`, `browser_rea` | Lancement Chrome isolé headless (profil temporaire, port debug 9222, appairage optionnel, pas de `--no-sandbox`), statut/reload consenti de l'extension, index/plan/run/report REA natif | Live E2E (launch, extension, REA) |

## 5. Sécurité et confidentialité

Points solides :

- Bridge en loopback uniquement (`127.0.0.1`), pas d'écoute réseau.
- WebSocket exige : origin exacte `chrome-extension://<extension id>`, protocole `hermes-browser-v1` + sous-proto `hb.<64 hex>`, comparaison de token en temps constant (`timingSafeEqual`).
- Token 64 hex, fichier 0600 dans un répertoire 0700 (rejet des stores non privés, symlink, permissions élargies), `browser_setup` ne retourne pas le token, `browser_pair` le retourne pour collage, `browser_rotate_token` ne le retourne pas et exige redémarrage/re-appairage.
- CSP extension : `script-src 'self'`, `object-src 'none'`, `base-uri 'none'`, connexions limitées à `self`/loopback WebSocket/HTTP.
- Permissions MV3 minimales pour la fonction : `alarms`, `bookmarks`, `debugger`, `downloads`, `history`, `storage`, `tabGroups`, `tabs` + host permissions `<all_urls>` et `file:///*`.
- Champs sensibles détectés (type password, autocomplete, nom/id/placeholder/label) et bloqués par défaut ; l'opt-in est stocké dans l'extension, pas dans le serveur.
- Rédaction réseau : paramètres de URL sensibles, credentials dans l'URL, en-têtes sensibles, corps JSON clés sensibles et secrets inline ; binaires omis.
- `browser_capture_case` : redaction par défaut, corps/source maps opt-in, dossier neuf non écrasé, permissions 0700/0600 sur les artefacts.
- Actions destructives annotées (`destructiveHint`) et confirmation attendue ; `browser_pdf`, captures, watchers et `browser_rea` écrivent des fichiers locaux.

Limites / points de vigilance :

- Permissions d'hôte larges : `<all_urls>` et `file:///*` sont déclarées pour tout le temps. C'est nécessaire au fonctionnement général, mais c'est une surface d'autorisation large ; une approche incrémentale/par site est possible mais change l'UX et le setup.
- `browser_history_list`, `browser_bookmarks_list` et `browser_tab_groups` ne retournent pas les URLs redactées : elles peuvent contenir des query strings sensibles (tokens, emails, recherches). La rédaction réseau ne s'applique pas à ces trois endpoints.
- La rédaction d'URL ne couvre que les noms de paramètres connus comme secrets (`token`, `password`, `secret`, `api_key`, `session`, `code`, etc.), pas tous les PII (`q`, `email`, `query`, `name`, etc.).
- Les valeurs de cookies sont retournées en clair par `browser_cookies_list` (documenté comme sensible) ; l'export/import n'existe pas.
- Les enregistrements `browser_record` peuvent contenir du texte saisi et restent en mémoire ; ils ne sont pas persistés chiffrés.
- Les écritures de fichiers (PDF, capture, watcher, REA) acceptent un `output_dir`/`capture_dir` arbitraire dans les privilèges de l'utilisateur exécutant le serveur ; pas d'allowlist ni de refus de symlink/overwrite explicité dans ces outils.
- Pas d'audit log des appels (qui/quoi/quand/résultat) ; l'enregistrement est optionnel, in-memory et limité aux actions d'action, pas à tous les outils.
- Pas de limitation de débit/concurrence par onglet au broker ; le timeout par commande (15 s/30 s) est le garde-fou principal.
- Les pages privilégiées (`chrome://`, Web Store, pages d'extension), `file://` sans accord, et les contrôles de l'extension elle-même ne sont pas pilotables.

## 6. Limites fonctionnelles connues

- Chrome/Chromium uniquement (pas de Firefox/Safari).
- Un onglet par appel ; l'orchestration multi-onglets est séquentielle via `tab_id`, pas parallèle.
- État majoritairement en mémoire : journaux réseau/console, règles d'interception, traces, enregistrements, watchers et jobs planifiés disparaissent au redémarrage du serveur MCP. Les onglets attachés sont reconstruits côté extension via `storage.session`.
- Capture ponctuelle, pas une archive HAR rejouable ; les captures d'écran ne sont pas redactées ; corps/source maps sont opt-in et peuvent contenir des secrets/du source.
- Pas d'installation/mise à jour automatique depuis le Chrome Web Store ; rechargement unpacked avec consentement.
- Pas de device mobile réel (USB/ADB), seulement émulation.
- Pas d'interception WebSocket/WebTransport, pas de modification de corps de requête/réponse, pas de proxy/DNS/certificats.
- Pas d'inspection clé-valeur de `localStorage`/`sessionStorage`/`indexedDB` (que quota, cache, SW et clear).
- Pas de `userAgent`/`platform`/`locale`/`timezone`/`geolocation` dans l'émulation actuelle (viewport, échelle, mobile, tactile, taille écran).
- Pas de diff visuel/baseline, pas d'audit axe, pas de Core Web Vitals/Long Tasks/Resource Timing détaillés (juste profils CPU et comptages d'événements de trace).
- Téléchargements : métadonnées, annulation, affichage, clear ; pas d'attente de completion, pas de pause/resume, pas de vérification de fichier.
- PDF : seulement l'onglet attaché, pas d'URL arbitraire, pas de fusion/séparation, pas de signets/attaches PDF.
- Fenêtres : list/open/focus/close avec géométrie à l'ouverture, pas de move/resize/minimize/maximize à chaud.
- Signets/historique : CRUD basique, pas d'import/export JSON, pas de nettoyage par requête (l'historique accepte URL ou plage temporelle).
- Timeouts : 15 s par commande bridge, 30 s pour plein écran, 8 Mo de capture d'écran ; les pages très lourdes peuvent échouer.
- `browser_downloads_show` ouvre une GUI OS et n'est pas exercé par le live E2E automatisé (avertissement connu du capability check).
- `dist/` et `hermes-browser-extension/` contiennent des artifacts de build anciens (0.2.2 / 0.2.5–0.2.9) ; ils sont ignorés par git et régénérés au release. `server/standalone.cjs` lui-même est à jour (check:bundle passe).

## 7. Audit de qualité et vérifications exécutées

| Vérification | Résultat |
|---|---|
| `npm test` (build + bundle + capabilities + 24 suites unitaires) | **156/156 pass**, 0 fail (~5 s) |
| `npm run test:live:headless` (E2E réel Chromium) | **50/50 PASS**, exit 0 |
| `npm run check` (syntaxe, versions, bundle, capabilities) | **PASS**, 0 échec dur, 2 avertissements connus (auto-update Web Store non automatisé ; `downloads_show` GUI OS non exercée) |
| `npm run validate:manifest` | **PASS** (ID d'extension stable, permissions déclaratives) |
| `npm run check:versions` | **PASS** (0.2.10 cohérent package/plugin/manifest) |
| `npm run check:bundle` | **PASS** (`standalone.cjs` == build frais) |
| `npm run check:capabilities` | **PASS**, 0 échec dur, 2 avertissements |
| `npm audit --omit=dev` | **0 vulnérabilité** |
| Scan de secrets dans l'arbre | **0 occurrence** de clé/publique/secret personnel |
| `git status` | Seul `FINALIZZZE-REPORT.md` non suivi (rapport précédent) ; aucun secret, aucun artefact suivi inattendu |
| Comptage outils | **86** (runtime) = 86 (docs/README) |
| Cohérence doc/version/perm manifest | OK |

Ce qui a été lu : toute l'arborescence, `src/browser-tools.mjs` (définition et validation des 86 outils), `src/bridge-auth.mjs`, `src/bridge-broker.mjs`, `src/bridge-core.mjs`, `src/browser-remote.mjs`, `src/runtime-trace.mjs`, `src/watch.mjs`, `src/workflow.mjs`, `src/scheduler.mjs`, `src/recorder.mjs`, `src/capture-case.mjs`, `src/rea.mjs`, `extension/background.js` (1 876 lignes), `extension/helpers.mjs`, `extension/page-controls.mjs`, `extension/frame-targets.mjs`, `extension/request-log.mjs`, le manifest, les docs, les tests et les workflows CI. Aucune modification de code.

Notes de revue mineure (non bloquantes) :

- `CHANGELOG.md` présente 0.2.6 avant 0.2.7–0.2.10 ; l'ordre décroissant est incohérent (contenu correct, mise en forme à rétablir).
- `dist/` contient encore des artifacts 0.2.2 ; à régénérer ou nettoyer selon la convention de build.
- Le live E2E compte 50 PASS (le rapport `FINALIZZZE-REPORT.md` mentionnait 49/49 à une précédente exécution) ; l'écart vient de l'évolution des tests, pas d'un échec.

## 8. Tableau capacités actuelles vs possibilités

| Domaine | Capacité actuelle (preuve) | Possibilité / fonctionnalité à intégrer ou améliorer | Prio | Effort | Risque |
|---|---|---|---|---|---|
| Setup/appairage | Bridge loopback, token 0600/0700, rotation sans retour, statut read-only | Diagnostics structurés (codes d'erreur stables), détection de version client/serveur, profils de bridge multiples, health/readiness enrichi | P2 | S | Faible |
| Onglets | Sélection/activation, ouverture, fermeture par lots, pin/dupliquer/déplacer, groupage agent-only par défaut, groupes sauvegardés 50/100 | `tab discard/restore`, recherche/filtre d'onglets, mise à jour/regroupement/réordonnancement de groupe, bounds fenêtre à chaud, sauvegarde de session complète | P2 | S–M | Faible |
| Lecture | Snapshot borné + refs, frames, find, JS isolé, arbre a11y | Snapshot différentiel (avant/après), extraction structurée par formulaire/tableau, labels/nommage explicites, intégration axe-core | P2 | M | Faible–Moyen |
| Actions page | Clic/hover/drag/fill/fill_form/upload/select/check/type/press/scroll/scroll_to/wait/capture/dialog, opt-in champs sensibles, vérification de valeur | Soumission de formulaire + lecture d'erreurs de validation, offset/clic précis, hover durée, drag & drop de fichiers, progression d'upload, raccourcis clavier explicites | P2 | S–M | Faible |
| Réseau / preuve | Métadonnées redactées, corps opt-in, capture ponctuelle (HAR/DOM/scripts/captures), REA | Interception WebSocket/WebTransport, modification d'en-têtes/corps, auth, import/replay HAR, chaîne de redirections/CORS/cookies, export cookies, extension de la rédaction PII | P1 (sécurité/usage) | M | Moyen |
| Automatisation | Batch 20, workflow 50, record 50 + replay, schedule 100 jobs, watchers bornés (polling/événements) | Persistance chiffrée des jobs/recordings/watchers avec restauration, exécution concurrente/multi-onglets, notifications de progression, mode dry-run, audit log hash-chain | P1 (fiabilité) | M | Faible–Moyen |
| Navigateur | Permissions, émulation viewport/échelle/mobile/tactile, conditions réseau, tracing, interception Fetch, stockage quota/cache/SW/clear, cookies | Inspection/écriture `localStorage`/`sessionStorage`/`indexedDB`, contrôle de SW (update/unregister), UA/platform/locale/timezone/géolocalisation/features, attente de téléchargement, PDF depuis URL, proxy/DNS/certificats | P1 (débogage) | M | Moyen |
| Fenêtres/signets/historique/PDF/téléchargements | Fenêtres list/open/focus/close, signets CRUD, historique list/delete, PDF onglet, downloads metadata/cancel/show/clear | Bounds/move/resize/minimize/maximize, import/export signets+historique, PDF URL/fusion/signets, wait/pause/resume/vérification de téléchargement | P2 | S–M | Faible–Moyen |
| Lancement/extension/REA | Chrome isolé headless, statut/reload consenti, REA index/plan/run/report | Profils navigateur multiples/Edge/Brave, mise à jour avec consentement explicite, export schémas REA, bridge distant optionnel (très prudent) | P3 | L | Moyen–Élevé |

## 9. Possibilités détaillées (priorisées)

### P1 — fort impact, à traiter en priorité

1. **Persistance sécurisée de l'automatisation** : jobs planifiés, enregistrements et watchers dans un stockage local chiffré (ou 0600 + obfuscation au minimum), avec schéma versionné, restauration au démarrage, option « ne pas restaurer » et purge explicite. Bénéfice : automatisation fiable après redémarrage ; risque : données sensibles (texte saisi, URLs) → chiffrement au repos et purge.
2. **Inspection clé-valeur du storage** : `localStorage`, `sessionStorage`, `indexedDB` (list/read/write/delete par origine, filtres, redaction). Bénéfice : combler le plus gros manque de débogage ; risque : données/cookies → confirmation et redaction.
3. **Cohérence de rédaction et PII** : appliquer la rédaction à historique, signets et groupes sauvegardés ; étendre les motifs au-delà des noms de paramètres connus (recherche, email, formulaire) ; masquer les cookies par défaut avec opt-in. Bénéfice : conformité/confidentialité ; risque : faux négatifs de rédaction → tests dédiés.
4. **Politique de chemins fichiers** : allowlist/dossier de sortie par défaut, résolution de symlinks, refus d'écrasement, confirmation pour les chemins hors périmètre (PDF, capture, watcher, REA). Bénéfice : réduit l'impact d'un outil mal utilisé ou d'un prompt injecté ; risque : cas d'usage légitimes à documenter.
5. **Interception WebSocket/WebTransport + mutation d'en-têtes/corps + auth** : étendre les règles Fetch au WS, ajouter des règles modify/header/body, gérer Basic/Digest et l'injection de cookies. Bénéfice : test réseau/backend bien plus complet ; risque : secrets dans les règles → chiffrement/opt-in.
6. **Notifications MCP et erreurs structurées** : progress sur les workflows longs, codes d'erreur stables par outil/catégorie, retries explicites. Bénéfice : meilleure ergonomie agent ; risque : faible.

### P2 — impact moyen, effort moyen

7. **Exécution concurrente/multi-onglets** avec groupes de concurrence, contexte isolé par onglet et timeouts par étape. Bénéfice : scénarios multi-pages ; risque : interférence d'état, isolation à concevoir.
8. **Dry-run / prévision** pour workflow, replay et actions destructives : liste des effets, aucun input, point de retour arrière. Bénéfice : sécurité ; risque : fidélité du simulage.
9. **Audit log append-only** (hash-chain) de tous les appels : outil, onglet, refs, paramètres redactés, résultat, durée, ID de session. Bénéfice : conformité/traçabilité ; risque : volumétrie et secrets.
10. **Storage/service workers avancé** : update/unregister/skip-waiting, inspection de push, eviction/cache parti. Bénéfice : débogage PWA ; risque : données.
11. **Émulation étendue** : UA, platform, locale, timezone, géolocalisation, features (WebRTC/WebGPU/WebXR), idle/wake lock, execution disabled. Bénéfice : tests responsive/fonctionnels plus réalistes ; risque : faible.
12. **Performances et qualité** : Long Tasks, Resource Timing, Core Web Vitals (LCP/INP/CLS), mémoire, call tree du CPU profil, export de trace/flame. Bénéfice : diagnostic perf ; risque : données/tracing.
13. **Accessibilité** : axe-core (règles, impact, nœuds), contraste, structure headings/landmarks, et résumé actionnable. Bénéfice : audits a11y intégrés ; risque : injection de script dans la page.
14. **Regression visuelle** : baselines de captures, diff avec tolérance, annotations, comparaison viewport/plein écran/élément et par frame. Bénéfice : tests UI automatisés ; risque : stockage de baselines.
15. **Téléchargements/PDF avancés** : wait completion, pause/resume, vérification taille/hash, PDF depuis URL, fusion/séparation, signets/attaches. Bénéfice : workflows document/artifact complets ; risque : faible.
16. **Fenêtres/onglets avancés** : bounds à chaud, discard/restore, recherche/filtre, group update/reorder, session restore. Bénéfice : gestion de navigateur riche ; risque : faible.
17. **Signets/historique import/export** JSON, filtres URL/titre, most-visited, redaction optionnelle. Bénéfice : portabilité/analyse ; risque : données personnelles.
18. **Ressources/prompts MCP** : ressources `hermes-browser://tabs`, `://status`, `://snapshot`, prompts de workflow, filtres/groupes d'outils. Bénéfice : intégration client plus riche ; risque : faible.
19. **Export de schémas/politique de compatibilité** : JSON Schema des 86 outils, versionnement, dépôt de trou, tests de contrat. Bénéfice : stabilité d'intégration ; risque : faible.
20. **CI renforcée** : matrice Chrome/Edge headless+headed, tests de contrat, fuzzing redaction/validation, couverture, `npm audit` en CI, budgets perf. Bénéfice : détection précoce ; risque : faible (coût CI).

### P3 — confort / long terme

21. **Permissions d'hôte incrémentales** : demander `<all_urls>`/`file://` au besoin ou par site, avec consentement explicite et repli. Bénéfice : réduction de surface ; risque : UX/setup plus lente, à balance avec le « just works » actuel.
22. **Cross-browser** : adapter Edge/Brave (Chromium) et un adapter Firefox séparé ; ne pas promettre ce qui n'est pas testé. Bénéfice : couverture ; risque : maintenance/complexité.
23. **Extension i18n/a11y** : options en français/anglais, contraste, raccourcis, mode sombre. Bénéfice : utilisateur non-technique ; risque : faible.
24. **Nettoyage/build** : `npm run clean`, suppression des artifacts dist/anciens dans le repo local, vérification checksums à chaque build. Bénéfice : hygiène ; risque : faible.
25. **Docs** : corriger l'ordre CHANGELOG, ajouter une matrice « capacité/limite/recommandé » et un guide d' dépannage bridge 8766. Bénéfice : moindre support ; risque : faible.
26. **Bridge distant / multi-navigateur** : uniquement si le besoin existe, avec auth renforcée et tunnel explicite ; sinon rester en loopback. Bénéfice : déploiement avancé ; risque : élevé, à éviter par défaut.

## 10. Recommandations ordonnées

1. Les points P1 1–4 (persistance sécurisée, storage clé-valeur, rédaction/PII, politique de chemins) offrent le meilleur rapport impact/effort et traitent les manques les plus perceptibles.
2. P1 5–6 (WebSocket/mutation, progression/erreurs structurées) augmentent nettement la valeur d'automatisation sans changer l'architecture.
3. Ensuite : axe + performance + regression visuelle (P2 11–14) pour le côté « qualité/test ».
4. Les P3 (permissions incrémentales, cross-browser, i18n, nettoyage/docs) sont utiles mais doivent suivre la stabilisation des P1/P2.
5. Ne pas faire : cloud/sync, auto-install Web Store, contournement de l'opt-in champs sensibles, suppression du token/origin. Ces choix casseraient le modèle de sécurité local-first.

## 11. Limites de cet audit

- Audit statique + exécution des tests existants sur la machine courante (Chromium headless), pas un test sur Chrome proprioaire, macOS/Windows ni sur un device mobile réel.
- Le live E2E couvre 50 scénarios ; il ne couvre pas intentionnellement `browser_downloads_show` (GUI OS) ni tous les chemins d'erreur/distractifs.
- L'audit ne remplace pas une revue de sécurité externe ; le scan de secrets est basique (motifs) et `npm audit` ne couvre que les dépendances npm.
- Les propositions sont des idées vérifiables dans le code, pas des implémentations ; les estimations d'effort sont indicatives.

## 12. Commandes pour reproduire

```bash
cd /home/ben/workspace/hermes_browser
npm ci
npm test                       # build + bundle + capabilities + 156 tests unitaires
npm run check                  # syntaxe/versions/bundle/capabilities
npm run validate:manifest
npm run check:versions
npm run check:bundle
npm run check:capabilities
npm run test:live:headless     # E2E réel, 50 scénarios
npm audit --omit=dev
```

Résultat observé le 2026-12-19 : toutes vertes, 0 échec, 0 vulnérabilité, 0 secret. Aucune modification de code, aucun commit.