// @vitest-environment node
/**
 * SIGNATURE FIRMA, bout en bout, avec les VRAIS gestionnaires (api/firma-signature.js, api/firma-webhook.js,
 * api/cron/reminders.js), le VRAI PDF du contrat (api/_contract-pdf.js, jsPDF côté serveur) et une base SQL réelle
 * en mémoire. Firma est remplacé par le simulateur strict (tests/helpers/firmaMock.js : il refuse toute clé inconnue,
 * vérifie que les repères existent dans le PDF compressé, et note tout email que Firma enverrait).
 *
 * Récit : client validé → état → démarrage (repères + champ du sceau acceptés) → le client signe chez Firma →
 * webhook signé (HMAC) → finalisation : PDF scellé stocké en base, contrat signé, document, UN email avec le PDF →
 * téléchargement identique au PDF de Firma → rejeu du webhook, finalisation par le client, cron : aucun doublon.
 * Puis : webhook perdu rattrapé par le cron ; finalisation par le navigateur ; client déjà signé (ancien système) intact.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { createSqlJsConn } from '../helpers/sqlJsConn.js';
import { createFirmaMock, MOCK_TEST_KEY } from '../helpers/firmaMock.js';

// ───────────── services simulés ─────────────
const ext = vi.hoisted(() => ({ conn: null, outbox: [] }));
vi.mock('../../api/_db.js', () => ({ getDbConn: () => ext.conn }));
vi.mock('nodemailer', () => ({
    default: {
        createTransport: () => ({
            sendMail: async (mail) => {
                ext.outbox.push(mail);
                return { messageId: `<m${ext.outbox.length}@test>` };
            },
        }),
    },
}));
vi.mock('../../api/_stripe-client.js', () => ({
    getStripe: () => { throw new Error('Stripe non utilisé dans ce parcours'); },
}));
vi.mock('@clerk/backend', () => ({ createClerkClient: () => ({ users: { getUserList: async () => ({ data: [] }) } }), verifyToken: async () => ({}) }));

// ───────────── les vrais gestionnaires ─────────────
const { __setAuthVerifierForTests } = await import('../../api/_auth.js');
const firmaApi = await import('../../api/_firma.js');
const store = await import('../../api/_firma-store.js');
const firmaSignature = (await import('../../api/firma-signature.js')).default;
const firmaWebhook = (await import('../../api/firma-webhook.js')).default;
const cron = (await import('../../api/cron/reminders.js')).default;
const { getContractLegalFields } = await import('../../src/utils/contractLegalFields.js');
const { CONTRACT_VERSION } = await import('../../shared/contract.js');
const { FIRMA_DOC_URL, FIRMA_ANCHOR_CLIENT_SIGNATURE, FIRMA_ANCHOR_CLIENT_INITIALS, FIRMA_ANCHOR_CLIENT_DATE } = await import('../../shared/firmaContract.js');

// ───────────── utilitaires ─────────────
const ADMIN = { userId: 'user_admin', email: 'mwcrea.agency@gmail.com' };
const USERS = {
    admin: ADMIN,
    user_ada: { userId: 'user_ada', email: 'ada.lovelace@client.fr' },
    user_bob: { userId: 'user_bob', email: 'bob.martin@client.fr' },
    user_cleo: { userId: 'user_cleo', email: 'cleo.durand@client.fr' },
    user_old: { userId: 'user_old', email: 'ancien.client@client.fr' },
};
const WEBHOOK_SECRET = 'e7'.repeat(32);
const WORKSPACE = 'ws-mock';
const SEAL = { id: 'seal-ws-1', companies_workspaces_id: WORKSPACE, is_default: true, revoked_on: null, deleted: false, display_name: 'CASSIN LUDOVIC' };
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

const mockRes = () => {
    const r = { code: 200, body: null, headers: {} };
    r.status = (c) => { r.code = c; return r; };
    r.json = (b) => { r.body = b; return r; };
    r.send = (b) => { r.body = b; return r; };
    r.setHeader = (k, v) => { r.headers[String(k).toLowerCase()] = v; return r; };
    r.redirect = (c, u) => { r.code = c; r.headers.location = u; return r; };
    r.end = (b) => { if (b !== undefined) r.body = b; return r; };
    return r;
};
const api = async (handler, { method = 'POST', who, body, query = {}, headers = {} } = {}) => {
    const res = mockRes();
    await handler({ method, headers: { host: 'site.test', ...(who ? { authorization: `Bearer ${who}` } : {}), ...headers }, body, query }, res);
    return res;
};
const signature = (who, clientId) => api(firmaSignature, { method: 'GET', who, query: { clientId } });
const start = (who, clientId) => api(firmaSignature, { who, body: { action: 'start', clientId, lang: 'fr' } });
const finalize = (who, clientId) => api(firmaSignature, { who, body: { action: 'finalize', clientId } });
const download = (who, clientId) => api(firmaSignature, { method: 'GET', who, query: { clientId, download: '1' } });

/** Livraison du webhook telle que Vercel la transmet (flux brut + en-têtes Firma signés). */
async function deliverWebhook(evt, { secret = WEBHOOK_SECRET, delivery = `dlv_${evt.id}` } = {}) {
    const raw = Buffer.from(JSON.stringify(evt));
    const t = Math.floor(Date.now() / 1000);
    const v1 = crypto.createHmac('sha256', secret).update(Buffer.concat([Buffer.from(`${t}.`), raw])).digest('hex');
    const req = Readable.from([raw]);
    req.method = 'POST';
    req.headers = { host: 'www.domiciliation-pas-cher.com', 'content-type': 'application/json', 'x-firma-signature': `t=${t},v1=${v1}`, 'x-firma-event': evt.type, 'x-firma-delivery': delivery };
    req.query = {};
    const res = mockRes();
    await firmaWebhook(req, res);
    return res;
}
const completedEvent = (requestId, id = `evt_${crypto.randomUUID()}`) => ({
    id, type: 'signing_request.completed', created_at: new Date().toISOString(), workspace_id: WORKSPACE,
    data: { signing_request: { id: requestId, name: 'Contrat de domiciliation', test: true }, recipients: [] },
});
/**
 * Passage du cron à 2 h UTC (3 h ou 4 h à Paris) : ni récap courrier, ni passage quotidien (Stripe, relances) ;
 * seul le rattrapage Firma, qui tourne à chaque heure, a du travail. Heure fixée pour un résultat déterministe.
 */
