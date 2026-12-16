#!/usr/bin/env node
/**
 * Signature Firma du contrat, de bout en bout, avec le VRAI service Firma (clé de TEST) et SANS la base de production.
 * Outil manuel (hors `npm run verify`) :
 *
 *   node scripts/firma-e2e.mjs          (Google Chrome requis, environ 1 minute)
 *
 * - Clé : FIRMA_API_KEY de .env.local, UNIQUEMENT une clé de test (firma_test_…), sinon refus. FIRMA_API_KEY_LIVE n'est jamais lue.
 * - Base : SQLite en mémoire (tests/helpers/sqlJsConn.js, même interface `conn.execute` que api/_db.js), branchée À LA PLACE de
 *   api/_db.js par un crochet de chargement Node ; nodemailer est remplacé par une boîte d'envoi en mémoire (aucun email réel).
 *   Les deux remplacements sont vérifiés avant le moindre appel ; DATABASE_* et SMTP_* pointent en plus vers des adresses invalides.
 * - Parcours : vrais gestionnaires (api/firma-signature.js : état, démarrage, finalisation, téléchargement ; rattrapage du cron),
 *   vrai PDF du contrat généré côté serveur, vrai Firma. La page de signature Firma est remplie par Chrome sans interface
 *   (playwright-core) : acceptation, paraphes, signatures, « Valider ».
 * - Affiche l'identifiant de la demande, JAMAIS le lien de signature (clé d'accès secrète) ni la clé Firma.
 * - Sceau : avec le sceau d'organisation par défaut de l'espace « CASSIN LUDOVIC », la demande l'inclut (ordre 2) et le script
 *   vérifie qu'il est appliqué automatiquement ; sans sceau, une clé de test fait signer le client seul (comportement voulu).
 * - Sorties : ../captures-ecran/<date>-firma-e2e-*.png (page de signature) et <date>-firma-e2e-contrat-scelle.pdf.
 * - Option `--garder` : en cas d'échec avant la signature, ne pas annuler la demande créée chez Firma.
 */
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { register, createRequire } from 'node:module';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(ROOT); // readServerEnv lit .env.local du dossier courant ; sql.js est chargé depuis node_modules
const OUT_DIR = path.resolve(ROOT, '..', 'captures-ecran');
const DAY = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Paris' }).format(new Date());
/** Dossier validé il y a 15 jours : la date de « Fait à Toulouse, le » doit être celle de la signature (aujourd'hui), pas celle-ci. */
const SINCE = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Paris' }).format(new Date(Date.now() - 15 * 86_400_000));
const outFile = (name) => path.join(OUT_DIR, `${DAY}-firma-e2e-${name}`);
const KEEP_REQUEST = process.argv.includes('--garder');

const SITE = 'https://www.domiciliation-pas-cher.com';
const OWNER = { userId: 'user_e2e_owner', email: 'pauline.artaud.e2e@example.com' };
const ADMIN = { userId: 'user_e2e_admin', email: 'admin.e2e@example.com' };
const OTHER = { userId: 'user_e2e_other', email: 'autre.client.e2e@example.com' };

// ── 1. Coupe-circuits AVANT tout import du projet : aucune base, aucun SMTP, aucun Clerk/Stripe réels ─────────────────
Object.assign(process.env, {
    DATABASE_HOST: 'no-database.e2e.invalid', DATABASE_USERNAME: 'none', DATABASE_PASSWORD: 'none',
    VITE_DATABASE_HOST: 'no-database.e2e.invalid', VITE_DATABASE_USERNAME: 'none', VITE_DATABASE_PASSWORD: 'none',
    SMTP_HOST: 'smtp.e2e.invalid', SMTP_PORT: '465', SMTP_USER: 'site@e2e.invalid', SMTP_PASS: 'e2e-not-a-password', SMTP_FROM: 'site@e2e.invalid',
    CLERK_SECRET_KEY: 'sk_test_e2e_not_real', STRIPE_SECRET_KEY: 'sk_test_e2e_not_real',
    VITE_ADMIN_EMAILS: ADMIN.email, PUBLIC_SITE_URL: SITE,
});

