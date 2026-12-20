# Plan d'intégration — Hermes Browser 0.2.11

Date : 2026-12-19
Partir de : `v0.2.10` (`960541e`), branche `main`
Objet : intégrer les améliorations identifiées dans `ANALYSE-CAPACITES-POSSIBILITES.md`, couvrir le maximum de ce que le navigateur permet, rester cohérent avec la logique métier local-first, tester en continu, et préparer la version 0.2.11.

Règles bloquantes :
- Aucun `git push`, aucun tag, aucune release GitHub, aucune publication sans validation explicite de l'utilisateur.
- Aucun changement de version définitif avant que le code et les tests soient stabilisés.
- Aucun `npm run release` réel sans validation : le script affiche d'ailleurs les étapes push/tag, qu'il ne faut pas exécuter.
- Aucune rupture de compatibilité dans 0.2.11 : les outils existants conservent leurs noms et contrats ; les ajouts sont additifs.
- Aucun contournement de l'opt-in champs sensibles, du token d'appairage, de l'origin ou de la confirmation des actions destructives.

## 1. Objectif

Make Hermes Browser couvrir le maximum des capacités automatisables d'Chrome via les APIs d'extension et CDP, tout en restant :

- local-first : bridge loopback, pas de cloud, pas de compte obligatoire ;
- orienté agent : outils MCP stables, contraints, documentés, testables ;
- sécurisé : appairage par token, origin exacte, moindre privilège, données sensibles protégées, confirmation pour les destructions ;
- borné : timeouts, tailles maximales, quotas, arrêts propres ;
- observable : logs d'audit, erreurs structurées, progression, preuves reproductibles ;
- compatible : ancienne extension ↔ nouveau serveur et nouveau serveur ↔ ancienne extension autant que possible, avec erreurs claires sinon.

« Tout ce qui est possible avec le navigateur » est délimité ici à ce qui est pilotable proprement par Chrome/extension/CDP. Hors périmètre : automatisation OS au-delà de Chrome, appairage de devices mobiles réels dans 0.2.11, policies d'entreprise, synchronisation cloud, installation automatique depuis le Chrome Web Store, et tout contournamment du modèle de sécurité.

## 2. Périmètre 0.2.11

### Inclus dans 0.2.11 (22 items)

- P1 : persistance sécurisée de l'automatisation, inspection clé-valeur du storage, cohérence de rédaction/PII, politique de chemins fichiers, interception WebSocket/WebTransport + mutation/auth, notifications MCP + erreurs structurées.
- P2 : exécution concurrente/multi-onglets, dry-run, audit log, storage/service workers avancé, émulation étendue, performance/qualité, accessibilité axe, regression visuelle, téléchargements/PDF avancés, fenêtres/onglets avancés, signets/historique import/export, ressources/prompts MCP, export de schémas/compatibilité, CI renforcée.
- Hygiène : `npm run clean`/artefacts obsolètes, ordre du CHANGELOG et matrice documentation.

### Différé à 0.2.12 (4 items, explicitement)

- Permissions d'hôte incrémentales/par site : change le modèle d'installation/consentement et nécessite une UX dédiée.
- Cross-browser réel (Edge/Brave/Chromium déjà partiel, Firefox avec adapter séparé) : nouvelle cible de test/maintenance, à séparer.
- i18n/accessibilité de l'extension : confort, pas bloquant pour la couverture navigateur.
- Bridge distant/multi-navigateur : risque de sécurité élevé, par défaut à éviter; si demandé, projet séparé avec auth renforcée.

Décision : ces 4 items sont planifiés, pas oubliés. Si l'utilisateur préfère tout mettre en 0.2.11, il faudra accepter une version plus dense et un risque de release plus élevé.

## 3. Cartographie de couverture navigateur