const runCron = async () => {
    const at = new Date();
    at.setUTCHours(2, 0, 0, 0);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(at);
    try {
        return await api(cron, { method: 'GET', headers: { authorization: 'Bearer cron-secret' } });
    } finally {
        vi.useRealTimers();
    }
};

const rows = (sql, p = []) => ext.conn.all(sql, p);
const extraOf = (id) => JSON.parse(rows('SELECT extra_info FROM clients WHERE id = ?', [id])[0].extra_info);
const mailsTo = (email) => ext.outbox.filter((m) => String(m.to).toLowerCase() === email);

const LEGAL = {
    nomSociete: 'ADA CONSEIL SAS', siren: '123456789', villeRcs: 'Toulouse', formeJuridique: 'SAS', qualite: 'Présidente',
    dateNaissance: '1990-05-12', lieuNaissance: 'Toulouse', nationalite: 'Française', adressePerso: '12 rue de l’Essai, 31000 Toulouse',
    offre: 'confort', frequence: 'mensuel', grille_tarifaire: '2026-11', payment_status: 'paid',
};
async function addClient(id, { user, name, company, extra = {} }) {
    const [prenom, nom] = name.split(' ');
    await ext.conn.execute(
        'INSERT INTO clients (id, name, email, company, city, plan, status, since, renewal, clerkId, clerkStatus, address, phone, extra_info) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [id, name, USERS[user].email, company, 'Toulouse', 'Confort', 'actif', '2026-12-01', '', USERS[user].userId, 'linked', '', '0600000000',
            JSON.stringify({ ...LEGAL, prenom, nom, nomSociete: company, ...extra })],
    );
}

let firma;
const state = {};

