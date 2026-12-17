# airouter

**Un routeur d'IA à quotas pour les étudiants.** airouter se place entre vos étudiants et un modèle de langage compatible OpenAI. Chaque étudiant reçoit sa propre clé, avec un nombre de tokens à consommer par semaine. Votre vraie clé d'accès au modèle reste sur le serveur et n'est jamais distribuée.

```
Étudiants ──clé étudiant──▶ airouter ──votre clé──▶ modèle compatible OpenAI
                            (quotas,                 (par ex. romeogate,
                             comptage)                Université de Reims)
```

Conçu à l'IUT de Troyes (MMI) pour donner aux étudiants l'accès au modèle **Qwen 3.8 27B** hébergé sur romeogate (supercalculateur ROMEO, Université de Reims Champagne-Ardenne).

---

## Fonctionnalités

- 🔑 **Une clé par étudiant.** Elle remplace votre clé d'accès au modèle. Vous pouvez la révoquer à tout moment.
- 📊 **Quota hebdomadaire de tokens.** Le quota est remis à zéro automatiquement chaque **vendredi à 20h**, jour et heure réglables. Si le serveur était éteint au moment de la remise à zéro, il la rattrape au démarrage.
- 🔌 **Compatible OpenAI.** Les étudiants utilisent n'importe quel SDK ou outil OpenAI (Python, Node.js, PHP, curl, Continue, Copilot…) en changeant juste l'adresse et la clé.
- ⚡ **Streaming pris en charge.** Les tokens sont comptés aussi en streaming (le routeur force `include_usage`).
- 🖼️ **Images et appels d'outils** transmis tels quels au modèle (requêtes jusqu'à 20 Mo).
- 🐢 **Tolérant au démarrage à froid.** Un modèle « à la demande » peut mettre plusieurs minutes à répondre la première fois. Le routeur l'attend jusqu'à 15 minutes.
- 🛠️ **Backoffice protégé par mot de passe** (`/admin`) :
  - ajout, modification et suppression d'étudiants, et import CSV ;
  - suivi de la consommation de chacun ;
  - clés masquées (`AB**********YZ`), affichées en entier après 5 s de survol ;
  - actions globales : même limite pour tous, remise à zéro des compteurs ;
  - bouton **« Tester l'IA »** : bilan instantané (temps de réponse, modèle, vitesse en tokens/s, tokens consommés).
- 🏠 **Page d'accueil pour les étudiants.** Mode d'emploi, exemples de code (curl, Python, Node.js, PHP), configuration de VS Code (Copilot, Continue) et vérification du quota restant.

## Installation

Il faut **Node.js 20.6 ou plus récent**.

```bash
git clone https://github.com/meuzer01/airouter.git
cd airouter
npm install
cp .env.example .env
```

Renseignez ensuite le fichier `.env` :

```ini
LLM_BASE_URL=https://romeogate.univ-reims.fr/llm/v1   # API compatible OpenAI du modèle
LLM_MODEL=ilaas/qwen-3.8-27b                          # modèle par défaut
LLM_API_KEY=votre_clef_du_fournisseur                  # reste secrète sur le serveur

ADMIN_USER=admin
ADMIN_PASSWORD=un_mot_de_passe_long_et_unique          # sans lui, /admin est bloqué
```

Démarrez le serveur :

```bash
npm start
```

- Page d'accueil : <http://localhost:3000/>
- Backoffice : <http://localhost:3000/admin>

> ⚠️ **Ne publiez jamais `.env` ni `db.json`.** Le premier contient votre clé et le mot de passe admin, le second les noms et les clés des étudiants. Le fichier `.gitignore` les exclut déjà.

`db.json` est créé automatiquement au premier démarrage. Pour voir son format, consultez [`db.example.json`](db.example.json). Il ne contient que des comptes fictifs.

### Variables d'environnement

| Variable | Rôle | Défaut |
|---|---|---|
| `LLM_BASE_URL` | Adresse de l'API compatible OpenAI | romeogate |
| `LLM_MODEL` | Modèle utilisé si la requête n'en précise pas | — |
| `LLM_API_KEY` | Votre clé d'accès au modèle, envoyée en `Bearer` | — |
| `LLM_TIMEOUT_MS` | Attente maximale d'une réponse du modèle | 900000 (15 min) |
| `ADMIN_USER` / `ADMIN_PASSWORD` | Identifiants du backoffice | `admin` / *(vide = bloqué)* |
| `HOST` / `PORT` | Interface et port d'écoute | toutes / `3000` |
| `QUOTA_RESET_DAY` | Jour de remise à zéro (0 = dimanche … 5 = vendredi) | `5` |
| `QUOTA_RESET_HOUR` | Heure de remise à zéro | `20` |
| `DB_FILE` | Emplacement de la base JSON | `./db.json` |