| Domaine | Couvert aujourd'hui | Gaps à combiner en 0.2.11 | Livrable principal |
|---|---|---|---|
| Navigation / onglets | Liste, sélection, ouverture, focus, fermeture, pin/dupliquer/déplacer, groupage, groupes sauvegardés | `discard/restore`, recherche/filtre, update/reorder de groupe, session restore | Outils/options existants étendus |
| Fenêtres | List/open/focus/close avec géométrie à l'ouverture | Bounds/move/resize/minimize/maximize à chaud | `browser_windows_set_bounds` ou extension de `browser_windows_*` |
| Lecture page | Snapshot borné + refs, frames, find, JS isolé, arbre a11y | Snapshot diff, extraction structurée, labels/nommage, audit a11y | `browser_accessibility_audit`, options snapshot |
| Interaction | Clic/hover/drag/fill/fill_form/upload/select/check/type/press/scroll/wait/dialog | Soumission formulaire + erreurs de validation, clic précis/offset, drag-drop fichiers, progression upload, raccourcis explicites | Extensions d'actions + `browser_form_submit` |
| Réseau HTTP | Métadonnées redactées, corps opt-in, interception Fetch (mock/block/redirect/continue), conditions, cookies | WebSocket/WebTransport, modification headers/corps, auth, import/replay HAR, chaîne redirections/CORS | Extension de `browser_network_intercept`, `browser_network_import_export` |
| Stockage navigateur | Quota, caches, service workers (liste), clear origin | `localStorage`/`sessionStorage`/`indexedDB` lecture/écriture/suppression, contrôle SW (update/unregister/skipWaiting) | Extensions de `browser_storage` + `browser_service_worker` |
| Cookies | List/set/clear (profil/origine) | Export/import JSON, masquage par défaut, avertissements SameSite/Secure | Extensions de `browser_cookies_*` |
| Émulation | Viewport, échelle, mobile, tactile, taille écran | UA, platform, locale, timezone, géolocalisation, features, idle/wake lock, execution disabled | Extension de `browser_emulate` |
| Performance/qualité | CPU profile, résumé de tracing, console/erreurs | Long Tasks, Resource Timing, Core Web Vitals, mémoire, call tree, export trace | `browser_performance_*` |
| Accessibilité | Arbre a11y borné | Audit axe-core (règles, impact, nœuds), contraste, structure | `browser_accessibility_audit` |
| Visuel | Captures viewport/plein écran/élément, formats, max_width | Baselines, diff avec tolérance, annotations, comparaison par frame | `browser_visual_baselines`, `browser_visual_diff` |
| Preuves/capture | Capture ponctuelle redactée (HAR, DOM, scripts, captures), REA | Import/replay HAR, diff de captures, manifest de preuve enrichi, export reproductible | Extensions capture/REA |
| Automatisation | Batch 20, workflow 50, record 50 + replay, schedule 100 jobs, watchers bornés | Persistance sécurisée, concurrence/multi-onglets, dry-run, audit log, progress, erreurs structurées | Extensions workflow/schedule/record/watch + nouveaux outils d'audit/état |
| Browser-level | Permissions, émulation, réseau, tracing, interception, storage, cookies, downloads, signets, historique, PDF, fenêtres | Téléchargements wait/pause/resume/vérif, PDF URL/fusion/signets, import/export signets/historique, bounds fenêtres | Extensions de outils existants |
| Lancement/extension/REA | Chrome isolé headless, reload consenti, REA index/plan/run/report | Profils/navigateurs multiples (0.2.12), mise à jour consentie, export schémas REA | 0.2.11 : export schémas/docs ; 0.2.12 : multi-navigateur |
| Sécurité/opérations | Token, origin, CSP, champs sensibles, redaction réseau, permissions | Rédaction/PII partout, politique de chemins, audit log, erreurs structurées, secrets au repos | Socle commun des items P1 |

## 4. Feuille de route et lots de travail

Chaque lot a un critère de sortie testé. Aucun lot ne considère comme fini « code écrit » : il faut les tests, la doc et le contrat.

### F0 — Fondations et garde-fous (prérequis)

- [x] Créer un `npm run verify` agrégé : build, check, manifest, versions, bundle, capabilities, tests unitaires, live E2E headless.
- [x] Ajouter un manifeste de couverture outil -> tests unitaires/contrat/live (ou équivalent) et une règle CI : tout outil doit avoir un contrat et soit couvert par un live test soit justifié.
- [x] Ajouter un générateur/validateur de référence outils (`npm run docs:tools`) pour éviter la dérive README/docs/tools.md ; ou mettre à jour les listes de façon contrôlée.
- [x] Corriger le piège de version : `server/server.mjs` hardcodé `0.2.10` et `server/standalone.cjs` inclus ; `check:versions` ne les couvre pas. Ajouter une vérification ou une source unique de version.
- [x] Mettre à jour les tests qui hardcodent 86 et l'ordre exact (`tests/browser-tools.test.mjs`, `scripts/capability-check.mjs`, `scripts/full-checkup.mjs`) pour un futur nombre dynamique ou un snapshot mis à jour.
- [x] Définir les codes d'erreur stables et le format de progression (base des items P1.6).
- Sortie : `npm run verify` vert, garde-fous en place, pas de fonctionnalité nouvelle.

### F1 — Socle sécurité/confidentialité/automatisation (P1.1–P1.4, P1.6)

