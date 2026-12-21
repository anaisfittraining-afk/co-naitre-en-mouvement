// Rappels « 1 heure avant » pour les clientes de Mon espace co-NAÎTRE :
//  - le Pilates live (date et heure publiées par le tableau de bord : epanouissement_global/pilatesLive)
//  - une masterclass (événement Google Agenda dont le titre commence par [Masterclass])
//  - SON bilan (événement Google Agenda dont le titre contient « bilan » et le prénom de la cliente)
// Tourne toutes les 5 minutes. Chaque rappel n'est envoyé qu'une seule fois (marqueur dans rappels_envoyes).
// Texte neutre : jamais de donnée de santé, aucune publicité. Une cliente peut couper ces rappels dans ⚙️ Mon compte.
// + Notification à Anaïs pour chaque NOUVELLE PROSPECTE (appli « Mes prospectes ») : fonction nouvelleProspecte, en bas.
// Pour tout arrêter d'un coup : mettre epanouissement_global/rappels_config/actif à false (ou live / masterclass / bilan à false, séparément).
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { onValueCreated } = require('firebase-functions/v2/database');
const admin = require('firebase-admin');
const logger = require('firebase-functions/logger');
admin.initializeApp();

const APP_URL = 'https://anaisfittraining-afk.github.io/Mon-epanouissement-personnel/';
const MOUV_URL = 'https://anaisfittraining-afk.github.io/co-naitre-en-mouvement/reservation.html';
const G = '/epanouissement_global';
const PROSP_URL = 'https://anaisfittraining-afk.github.io/mes-prospectes/';
const FUNNELS_PAR_DEFAUT = { desvres: 'Pilates Desvres', fitness_park: 'Pilates Fitness Park', en_ligne: 'Pilates en ligne' };
const MIN_AVANT_MAX = 62; // le rappel part dès que l'événement est à moins de 62 min…
const MIN_AVANT_MIN = 52; // …et plus de 52 min (donc la cliente le reçoit environ 1 h avant)