beforeAll(async () => {
    ext.conn = await createSqlJsConn();
    ext.conn.db.run(store.FIRMA_TABLES_SQLITE);
    for (const [k, v] of Object.entries({
        SMTP_HOST: 'smtp.test', SMTP_PORT: '465', SMTP_USER: 'site@test.fr', SMTP_PASS: 'abcdabcdabcdabcd',
        CRON_SECRET: 'cron-secret', CLERK_SECRET_KEY: 'sk_test_x', VITE_ADMIN_EMAILS: ADMIN.email,
        PUBLIC_SITE_URL: 'https://www.domiciliation-pas-cher.com',
        FIRMA_API_KEY: MOCK_TEST_KEY, FIRMA_WORKSPACE_ID: WORKSPACE, FIRMA_WEBHOOK_SECRET: WEBHOOK_SECRET,
    })) vi.stubEnv(k, v);
    firma = createFirmaMock({ seals: [SEAL], workspaceId: WORKSPACE });
    firmaApi.__resetFirmaCachesForTests?.();
    store.__resetFirmaStoreForTests?.();
    firmaApi.__setFirmaFetchForTests(firma.fetch);
    __setAuthVerifierForTests(async (token) => USERS[token] || null);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await addClient('cli_ada', { user: 'user_ada', name: 'Ada Lovelace', company: 'ADA CONSEIL SAS' });
    await addClient('cli_bob', { user: 'user_bob', name: 'Bob Martin', company: 'BOB SARL' });
    await addClient('cli_cleo', { user: 'user_cleo', name: 'Cléo Durand', company: 'CLEO SCI' });
    // Ancien système : contrat signé dans le navigateur (image de signature), à ne JAMAIS toucher.
    await addClient('cli_old', {
        user: 'user_old', name: 'Ancien Client', company: 'ANCIENNE SARL',
        extra: { contractSigned: true, contractSignedAt: '2026-11-20T10:00:00.000Z', contractSignatureUrl: PNG, contractSignedUrl: '#local-signature', contract_version: CONTRACT_VERSION },
    });
    state.oldExtraRaw = rows("SELECT extra_info FROM clients WHERE id = 'cli_old'")[0].extra_info;
    for (const id of ['cli_ada', 'cli_bob', 'cli_cleo']) {
        const [row] = rows('SELECT * FROM clients WHERE id = ?', [id]);
        expect(getContractLegalFields(row).missing, id).toEqual([]);
    }
});

afterAll(() => {
    firmaApi.__setFirmaFetchForTests(null);
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
});