1. **Persistance sécurisée de l'automatisation**
   - Jobs planifiés, enregistrements et watchers : stockage local versionné (SQLite ou JSON+index), permissions 0600/0700, chiffrement au repos pour les champs sensibles, restauration au démarrage, option `restore: false`, purge explicite.
   - Nouveaux comportements : `browser_schedule` options persist/restore, `browser_record` export/import, `browser_watch_start` output persistant.
   - Tests : redémarrage MCP, corruption de fichier, migrations, secrets absents des logs, purge.
2. **Inspection clé-valeur du storage**
   - Étendre `browser_storage` avec actions `keys`/`get`/`set`/`delete` pour `local_storage`, `session_storage`, `indexedDB`, par origine, avec filtres et limite.
   - Redaction des clés/valeurs sensibles par défaut, confirmation pour écriture/suppression.
   - Tests : origine cross-origin, quota, données binaires, clés sensibles, annulation.
3. **Rédaction/PII cohérente**
   - Appliquer la rédaction à `browser_history_list`, `browser_bookmarks_list`, `browser_tab_groups` (save/list/restore) par défaut, avec option explicite `redact: false` si nécessaire et traçabilité.
   - Étendre les motifs PII (recherche, email, téléphone, nom, query génériques) sans casser les URLs légitimes ; tests unitaires dédiés.
   - Cookies : masquer les valeurs par défaut (`values: 'omit'`), `include_values: true` explicite.
   - Tests : cas de secrets dans query/hash, corps JSON, en-têtes, historique/signets/groupes, faux positifs.
4. **Politique de chemins fichiers**
   - Racines de sortie autorisées (config `HERMES_BROWSER_OUTPUT_ROOT`), résolution de symlinks, refus d'écrasement par défaut ou confirmation, message d'erreur clair.
   - Appliquer à PDF, capture, watcher, REA ; préservation des usages légitimes via option explicite et log.
   - Tests : chemin absolu/relatif, symlink, traversée, écrasement, permissions.
5. **WebSocket/WebTransport + mutation/auth**
   - Étendre l'interception aux WS/WebTransport : mock/block/redirect/continue, headers, messages (si le protocle le permet), cycle de vie.
   - Règles `modify` pour en-têtes/corps HTTP, auth Basic/Digest, injection de cookies, avec secret redigé dans les logs.
   - Tests : handshake, frames, fermeture, erreurs, secrets, limites.
6. **Notifications MCP + erreurs structurées**
   - Progress notifications pour workflow/watch/replay long ; codes d'erreur stables par outil/catégorie ; messages toujours lisibles.
   - Tests : notifications reçues, erreurs attendues, compatibilité des résultats existants.

**Statut F1 (incrément 3) :** P1.1 persistance (state-store AES-256-GCM, planificateur/enregistrements/watchers restaurés, corruption sauvegardée, purge), P1.2 storage KV, P1.3 rédaction/PII et P1.4 politique de chemins sont livrés et vérifiés. P1.6 notifications/erreurs structurées est livré (progression par étape pour workflow/replay, `structuredContent` avec codes stables). P1.5 WebSocket/WebTransport est implémenté (wrapper in-page, mock/block/redirect/continue/modify, événements bornés et réduits par défaut) avec tests unitaires, câblage extension/outil et passe live E2E réussie (continue, mock, blocage, évéments réduits). Les compteurs de tests doivent être relus après le dernier run, pas codés en dur dans ce plan. Prochain lot : F2 — exécution concurrente/multi-onglets (item 7).

**Statut F2 (lot 1a) :** item 7 clôturé pour `browser_workflow` — `concurrency` 1-8 (défaut 1), verrous par onglet, résultats dans l'ordre des étapes, arrêt des étapes en attente après échec sans `continue_on_error`, libération du verrou après échec, `timeout_ms` par étape, et annulation du workflow via le signal MCP. 10 tests unitaires verts, dont un test qui vérifie qu'un étape en timeout garde le verrou de l'onglet jusqu'à ce que l'appel browser se termine. Réserve documentée : l'appel browser en cours n'est pas interrompu au niveau CDP ; le workflow repart et le verrou reste posé pour éviter toute concurrence sur l'onglet.