## Utilisation côté étudiant

L'étudiant utilise l'adresse du routeur et **sa** clé, exactement comme avec l'API OpenAI :

```bash
curl https://votre-domaine/v1/chat/completions \
  -H "Authorization: Bearer CLE_ETUDIANT" \
  -H "Content-Type: application/json" \
  -d '{"messages":[{"role":"user","content":"Bonjour !"}]}'
```

En Python avec le SDK `openai` :

```python
from openai import OpenAI

client = OpenAI(base_url="https://votre-domaine/v1", api_key="CLE_ETUDIANT")
reponse = client.chat.completions.create(
    model="ilaas/qwen-3.8-27b",
    messages=[{"role": "user", "content": "Bonjour !"}],
)
print(reponse.choices[0].message.content)
```

La clé peut être envoyée dans l'en-tête `Authorization: Bearer …` ou dans `x-api-key: …`.

> 🔒 Côté JavaScript, la clé ne doit **jamais** se retrouver dans une page web : n'appelez le routeur que depuis un serveur (Node.js, PHP…).

### Points d'accès

| Méthode | Route | Description |
|---|---|---|
| `POST` | `/v1/chat/completions` | Chat compatible OpenAI, avec ou sans streaming. Décompte les tokens du quota. |
| `GET` | `/quota` | Tokens utilisés, limite, restant et date de la prochaine remise à zéro. |
| `GET` | `/admin` | Backoffice (authentification HTTP Basic). |

Réponses en cas de refus : `401` quand la clé est absente ou invalide, `403` quand le quota est dépassé.

## Backoffice

Le backoffice `/admin` demande l'identifiant et le mot de passe définis dans `.env`.

- **Import CSV :** un modèle est téléchargeable depuis le backoffice. Format : `nom_etudiant,clef,tokenlimit`. Si la colonne `clef` est vide, une clé est générée automatiquement.
- **Tester l'IA :** envoie une courte question au modèle avec votre clé, sans toucher au quota des étudiants. Affiche le modèle qui a répondu, le temps jusqu'au premier token, le temps total, la vitesse et la réponse obtenue.

## Déploiement en production

Le guide complet est dans [DEPLOIEMENT.md](DEPLOIEMENT.md). Il couvre un VPS Debian ou Ubuntu avec service systemd, reverse proxy et HTTPS Let's Encrypt, ainsi que les sauvegardes nocturnes. Les fichiers prêts à l'emploi sont dans [`deploy/`](deploy) :

| Fichier | Rôle |
|---|---|
| `serveuria.service` | Service systemd : utilisateur dédié, heure de Paris, droits restreints |
| `apache-serveuria.conf` | Reverse proxy Apache, compatible streaming, délai de 15 min |
| `nginx-serveuria.conf` | La même chose avec nginx |
| `backup-db.sh` | Sauvegarde quotidienne de `db.json`, conservée 30 jours |

En production, faites écouter le routeur en local uniquement (`HOST=127.0.0.1`) et exposez-le derrière le proxy en HTTPS. Sans HTTPS, les clés et le mot de passe du backoffice circuleraient en clair.

## Fonctionnement interne

- **Pile technique :** Node.js et Express 5. Les étudiants sont stockés dans un simple fichier JSON (lowdb), sans base de données à installer. Les appels au modèle passent par undici.
- **Base gardée en mémoire :** elle est lue une seule fois au démarrage, puis chaque modification est écrite sur le disque. Plusieurs requêtes simultanées d'un même étudiant sont donc toutes décomptées correctement. Conséquence : **ne modifiez pas `db.json` à la main pendant que le serveur tourne.**
- **Décompte :** les tokens sont comptés à partir du champ `usage` renvoyé par le modèle (question, réponse et raisonnement compris). Une requête est refusée si le quota est épuisé, ou si son `max_tokens` dépasse ce qu'il reste.

## Licence

ISC