// ═════════════════════════ 1. PARCOURS NOMINAL (webhook) ═════════════════════════
describe('1. Signature Firma : parcours complet par le webhook', () => {
    it('état : Firma disponible et prêt (sceau par défaut de l’espace), contrat non signé', async () => {
        const r = await signature('user_ada', 'cli_ada');
        expect(r.code).toBe(200);
        expect(r.body).toMatchObject({ available: true, ready: true, mode: 'test', signed: false, request: null, signerId: null });
    });

    it('un autre client ne voit pas cet état ; l’admin ne peut pas démarrer à la place du client', async () => {
        expect((await signature('user_bob', 'cli_ada')).code).toBe(403);
        expect((await signature(null, 'cli_ada')).code).toBe(401);
        expect((await start('admin', 'cli_ada')).code).toBe(403);
    });

    it('démarrage : vrai PDF accepté par le simulateur strict (repères trouvés, champ du sceau sur la bonne page), aucun email Firma', async () => {
        const r = await start('user_ada', 'cli_ada');
        expect(r.code).toBe(200);
        expect(r.body.state).toBe('pending');
        expect(r.body.signerId).toMatch(/^[0-9a-f-]{36}$/);
        state.adaSigner = r.body.signerId;

        const creates = firma.calls.filter((c) => c.method === 'POST' && c.path === '/signing-requests');
        expect(creates).toHaveLength(1);
        const body = creates[0].body;
        expect(body.document).toMatch(/^<base64 \d+ chars>$/);
        expect(body.anchor_tags.map((a) => a.anchor_string)).toEqual([FIRMA_ANCHOR_CLIENT_SIGNATURE, FIRMA_ANCHOR_CLIENT_INITIALS, FIRMA_ANCHOR_CLIENT_DATE]);
        // Non obligatoire : obligatoire + non modifiable = vide à l'envoi, refusé par le vrai Firma (400).
        expect(body.anchor_tags[2]).toMatchObject({ type: 'date', required: false, read_only: true, date_signing_default: true });
        expect(body.seal_participants).toEqual([{ temp_id: 'seal-1', order: 2 }]);
        expect(body.fields).toHaveLength(1);
        expect(body.fields[0]).toMatchObject({ type: 'stamp', seal_participant_temp_id: 'seal-1' });
        expect(body.recipients).toHaveLength(1);
        expect(body.recipients[0]).toMatchObject({ email: 'ada.lovelace@client.fr', designation: 'Signer', order: 1 });
        expect(body.settings).toMatchObject({ send_signing_email: false, send_finish_email: false, send_expiration_email: false, send_cancellation_email: false, require_otp_verification: false });

        const [request] = [...firma.requests.values()];
        state.adaRequest = request.id;
        // Champs posés par Firma : une signature par emplacement, un paraphe par page, le tampon sur la page de signature.
        expect(request.fields.filter((f) => f.type === 'initial')).toHaveLength(request.pageCount);
        expect(request.fields.filter((f) => f.type === 'signature').length).toBeGreaterThanOrEqual(2);
        // « Fait à Toulouse, le … » : une date de signature à côté de chaque signature (jamais la date de validation).
        expect(request.fields.filter((f) => f.type === 'date')).toHaveLength(request.fields.filter((f) => f.type === 'signature').length);
        expect(request.fields.find((f) => f.type === 'stamp').page_number).toBeLessThanOrEqual(request.pageCount);
        expect(request.status.sent).toBe(true);

        const extra = extraOf('cli_ada');
        expect(extra).toMatchObject({ firma_request_id: request.id, firma_mode: 'test', firma_status: 'sent', firma_seal: true });
        expect(extra.contractSigned).toBeUndefined();
        expect(firma.emailsThatWouldBeSent).toEqual([]);
    });

    it('2e clic « Signer » : même lien de signature, aucune nouvelle demande (aucun crédit consommé)', async () => {
        const r = await start('user_ada', 'cli_ada');
        expect(r.body).toMatchObject({ state: 'pending', signerId: state.adaSigner });
        expect(firma.calls.filter((c) => c.method === 'POST' && c.path === '/signing-requests')).toHaveLength(1);
        const st = await signature('user_ada', 'cli_ada');
        expect(st.body.signerId).toBe(state.adaSigner); // le titulaire seulement
        expect((await signature('admin', 'cli_ada')).body.signerId).toBeNull();
    });

    it('le client signe chez Firma ; le webhook signé finalise : PDF scellé en base, contrat signé, document, UN email avec le PDF', async () => {
        firma.complete(state.adaRequest, { finishedOn: '2026-12-16T09:30:00.000Z' });
        const res = await deliverWebhook(completedEvent(state.adaRequest, 'evt_ada_1'));
        expect(res.code).toBe(200);
        expect(res.body).toMatchObject({ received: true, state: 'completed' });

        const extra = extraOf('cli_ada');
        expect(extra).toMatchObject({
            contractSigned: true, contractSignedAt: '2026-12-16T09:30:00.000Z', contractSignedUrl: FIRMA_DOC_URL,
            contract_signature_provider: 'firma', contract_version: CONTRACT_VERSION, firma_status: 'completed',
        });
        expect(extra.contractSignatureUrl).toBeUndefined();
        expect(extra.firma_archived_at).toBeTruthy();
        expect(extra.firma_email_sent_at).toBeTruthy();
        expect(extra.contract_snapshot).toBeTruthy();

        const sealed = firma.sealedPdf(state.adaRequest);
        const parts = rows('SELECT part, parts, byte_size, sha256 FROM firma_files WHERE request_id = ? ORDER BY part', [state.adaRequest]);
        expect(parts.length).toBe(Math.ceil(sealed.toString('base64').length / 1_000_000));
        expect(Number(parts[0].byte_size)).toBe(sealed.length);
        expect(parts[0].sha256).toBe(crypto.createHash('sha256').update(sealed).digest('hex'));
        expect(extra.firma_pdf_sha256).toBe(parts[0].sha256);

        const docs = rows('SELECT name, url, owner, folder FROM documents WHERE clientId = ? AND url = ?', ['cli_ada', FIRMA_DOC_URL]);
        expect(docs).toHaveLength(1);
        expect(docs[0]).toMatchObject({ owner: 'client', folder: 'Contrats' });

        const mails = mailsTo('ada.lovelace@client.fr');
        expect(mails).toHaveLength(1);
        expect(mails[0].subject).toBe('Votre contrat de domiciliation est signé');
        expect(mails[0].text).toContain('Vous le trouverez en pièce jointe (PDF scellé, avec son certificat de signature)');
        expect(mails[0].attachments).toHaveLength(1);
        expect(mails[0].attachments[0]).toMatchObject({ filename: 'Contrat_de_domiciliation_signe.pdf', contentType: 'application/pdf' });
        expect(Buffer.compare(Buffer.from(mails[0].attachments[0].content), sealed)).toBe(0);
        // Historique : l'email est journalisé, sans son contenu binaire.
        const logs = rows("SELECT type, status, body_text FROM email_logs WHERE client_email = 'ada.lovelace@client.fr'");
        expect(logs).toEqual([expect.objectContaining({ type: 'post_signature', status: 'sent' })]);
        expect(logs[0].body_text).not.toContain(sealed.toString('base64').slice(0, 200));
        expect(firma.emailsThatWouldBeSent).toEqual([]);
    });

    it('téléchargement : le titulaire et l’admin reçoivent EXACTEMENT le PDF de Firma ; un autre client non', async () => {
        const sealed = firma.sealedPdf(state.adaRequest);
        for (const who of ['user_ada', 'admin']) {
            const r = await download(who, 'cli_ada');
            expect(r.code, who).toBe(200);
            expect(String(r.headers['content-type'])).toContain('application/pdf');
            expect(String(r.headers['content-disposition'])).toMatch(/^attachment; filename="Contrat_Signe_[A-Za-z0-9_-]+\.pdf"$/);
            expect(Buffer.compare(Buffer.from(r.body), sealed), who).toBe(0);
        }
        expect((await download('user_bob', 'cli_ada')).code).toBe(403);
    });

    it('état après signature : signé via Firma, PDF stocké, plus de lien de signature', async () => {
        const r = await signature('user_ada', 'cli_ada');
        expect(r.body).toMatchObject({ signed: true, provider: 'firma', hasStoredPdf: true, signerId: null });
        expect(r.body.request).toMatchObject({ status: 'completed', archiving: false, sealed: true });
    });

    it('rejeu : même webhook, autre livraison, finalisation par le navigateur, cron → aucun doublon', async () => {
        const beforeMails = ext.outbox.length;
        const again = await deliverWebhook(completedEvent(state.adaRequest, 'evt_ada_1'));
        expect(again.body).toMatchObject({ duplicate: true });
        const other = await deliverWebhook(completedEvent(state.adaRequest, 'evt_ada_2'));
        expect(other.code).toBe(200);
        const fin = await finalize('user_ada', 'cli_ada');
        expect(fin.code).toBe(200);
        expect(fin.body).toMatchObject({ state: 'completed', patch: { contractSigned: true, contractSignedUrl: FIRMA_DOC_URL } });
        const c = await runCron();
        expect(c.code).toBe(200);
        expect(c.body.firma).toMatchObject({ errors: 0 });
        expect(ext.outbox.length).toBe(beforeMails);
        expect(rows('SELECT id FROM documents WHERE clientId = ? AND url = ?', ['cli_ada', FIRMA_DOC_URL])).toHaveLength(1);
        expect(new Set(rows('SELECT request_id FROM firma_files').map((r) => r.request_id))).toEqual(new Set([state.adaRequest]));
    });

    it('démarrer à nouveau après signature : refusé (ALREADY_SIGNED), aucune demande créée', async () => {
        const creates = firma.calls.filter((c) => c.method === 'POST' && c.path === '/signing-requests').length;
        const r = await start('user_ada', 'cli_ada');
        expect(r.code).toBe(409);
        expect(r.body.code).toBe('ALREADY_SIGNED');
        expect(firma.calls.filter((c) => c.method === 'POST' && c.path === '/signing-requests')).toHaveLength(creates);
    });
});