**Statut F2 (lot 1b) :** item 8a livré — `browser_workflow dry_run: true` et `browser_record replay dry_run: true` renvoient la planification (action, onglet, retries, timeout) sans exécuter le navigateur ni échouer les paramètres, et sans écho des paramètres contenant des secrets. 3 tests nouveaux (workflow dry-run valide/invalide/action inconnue, replay dry-run) ; la planification refuse les actions inconnues et les onglets invalides avant tout appel. Item 8b livré — `browser_batch dry_run: true` planifie les étapes (action/ref, sans texte/valeurs/cles) et les outils destructifs (`browser_tabs_close`, `browser_tabs_close_many`, `browser_windows_close`, `browser_cookies_clear`, `browser_downloads_clear`, `browser_history_delete`, `browser_bookmarks_remove`, `browser_clear_permissions`, `browser_clear_requests`, `browser_launch` stop, `browser_record` delete, `browser_schedule` cancel/delete/purge, `browser_storage` clear/set/delete) renvoient action/cible/effet sans appel broker ; les combinaisons non supportées (lecture storage, record start) échouent au lieu d’exécuter. 5 tests unitaires nouveaux, dont un test d’audit du plan sans secret ; live E2E vérifie les deux dry-runs sans exécution.

**Statut F2 (lot 1c) :** item 9 livré — journal d'audit append-only à chaîne de hash (horodatage, outil, onglet, params/résultat redigés, durée, session), rotation et rétention, export/stream JSONL, vérification d'intégrité et détection de tampering, permissions 0700/0600, outil `browser_audit_log` (status/list/export/stream/rotate/verify, non audité lui-même), câblage sur chaque appel d'outil. 5 tests unitaires + live E2E vert, dont redaction d'un param secret et vérification de chaîne. Item 10 livré — `browser_storage` SW : liste/update/unregister avec `scope_url` via l'API Registration de la page, `skip_waiting` par message `SKIP_WAITING` au worker en attente ; caches : liste/éviction avec `cache_name` ou `all: true` via `caches.keys()`/`caches.delete()` ; contrôles destructifs avec `confirm: true` et plans `dry_run` ; SW/caches passent par l'extension/page (pas de debug CDP), le quota/clear reste CDP. Live E2E vert : SW vivant, mise à jour, skipWaiting (worker V2 avec listener SKIP_WAITING), unregister, éviction de cache, clearing confirmé, et erreurs propres pour une portée/cache inconnue. 1 test unitaire dry-run SW + suite existante. Item 11 suit. Item 11 (émulation étendue) : implémenté dans `extension/background.js` (`browser.emulate` : metrics/touch/UA/locale/timezone/geolocation/script_execution/idle/features → warnings) et `browser_clear_emulation` (`cleared_items`) ; schema/outil `browser_emulate` et `browser_clear_emulation` étendus. Live E2E : UA/platform/locale/timezone/idle/wake-lock/features et la page de désactivation des scripts passent, la performance et les permissions (geolocation + screen-wake-lock grant/clear) sont couvertes, 88 outils et la couverture/docs/capability passent. Limites connues, à corriger dans le live : (a) la restauration `script_execution` après `browser_clear_emulation` + navigation dans le même onglet reste instable (compteur 0) ; il faut un nouvel onglet/cible pour le test de restauration ; (b) le viewport reste 980×2100 dans le live malgré le retour outil 420×900 : `Emulation.setDeviceMetricsOverride` n'applique pas au document chargé (la page `emulation.html` sans meta viewport n'a pas suffi) — à isoler avec un CDP direct. Les deux échecs de `tests/ws-interceptor.test.mjs` restent non résolus.

### F2 — Réseau état et navigation avancée (P2.7, P2.10, P2.15, P2.16)

7. **Exécution concurrente/multi-onglets**
   - Workflow avec `concurrency`, verrous par onglet, isolation de contexte, timeouts par étape, annulation/cooldown.
   - Défaut séquentiel conservé ; le parallélisme est opt-in et documenté comme risque d'interférence.
   - Tests : deux onglets, échec isolé, annulation, pas de fuite de verrou.
8. **Dry-run / prévision**
   - `dry_run` sur workflow, replay batch, actions destructives : retour des étapes/effets prévus, aucun input, point de retour arrière.
   - Tests : aucun effet réel, diffs avec run réel, erreurs de validation.
9. **Audit log append-only**
   - Journal hash-chain : horodatage, outil, onglet, params redactés, résultat, durée, ID session ; export/streaming, rotation.
   - Retour optionnel via un outil `browser_audit_log`; jamais de secret en clair.
   - Tests : intégrité, ordre, redaction, rotation, droits fichier.
10. **Storage/service workers avancé**
    - Contrôle SW : update, unregister, skipWaiting, inspection push/calculators; cache/eviction partiel.
    - Tests : SW vivant/mort, mise à jour, erreurs CDP.
11. **Émulation étendue**
    - UA, platform, locale, timezone, géolocalisation, features (WebRTC/WebGPU/WebXR), idle/wake lock, script execution disabled; presets.
    - Tests : navigation/debugger, reset, cohérence avec le viewport.
