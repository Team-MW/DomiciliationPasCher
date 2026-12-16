// @vitest-environment node
/** Route /api/firma-signature : droits (titulaire / admin), lien secret, téléchargement du PDF scellé, codes de réponse. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createSqlJsConn } from './helpers/sqlJsConn.js';
import { createFirmaMock, MOCK_TEST_KEY } from './helpers/firmaMock.js';

const ext = vi.hoisted(() => ({ conn: null }));
vi.mock('../api/_db.js', () => ({ getDbConn: () => ext.conn }));
vi.mock('../api/_contract-pdf.js', async () => {
    const { buildAnchorTestPdf } = await import('./helpers/firmaMock.js');
    return { generateFirmaContractPdf: vi.fn(() => buildAnchorTestPdf({ pages: 4, signatures: 2 })) };
});
// L'email post_signature passe par deliverEmail : remplacé ici (aucun SMTP pendant les tests).
const mail = vi.hoisted(() => ({ sent: [] }));
vi.mock('../api/_email-core.js', async (importOriginal) => ({
    ...(await importOriginal()),
    deliverEmail: vi.fn(async (body, opts) => { mail.sent.push({ body, opts }); return { messageId: 'm' }; }),
}));

const { __setAuthVerifierForTests } = await import('../api/_auth.js');
const { __setFirmaFetchForTests, __resetFirmaCachesForTests } = await import('../api/_firma.js');
const { FIRMA_TABLES_SQLITE, __resetFirmaStoreForTests, mergeClientExtra } = await import('../api/_firma-store.js');
const handler = (await import('../api/firma-signature.js')).default;
const { config } = await import('../api/firma-signature.js');

const EXTRA = {
    prenom: 'Ada', nom: 'Test', nomSociete: 'ADA TEST SAS', qualite: 'Présidente', dateNaissance: '1990-05-12', lieuNaissance: 'Toulouse',
    nationalite: 'Française', adressePerso: '12 rue de l’Essai, 31000 Toulouse', offre: 'confort', frequence: 'mensuel', payment_status: 'paid',
};
const USERS = {
    owner: { userId: 'user_ada', email: 'ada@x.fr' },
    other: { userId: 'user_bob', email: 'bob@x.fr' },
    admin: { userId: 'user_admin', email: 'mwcrea.agency@gmail.com' },
};
let mock;

function mockRes() {
    const res = { statusCode: 200, headers: {}, body: undefined };
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (data) => { res.body = data; return res; };
    res.send = (data) => { res.body = data; return res; };
    res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; return res; };
    res.redirect = () => { throw new Error('redirect inattendu'); };
    return res;
}
async function call(who, method, { query = {}, body } = {}) {
    const res = mockRes();
    const headers = { host: 'site.test' };
    if (who) headers.authorization = `Bearer ${who}`;
    await handler({ method, headers, query, body }, res);
    return res;
}
const get = (who, query) => call(who, 'GET', { query });
const post = (who, body) => call(who, 'POST', { body });
const extraOf = async () => JSON.parse((await ext.conn.execute("SELECT extra_info FROM clients WHERE id = 'c1'")).rows[0].extra_info);

async function useMock(options = {}) {
    mock = createFirmaMock(options);
    __setFirmaFetchForTests(mock.fetch);
}

beforeEach(async () => {
    ext.conn = await createSqlJsConn();
    ext.conn.db.run(FIRMA_TABLES_SQLITE);
    mail.sent = [];
    process.env.VITE_ADMIN_EMAILS = 'mwcrea.agency@gmail.com';
    process.env.FIRMA_API_KEY = MOCK_TEST_KEY;
    __resetFirmaCachesForTests();
    __resetFirmaStoreForTests();
    __setAuthVerifierForTests(async (token) => USERS[token] || null);
    await useMock();
    for (const m of ['error', 'warn', 'log']) vi.spyOn(console, m).mockImplementation(() => {});
    await ext.conn.execute(
        "INSERT INTO clients (id, name, email, company, plan, status, since, clerkId, extra_info, address) VALUES ('c1', 'Ada Test', 'ada@x.fr', 'ADA TEST SAS', 'scan-plus', 'actif', '2026-12-01', 'user_ada', ?, '')",
        [JSON.stringify(EXTRA)],
    );
});
afterEach(() => {
    expect(mock.emailsThatWouldBeSent).toEqual([]);
    __setFirmaFetchForTests(null);
    __setAuthVerifierForTests(null);
    delete process.env.FIRMA_API_KEY;
    vi.useRealTimers();
    vi.restoreAllMocks();
});

/** Le titulaire démarre, signe chez Firma, puis la finalisation archive le PDF scellé. */
async function signedViaFirma() {
    const started = await post('owner', { action: 'start', clientId: 'c1', lang: 'fr' });
    expect(started.statusCode).toBe(200);
    const id = (await extraOf()).firma_request_id;
    mock.complete(id);
    const fin = await post('owner', { action: 'finalize', clientId: 'c1' });
    expect(fin.statusCode).toBe(200);
    return id;
}

