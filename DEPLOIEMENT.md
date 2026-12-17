# Déploiement de serveuria sur le VPS

> ## ✅ Installation réalisée le 13/11/2026
>
> - **Adresse :** https://ia.fmeuzeret.mmi-troyes.fr (backoffice : `/admin`)
> - **Application :** `/opt/serveuria`, service systemd `serveuria`, Node 20 du VPS
> - **Proxy :** **Apache**, déjà présent sur le VPS, à la place de nginx. Configuration : `/etc/apache2/sites-available/004-serveuria.conf`, copie de [deploy/apache-serveuria.conf](deploy/apache-serveuria.conf)
> - **HTTPS :** certificat Let's Encrypt `ia.fmeuzeret.mmi-troyes.fr`, renouvelé automatiquement par `certbot.timer`
> - **Sauvegardes :** `/var/backups/serveuria`, chaque nuit à 3h15
> - **Pare-feu :** non modifié, pour ne pas toucher aux autres services du VPS (FTP, sites Apache). Le port 3000 n'est pas exposé car serveuria n'écoute qu'en local.
>
> **Mettre à jour l'application** depuis le Mac, dans le dossier du projet, avec l'alias SSH `mon-vps` :
>
> ```bash
> rsync -rltv --exclude node_modules --exclude .env --exclude db.json --exclude .DS_Store --exclude .claude ./ mon-vps:/opt/serveuria/ && ssh mon-vps 'cd /opt/serveuria && npm ci --omit=dev && sudo systemctl restart serveuria'
> ```
>
> Les étapes ci-dessous sont le guide générique, prévu pour nginx. Les sections « Commandes utiles » et « Restaurer une sauvegarde » restent valables.

Guide pas à pas pour installer serveuria sur le VPS `89.234.183.140`.

Le guide part des hypothèses suivantes :

- le VPS tourne sous **Debian ou Ubuntu** ;
- vous vous connectez en SSH avec un compte qui a les droits `sudo`. Remplacez `moi` par votre identifiant dans les commandes ;
- vous avez un **nom de domaine** qui pointe vers le VPS. Remplacez `VOTRE_DOMAINE` par ce nom. Sans nom de domaine, voir l'[annexe](#annexe--sans-nom-de-domaine).

Architecture :

```
Étudiants ──HTTPS──▶ nginx (ports 80/443) ──▶ serveuria (127.0.0.1:3000) ──HTTPS──▶ romeogate
```

serveuria n'écoute qu'en local. Seul nginx est exposé à Internet et gère le HTTPS. Sans HTTPS, les clés des étudiants et le mot de passe du backoffice circuleraient en clair.

---

## 1. Préparer le nom de domaine

Chez votre registrar, créez un enregistrement DNS **A** :

| Nom | Type | Valeur |
|---|---|---|
| `ia` (par exemple) | A | `89.234.183.140` |

Vérifiez depuis votre Mac, après quelques minutes :

```bash
dig +short VOTRE_DOMAINE
```

La commande doit afficher `89.234.183.140`.

## 2. Installer les logiciels sur le VPS

Connectez-vous au VPS :

```bash
ssh moi@89.234.183.140
```

Installez Node.js 24, nginx et certbot :

```bash
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt install -y nodejs nginx certbot python3-certbot-nginx rsync
node --version
```

`node --version` doit afficher `v24…`.

Créez un utilisateur système dédié, sans connexion possible, et le dossier de l'application :

```bash
sudo useradd --system --home /opt/serveuria --shell /usr/sbin/nologin serveuria
sudo mkdir -p /opt/serveuria
sudo chown moi:serveuria /opt/serveuria
```

## 3. Envoyer l'application

Depuis votre **Mac**, dans le dossier du projet :

```bash
rsync -rltv --exclude node_modules --exclude .env --exclude .DS_Store ./ moi@89.234.183.140:/opt/serveuria/
```

Cette première copie envoie aussi `db.json`, avec vos étudiants et leurs compteurs actuels. Les options `-rlt` ne recopient pas les droits des fichiers du Mac, ce qui préserve ceux réglés à l'étape 4.

> **Important :** une fois le VPS en service, n'utilisez plus le serveur de votre Mac. Les deux bases divergeraient. Le backoffice de référence devient celui du VPS.

## 4. Configurer le `.env` de production

Sur le **VPS** :

```bash
cd /opt/serveuria
cp .env.example .env
nano .env
```

Renseignez :

```ini
LLM_BASE_URL=https://romeogate.univ-reims.fr/llm/v1
LLM_MODEL=ilaas/qwen-3.8-27b
LLM_API_KEY=votre_clef_romeogate

ADMIN_USER=admin
ADMIN_PASSWORD=un_mot_de_passe_long_et_unique

HOST=127.0.0.1
PORT=3000
```

Choisissez un vrai mot de passe pour le backoffice : il sera accessible depuis Internet.

Protégez ensuite les fichiers sensibles et donnez au service le droit d'écrire la base :

```bash
cd /opt/serveuria
npm ci --omit=dev
sudo chown -R moi:serveuria /opt/serveuria
sudo chmod 640 .env
sudo chown serveuria:serveuria db.json
sudo chmod 600 db.json
sudo chmod 775 /opt/serveuria
```