12. **Performance et qualité**
    - `browser_performance` : Long Tasks, Resource Timing, CWV (LCP/INP/CLS), mémoire, call tree CPU, export trace/flame.
    - Tests : page légère/lourde, bornes, temps, format.

Item 12 livré — `browser_performance` (nouveau outil, 88 au total) : `metrics` collecte Long Tasks, Resource Timing, Core Web Vitals (LCP/CLS/INP estimate) et mémoire depuis la page avec durée bornée (100-10000 ms), include/limit/format (`summary`/`json`/`trace`) ; `profile` (CPU), `trace` (CDP tracing) et `stop` via le tracer Chrome remote-debugging existant (call tree/flame/export). Tests : schéma et bornes (99/10001 refusés, format xml refusé, profil/json acceptés), annotations read-only, références live E2E (metrics + grant/clear permissions), `npm test` 233/233, couverture/docs/capability 88/88/1 exception OS GUI. Live E2E : bloc performance ajouté après les conditions réseau ; le bloc émulation reste bloqué sur ses deux limites connues (restauration script/ viewport). Prochain : item 13 (axe-core).

Item 13 livré — `browser_accessibility_audit` (nouveau outil, 89 au total) : axe-core 4.14.1 vendé dans `vendor/axe-core.min.js` (MIT, header de licence) et injecté dans une page CDP isolée, avec `axe.cleanup()`/`delete window.axe` en finally ; `rules` (opt-in) / `exclude` / `max_nodes` / `format` (`summary`/`json`) ; le résultat ne contient ni HTML ni texte de page (nœuds réduits aux cibles, pas de `html`/`failureSummary`). Tests : schéma/bornes/format, read-only, référence live (violations `image-alt`/`button-name` sur page dédiée, opt-in `rules: ['image-alt']`, page propre 0 violation, pas de fuite de `SECRET-AXE-CONTENT` ni de `<img`), `npm test` 233/233, couverture/docs/capability 89/89/1 exception OS GUI. Live E2E : bloc axe ajouté après les permissions ; le bloc émulation reste bloqué sur ses deux limites connues, donc `npm run verify` échoue encore sur l'item 11 (live headless), pas sur l'axe. Prochain : item 14 (regression visuelle).
Item 14 livré — `browser_visual_diff` (nouveau outil, 90 au total) : comparaison d'une baseline PNG 0600 avec la page courante (viewport/plein écran/élément via `ref`) ou un autre PNG ; tolérance en ratio de pixels modifiés, `severity` none/minor/major, annotations PNG 0600 optionnelles, capture temporaire nettoyée en finally, écrasement explicite seulement pour `update_baseline`/baseline absente. Tests : nouveau baseline, identique, mineure (tolérance 0,5), majeure (tolérance 0,01), annotations 0600, `npm test` 234/234, couverture/docs/capability 90 attendus/90 enregistrés/89 live + 1 exception OS GUI. Live E2E : bloc visual diff ajouté après l'axe (nouveau baseline/identique/mineure/majeure/nouveau baseline/annotations), mais le run headless s'arrête encore sur le bloc émulation de l'item 11 (restauration script), donc le bloc visual n'est pas atteint ; `npm run verify` reste rouge uniquement sur l'item 11, pas sur l'item 14. Prochain : item 15 (téléchargements/PDF avancés).

13. **Accessibilité axe-core**
    - `browser_accessibility_audit` : règles, impact, nœuds, résumé; injection contrôlée et nettoyage.
    - Tests : page connue avec violations, page propre, opt-in, pas de fuite de contenu.
14. **Regression visuelle**
    - Baselines stockées (0600), capture + diff avec tolérance, annotations, comparaison viewport/plein écran/élément/frame.
    - Tests : identique, différence mineure/majeure, nouveau baseline, nettoyage.
15. **Téléchargements/PDF avancés**
    - Downloads : wait completion, pause/resume, vérification taille/hash, sans exposer de contenu inutile; PDF : URL, fusion/séparation, signets/attaches, options.
    - Tests : fichier réel, échec, annulation, PDF multi-pages.
Item 15 (partiel) — `browser_downloads_wait` (nouveau outil, 91 au total) : attend un téléchargement terminal (`completed`/`interrupted`/`canceled`) en polluant les métadonnées, avec `timeout_ms`/`interval_ms`, vérification optionnelle `expect_bytes` et `expect_state`, retour `verified`/`outcome` et `interrupt_reason` ; aucun contenu, chemin ni URL non réduite n'est exposé. Tests : complété/taille, interrompu/échec, inconnu/timeout actif, `npm test` 237/237, couverture/docs/capability 91 attendus/91 enregistrés/90 live + 1 exception OS GUI. Live E2E : bloc wait ajouté avant l'annulation du téléchargement de test ; le run headless passe ce bloc puis s'arrête encore sur le bloc émulation de l'item 11, donc `npm run verify` reste rouge uniquement sur l'item 11. PDF fusion/séparation/signets/attaches restent pour un lot suivant. Prochain : item 16 (fenêtres/onglets avancés).