describe('accès', () => {
    it('durée maximale 60 s ; PATCH → 405 ; sans clientId → 400 ; anonyme → 401 ; non titulaire → 403', async () => {
        expect(config).toEqual({ maxDuration: 60 });
        expect((await call(null, 'PATCH', { body: {} })).statusCode).toBe(405);
        expect((await get('owner', {})).statusCode).toBe(400);
        expect((await post('owner', { action: 'nimporte', clientId: 'c1' })).statusCode).toBe(400);
        expect((await get(null, { clientId: 'c1' })).statusCode).toBe(401);
        expect((await get('other', { clientId: 'c1' })).statusCode).toBe(403);
        expect((await get('other', { clientId: 'c1', download: '1' })).statusCode).toBe(403);
        expect((await post('other', { action: 'finalize', clientId: 'c1' })).statusCode).toBe(403);
        expect(mock.calls).toEqual([]);
    });

    it('état : le titulaire reçoit le lien secret ; l’admin non titulaire non, mais voit l’identifiant de la demande', async () => {
        const before = await get('owner', { clientId: 'c1' });
        expect(before.statusCode).toBe(200);
        expect(before.body).toMatchObject({ available: true, ready: true, request: null, signerId: null });
        const started = await post('owner', { action: 'start', clientId: 'c1', lang: 'ru' });
        expect(started.body).toMatchObject({ state: 'pending' });
        const extra = await extraOf();
        expect(extra).not.toHaveProperty('firma_signer_id'); // secret : table firma_signers, jamais extra_info
        extra.firma_signer_id = started.body.signerId;
        expect(extra.firma_signer_id).toMatch(/^[0-9a-f-]{36}$/);
        const owner = await get('owner', { clientId: 'c1' });
        expect(owner.body.signerId).toBe(extra.firma_signer_id);
        expect(owner.body.request).not.toHaveProperty('requestId');
        const admin = await get('admin', { clientId: 'c1' });
        expect(admin.statusCode).toBe(200);
        expect(admin.body.signerId).toBeNull();
        expect(admin.body.request.requestId).toBe(extra.firma_request_id);
        expect(JSON.stringify(admin.body)).not.toContain(extra.firma_signer_id);
    });

    it('démarrage par l’admin non titulaire → 403 ; nouvelle demande par le client → 403, par l’admin → 200 sans lien', async () => {
        const byAdmin = await post('admin', { action: 'start', clientId: 'c1' });
        expect(byAdmin.statusCode).toBe(403);
        expect(byAdmin.body.error).toBe('La signature se fait depuis l’espace du client.');
        await post('owner', { action: 'start', clientId: 'c1' });
        expect((await post('owner', { action: 'restart', clientId: 'c1' })).statusCode).toBe(403);
        const restart = await post('admin', { action: 'restart', clientId: 'c1' });
        expect(restart.statusCode).toBe(200);
        expect(restart.body).toEqual({ state: 'pending' });
    });

    it('erreur métier : statut et code transmis (champs manquants listés)', async () => {
        await mergeClientExtra(ext.conn, 'c1', { nationalite: '', qualite: '' });
        const res = await post('owner', { action: 'start', clientId: 'c1' });
        expect(res.statusCode).toBe(409);
        expect(res.body).toMatchObject({ code: 'LEGAL_FIELDS_MISSING', missing: ['nationalite', 'qualite'] });
    });
});