// ═════════════════════════ 2. WEBHOOK PERDU / NAVIGATEUR ═════════════════════════
describe('2. Webhook perdu : rattrapé par le cron ; finalisation par le navigateur', () => {
    it('webhook jamais reçu : le cron horaire finalise et envoie l’email une seule fois', async () => {
        const r = await start('user_bob', 'cli_bob');
        expect(r.code).toBe(200);
        const requestId = extraOf('cli_bob').firma_request_id;
        // Pas encore signé : le cron vérifie sans rien écrire.
        const idle = await runCron();
        expect(idle.code).toBe(200);
        expect(extraOf('cli_bob').contractSigned).toBeUndefined();

        firma.complete(requestId);
        const c = await runCron();
        expect(c.code).toBe(200);
        expect(c.body.firma).toMatchObject({ completed: 1, errors: 0 });
        expect(extraOf('cli_bob')).toMatchObject({ contractSigned: true, contract_signature_provider: 'firma', firma_status: 'completed' });
        expect(mailsTo('bob.martin@client.fr')).toHaveLength(1);
        expect(mailsTo('bob.martin@client.fr')[0].attachments).toHaveLength(1);

        await runCron();
        const late = await deliverWebhook(completedEvent(requestId));
        expect(late.code).toBe(200);
        expect(mailsTo('bob.martin@client.fr')).toHaveLength(1);
    });

    it('le navigateur reçoit « signing.completed » : sa finalisation suffit, le webhook arrivé ensuite ne refait rien', async () => {
        const r = await start('user_cleo', 'cli_cleo');
        const requestId = extraOf('cli_cleo').firma_request_id;
        expect(r.body.signerId).toMatch(/^[0-9a-f-]{36}$/);
        expect(extraOf('cli_cleo')).not.toHaveProperty('firma_signer_id');
        expect(rows('SELECT signer_id FROM firma_signers WHERE request_id = ?', [requestId])[0].signer_id).toBe(r.body.signerId);
        firma.complete(requestId);
        const fin = await finalize('user_cleo', 'cli_cleo');
        expect(fin.code).toBe(200);
        expect(fin.body.state).toBe('completed');
        expect(mailsTo('cleo.durand@client.fr')).toHaveLength(1);
        const hook = await deliverWebhook(completedEvent(requestId));
        expect(hook.code).toBe(200);
        expect(mailsTo('cleo.durand@client.fr')).toHaveLength(1);
        expect(rows('SELECT id FROM documents WHERE clientId = ? AND url = ?', ['cli_cleo', FIRMA_DOC_URL])).toHaveLength(1);
    });

    it('webhook mal signé ou d’un autre mode : refusé ou ignoré, rien ne change', async () => {
        const before = ext.outbox.length;
        const forged = await deliverWebhook(completedEvent(extraOf('cli_cleo').firma_request_id), { secret: 'f0'.repeat(32) });
        expect(forged.code).toBe(401);
        const live = completedEvent(extraOf('cli_cleo').firma_request_id);
        live.data.signing_request.test = false;
        expect((await deliverWebhook(live)).body).toMatchObject({ ignored: 'mode' });
        expect(ext.outbox.length).toBe(before);
    });
});