16. **Fenêtres/onglets avancés**
    - Bounds à chaud, discard/restore, recherche/filtre, group update/reorder, session restore.
    - Tests : multi-fenêtres, onglets closés, groupes, restore.

### F3 — Qualité, preuves et intégration MCP (P2.11–P2.14, P2.17–P2.20)

17. **Signets/historique import/export**
    - JSON export/import, filtres URL/titre, most-visited, redaction optionnelle, import sécurisé (pas d'exécution, limites).
    - Tests : round-trip, doublons, chemins, secrets.
18. **Ressources/prompts MCP**
    - Ressources `hermes-browser://tabs`, `://status`, `://snapshot`, prompts de workflow; filtres/groupes d'outils.
    - Tests : lecture ressource, cache/invalidation, permissions, docs.
19. **Export de schémas/compatibilité**
    - JSON Schema des outils, version de contrat, politique de dépôt/déprecation, test de docs dérivés.
    - Tests : schéma valide, ancien/nouveau, docs à jour.
20. **CI renforcée**
    - Matrice Chrome/Edge headless+headed si disponible, tests de contrat, fuzzing redaction/validation, couverture, `npm audit`, budgets perf, `verify` obligatoire.
    - Tests : le CI doit échouer si un outil nouveau n'a pas de contrat/live ou si la doc dérive.

### F4 — Hygiène et préparation release (items 24–25 + 0.2.11)

- [ ] `npm run clean` et nettoyage des artefacts dist/obsolètes (hors git).
- [ ] Corriger l'ordre du CHANGELOG (0.2.6 avant 0.2.7–0.2.10) et ajouter la matrice capacité/limite.
- [ ] Mettre à jour les docs, le skill, le README et les comptages après l'ajout d'outils.
- [ ] Build local des assets 0.2.11, vérification des checksums, sans publication.
- [ ] Revue finale : arbre propre, versions cohérentes, pas de secret, pas de push/tag/release.

## 5. Stratégie de tests obligatoire

Principe : un changement n'est « terminé » que si les tests existants restent verts et si les nouveaux comportements ont au moins un test adapté. Pas de merge/release sans `npm run verify` vert.

### Couverture par couche

1. **Unitaire** (`node:test`) : validation, parsing, rédaction, politique de chemins, persistance, scheduler, workflow, watchers, trace, auth. Cas limites et adversariales (symlinks, chemins, JSON malformé, secrets, grandes entrées).
2. **Contrat/outils** : pour chaque outil, schéma Zod valide/invalide, annotations (read-only/destructive), alias, enregistrement, ordre/stabilité, docs/README. Le compteur d'outils doit être vérifié sans figer un chiffre obsolète.
3. **Live E2E** (Chromium réel, profil isolé) : chaque comportement navigateur nouvelle fois positif et négatif, avec nettoyage et pas de `--no-sandbox`. Inclure : multi-onglets/concurrence, WS, storage KV, SW, émulation étendue, perf/a11y/visuel, downloads/PDF, audit/persistance/redémarrage.
4. **Sécurité/confidentialité** : token/origin/protocole, rédaction URL/en-têtes/corps/PII/historique/signets/groupes/cookies, politique de chemins/symlinks/écrasement, chiffrement/purge, absence de secret dans les logs/résultats.
5. **Compatibilité** : serveur 0.2.11 + extension 0.2.10 ; extension 0.2.11 + serveur 0.2.10 ; outils nouveaux sur ancienne extension = erreur claire et non destructive ; contrats additifs.
6. **Fiabilité/charge** : redémarrage, récupération, verrous, annulation, timeouts, payload volumineux, 8 Mo/30 s, 1 000 événements, 50 étapes, 100 jobs, mémoire.
7. **Performance** : snapshot large, full-page screenshot, workflow 50, watcher 1 000 événements, persistance ; budgets explicites et alerte si dérive.
8. **CI/release** : `test.yml` doit lancer `verify` + nouveaux suites; `release.yml` doit vérifier versions/changelog/clean/checksum avant build. Aucun artifact publié sans validation.

### Commandes de référence

```bash
npm ci
npm run verify                 # agrégé à créer en F0
npm test
npm run check
npm run validate:manifest
npm run check:versions
npm run check:bundle
npm run check:capabilities
npm run test:live:headless
# nouvelles suites à créer : contract, security, persistence, compat, perf
```

Résultat attendu à chaque jalon : 0 échec, 0 secret, 0 avertissement bloquant, docs/outils cohérents, arbre propre hors artefacts ignorés.

### Gates

- **Gate lot** : tests du lot + régression existants + docs du lot.
- **Gate phase** : `npm run verify` vert, revue de sécurité du diff, mise à jour des comptages/docs, pas de changement de contrat cassant.
- **Gate 0.2.11** : tous les items inclus validés, compat 0.2.10/0.2.11 testée, build/checksum locaux, version/changelog/docs à jour, validation utilisateur explicite.
- **Gate release** : seulement après validation : commit, tag, push, release GitHub. Sans mot de validation, on s'arrête à l'artefact local.

## 6. Préparation concrète de 0.2.11

1. **Stabiliser le code** les phases F0–F3, avec tests continus.
2. **Versions** : passer `package.json`, `plugin.json`, `extension/manifest.json`, `server/server.mjs` et le build `server/standalone.cjs` à `0.2.11` (0.2.10 -> 0.2.11). C'est un incrément `patch`, conformément à la version demandée ; le bump sémantique `minor` donnerait 0.3.0 et ne doit pas être utilisé ici. Mettre à jour le skill qui mentionne 0.2.10.
3. **CHANGELOG** : promouvoir `[Unreleased]` en `[0.2.11]` avec les ajouts/fixes/docs; corriger l'ordre des versions; ajouter la matrice capacité/limite.
4. **Docs/outils** : mettre à jour README, docs/README, docs/tools.md, docs/usage.md, skills si nécessaire; ajouter les nouveaux outils à la liste et au référentiel; vérifier que `capability-check` et les tests passent avec le nouveau nombre.
5. **Build local** : `npm run build`, `npm run check:bundle`, puis éventuellement `node scripts/build-release.mjs v0.2.11` pour générer extension/skills/standalone/`release.json`/`checksums.sha256` dans `dist/` (ignoré par git). Vérifier les checksums et le bundle.
6. **Préflight** : `node scripts/release.mjs patch --dry-run` pour prévisualiser le bump 0.2.10 -> 0.2.11 ; ne pas exécuter de commande push/tag/release. Si application réelle, utiliser le script de bump puis commit séparé, sans push.
7. **Validation** : présenter à l'utilisateur : résumé des changements, résultats de tests, compatibilité, build/checksums, diff de version, liste des déferrals 0.2.12. Attendre un « validé » explicite.
8. **Release (uniquement après validation)** : commit, tag `v0.2.11`, push, workflow de release. Le workflow crée les assets et la GitHub release. Ne pas faire ça avant.

Pièges déjà identifiés :
- `server/server.mjs` et `server/standalone.cjs` contiennent une version codée en dur ; `check:versions` ne les voit pas.
- Les tests et `capability-check` supposent 86 outils et un ordre exact ; ajouter des outils sans les mettre à jour échouera (volontairement).
- `capability-check` exige que le README documente chaque outil : tout nouveau outil doit être ajouté au README et à `docs/tools.md`.
- `build-release` supprime/recrée `dist/` et exige que `package.json` corresponde à la version demandée; à ne pas lancer en release publique sans validation.

**Statut préparation release 0.2.11 (sans push/tag/release) :** tous les items F0–F3 sont implémentés dans l'arbre. `npm run verify` est vert (exit 0) : build, check, manifest, versions, bundle, capabilities, coverage `106 attendus / 106 enregistrés / 105 live + 1 exception OS GUI`, docs, schéma, `npm test` 247/247 et live E2E headless complet. F3 livré : 17 (signets/historique export/import JSON avec rédaction, dry-run et limites), 18 (ressources MCP `status`/`tabs`/`snapshot`/`tabs/{id}/snapshot` + prompts `browser_investigate_page`/`browser_workflow`), 19 (`docs/schemas/tools.schema.json`, contrat `hermes-browser-tools/1`, `export:schemas`/`check:schemas`), 20 (CI : audit, gates contrat/docs/schéma, fuzz rédaction/validation, budgets perf, live headed informatif sous Xvfb, headless bloquant). Également livrés : `browser_pdf_bookmarks` (outline bas niveau pdf-lib), `browser_sessions` (restauration d'onglets fermés, permission `sessions`), presets d'émulation, `browser_downloads_pause`/`resume` et vérification SHA-256 dans `browser_downloads_wait`, `npm run clean`, tests fuzz/perf, docs/comptages 106 et matrice `docs/capabilities.md`. Corrections live du lot : compteur d'émulation lu dans le DOM, discard mappe les nouveaux ids Chrome + `agentTabIds`, `browser_tab_groups` transmet name/color/tab_order/tab_id, axe sans descriptions markup, downloads_wait déterministe + hash, capture avec `/api/echo` frais, args `browser_evaluate` du bloc visual, méthode `browser.history_add`. Versions 0.2.11 partout, CHANGELOG `[0.2.11]` promu et ordre corrigé, skill à jour, `node scripts/build-release.mjs v0.2.11` produit `dist/` (ignoré) avec checksums vérifiés. Aucun commit, push, tag ni release. Différés 0.2.12 (explicites au plan) : permissions par site, cross-browser réel, i18n/accessibilité extension, bridge distant. Le `release.json` de `dist/` porte encore le commit HEAD 960541e (v0.2.10) jusqu'au commit de release après validation.

