// Nouvelle prospecte avec un numéro → contact Google « Prénom Nom – Prospect » ; devenue cliente → « – Cliente ».
// Le code partagé avec le script est créé ici et rangé dans serveur_prive/contacts/code (zone fermée, lue par le serveur seulement).
// Couper : epanouissement_global/rappels_config/contacts = false. Aucun nom ni numéro dans les journaux.
const { onValueCreated, onValueUpdated } = require('firebase-functions/v2/database');
const admin = require('firebase-admin');
const crypto = require('crypto');
const logger = require('firebase-functions/logger');
admin.initializeApp();

const REGLAGES = { region: 'europe-west1', instance: 'cooperation-familiale-default-rtdb', retry: true, maxInstances: 2, timeoutSeconds: 60 };
const TUNNELS_APPEL = ['bilan', 'guidance', 'rituel'];

// Même règle que le tableau de bord : inscrite / cliente (converti, suivi « cliente », fiche créée), ou payée sur un tunnel qui n'est pas un simple rendez-vous.
function estCliente(d, type) {
  if (!d || d.status === 'perdu') return false;
  if (d.status === 'converti' || d.fiche || (d.sp && d.sp.statut === 'cliente')) return true;
  const paye = d.paiement === 'paye' || d.paiement === 'valide_manuel' || !!d.paidAt || d.status === 'paye';
  return paye && type !== 'appel';
}
async function typeTunnel(db, d) {
  const f = String((d && d.funnel) || '').replace(/[.#$\/\[\]]/g, '_');
  if (!f) return 'pilates';
  return (await db.ref('/acquisition/funnels/' + f + '/type').get()).val() || (TUNNELS_APPEL.includes(f) ? 'appel' : 'pilates');
}
const tropTard = (event) => Date.now() - Date.parse(event.time) > 3600000; // un échec est réessayé par Google, pendant une heure au plus
const coupe = async (db) => (await db.ref('/epanouissement_global/rappels_config/contacts').get()).val() === false;

async function envoyer(db, corps) {
  const url = String((await db.ref('/acquisition/emails/meet/url').get()).val() || '');
  if (!/^https:\/\/script\.google\.com\//.test(url)) { logger.error('Contact : adresse du script Google absente.'); return; }
  const c = await db.ref('/serveur_prive/contacts/code').transaction((v) => v || crypto.randomBytes(24).toString('hex'));
  const r = await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify({ ...corps, code: String(c.snapshot.val() || '') }),
    signal: AbortSignal.timeout(45000)
  });
  const j = await r.json().catch(() => null);
  if (j && j.ok) { logger.info(corps.action + ' : ' + (j.cree ? 'ajouté' : j.existant ? 'déjà présent' : (j.changes || 0) + ' nom(s) changé(s)') + '.'); return; }
  const err = (j && j.error) || ('http ' + r.status);
  // Erreurs définitives : inutile de réessayer.
  if (['incomplet', 'plafond', 'code-contacts', 'mot-secret'].includes(err)) { logger.error(corps.action + ' refusé : ' + err); return; }
  throw new Error(corps.action + ' : ' + err);
}

exports.contactNouvelleProspecte = onValueCreated({ ...REGLAGES, ref: '/acquisition/leads/{id}/telephone' }, async (event) => {
  if (tropTard(event)) { logger.error('Contact : abandon après une heure d\'essais.'); return; }
  const db = admin.database();
  if (await coupe(db)) return;
  const d = (await db.ref('/acquisition/leads/' + event.params.id).get()).val() || {};
  const tel = String(event.data.val() || '').slice(0, 30), nom = String(d.nom || '').slice(0, 80);
  if (!tel || !nom.trim()) { logger.info('Contact : fiche sans nom ou sans numéro.'); return; }
  await envoyer(db, { action: 'contact_creer', nom, tel, cliente: estCliente(d, await typeTunnel(db, d)) });
});

exports.contactDevenueCliente = onValueUpdated({ ...REGLAGES, ref: '/acquisition/leads/{id}' }, async (event) => {
  const avant = event.data.before.val() || {}, apres = event.data.after.val() || {};
  // Tri rapide, sans lecture : rien à faire tant que la fiche n'a aucun signe de paiement ou d'inscription.
  if (!apres.telephone || !estCliente(apres, '')) return;
  if (tropTard(event)) { logger.error('Cliente : abandon après une heure d\'essais.'); return; }
  const db = admin.database(), type = await typeTunnel(db, apres);
  if (!estCliente(apres, type) || estCliente(avant, type)) return;
  if (await coupe(db)) return;
  await envoyer(db, { action: 'contact_cliente', tel: String(apres.telephone).slice(0, 30) });
});
