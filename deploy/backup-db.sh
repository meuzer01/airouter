#!/bin/sh
# Sauvegarde quotidienne de la base serveuria (etudiants, clefs, compteurs).
# A copier dans /usr/local/bin/serveuria-backup puis planifier avec cron (voir DEPLOIEMENT.md).
# Conserve 30 jours de sauvegardes.
set -eu

SOURCE=/opt/serveuria/db.json
DEST=/var/backups/serveuria

mkdir -p "$DEST"
chmod 700 "$DEST"

if [ -f "$SOURCE" ]; then
    cp "$SOURCE" "$DEST/db-$(date +%Y-%m-%d_%H%M).json"
    chmod 600 "$DEST"/db-*.json
fi

find "$DEST" -name 'db-*.json' -mtime +30 -delete