## 7. Rétrocompatibilité et gouvernance

- 0.2.11 : ajouts uniquement ; aucun renommage, aucun changement de sémantique existant, aucune suppression d'outil.
- Les nouveaux comportements par défaut doivent être non destructifs ; si un défaut change le résultat (ex. masquage des cookies), prévoir une option explicite et une note de migration.
- Protocole de bridge : inchangé pour des outils additifs ; si un changement de protocole est nécessaire, versionner `hermes-browser-v1` et gérer la négociation/erreurs.
- Outils anciens/serveur nouveau et extension ancienne/nouveau serveur : testés; erreurs explicites quand une fonctionnalité n'est pas disponible.
- Annotations : read-only/destructive/idempotent/openWorld exactes ; les nouveaux outils destructifs doivent l'être.
- Secrets : jamais dans les logs, les résultats par défaut, ni dans l'audit log en clair ; chiffrement/purge pour la persistance.
- Approvals : la politique d'approbation MCP reste en vigueur ; les outils destructifs demandent confirmation, même si le serveur les autorise.

## 8. Risques et plan B

| Risque | Impact | Plan B / mitigation |
|---|---|---|
| Dérive de périmètre (tout vs 0.2.11) | Release tardive/dense | Gates par phase, items P3 différés, revue à chaque jalon |
| Données sensibles dans la persistance | Fuite/confidentialité | Chiffrement au repos, 0600/0700, redaction, purge, tests |
| Concurrence multi-onglets | Interférence/état corrompu | Verrous par onglet, isolation, défaut séquentiel, opt-in, tests |
| Politique de chemins casse un usage légitime | Blocage utilisateur | Allowlist configurable, option explicite, messages clairs, migration |
| Ancienne extension/nouveau serveur | Outils indisponibles | Contrat additif, erreurs claires, matrice de compat, pas de rupture |
| Complexité axe/perf/visuel | Stabilité/perf | Injection nettoyée, bornes, opt-in, budgets, tests dédiés |
| Automatisation release | Publication accidentelle | Dry-run, arbre propre, checksums, validation utilisateur, pas de push/tag sans accord |
| Cross-browser/bridge distant | Risque sécurité/maintenance | Différés à 0.2.12/projet séparé, pas promis en 0.2.11 |