describe('finalisation', () => {
    it('pas encore signé : 202 pending après l’attente bornée ; sans demande : 409 NO_REQUEST', async () => {
        expect((await post('owner', { action: 'finalize', clientId: 'c1' })).body).toMatchObject({ code: 'NO_REQUEST' });
        await post('owner', { action: 'start', clientId: 'c1' });
        vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
        const pending = post('owner', { action: 'finalize', clientId: 'c1' });
        await vi.advanceTimersByTimeAsync(25_000);
        const res = await pending;
        expect(res.statusCode).toBe(202);
        expect(res.body).toEqual({ state: 'pending' });
    });

    it('signé : 200 completed + patch ; email post_signature avec le PDF ; autre mode → 409 MODE_MISMATCH', async () => {
        await post('owner', { action: 'start', clientId: 'c1' });
        const id = (await extraOf()).firma_request_id;
        mock.complete(id, { finishedOn: '2026-12-16T15:00:00.000Z' });
        const res = await post('admin', { action: 'finalize', clientId: 'c1' });
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({ state: 'completed', signedAt: '2026-12-16T15:00:00.000Z', patch: { contractSigned: true, contractSignedAt: '2026-12-16T15:00:00.000Z', contractSignedUrl: '#firma-contract', contract_signature_provider: 'firma' } });
        expect(mail.sent).toHaveLength(1);
        expect(mail.sent[0].opts).toMatchObject({ baseUrl: 'https://site.test', source: 'auto' });
        expect(mail.sent[0].opts.attachments[0].content.equals(mock.sealedPdf(id))).toBe(true);

        await mergeClientExtra(ext.conn, 'c1', { firma_mode: 'live' });
        expect((await post('owner', { action: 'finalize', clientId: 'c1' })).body).toMatchObject({ code: 'MODE_MISMATCH' });
    });
});

describe('téléchargement du PDF scellé', () => {
    it('non signé via Firma → 404 NO_SIGNED_PDF', async () => {
        const res = await get('owner', { clientId: 'c1', download: '1' });
        expect(res.statusCode).toBe(404);
        expect(res.body).toMatchObject({ code: 'NO_SIGNED_PDF' });
    });

    it('notre copie : application/pdf en pièce jointe, jamais en cache ; titulaire et admin', async () => {
        const id = await signedViaFirma();
        for (const who of ['owner', 'admin']) {
            const res = await get(who, { clientId: 'c1', download: '1' });
            expect(res.statusCode).toBe(200);
            expect(res.headers['content-type']).toBe('application/pdf');
            expect(res.headers['content-disposition']).toBe('attachment; filename="Contrat_Signe_ADA_TEST_SAS.pdf"');
            expect(res.headers['cache-control']).toBe('private, no-store');
            expect(Buffer.isBuffer(res.body) && res.body.equals(mock.sealedPdf(id))).toBe(true);
        }
    });

    it('copie absente → JSON { fallbackUrl } (lien Firma frais)', async () => {
        const id = await signedViaFirma();
        await ext.conn.execute('DELETE FROM firma_files');
        const res = await get('owner', { clientId: 'c1', download: '1' });
        expect(res.statusCode).toBe(200);
        expect(res.body).toMatchObject({ fallbackUrl: `https://files.mock/${id}.pdf` });
        expect(res.headers['cache-control']).toBe('private, no-store');
    });

    it('copie > 4,4 Mo (limite de réponse Vercel 4,5 Mo) → { fallbackUrl }', async () => {
        await useMock({ pdfSize: 4_500_000 });
        const id = await signedViaFirma();
        const res = await get('owner', { clientId: 'c1', download: '1' });
        expect(res.body).toMatchObject({ fallbackUrl: `https://files.mock/${id}.pdf` });
    });
});