const FAKE_DB = `data:text/javascript,${encodeURIComponent('export function getDbConn() { return globalThis.__FIRMA_E2E__?.conn || null; }')}`;
const FAKE_MAILER = `data:text/javascript,${encodeURIComponent(`
const outbox = () => { const g = (globalThis.__FIRMA_E2E__ ||= {}); return (g.outbox ||= []); };
const transport = {
    sendMail: async (mail) => { outbox().push(mail); return { messageId: '<e2e-' + outbox().length + '@local>' }; },
    verify: async () => true,
    close() {},
};
export const createTransport = () => transport;
export default { createTransport };`)}`;
register(`data:text/javascript,${encodeURIComponent(`
const FAKE_DB = ${JSON.stringify(FAKE_DB)};
const FAKE_MAILER = ${JSON.stringify(FAKE_MAILER)};
export async function resolve(specifier, context, nextResolve) {
    if (specifier === 'nodemailer') return { url: FAKE_MAILER, shortCircuit: true };
    const resolved = await nextResolve(specifier, context);
    if (resolved.url.endsWith('/api/_db.js')) return { url: FAKE_DB, shortCircuit: true };
    return resolved;
}`)}`);

// ── 2. Clé : test uniquement ─────────────────────────────────────────────────────────────────────────────────────────
const { readServerEnv } = await import('../api/_env.js');
const KEY = readServerEnv('FIRMA_API_KEY');
if (!KEY || !KEY.startsWith('firma_test_')) {
    console.error('Refus : FIRMA_API_KEY (.env.local) doit être une clé de TEST Firma (firma_test_…). Aucun appel effectué.');
    process.exit(1);
}

let signerId = null;
const redact = (value) => {
    let text = String(value?.stack || value?.message || value);
    if (signerId) text = text.split(signerId).join('<lien-secret>');
    return text.split(KEY).join('***');
};

// ── 3. Modules réels du serveur (après les remplacements) ────────────────────────────────────────────────────────────
const { createSqlJsConn } = await import('../tests/helpers/sqlJsConn.js');
const store = await import('../api/_firma-store.js');
const firmaApi = await import('../api/_firma.js');
const { getDbConn } = await import('../api/_db.js');
const { __setAuthVerifierForTests } = await import('../api/_auth.js');
const firmaSignature = (await import('../api/firma-signature.js')).default;
const { processFirmaCatchUp } = await import('../api/_firma-catchup.js');
const { CONTRACT_VERSION, CONTRACT_REVISION, CONTRACT_SNAPSHOT_KEY } = await import('../shared/contract.js');
const { FIRMA_DOC_URL, FIRMA_SIGNED_DOC_NAME, FIRMA_ANCHOR_CLIENT_DATE, firmaSigningUrl, isFirmaSignerId } = await import('../shared/firmaContract.js');
const { getContractLegalFields } = await import('../src/utils/contractLegalFields.js');
const nodemailer = (await import('nodemailer')).default;

const conn = await createSqlJsConn();
conn.db.run(store.FIRMA_TABLES_SQLITE);
globalThis.__FIRMA_E2E__ = { conn, outbox: [] };
await nodemailer.createTransport({}).sendMail({ to: 'probe@e2e.invalid' });
if (getDbConn() !== conn || globalThis.__FIRMA_E2E__.outbox.length !== 1) {
    console.error('Refus : la base en mémoire ou la boîte d’envoi simulée ne sont pas branchées. Aucun appel Firma effectué.');
    process.exit(1);
}
globalThis.__FIRMA_E2E__.outbox.length = 0;
const outbox = globalThis.__FIRMA_E2E__.outbox;
const cfg = firmaApi.getFirmaConfig();
if (!cfg.available || cfg.mode !== 'test') {
    console.error(`Refus : Firma indisponible pour ce serveur (${cfg.reason || cfg.mode}).`);
    process.exit(1);
}

// Journal des appels Firma : méthode + chemin (identifiants masqués), jamais de corps ni de lien pré-signé.
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const firmaCalls = [];
let createBody = null;
let createEcho = null;
firmaApi.__setFirmaFetchForTests(async (url, init = {}) => {
    const u = new URL(url);
    const method = String(init.method || 'GET').toUpperCase();
    const isApi = u.origin === new URL(firmaApi.FIRMA_API_BASE).origin;
    const route = isApi ? u.pathname.replace(new URL(firmaApi.FIRMA_API_BASE).pathname, '').replace(UUID_RE, '{id}') : '<PDF scellé (lien pré-signé)>';
    const isCreate = isApi && method === 'POST' && route === '/signing-requests';
    if (isCreate) createBody = JSON.parse(init.body);
    const res = await fetch(url, init);
    firmaCalls.push(`${method} ${route} → ${res.status}`);
    if (isCreate && res.ok) createEcho = await res.clone().json().catch(() => null);
    return res;
});
__setAuthVerifierForTests(async (token) => ({ owner: OWNER, admin: ADMIN, other: OTHER })[token] || null);