## 9. Definition of Done pour 0.2.11

- Tous les items inclus (P1, P2, hygiène) implémentés et documentés.
- `npm run verify` vert : build, check, manifest, versions, bundle, capabilities, unitaires, live E2E, nouvelles suites.
- Contrats d'outils et docs/README à jour; compteur d'outils cohérent; tests de dérive docs.
- Compatibilité 0.2.10 ↔ 0.2.11 testée dans les deux sens.
- Sécurité : rédaction/PII, chemins, persistance, secrets, audit tests verdi.
- Performance/budgets et stabilité sobtenues.
- Version 0.2.11 dans les fichiers de version + server/standalone + skill, CHANGELOG promue.
- Build local des assets et checksums vérifiés; arbre de travail propre (hors artefacts ignorés).
- Aucun push/tag/release GitHub; validation utilisatrice explicite obtenue avant toute action publique.

## 10. Prochaines étapes

1. Tu valides ce plan et le périmètre (0.2.11 = 22 items; 0.2.12 = 4 items différés).
2. J'implémente F0 (garde-fous, vérificateur de version, manifeste de couverture, `npm run verify`), puis je lance la suite complète.
3. Je traite les lots F1→F3 par petits commits, avec tests et docs à chaque lot, en maintenant l'arbre propre.
4. À la fin, je prépare 0.2.11 (versions, changelog, docs, build local, checksums) et je te présente un rapport de validation.
5. Tu valides ; seulement ensuite : commit, tag, push, release GitHub. Sans ton validation, aucune de ces actions.

Aucune modification de code, aucun commit, aucun push, aucune release n'a été effectuée pour ce plan.