// ═════════════════════════ 3. ANCIEN SYSTÈME ═════════════════════════
describe('3. Contrat déjà signé avec l’ancien système : jamais touché', () => {
    it('état « signé (ancien système) », démarrage refusé, aucun appel d’écriture à Firma, fiche identique', async () => {
        const writesBefore = firma.writeCalls().length;
        const st = await signature('user_old', 'cli_old');
        expect(st.code).toBe(200);
        expect(st.body).toMatchObject({ signed: true, provider: 'legacy', request: null, signerId: null, hasStoredPdf: false });
        const r = await start('user_old', 'cli_old');
        expect(r.code).toBe(409);
        expect(r.body.code).toBe('ALREADY_SIGNED');
        expect((await download('user_old', 'cli_old')).code).toBe(404);
        await runCron();
        expect(firma.writeCalls().length).toBe(writesBefore);
        expect(rows("SELECT extra_info FROM clients WHERE id = 'cli_old'")[0].extra_info).toBe(state.oldExtraRaw);
        expect(rows("SELECT id FROM documents WHERE clientId = 'cli_old'")).toEqual([]);
        expect(mailsTo('ancien.client@client.fr')).toEqual([]);
    });

    it('bilan : aucun email Firma, un seul email « contrat signé » par client Firma', () => {
        expect(firma.emailsThatWouldBeSent).toEqual([]);
        for (const email of ['ada.lovelace@client.fr', 'bob.martin@client.fr', 'cleo.durand@client.fr']) {
            expect(mailsTo(email).filter((m) => m.subject === 'Votre contrat de domiciliation est signé'), email).toHaveLength(1);
        }
    });
});
