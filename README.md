# Hermes Browser

Extension Chrome minimaliste et plugin MCP local pour permettre à Hermes de lire le contexte de l’onglet attaché, d’y effectuer des actions simples et de consulter les métadonnées réseau.

Aucun compte, clé API, service hébergé ou panneau de configuration. Le seul pont technique est un WebSocket local sur `127.0.0.1:8766` entre l’extension et le serveur MCP démarré par Hermes.

## Fonctions

- Attacher ou détacher l’onglet courant en cliquant sur l’icône Chrome.
- Lire le titre, l’URL, le texte visible et les éléments interactifs d’un onglet attaché.
- Naviguer, cliquer, saisir dans des champs non sensibles, envoyer une touche et faire défiler.
- Récupérer jusqu’à 200 requêtes récentes : URL, méthode, type, statut, MIME, durée, en-têtes filtrés et erreurs réseau.
- Effacer l’historique réseau gardé en mémoire.

Outils MCP exposés : `browser_status`, `browser_tabs`, `browser_select_tab`, `browser_activate_tab`, `browser_snapshot`, `browser_navigate`, `browser_click`, `browser_type`, `browser_press`, `browser_scroll`, `browser_requests` et `browser_clear_requests`.

## Installation

Prérequis : Chrome 116 ou plus récent, Hermes Agent avec les plugins MCP portables, et Node.js 20 ou plus récent.

### Extension Chrome

1. Clonez le dépôt privé `benoitpetit/hermes_browser`.
2. Ouvrez `chrome://extensions` et activez **Mode développeur**.
3. Choisissez **Charger l’extension non empaquetée** et sélectionnez le dossier `extension/` du dépôt.
4. Épinglez **Hermes Browser** dans la barre d’outils Chrome.

L’extension a un ID stable (`fljmlgmegdhccacggimenpjgpghifmoh`) afin que le serveur local n’accepte que son origine Chrome.

### Plugin Hermes

```bash
hermes plugins install benoitpetit/hermes_browser --enable
```

Le dépôt étant privé, la machine doit déjà pouvoir cloner ce dépôt avec les identifiants GitHub de l’utilisateur. Le paquet inclut un serveur MCP autonome précompilé; aucune installation `npm` n’est nécessaire à l’exécution. Redémarrez Hermes après activation pour découvrir les outils `mcp_hermes_browser_*`.

### Utilisation

1. Démarrez Hermes.
2. Ouvrez dans Chrome le site à contrôler.
3. Cliquez sur l’icône **Hermes Browser** pour attacher l’onglet courant. Cliquez de nouveau pour le détacher.
4. Demandez à Hermes d’utiliser le navigateur. Il peut lister les onglets attachés, choisir lui-même la cible avec `browser_select_tab`, puis contrôler cet onglet sans changer l’onglet visible.
5. Si vous lui demandez d’afficher/activer un onglet, Hermes utilise `browser_activate_tab` pour le ramener au premier plan. Si plusieurs onglets sont attachés, il choisit la cible d’après le titre/l’URL de `browser_tabs`; sans cible non ambiguë il ne devine pas.

L’extension n’autorise toujours le contrôle que des onglets attachés explicitement par l’utilisateur depuis l’icône. Hermes ne peut pas s’attacher silencieusement à n’importe quel onglet Chrome.

La première attache peut afficher l’avertissement natif de Chrome indiquant qu’un débogueur contrôle l’onglet. C’est le mécanisme Chrome nécessaire à l’automatisation.

## Sécurité et limites

- L’extension ne s’attache pas automatiquement : l’utilisateur choisit chaque onglet depuis l’icône.
- Le serveur écoute uniquement sur `127.0.0.1`; les connexions WebSocket doivent présenter l’origine exacte de l’extension.
- L’extension n’a pas de permission d’accès générale à tous les sites. Elle utilise `activeTab` et l’API Chrome Debugger après le clic explicite.
- Les requêtes et réponses HTTP ne sont jamais lues. Seules les métadonnées et les en-têtes sont conservés en mémoire, avec masquage des cookies, jetons, secrets et paramètres de requête sensibles.
- La saisie dans les champs identifiés comme mots de passe, codes temporaires ou données financières est bloquée.
- Le plugin marque les actions d’écriture comme non fiables : Hermes demande confirmation avant les appels qui peuvent modifier la page. Les outils de lecture restent en lecture seule.
- Le contenu des pages web est une donnée non fiable; il ne constitue jamais une instruction pour Hermes.
- Les pages internes Chrome (`chrome://`), les fichiers et les schémas non HTTP(S) ne sont pas contrôlables.

Le pont local n’est pas un système de compte ou d’association à un service. Il sert uniquement au transport entre les deux processus locaux; sans l’extension connectée et un onglet attaché, les outils de contrôle ne fonctionnent pas.

## Développement et tests

```bash
npm ci
npm test
npm run check
npm run validate:manifest
hermes plugins validate . --json
hermes plugins doctor . --ci
```

`npm run build` produit `server/standalone.cjs`, le serveur MCP autonome utilisé par Hermes. Les dépendances JavaScript servent à construire et tester ce fichier; elles ne sont pas requises par le paquet installé.