// ── 4. Outils ───────────────────────────────────────────────────────────────────────────────────────────────────────
let failures = 0;
const check = (ok, label) => {
    console.log(`  ${ok ? '✓' : '✗'} ${label}`);
    if (!ok) failures += 1;
    return ok;
};
const step = (title) => console.log(`\n${title}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

const mockRes = () => {
    const r = { code: 200, body: null, headers: {} };
    r.status = (c) => { r.code = c; return r; };
    r.json = (b) => { r.body = b; return r; };
    r.send = (b) => { r.body = b; return r; };
    r.setHeader = (k, v) => { r.headers[String(k).toLowerCase()] = v; return r; };
    r.redirect = (c, loc) => { r.code = c; r.headers.location = loc; return r; };
    return r;
};
const route = async ({ method = 'POST', who, body, query = {} } = {}) => {
    const res = mockRes();
    const headers = { host: 'www.domiciliation-pas-cher.com', ...(who ? { authorization: `Bearer ${who}` } : {}) };
    await firmaSignature({ method, headers, body, query }, res);
    return res;
};
const rows = (sql, params = []) => conn.all(sql, params);
const extraRaw = (id) => rows('SELECT extra_info FROM clients WHERE id = ?', [id])[0]?.extra_info;
const extraOf = (id) => JSON.parse(extraRaw(id));
const countCreates = () => firmaCalls.filter((c) => c.startsWith('POST /signing-requests →')).length;

// ── 5. Client fictif validé, informations légales complètes (avec Annexe 2 : 3 signatures) ─────────────────────────────
const CLIENT_ID = `e2e_firma_${Date.now()}`;
const EXTRA = {
    prenom: 'Pauline', nom: 'Artaud', nomSociete: 'ARTAUD CONSEIL SAS', siren: '123456789', villeRcs: 'Toulouse', formeJuridique: 'SAS',
    qualite: 'Présidente', dateNaissance: '1990-05-12', lieuNaissance: 'Toulouse', nationalite: 'Française',
    adressePerso: '12 rue de l’Essai, 31000 Toulouse', offre: 'confort', frequence: 'mensuel', grille_tarifaire: '2026-11', payment_status: 'paid',
    docsComptablesLieu: 'expert_comptable', docsComptablesCabinet: 'Cabinet Dupont', docsComptablesAdresse: '4 place du Capitole, 31000 Toulouse',
    lieuxActivite: ['en_ligne'],
};
await conn.execute(
    'INSERT INTO clients (id, name, email, company, city, plan, status, since, renewal, clerkId, clerkStatus, address, phone, extra_info) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [CLIENT_ID, 'Pauline Artaud', OWNER.email, EXTRA.nomSociete, 'Toulouse', 'Confort', 'actif', SINCE, '', OWNER.userId, 'linked', '', '0600000000', JSON.stringify(EXTRA)],
);
const legal = getContractLegalFields(rows('SELECT * FROM clients WHERE id = ?', [CLIENT_ID])[0]);
if (legal.missing.length) {
    console.error('Fixture incomplète, champs manquants :', legal.missing.join(', '));
    process.exit(1);
}

let requestId = null;
let completed = false;
let sealedFromDb = null;

/**
 * Texte qui suit « Fait à Toulouse, le » sur la même ligne, page par page (pdfjs-dist, déjà dans node_modules).
 * Le repère de date (invisible mais extractible) est ignoré.
 */
async function placeDates(buffer) {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const doc = await pdfjs.getDocument({ data: new Uint8Array(buffer), isEvalSupported: false, verbosity: 0 }).promise;
    const found = [];
    for (let p = 1; p <= doc.numPages; p++) {
        const items = (await (await doc.getPage(p)).getTextContent()).items
            .filter((i) => typeof i.str === 'string' && i.str.trim())
            .map((i) => ({ str: i.str, x: i.transform[4], y: i.transform[5] }));
        for (const lead of items.filter((i) => i.str.startsWith('Fait à Toulouse, le'))) {
            const after = items.filter((i) => i !== lead && Math.abs(i.y - lead.y) < 6 && i.x > lead.x && !i.str.includes('{{'))
                .sort((a, b) => a.x - b.x).map((i) => i.str.trim()).join(' ');
            found.push({ page: p, text: `${lead.str.replace('Fait à Toulouse, le', '').trim()} ${after}`.trim() });
        }
    }
    return found;
}

async function signOnFirma(initials) {
    const require = createRequire(path.join(ROOT, 'package.json'));
    const { chromium } = require('playwright-core');
    fs.mkdirSync(OUT_DIR, { recursive: true });
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    try {
        const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, locale: 'fr-FR' });
        page.setDefaultTimeout(10_000);
        await page.goto(firmaSigningUrl(signerId, 'fr'), { waitUntil: 'networkidle', timeout: 45_000 })
            .catch((err) => { if (!/timeout/i.test(err?.message || '')) throw err; });
        await page.waitForTimeout(2500);
        await page.screenshot({ path: outFile('1-page-initiale.png') });
        const accept = page.getByRole('button', { name: 'Accepter et Commencer à Signer' }).last();
        if (await accept.isVisible().catch(() => false)) {
            await accept.click();
            await page.waitForTimeout(1200);
        }
        const counter = async () => (await page.getByText(/\d+ sur \d+/).first().innerText().catch(() => '')).trim();
        const fieldButton = new RegExp(`^(${initials}|Ajouter Signature|Ajouter Initiales|Ajouter Paraphe)$`);
        let styleConfirmed = 0;
        for (let i = 0; i < 40; i++) {
            const m = (await counter()).match(/(\d+) sur (\d+)/);
            if (m && m[1] === m[2]) break;
            await page.getByRole('button', { name: 'Champ Obligatoire Suivant' }).last().click().catch(() => {});
            await page.waitForTimeout(900);
            const empty = page.locator('button').filter({ hasText: fieldButton }).first();
            if (await empty.isVisible().catch(() => false)) {
                await empty.click();
                await page.waitForTimeout(1000);
            }
            const confirm = page.getByRole('button', { name: 'Confirmer' });
            if (await confirm.isVisible().catch(() => false)) {
                await confirm.click();
                styleConfirmed += 1;
                await page.waitForTimeout(1200);
            }
        }
        const filled = await counter();
        await page.screenshot({ path: outFile('2-champs-remplis.png') });
        const finish = page.locator('button').filter({ hasText: /Valider/ }).filter({ hasNotText: /Sauvegarder/ }).last();
        await finish.click();
        await page.waitForTimeout(2500);
        const confirmFinal = page.locator('[role=dialog] button').filter({ hasText: /Confirmer|Oui|Terminer|Signer|Soumettre|Envoyer|Valider/ })
            .filter({ hasNotText: /Annuler|Sauvegarder/ }).last();
        if (await confirmFinal.isVisible().catch(() => false)) await confirmFinal.click();
        await page.waitForURL(/\/complete/, { timeout: 30_000 }).catch(() => {});
        await page.waitForTimeout(1500);
        await page.screenshot({ path: outFile('3-signature-terminee.png') });
        const heading = (await page.locator('h1, h2').allInnerTexts().catch(() => [])).join(' / ').slice(0, 120);
        return { filled, styleConfirmed, done: /\/complete/.test(page.url()), heading };
    } finally {
        await browser.close();
    }
}

try {
    console.log(`Essai bout en bout Firma (clé de test, base en mémoire, aucun email réel) — dossier fictif ${CLIENT_ID}`);

    step('1. Accès et état initial');
    check((await route({ method: 'GET', query: { clientId: CLIENT_ID } })).code === 401, 'anonyme → 401');
    check((await route({ method: 'GET', who: 'other', query: { clientId: CLIENT_ID } })).code === 403, 'autre client → 403');
    const s0 = await route({ method: 'GET', who: 'owner', query: { clientId: CLIENT_ID } });
    check(s0.code === 200 && s0.body.available === true && s0.body.ready === true && s0.body.mode === 'test', 'titulaire : Firma disponible, prêt, mode test');
    check(s0.body.request === null && s0.body.signed === false && s0.body.signerId === null, 'aucune demande, contrat non signé');
    const seal = await firmaApi.getSealStatus(firmaApi.getFirmaClient(), cfg);
    console.log(`  sceau d’organisation par défaut de l’espace : ${seal.ready ? 'présent' : `absent (${seal.reason})`}`);

    step('2. Démarrage (PDF généré par le serveur, demande créée et envoyée sans email Firma)');
    check((await route({ who: 'admin', body: { action: 'start', clientId: CLIENT_ID } })).code === 403, 'admin non titulaire : démarrage refusé (403)');
    const started = await route({ who: 'owner', body: { action: 'start', clientId: CLIENT_ID, lang: 'fr' } });
    if (!check(started.code === 200 && started.body?.state === 'pending' && isFirmaSignerId(started.body?.signerId), `démarrage → 200 pending (code ${started.code}${started.body?.code ? ` ${started.body.code}` : ''})`)) {
        throw new Error(`Démarrage impossible : ${started.code} ${started.body?.code || ''} ${started.body?.error || ''}`);
    }
    signerId = started.body.signerId;
    let extra = extraOf(CLIENT_ID);
    requestId = extra.firma_request_id;
    console.log(`  Demande Firma : ${requestId}`);
    const storedSigner = rows('SELECT signer_id FROM firma_signers WHERE request_id = ? AND client_id = ?', [requestId, CLIENT_ID])[0]?.signer_id;
    check(extra.firma_status === 'sent' && extra.firma_mode === 'test' && storedSigner === signerId, 'fiche : demande envoyée, mode test, signataire enregistré (table firma_signers)');
    check(!('firma_signer_id' in extra) && !extraRaw(CLIENT_ID).includes(signerId), 'identifiant du signataire (secret) absent d’extra_info');
    check(extra.firma_seal === seal.ready, seal.ready ? 'sceau présent : demande avec le sceau d’organisation en ordre 2' : 'clé de test sans sceau : signature client seul (attendu)');
    check(Boolean(extra.firma_data_hash && extra.firma_contract_snapshot && extra.firma_expires_at), 'empreinte des données, instantané du contrat et expiration enregistrés');
    check(createBody?.recipients?.length === 1 && createBody.recipients[0].designation === 'Signer', 'un seul destinataire « Signer », aucune copie (CC)');
    const emailKeys = ['send_signing_email', 'send_finish_email', 'send_expiration_email', 'send_cancellation_email'];
    check(emailKeys.every((k) => createBody?.settings?.[k] === false) && createBody?.settings?.require_otp_verification === false, 'demande : 4 emails Firma coupés, OTP coupé');
    check(emailKeys.every((k) => createEcho?.settings?.[k] === false) && createEcho?.settings?.require_otp_verification !== true, 'réglages renvoyés par Firma : 4 emails coupés, pas d’OTP');
    const dateTag = createBody?.anchor_tags?.find((a) => a.anchor_string === FIRMA_ANCHOR_CLIENT_DATE);
    check(createBody?.anchor_tags?.length === 3 && dateTag?.type === 'date' && dateTag?.date_signing_default === true && dateTag?.read_only === true && dateTag?.required === false,
        '3 repères (signature, paraphe, date de signature non modifiable), aucun champ du client placé à la main');
    const dateFields = (createEcho?.fields || []).filter((f) => f.type === 'date');
    check(dateFields.length >= 2 && dateFields.length === (createEcho?.fields || []).filter((f) => f.type === 'signature').length,
        `Firma a placé ${dateFields.length} date(s) de signature, une par « Fait à Toulouse, le »`);
    if (seal.ready) {
        const stamp = createBody?.fields || [];
        check(JSON.stringify(createBody?.seal_participants) === JSON.stringify([{ temp_id: 'seal-1', order: 2 }]), 'sceau : participant « seal-1 » en ordre 2, sans seal_id (sceau par défaut de l’espace)');
        check(stamp.length === 1 && stamp[0].type === 'stamp' && stamp[0].seal_participant_temp_id === 'seal-1' && Number.isInteger(stamp[0].page_number), `champ « stamp » du sceau placé page ${stamp[0]?.page_number}`);
    } else {
        check(!('seal_participants' in (createBody || {})) && !('fields' in (createBody || {})), 'sans sceau : ni participant sceau ni champ « stamp »');
    }

    step('3. Lien de signature : titulaire seulement ; demande réutilisée');
    const sAdmin = await route({ method: 'GET', who: 'admin', query: { clientId: CLIENT_ID } });
    check(sAdmin.body?.request?.requestId === requestId && sAdmin.body?.signerId === null, 'admin : voit l’identifiant de la demande, jamais le lien');
    const sOwner = await route({ method: 'GET', who: 'owner', query: { clientId: CLIENT_ID } });
    check(sOwner.body?.signerId === signerId && sOwner.body?.request?.status === 'sent' && !('requestId' in (sOwner.body?.request || {})), 'titulaire : lien présent, pas d’identifiant interne');
    const creates = countCreates();
    const again = await route({ who: 'owner', body: { action: 'start', clientId: CLIENT_ID, lang: 'fr' } });
    check(again.code === 200 && again.body?.signerId === signerId && countCreates() === creates && extraOf(CLIENT_ID).firma_request_id === requestId, 'second démarrage : même demande, aucune nouvelle création (pas de crédit)');
    const early = await route({ who: 'owner', body: { action: 'finalize', clientId: CLIENT_ID } });
    check(early.code === 202 && early.body?.state === 'pending' && extraOf(CLIENT_ID).contractSigned !== true, 'finalisation avant signature → 202 pending, contrat non signé');

    step('4. Signature sur la page Firma (Chrome sans interface)');
    const initials = `${EXTRA.prenom[0]}${EXTRA.nom[0]}`.toUpperCase();
    const signed = await signOnFirma(initials);
    console.log(`  compteur : ${signed.filled || '?'} · style confirmé : ${signed.styleConfirmed} fois · page finale : ${signed.heading || '?'}`);
    check(/(\d+) sur \1\b/.test(signed.filled), 'tous les champs obligatoires remplis');
    check(signed.done, 'page Firma « terminé » atteinte');

    step('5. Finalisation (comme le navigateur après signing.completed)');
    let fin = null;
    for (let attempt = 1; attempt <= 6; attempt++) {
        fin = await route({ who: 'owner', body: { action: 'finalize', clientId: CLIENT_ID } });
        console.log(`  essai ${attempt} → ${fin.code} ${fin.body?.state || fin.body?.code || ''}`);
        if (fin.code !== 202) break;
        await sleep(5000);
    }
    completed = check(fin.code === 200 && fin.body?.state === 'completed', 'finalisation → 200 completed');
    check(fin.body?.patch?.contractSigned === true && fin.body?.patch?.contractSignedUrl === FIRMA_DOC_URL && fin.body?.patch?.contract_signature_provider === 'firma', 'réponse : patch du contrat signé (#firma-contract, provider firma)');
    if (seal.ready) {
        const raw = await fetch(`${firmaApi.FIRMA_API_BASE}/signing-requests/${requestId}`, { headers: { Authorization: KEY } }).then((r) => r.json()).catch(() => null);
        const sp = raw?.seal_participants?.[0];
        check(raw?.seal_participants?.length === 1 && sp?.status === 'applied' && sp?.order === 2, `sceau d’organisation appliqué automatiquement après le client (« ${sp?.seal?.display_name || '?'} », ${sp?.status || '?'})`);
    }

    step('6. Fiche, copie scellée en base, document, email');
    extra = extraOf(CLIENT_ID);
    check(extra.contractSigned === true, 'contractSigned = true');
    check(Boolean(extra.contractSignedAt) && extra.contractSignedAt === extra.firma_completed_at && extra.contractSignedAt === fin.body?.signedAt, 'contractSignedAt = fin de signature Firma');
    check(extra.contractSignedUrl === FIRMA_DOC_URL && extra.contract_signature_provider === 'firma', 'contractSignedUrl = #firma-contract, provider = firma');
    check(extra.contract_version === CONTRACT_VERSION && extra.contract_revision === CONTRACT_REVISION, `contract_version ${CONTRACT_VERSION} / contract_revision ${CONTRACT_REVISION}`);
    check(JSON.stringify(extra[CONTRACT_SNAPSHOT_KEY]) === JSON.stringify(extra.firma_contract_snapshot), 'contract_snapshot = instantané pris à la génération du PDF');
    check(Boolean(extra.contractAcceptedAt), 'contractAcceptedAt renseigné');
    check(!('contractSignatureUrl' in extra) && !('contractSignProof' in extra), 'aucune image de signature ni preuve navigateur');
    check(extra.firma_status === 'completed' && Boolean(extra.firma_archived_at) && /^[0-9a-f]{64}$/.test(extra.firma_pdf_sha256 || ''), 'statut completed, archivé, empreinte SHA-256');
    check(Boolean(extra.firma_email_sent_at) && !extra.firma_last_error, 'email marqué envoyé, aucune erreur');
    const parts = rows('SELECT part, parts, byte_size, mode, client_id FROM firma_files WHERE request_id = ? ORDER BY part', [requestId]);
    check(parts.length >= 1 && parts.length === Number(parts[0].parts) && parts.every((p) => p.client_id === CLIENT_ID && p.mode === 'test'), `PDF scellé en base : ${parts.length} part(s) de ${CLIENT_ID}, mode test`);
    sealedFromDb = await store.loadSealedPdf(conn, requestId);
    check(Buffer.isBuffer(sealedFromDb) && sealedFromDb.subarray(0, 4).toString() === '%PDF', `copie relue : commence par %PDF (${sealedFromDb ? Math.round(sealedFromDb.length / 1024) : 0} Ko)`);
    check(sealedFromDb && sha256(sealedFromDb) === extra.firma_pdf_sha256 && sealedFromDb.length === Number(extra.firma_pdf_bytes), 'copie relue : empreinte et taille identiques à la fiche');
    check(!JSON.stringify(extra).includes('JVBER'), 'le PDF n’est pas dans extra_info');
    const docs = rows('SELECT name, url, folder, owner, type FROM documents WHERE clientId = ?', [CLIENT_ID]);
    check(docs.length === 1 && docs[0].url === FIRMA_DOC_URL && docs[0].name === FIRMA_SIGNED_DOC_NAME && docs[0].folder === 'Contrats' && docs[0].type === 'application/pdf', 'une ligne documents « Contrat signé électroniquement » (#firma-contract)');
    const mails = outbox.filter((m) => String(m.to).toLowerCase() === OWNER.email);
    const att = mails[0]?.attachments?.[0];
    check(outbox.length === 1 && mails.length === 1, 'un seul email envoyé (boîte simulée), au client');
    check(att?.filename === 'Contrat_de_domiciliation_signe.pdf' && att?.contentType === 'application/pdf' && Buffer.isBuffer(att?.content) && att.content.equals(sealedFromDb), 'pièce jointe = PDF scellé stocké en base');
    check(/pièce jointe/.test(String(mails[0]?.text || '')) && /signé/.test(String(mails[0]?.subject || '')), `email post_signature avec le paragraphe « pièce jointe » (« ${mails[0]?.subject || '?'} »)`);
    const logs = rows("SELECT type, status FROM email_logs WHERE type = 'post_signature'");
    check(logs.length === 1 && logs[0].status === 'sent', 'historique des emails : post_signature envoyé');
    check(!firmaCalls.some((c) => /\/(cancel|reminders?)\b/.test(c)), 'aucune annulation ni relance Firma');

    step('7. Idempotence : finalisation rejouée, rattrapage du cron');
    const before = extraRaw(CLIENT_ID);
    const fin2 = await route({ who: 'owner', body: { action: 'finalize', clientId: CLIENT_ID } });
    const finAdmin = await route({ who: 'admin', body: { action: 'finalize', clientId: CLIENT_ID } });
    const catchUp = await processFirmaCatchUp({ conn, baseUrl: SITE });
    check(fin2.code === 200 && fin2.body?.state === 'completed' && finAdmin.code === 200 && finAdmin.body?.state === 'completed', 'finalisations rejouées (client, admin) → completed');
    check(outbox.length === 1, 'aucun second email');
    check(Number(rows('SELECT COUNT(*) AS n FROM documents WHERE clientId = ?', [CLIENT_ID])[0].n) === 1, 'toujours une seule ligne documents');
    check(Number(rows('SELECT COUNT(*) AS n FROM firma_files WHERE request_id = ?', [requestId])[0].n) === parts.length, 'copie scellée non réécrite');
    check(extraRaw(CLIENT_ID) === before, 'fiche inchangée');
    check(!catchUp.firma || (catchUp.firma.completed === 0 && catchUp.firma.emailsRetried === 0), `rattrapage du cron : rien à refaire (${JSON.stringify(catchUp.firma || {})})`);

    step('8. Téléchargement authentifié du PDF scellé');
    check((await route({ method: 'GET', query: { clientId: CLIENT_ID, download: '1' } })).code === 401, 'anonyme → 401');
    check((await route({ method: 'GET', who: 'other', query: { clientId: CLIENT_ID, download: '1' } })).code === 403, 'autre client → 403');
    const dl = await route({ method: 'GET', who: 'owner', query: { clientId: CLIENT_ID, download: '1' } });
    check(dl.code === 200 && dl.headers['content-type'] === 'application/pdf' && /attachment; filename="Contrat_Signe_ARTAUD_CONSEIL_SAS\.pdf"/.test(dl.headers['content-disposition'] || ''), 'titulaire → 200 application/pdf, nom de fichier');
    check(Buffer.isBuffer(dl.body) && dl.body.equals(sealedFromDb), 'contenu téléchargé = copie scellée (jamais regénéré)');
    const dlAdmin = await route({ method: 'GET', who: 'admin', query: { clientId: CLIENT_ID, download: '1' } });
    check(dlAdmin.code === 200 && Buffer.isBuffer(dlAdmin.body) && dlAdmin.body.equals(sealedFromDb), 'admin → même PDF');
    const sEnd = await route({ method: 'GET', who: 'owner', query: { clientId: CLIENT_ID } });
    check(sEnd.body?.signed === true && sEnd.body?.provider === 'firma' && sEnd.body?.hasStoredPdf === true && sEnd.body?.signerId === null, 'état final : signé via Firma, copie stockée, plus de lien de signature');
    if (Buffer.isBuffer(dl.body)) fs.writeFileSync(outFile('contrat-scelle.pdf'), dl.body);

    step('9. Date de « Fait à Toulouse, le » = jour de la signature (jamais la date de validation du dossier)');
    const dates = Buffer.isBuffer(sealedFromDb) ? await placeDates(sealedFromDb) : [];
    console.log(`  rendu Firma : ${dates.map((d) => `p.${d.page} « ${d.text || '(vide)'} »`).join(' · ')}`);
    const [yy, mm, dd] = DAY.split('-');
    const [sy, sm, sd] = SINCE.split('-');
    const sinceLong = new Date(`${SINCE}T12:00:00Z`).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/Paris' });
    const isToday = (text) => text.includes(yy) && (text.includes(`${dd}/${mm}`) || text.includes(`${mm}/${dd}`) || text.includes(`${yy}-${mm}-${dd}`)
        || new RegExp(`\\b${Number(dd)}\\b`).test(text));
    check(dates.length === dateFields.length, `${dates.length} ligne(s) « Fait à Toulouse, le » trouvée(s) dans le PDF scellé`);
    check(dates.length > 0 && dates.every((d) => isToday(d.text)), `date de signature (${DAY}) imprimée sur chaque ligne`);
    check(dates.every((d) => !d.text.includes(sinceLong) && !d.text.includes(`${sd}/${sm}/${sy}`)), `jamais la date de validation du dossier (${sinceLong})`);
} catch (err) {
    failures += 1;
    console.error(`\nÉchec : ${redact(err)}`);
} finally {
    if (requestId && !completed && !KEEP_REQUEST) {
        try {
            await firmaApi.getFirmaClient().cancel(requestId, 'Essai automatique interrompu');
            console.log('  demande de test annulée chez Firma (essai interrompu)');
        } catch (err) {
            console.error(`  annulation impossible : ${redact(err?.code || err?.message || err)}`);
        }
    }
    firmaApi.__setFirmaFetchForTests(null);
}

console.log(`\nAppels Firma (${firmaCalls.length}) :\n  ${firmaCalls.join('\n  ')}`);
console.log(`Captures : ${outFile('1-page-initiale.png')}, …-2-champs-remplis.png, …-3-signature-terminee.png`);
if (completed) console.log(`PDF scellé : ${outFile('contrat-scelle.pdf')}`);
console.log(failures ? `\n✗ ${failures} vérification(s) en échec.` : '\n✓ Parcours Firma complet : tout est vert.');
process.exit(failures ? 1 : 0);