La base est écrite via un fichier temporaire, d'où le droit d'écriture du groupe sur le dossier.

## 5. Lancer le service

```bash
sudo cp /opt/serveuria/deploy/serveuria.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now serveuria
sudo systemctl status serveuria
```

Le statut doit indiquer `active (running)`. Les messages du serveur s'affichent avec :

```bash
journalctl -u serveuria -n 20
```

Vous devez y voir « Serveur démarré sur 127.0.0.1, port 3000 ». Si un avertissement signale une clé ou un mot de passe manquant, corrigez `.env` puis lancez `sudo systemctl restart serveuria`.

Le service applique l'heure de Paris (`TZ=Europe/Paris`) : la remise à zéro du vendredi 20h tombe donc à la bonne heure, même si le VPS est réglé en UTC.

Test local sur le VPS :

```bash
curl -s http://127.0.0.1:3000/ | head -5
```

## 6. Configurer nginx et le HTTPS

```bash
sudo cp /opt/serveuria/deploy/nginx-serveuria.conf /etc/nginx/sites-available/serveuria
sudo sed -i 's/VOTRE_DOMAINE/ia.mondomaine.fr/' /etc/nginx/sites-available/serveuria
sudo ln -s /etc/nginx/sites-available/serveuria /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
```

Dans la commande `sed`, remplacez `ia.mondomaine.fr` par votre domaine.

Obtenez ensuite le certificat HTTPS gratuit (Let's Encrypt). Certbot modifie la configuration et ajoute la redirection HTTP vers HTTPS :

```bash
sudo certbot --nginx -d VOTRE_DOMAINE --redirect
```

Le certificat se renouvelle automatiquement.

## 7. Pare-feu

N'ouvrez que SSH et le web. Le port 3000 reste fermé.

```bash
sudo apt install -y ufw
sudo ufw allow OpenSSH
sudo ufw allow 'Nginx Full'
sudo ufw enable
```

> Autorisez bien SSH **avant** `ufw enable`, sinon vous perdez l'accès au VPS.

## 8. Sauvegardes automatiques de la base

```bash
sudo cp /opt/serveuria/deploy/backup-db.sh /usr/local/bin/serveuria-backup
sudo chmod 755 /usr/local/bin/serveuria-backup
echo '15 3 * * * root /usr/local/bin/serveuria-backup' | sudo tee /etc/cron.d/serveuria-backup
sudo /usr/local/bin/serveuria-backup && sudo ls /var/backups/serveuria
```

Une copie de `db.json` est faite chaque nuit à 3h15 et conservée 30 jours.

## 9. Vérifications finales

Depuis votre Mac :

```bash
curl -s https://VOTRE_DOMAINE/quota -H "Authorization: Bearer UNE_CLEF_ETUDIANT"
```

Puis dans le navigateur :

- `https://VOTRE_DOMAINE/` : la page d'accueil, avec la bonne adresse dans les exemples ;
- `https://VOTRE_DOMAINE/admin` : le backoffice, qui demande l'identifiant et le mot de passe ;
- un vrai appel au modèle, par exemple l'exemple curl de la page d'accueil avec une clé étudiant.

---

## Mettre à jour l'application

Après une modification sur votre Mac :

```bash
rsync -rltv --exclude node_modules --exclude .env --exclude db.json --exclude .DS_Store ./ moi@89.234.183.140:/opt/serveuria/
```

Ici, `--exclude db.json` est **indispensable** : sans lui, la base du VPS serait écrasée par celle du Mac.

Puis sur le VPS :

```bash
cd /opt/serveuria && npm ci --omit=dev && sudo systemctl restart serveuria
```

## Commandes utiles

| Action | Commande (sur le VPS) |
|---|---|
| Voir l'état du service | `sudo systemctl status serveuria` |
| Suivre les messages en direct | `journalctl -u serveuria -f` |
| Redémarrer (après modification de `.env`) | `sudo systemctl restart serveuria` |
| Restaurer une sauvegarde | `sudo systemctl stop serveuria && sudo cp /var/backups/serveuria/db-AAAA-MM-JJ_HHMM.json /opt/serveuria/db.json && sudo chown serveuria:serveuria /opt/serveuria/db.json && sudo systemctl start serveuria` |

> **Ne modifiez pas `db.json` à la main pendant que le service tourne.** Le serveur garde la base en mémoire et écraserait vos changements. Passez par le backoffice, ou arrêtez le service avant toute modification manuelle.

---

## Annexe : sans nom de domaine

Let's Encrypt a besoin d'un nom de domaine. Si vous n'en avez pas, le service gratuit **sslip.io** fournit un nom qui pointe automatiquement vers votre IP :

```
89-234-183-140.sslip.io
```

Utilisez ce nom à la place de `VOTRE_DOMAINE` aux étapes 6 et 9. Rien n'est à configurer côté DNS. C'est pratique pour démarrer, mais un vrai nom de domaine reste plus fiable : sslip.io est un service tiers, partagé et limité en nombre de certificats.
