# Diagnostiquer Hermes Browser avec Hermes Agent

Ce guide sépare les composants qui peuvent tous sembler « connectés » sans prouver la même chose. Il sert à localiser la panne avant de toucher au code ou de redémarrer la machine.

## Les quatre états à vérifier

| Couche | Vérification | Ce que cela prouve |
|---|---|---|
| Plugin Hermes | `hermes plugins list --plain --no-bundled` | Le package `hermes-browser` est installé et activé. |
| Découverte MCP | Les outils `mcp_hermes_browser_browser_status`, `mcp_hermes_browser_browser_tabs`, etc. sont présents dans une nouvelle session Hermes. | Le runtime Hermes a chargé le serveur MCP portable du plugin. |
| Pont Chrome | Appeler `browser_status` et vérifier `connected: true`. | Le serveur MCP du projet communique avec l’extension Chrome. |
| Onglet contrôlable | Appeler `browser_tabs`, puis `browser_select_tab` et `browser_snapshot`. | L’onglet ciblé est sélectionnable, attaché au débogueur et lisible. |

Un état ne prouve pas les suivants : plugin activé ≠ outils MCP découverts ≠ extension connectée ≠ onglet attaché.

## Installation ou mise à jour

Le runtime Hermes a besoin du support MCP Python. Si l’installation d’Hermes indique que le paquet `mcp` est absent, ou si les serveurs MCP ne sont pas découverts, l’activer avec :

```bash
hermes pm install --extra mcp
hermes plugins install benoitpetit/hermes-browser --enable
```

Après l’installation ou la mise à jour d’un plugin, ferme l’ancienne session Hermes puis ouvre une nouvelle session. Un serveur MCP déjà lancé peut rester associé à l’ancienne version jusqu’au prochain chargement; redémarrer seulement Chrome ne recharge pas le registre d’outils Hermes.

`hermes plugins doctor` valide le paquet et son manifeste, mais ne prouve ni que le serveur MCP tourne, ni que l’extension est connectée, ni qu’un onglet est contrôlable.

## Tester le bon canal

Utilise les outils du projet, dans cet ordre :

```text
browser_status
browser_tabs
browser_select_tab(tab_id depuis browser_tabs)
browser_snapshot(tab_id)
```

`browser_status` diagnostique le pont du projet. `browser_tabs` liste les pages Chrome contrôlables; `browser_select_tab` attache la page choisie sans forcément la mettre au premier plan. `browser_activate_tab` ne sert que si l’utilisateur veut voir la page passer au premier plan.

## Comportements après les corrections

- Les actions d'entrée (`click`, `fill`, `type`, `press`, `scroll`, `hover`, `drag`, `check`) activent l'onglet cible s'il est en arrière-plan et renvoient `activated: true`. `fill` relit la valeur dans le DOM et échoue si la page ne la conserve pas : plus de `filled: true` trompeur.
- `browser_tabs_open` attend que le nouvel onglet atteigne son URL avant de l'attacher. S'il reste sur une page privilégiée, il échoue clairement au lieu d'attacher la mauvaise cible.
- Si le pont MCP est absent (`browser_status` connecté:false, badge « ! », titre « bridge offline »), le serveur hermes-browser n'écoute pas sur `127.0.0.1:8766` : démarre Hermes ou l'outil hermes-browser, puis l'extension se reconnecte automatiquement (alarme ~30 s). L'extension interroge `/healthz` avant le WebSocket ; si le pont est arrêté, elle reste hors ligne et évite l'erreur WebSocket inutile (une tentative peut rester si le pont tombe entre la vérification et l'ouverture). La page Options expose cet état et un bouton Reconnect.
- Après rechargement de l'extension non empaquetée, ces comportements s'appliquent. Après un changement de `server/` ou `src/`, il faut reconstruire le serveur (`npm run build`, inclus dans `npm test`) et relancer/redéployer le plugin.
- Installation/raccordement : `browser_setup` vérifie si l'extension est enregistrée dans un profil Chrome/Chromium local et si le pont la voit connectée, avec des étapes suivantes ; `browser_pair` génère/retourne le token (secret ; ne pas partager). En développement, `npm run setup` fait la détection et imprime le token, `npm run pair` seulement le token. Si `browser_setup` signale que l'extension n'est pas détectée, charge le dossier `extension/` depuis `chrome://extensions` (choisir **Load unpacked**), autorise l'accès à tous les sites, puis rejoue `browser_setup`.

Ne prends pas `tab_list` comme test de `hermes-browser` : cet outil appartient au plugin distinct `hermes-browser-extension` (Hermes Control). Son erreur `no_browser` signifie que ce canal Hermes Control n’a pas de navigateur lié à la session; elle ne dit rien sur le pont MCP du projet.

Dans l’environnement audité, `hermes mcp list/get` ne montrait que les serveurs MCP natifs de la configuration et omettait le serveur portable déclaré par le plugin, alors que la découverte MCP du runtime trouvait bien `hermes-browser`. Ne conclus donc pas à une panne sur la seule absence de ce nom dans ces commandes. Vérifie le registre d’outils de la nouvelle session, puis appelle `browser_status`.

## Localiser rapidement le blocage

- Les outils `mcp_hermes_browser_*` sont absents : problème de découverte/chargement du serveur MCP Hermes. Vérifie le support `mcp`, le plugin activé et le chargement dans une nouvelle session. Le token et l’onglet Chrome ne peuvent pas rendre visibles des outils absents du registre de la session.
- `browser_status` existe mais renvoie `connected: false` : problème entre le serveur du projet et l’extension. Vérifie que le serveur écoute sur `127.0.0.1:8766`, que l’extension est activée et appairée, et que son accès au site est accordé.
- `browser_status` est connecté, mais aucun onglet n’est contrôlable : vérifie que l’onglet est une page web ordinaire et que Chrome a accordé l’accès au site; utilise `browser_tabs` pour choisir un onglet.
- `browser_select_tab` ou `browser_snapshot` échoue : conserve l’erreur exacte et vérifie l’accès de l’extension au site et l’état du débogueur Chrome. Ne remplace pas ce test par un autre navigateur.

Le serveur du projet utilise le port `8766`. Ne tue pas un processus qui occupe ce port sans avoir identifié son propriétaire : un autre serveur MCP `hermes-browser` peut déjà être lancé par une session Hermes.