// ── outils ──
function norm(s) { return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim(); }
function motEntier(mot) { return new RegExp('(^|[^a-z0-9])' + norm(mot).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '($|[^a-z0-9])'); }
// Même règle que l'agenda de l'appli (agendaTitleMentionsClient) : le prénom doit être un mot entier du titre ; si le nom est dans le titre
// il doit être le sien ; si un autre nom de famille suit le prénom, c'est le bilan d'une autre cliente.
function titreMentionne(title, prenom, nom) {
  const np = norm(prenom); if (!np) return false;
  const nt = norm(title);
  if (!motEntier(prenom).test(nt)) return false;
  const nn = norm(nom);
  if (nn && motEntier(nom).test(nt)) return true;
  const mots = String(title || '').trim().split(/\s+/);
  for (let i = 0; i < mots.length; i++) {
    if (norm(mots[i]) === np) {
      const suivant = mots[i + 1];
      if (suivant) {
        const c = suivant.charAt(0);
        if (c && c === c.toUpperCase() && c !== c.toLowerCase()) return nn ? norm(suivant.replace(/[^\wÀ-ÿ]/g, '')) === nn : false;
      }
      break;
    }
  }
  return true;
}
function parisEnMs(dateStr, timeStr) {
  const d = String(dateStr || '').split('-').map(Number), t = String(timeStr || '').split(':').map(Number);
  if (d.length < 3 || d.some(isNaN) || isNaN(t[0])) return NaN;
  const devine = Date.UTC(d[0], d[1] - 1, d[2], t[0], t[1] || 0);
  const decalage = (ms) => {
    const p = {};
    new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Paris', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
      .formatToParts(new Date(ms)).forEach((x) => { p[x.type] = x.value; });
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - ms;
  };
  let r = devine - decalage(devine);
  r = devine - decalage(r);
  return r;
}
function heureParis(ms) {
  const p = {};
  new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', hourCycle: 'h23', hour: 'numeric', minute: '2-digit' }).formatToParts(new Date(ms)).forEach((x) => { p[x.type] = x.value; });
  return p.minute === '00' ? p.hour + ' h' : p.hour + ' h ' + p.minute;
}
const cleSure = (s) => String(s || '').replace(/[.#$\/\[\]]/g, '_').slice(0, 120);

// ── envoi (sans doublon d'appareil, et nettoyage des appareils qui ne reçoivent plus) ──
async function envoyerA(entries, notif, qui) {
  const vus = new Set(), liste = [];
  entries.forEach((e) => { if (e.token && !vus.has(e.token)) { vus.add(e.token); liste.push(e); } });
  if (!liste.length) { logger.info('Rappel « ' + qui + ' » : aucun appareil à prévenir.'); return 0; }
  let ok = 0;
  for (let i = 0; i < liste.length; i += 500) {
    const part = liste.slice(i, i + 500);
    const res = await admin.messaging().sendEach(part.map((e) => ({
      token: e.token,
      data: Object.assign({ url: e.mouv ? MOUV_URL : APP_URL }, notif),
      webpush: { headers: { Urgency: 'high', TTL: '3000' } }
    })));
    await Promise.all(res.responses.map((r, k) => {
      if (r.success) { ok++; return null; }
      const code = (r.error && r.error.code) || '';
      logger.error('Rappel « ' + qui + ' » : échec d\'envoi : ' + (code || 'inconnu'));
      if (/registration-token-not-registered|invalid-registration-token|invalid-argument/.test(code)) return part[k].ref.remove();
      return null;
    }));
  }
  logger.info('Rappel « ' + qui + ' » : ' + ok + '/' + liste.length + ' envoyée(s).');
  return ok;
}

exports.rappelsUneHeureAvant = onSchedule({ schedule: 'every 5 minutes', timeZone: 'Europe/Paris', region: 'europe-west1' }, async () => {
  const db = admin.database();
  const maintenant = Date.now();
  const cfg = (await db.ref(G + '/rappels_config').get()).val() || {};
  if (cfg.actif === false) { logger.info('Rappels 1 h avant : coupés dans la configuration.'); return; }
  const debut = maintenant + MIN_AVANT_MIN * 60000, fin = maintenant + MIN_AVANT_MAX * 60000;
  const aVenir = []; // { cle, genre: 'live'|'masterclass'|'bilan', debut, titre }

  // 1) Pilates live
  if (cfg.live !== false) {
    const pl = (await db.ref(G + '/pilatesLive').get()).val();
    if (pl && pl.date && pl.time) {
      const ms = parisEnMs(pl.date, pl.time);
      if (ms > debut && ms <= fin) aVenir.push({ cle: 'pl_' + pl.date + '_' + pl.time, genre: 'live', debut: ms, titre: '' });
    }
  }

  // 2) Masterclass et bilans : le même Google Agenda que l'appli (clé et identifiant publiés par le tableau de bord)
  if (cfg.masterclass !== false || cfg.bilan !== false) {
    try {
      const ag = (await db.ref(G + '/agendaConfig').get()).val();
      if (ag && ag.apiKey && ag.calendarId) {
        const url = 'https://www.googleapis.com/calendar/v3/calendars/' + encodeURIComponent(ag.calendarId) + '/events?key=' + encodeURIComponent(ag.apiKey) +
          '&timeMin=' + encodeURIComponent(new Date(debut - 5 * 60000).toISOString()) + '&timeMax=' + encodeURIComponent(new Date(fin + 5 * 60000).toISOString()) +
          '&singleEvents=true&orderBy=startTime&maxResults=50';
        const rep = await fetch(url, { headers: { Referer: APP_URL } });
        if (!rep.ok) logger.error('Agenda : réponse ' + rep.status + ' (clé ou calendrier refusé ?).');
        else {
          const data = await rep.json();
          (data.items || []).forEach((ev) => {
            const dt = ev.start && ev.start.dateTime; if (!dt) return; // les événements « toute la journée » n'ont pas d'heure
            const ms = new Date(dt).getTime(), titre = String(ev.summary || '');
            if (!(ms > debut && ms <= fin)) return;
            if (/^\s*\[masterclass\]/i.test(titre)) { if (cfg.masterclass !== false) aVenir.push({ cle: 'ev_' + ev.id + '_' + Math.round(ms / 60000), genre: 'masterclass', debut: ms, titre: titre.replace(/^\s*\[masterclass\]\s*/i, '').trim() }); }
            else if (/\bbilan\b/i.test(titre) && !/^\s*\[rencontre collective\]/i.test(titre)) { if (cfg.bilan !== false) aVenir.push({ cle: 'bi_' + ev.id + '_' + Math.round(ms / 60000), genre: 'bilan', debut: ms, titre }); }
          });
        }
      }
    } catch (e) { logger.error('Agenda : ' + e.message); }
  }

  // Ménage : on oublie les marqueurs de plus de 3 jours
  const deja = (await db.ref(G + '/rappels_envoyes').get()).val() || {};
  const vieux = {};
  Object.keys(deja).forEach((k) => { if (typeof deja[k] === 'number' && deja[k] < maintenant - 3 * 86400000) vieux[k] = null; });
  if (Object.keys(vieux).length) await db.ref(G + '/rappels_envoyes').update(vieux);

  const aEnvoyer = aVenir.filter((e) => !deja[cleSure(e.cle)]);
  if (!aEnvoyer.length) { logger.info('Rappels 1 h avant : rien à envoyer.'); return; }

  // Appareils des clientes (jamais l'espace personnel d'Anaïs, ni celles qui ont coupé ces rappels)
  const tous = (await db.ref(G + '/push_clientes').get());
  const appareils = [];
  tous.forEach((client) => {
    const code = String(client.key);
    if (code === 'lien-general-femme') return;
    client.forEach((c) => {
      const v = c.val() || {};
      if (!v.t || v.ev === false) return;
      appareils.push({ ref: c.ref, token: v.t, code, prenom: String(v.prenom || ''), nom: String(v.nom || ''), live: v.live !== false, mouv: /^mouv_/.test(code) });
    });
  });
  // Appareils enregistrés avant cette mise à jour : pas de prénom → on retombe sur le nom écrit dans la messagerie
  const nomsMessagerie = {};
  async function completerNom(a) {
    if (a.prenom) return;
    if (!(a.code in nomsMessagerie)) nomsMessagerie[a.code] = String((await db.ref(G + '/messagerie/' + a.code + '/meta/name').get()).val() || '').trim();
    const n = nomsMessagerie[a.code].split(/\s+/);
    a.prenom = n[0] || ''; a.nom = n.slice(1).join(' ');
  }

  for (const e of aEnvoyer) {
    const quand = heureParis(e.debut);
    let dest = [], notif;
    if (e.genre === 'live') {
      dest = appareils.filter((a) => a.live);
      notif = { title: 'Pilates live', body: 'Ton Pilates live commence dans 1 heure (' + quand + ').', tag: 'ev-' + e.cle };
    } else if (e.genre === 'masterclass') {
      dest = appareils.filter((a) => !a.mouv);
      const t = e.titre.length > 70 ? e.titre.slice(0, 69) + '…' : e.titre;
      notif = { title: 'Masterclass', body: (t ? 'La masterclass « ' + t + ' »' : 'Ta masterclass') + ' commence dans 1 heure (' + quand + ').', tag: 'ev-' + e.cle };
    } else {
      const candidats = appareils.filter((a) => !a.mouv);
      await Promise.all(candidats.map(completerNom));
      dest = candidats.filter((a) => titreMentionne(e.titre, a.prenom, a.nom));
      notif = { title: 'Ton bilan', body: 'Ton bilan avec Anaïs commence dans 1 heure (' + quand + ').', tag: 'ev-' + e.cle };
    }
    try { await envoyerA(dest, notif, e.genre + ' ' + quand); }
    catch (err) { logger.error('Rappel ' + e.genre + ' : ' + err.message); }
    await db.ref(G + '/rappels_envoyes/' + cleSure(e.cle)).set(maintenant);
  }
});

// ── ☀️ Rappels du matin (ajoutés le 21/12/2026) : vers 8 h, le jour même ──
//  - Pilates live : clientes de Mon espace co-NAÎTRE ET de co-NAÎTRE en mouvement qui ont accès au live
//  - masterclass et SON bilan : clientes de Mon espace co-NAÎTRE seulement
// Même case à cocher que les rappels « 1 h avant » (ev:false = la cliente ne veut pas de rappels).
// Un événement qui commence avant 9 h 05 n'a pas de rappel du matin (le rappel « 1 h avant » suffit).
// Pour couper seulement ceux du matin : mettre epanouissement_global/rappels_config/matin à false.
function jourParis(ms) { return new Intl.DateTimeFormat('fr-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms)); }
exports.rappelsDuMatin = onSchedule({ schedule: '0 8 * * *', timeZone: 'Europe/Paris', region: 'europe-west1' }, async () => {
  const db = admin.database();
  const maintenant = Date.now();
  const cfg = (await db.ref(G + '/rappels_config').get()).val() || {};
  if (cfg.actif === false || cfg.matin === false) { logger.info('Rappels du matin : coupés dans la configuration.'); return; }
  const jour = jourParis(maintenant);
  const seuil = maintenant + 65 * 60000, finJour = parisEnMs(jour, '23:59') + 60000;
  const aVenir = [];

  if (cfg.live !== false) {
    const pl = (await db.ref(G + '/pilatesLive').get()).val();
    if (pl && pl.date === jour && pl.time) {
      const ms = parisEnMs(pl.date, pl.time);
      if (ms >= seuil && ms < finJour) aVenir.push({ cle: 'matin_pl_' + pl.date + '_' + pl.time, genre: 'live', debut: ms, titre: '' });
    }
  }
  if (cfg.masterclass !== false || cfg.bilan !== false) {
    try {
      const ag = (await db.ref(G + '/agendaConfig').get()).val();
      if (ag && ag.apiKey && ag.calendarId) {
        const url = 'https://www.googleapis.com/calendar/v3/calendars/' + encodeURIComponent(ag.calendarId) + '/events?key=' + encodeURIComponent(ag.apiKey) +
          '&timeMin=' + encodeURIComponent(new Date(seuil).toISOString()) + '&timeMax=' + encodeURIComponent(new Date(finJour).toISOString()) +
          '&singleEvents=true&orderBy=startTime&maxResults=50';
        const rep = await fetch(url, { headers: { Referer: APP_URL } });
        if (!rep.ok) logger.error('Agenda (matin) : réponse ' + rep.status + '.');
        else {
          const data = await rep.json();
          (data.items || []).forEach((ev) => {
            const dt = ev.start && ev.start.dateTime; if (!dt) return;
            const ms = new Date(dt).getTime(), titre = String(ev.summary || '');
            if (!(ms >= seuil && ms < finJour)) return;
            if (/^\s*\[masterclass\]/i.test(titre)) { if (cfg.masterclass !== false) aVenir.push({ cle: 'matin_ev_' + ev.id + '_' + Math.round(ms / 60000), genre: 'masterclass', debut: ms, titre: titre.replace(/^\s*\[masterclass\]\s*/i, '').trim() }); }
            else if (/\bbilan\b/i.test(titre) && !/^\s*\[rencontre collective\]/i.test(titre)) { if (cfg.bilan !== false) aVenir.push({ cle: 'matin_bi_' + ev.id + '_' + Math.round(ms / 60000), genre: 'bilan', debut: ms, titre }); }
          });
        }
      }
    } catch (e) { logger.error('Agenda (matin) : ' + e.message); }
  }

  const deja = (await db.ref(G + '/rappels_envoyes').get()).val() || {};
  const aEnvoyer = aVenir.filter((e) => !deja[cleSure(e.cle)]);
  if (!aEnvoyer.length) { logger.info('Rappels du matin : rien aujourd\'hui.'); return; }

  const tous = await db.ref(G + '/push_clientes').get();
  const appareils = [];
  tous.forEach((client) => {
    const code = String(client.key);
    if (code === 'lien-general-femme') return;
    client.forEach((c) => {
      const v = c.val() || {};
      if (!v.t || v.ev === false) return;
      appareils.push({ ref: c.ref, token: v.t, code, prenom: String(v.prenom || ''), nom: String(v.nom || ''), live: v.live !== false, mouv: /^mouv_/.test(code) });
    });
  });
  const nomsMessagerie = {};
  async function completerNom(a) {
    if (a.prenom) return;
    if (!(a.code in nomsMessagerie)) nomsMessagerie[a.code] = String((await db.ref(G + '/messagerie/' + a.code + '/meta/name').get()).val() || '').trim();
    const n = nomsMessagerie[a.code].split(/\s+/);
    a.prenom = n[0] || ''; a.nom = n.slice(1).join(' ');
  }

  for (const e of aEnvoyer) {
    const quand = heureParis(e.debut);
    let dest = [], notif;
    if (e.genre === 'live') {
      dest = appareils.filter((a) => a.live);
      notif = { title: 'Pilates live', body: 'C’est aujourd’hui : ton Pilates live est à ' + quand + '.', tag: 'matin-' + e.cle };
    } else if (e.genre === 'masterclass') {
      dest = appareils.filter((a) => !a.mouv);
      const t = e.titre.length > 70 ? e.titre.slice(0, 69) + '…' : e.titre;
      notif = { title: 'Masterclass', body: 'C’est aujourd’hui : ' + (t ? 'la masterclass « ' + t + ' »' : 'ta masterclass') + ' à ' + quand + '.', tag: 'matin-' + e.cle };
    } else {
      const candidats = appareils.filter((a) => !a.mouv);
      await Promise.all(candidats.map(completerNom));
      dest = candidats.filter((a) => titreMentionne(e.titre, a.prenom, a.nom));
      notif = { title: 'Ton bilan', body: 'C’est aujourd’hui : ton bilan avec Anaïs est à ' + quand + '.', tag: 'matin-' + e.cle };
    }
    try { await envoyerA(dest, notif, 'matin ' + e.genre + ' ' + quand); }
    catch (err) { logger.error('Rappel du matin ' + e.genre + ' : ' + err.message); }
    await db.ref(G + '/rappels_envoyes/' + cleSure(e.cle)).set(maintenant);
  }
});

// ── 🎯 Nouvelle prospecte : notification sur le téléphone d'Anaïs (appli « Mes prospectes ») ──
// Se déclenche à la création d'une fiche dans acquisition/leads (tunnel, guide de préparation…).
// Appareils d'Anaïs : epanouissement_global/coach_push_prospects/<clé> (enregistrés depuis l'appli « Mes prospectes »).
// Pour couper : mettre epanouissement_global/rappels_config/prospectes à false.
exports.nouvelleProspecte = onValueCreated({
  ref: '/acquisition/leads/{id}',
  region: 'europe-west1',
  instance: 'cooperation-familiale-default-rtdb'
}, async (event) => {
  const d = event.data.val() || {};
  const db = admin.database();
  const cfg = (await db.ref(G + '/rappels_config').get()).val() || {};
  if (cfg.prospectes === false) return;
  const snap = await db.ref(G + '/coach_push_prospects').get();
  const entries = [];
  snap.forEach((c) => { const v = c.val(); if (v && v.t) entries.push({ ref: c.ref, token: v.t }); });
  if (!entries.length) { logger.warn('Nouvelle prospecte : aucun appareil enregistré dans « Mes prospectes ».'); return; }
  const prenom = String(d.nom || '').trim().split(/\s+/)[0];
  let offre = String(d.offreLabel || '').trim();
  if (!offre && d.funnel) {
    const nom = (await db.ref('/acquisition/funnels/' + String(d.funnel).replace(/[.#$\/\[\]]/g, '_') + '/nom').get()).val();
    offre = String(nom || FUNNELS_PAR_DEFAUT[d.funnel] || '').trim();
  }
  if (offre.length > 60) offre = offre.slice(0, 59) + '…';
  const body = 'Nouvelle prospecte' + (prenom ? ' : ' + prenom : '') + (offre ? ' · ' + offre : '') + '.';
  const res = await admin.messaging().sendEach(entries.map((e) => ({
    token: e.token,
    data: { title: 'Mes prospectes', body, url: PROSP_URL, tag: 'lead-' + event.params.id },
    webpush: { headers: { Urgency: 'high', TTL: '86400' } }
  })));
  await Promise.all(res.responses.map((r, i) => {
    if (r.success) return null;
    const code = (r.error && r.error.code) || '';
    logger.error('Nouvelle prospecte : échec d\'envoi : ' + (code || 'inconnu'));
    if (/registration-token-not-registered|invalid-registration-token|invalid-argument/.test(code)) return entries[i].ref.remove();
    return null;
  }));
  logger.info('Nouvelle prospecte : ' + res.responses.filter((r) => r.success).length + '/' + entries.length + ' notification(s) envoyée(s).');
});
