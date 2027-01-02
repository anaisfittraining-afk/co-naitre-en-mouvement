#!/bin/bash
# Installe seulement la partie « contacts ». Les autres fonctions ne sont pas touchées.
set -e
C=$1; D=~/contacts-fn; mkdir -p $D/contacts; cd $D
B=https://raw.githubusercontent.com/anaisfittraining-afk/co-naitre-en-mouvement/$C/serveur-contacts
curl -fsS $B/firebase.json -o firebase.json
curl -fsS $B/contacts/index.js -o contacts/index.js
curl -fsS $B/contacts/package.json -o contacts/package.json
sha1sum contacts/index.js
(cd contacts && npm install --no-audit --no-fund --silent)
firebase functions:list --project cooperation-familiale > avant.txt 2>&1 || true
firebase deploy --only functions:contacts --project cooperation-familiale --force --non-interactive
firebase functions:list --project cooperation-familiale > apres.txt 2>&1
diff avant.txt apres.txt || true
echo FINI
