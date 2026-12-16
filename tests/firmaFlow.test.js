// @vitest-environment node
/**
 * Parcours de signature Firma (api/_firma-flow.js) sur une vraie base SQLite (sql.js) et le simulateur Firma STRICT.
 * Le PDF du contrat est remplacé par un petit PDF non compressé contenant les deux repères (api/_contract-pdf.js simulé).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import { createSqlJsConn } from './helpers/sqlJsConn.js';
import { createFirmaMock, MOCK_TEST_KEY } from './helpers/firmaMock.js';

vi.mock('../api/_contract-pdf.js', async () => {
    const { buildAnchorTestPdf } = await import('./helpers/firmaMock.js');
    return { generateFirmaContractPdf: vi.fn(() => buildAnchorTestPdf({ pages: 4, signatures: 2 })) };
});

const { __setFirmaFetchForTests, __resetFirmaCachesForTests } = await import('../api/_firma.js');
const { FIRMA_TABLES_SQLITE, __resetFirmaStoreForTests, loadSealedPdf, mergeClientExtra } = await import('../api/_firma-store.js');
const flow = await import('../api/_firma-flow.js');
const { generateFirmaContractPdf } = await import('../api/_contract-pdf.js');
const { CONTRACT_VERSION, CONTRACT_REVISION } = await import('../shared/contract.js');

const LIVE_KEY = 'firma_live_mock_key_not_real';
const VALID_EXTRA = {
    prenom: 'Ada', nom: 'Test', nomSociete: 'ADA TEST SAS', siren: '123456789', villeRcs: 'Toulouse', formeJuridique: 'SAS', qualite: 'Présidente',
    dateNaissance: '1990-05-12', lieuNaissance: 'Toulouse', nationalite: 'Française', adressePerso: '12 rue de l’Essai, 31000 Toulouse',
    offre: 'confort', frequence: 'mensuel', grille_tarifaire: '2026-11', payment_status: 'paid', stripe_customer_id: 'cus_KEEP',
};
const DEFAULT_SEAL = { id: 'seal-default', companies_workspaces_id: 'ws-mock', is_default: 1, deleted: 0, revoked_on: null };

let conn;
let mock;
let sendEmail;

function useMock(options = {}, key = MOCK_TEST_KEY) {
    mock = createFirmaMock({ key, ...options });
    process.env.FIRMA_API_KEY = key;
    __setFirmaFetchForTests(mock.fetch);
    return mock;
}

async function insertClient({ id = 'c1', status = 'actif', extra = VALID_EXTRA, email = 'ada@x.fr' } = {}) {
    await conn.execute(
        "INSERT INTO clients (id, name, email, company, city, plan, status, since, renewal, clerkId, clerkStatus, extra_info, address, phone) VALUES (?, 'Ada Test', ?, 'ADA TEST SAS', 'Toulouse', 'scan-plus', ?, '2026-12-01', '2027-12-01', 'user_ada', 'actif', ?, '', '')",
        [id, email, status, JSON.stringify(extra)],
    );
}
const extraOf = async (id = 'c1') => JSON.parse((await conn.execute('SELECT extra_info FROM clients WHERE id = ?', [id])).rows[0].extra_info);
/** Identifiant du signataire (secret) : table firma_signers, jamais extra_info. */
const signerInDb = async (id = 'c1') => {
    const requestId = (await extraOf(id)).firma_request_id;
    return (await conn.execute('SELECT signer_id FROM firma_signers WHERE request_id = ? AND client_id = ?', [requestId, id])).rows[0]?.signer_id;
};
const start = (over = {}) => flow.startFirmaSignature({ conn, clientId: 'c1', lang: 'fr', sendEmail, baseUrl: 'https://site.test', ...over });
const finalize = (over = {}) => flow.finalizeFirmaSignature({ conn, clientId: 'c1', source: 'client', waitMs: 0, baseUrl: 'https://site.test', sendEmail, ...over });
const creates = () => mock.calls.filter((c) => c.method === 'POST' && c.path === '/signing-requests');
const sends = () => mock.calls.filter((c) => c.path.endsWith('/send'));
const rejection = (promise) => promise.then(() => { throw new Error('aurait dû échouer'); }, (err) => err);

beforeEach(async () => {
    conn = await createSqlJsConn();
    conn.db.run(FIRMA_TABLES_SQLITE);
    __resetFirmaCachesForTests();
    __resetFirmaStoreForTests();
    delete process.env.VERCEL_ENV;
    process.env.FIRMA_WORKSPACE_ID = 'ws-mock';
    sendEmail = vi.fn(async () => ({ messageId: 'm1' }));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    useMock();
});
afterEach(() => {
    // D1/D3 : aucun email Firma, aucun OTP, aucune copie, quel que soit le scénario.
    expect(mock.emailsThatWouldBeSent).toEqual([]);
    __setFirmaFetchForTests(null);
    delete process.env.FIRMA_API_KEY;
    delete process.env.FIRMA_WORKSPACE_ID;
    vi.restoreAllMocks();
});

describe('démarrage : mêmes règles qu’aujourd’hui, vérifiées côté serveur', () => {
    it.each([
        ['demande d’inscription (pas encore un dossier)', async () => conn.execute("INSERT INTO demandes (id, clientName, email, status) VALUES ('c1', 'Ada', 'ada@x.fr', 'en_attente')"), 409, 'DOSSIER_NOT_VALIDATED'],
        ['dossier en attente de validation', () => insertClient({ status: 'en_attente_validation' }), 409, 'DOSSIER_NOT_VALIDATED'],
        ['premier paiement non encaissé', () => insertClient({ extra: { ...VALID_EXTRA, payment_status: 'pending' } }), 409, 'FIRST_PAYMENT_PENDING'],
        ['champs légaux manquants', () => insertClient({ extra: { ...VALID_EXTRA, nationalite: '' } }), 409, 'LEGAL_FIELDS_MISSING'],
        ['contrat déjà signé (ancien système)', () => insertClient({ extra: { ...VALID_EXTRA, contractSigned: true, contractSignedUrl: '#local-signature' } }), 409, 'ALREADY_SIGNED'],
        ['dossier inexistant', async () => {}, 404, 'NOT_FOUND'],
    ])('%s → refus, aucun appel Firma', async (_label, setup, status, code) => {
        await setup();
        const err = await rejection(start());
        expect(err).toMatchObject({ status, code });
        if (code === 'LEGAL_FIELDS_MISSING') expect(err.details.missing).toContain('nationalite');
        expect(mock.calls).toEqual([]);
    });

    it('Firma non configuré (pas de FIRMA_API_KEY) → FIRMA_UNAVAILABLE', async () => {
        await insertClient();
        delete process.env.FIRMA_API_KEY;
        expect(await rejection(start())).toMatchObject({ status: 409, code: 'FIRMA_UNAVAILABLE' });
        expect(mock.calls).toEqual([]);
    });
});

describe('sceau d’organisation (D2)', () => {
    it('clé LIVE sans sceau par défaut de l’espace : 503 SEAL_MISSING et AUCUNE écriture chez Firma', async () => {
        useMock({ seals: [{ ...DEFAULT_SEAL, companies_workspaces_id: null }] }, LIVE_KEY);
        await insertClient();
        const err = await rejection(start());
        expect(err).toMatchObject({ status: 503, code: 'SEAL_MISSING' });
        expect(err.message).toMatch(/CASSIN LUDOVIC/);
        expect(mock.writeCalls()).toEqual([]);
        expect(await extraOf()).not.toHaveProperty('firma_request_id');
    });

    it('clé LIVE avec sceau par défaut : demande avec participant sceau d’ordre 2 et champ « stamp »', async () => {
        useMock({ seals: [DEFAULT_SEAL] }, LIVE_KEY);
        await insertClient();
        const res = await start();
        expect(res.state).toBe('pending');
        const body = creates()[0].body;
        expect(body.seal_participants).toEqual([{ temp_id: 'seal-1', order: 2 }]);
        expect(body.fields).toEqual([expect.objectContaining({ type: 'stamp', seal_participant_temp_id: 'seal-1', page_number: 3 })]);
        expect(await extraOf()).toMatchObject({ firma_mode: 'live', firma_seal: true, firma_status: 'sent' });
    });

    it('clé de TEST sans sceau : le client signe seul (avertissement), pas de sceau dans la demande', async () => {
        await insertClient();
        const res = await start();
        expect(res).toMatchObject({ state: 'pending' });
        expect(console.warn).toHaveBeenCalledWith('[firma] mode test sans sceau : contrat signé par le client seul');
        const body = creates()[0].body;
        expect(body).not.toHaveProperty('seal_participants');
        expect(body).not.toHaveProperty('fields');
        expect(await extraOf()).toMatchObject({ firma_mode: 'test', firma_seal: false });
    });
});

describe('une seule demande active par client', () => {
    it('crée, envoie et enregistre les clés serveur ; le lien secret n’est jamais journalisé', async () => {
        await insertClient();
        const res = await start();
        const extra = await extraOf();
        const signer = await signerInDb();
        expect(res).toEqual({ state: 'pending', signerId: signer, expiresAt: extra.firma_expires_at });
        expect(extra).toMatchObject({ firma_status: 'sent', firma_mode: 'test', stripe_customer_id: 'cus_KEEP' });
        expect(signer).toMatch(/^[0-9a-f-]{36}$/);
        // Jamais dans extra_info (lu par l'admin, les listes, les exports).
        expect(extra).not.toHaveProperty('firma_signer_id');
        expect(JSON.stringify(extra)).not.toContain(signer);
        expect(extra.firma_contract_snapshot).toMatchObject({ client: { company: 'ADA TEST SAS', plan: 'scan-plus' }, extra: { frequence: 'mensuel' } });
        expect(Date.parse(extra.firma_expires_at) - Date.parse(extra.firma_sent_at)).toBe(720 * 3_600_000);
        expect(generateFirmaContractPdf).toHaveBeenCalledWith(expect.objectContaining({ id: 'c1' }), expect.objectContaining({ siren: '123456789' }));
        const logged = [console.error, console.warn, console.log].flatMap((fn) => fn.mock.calls.flat()).join(' ');
        expect(logged).not.toContain(signer);
    });

    it('second démarrage : même lien, aucune nouvelle enveloppe (aucun crédit de plus)', async () => {
        await insertClient();
        const first = await start();
        const second = await start();
        expect(second.signerId).toBe(first.signerId);
        expect(creates()).toHaveLength(1);
        expect(sends()).toHaveLength(1);
    });

    it('double clic simultané (Promise.all) : exactement UNE création', async () => {
        await insertClient();
        const results = await Promise.allSettled([start(), start()]);
        expect(creates()).toHaveLength(1);
        expect(results.filter((r) => r.status === 'fulfilled').length).toBeGreaterThanOrEqual(1);
        for (const r of results) if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'START_IN_PROGRESS' });
    });

    it('données du contrat modifiées : l’ancienne demande est annulée, une nouvelle est créée', async () => {
        await insertClient();
        const first = await start();
        const oldId = (await extraOf()).firma_request_id;
        await mergeClientExtra(conn, 'c1', { frequence: 'annuel' });
        const second = await start();
        expect(second.signerId).not.toBe(first.signerId);
        expect(creates()).toHaveLength(2);
        const cancel = mock.calls.find((c) => c.path.endsWith('/cancel'));
        expect(cancel).toMatchObject({ path: `/signing-requests/${oldId}/cancel`, body: { reason: 'Données du contrat modifiées', notify_signers: false } });
        expect(mock.requests.get(oldId).status.cancelled).toBe(true);
        expect((await extraOf()).firma_previous_ids).toEqual([oldId]);
    });

    it('demande expirée : nouvelle demande, l’ancienne gardée dans firma_previous_ids (sans annulation)', async () => {
        await insertClient();
        await start();
        const oldId = (await extraOf()).firma_request_id;
        mock.expire(oldId);
        await start();
        const extra = await extraOf();
        expect(extra.firma_request_id).not.toBe(oldId);
        expect(extra.firma_previous_ids[0]).toBe(oldId);
        expect(mock.calls.some((c) => c.path.endsWith('/cancel'))).toBe(false);
    });

    it('envoi en panne : brouillon gardé, le démarrage suivant le renvoie (pas de nouvelle création)', async () => {
        await insertClient();
        mock.failNext(/\/send$/, { network: true });
        expect(await rejection(start())).toMatchObject({ status: 503, code: 'FIRMA_DOWN' });
        expect(await extraOf()).toMatchObject({ firma_status: 'draft', firma_last_error: 'FIRMA_DOWN' });
        const res = await start();
        expect(res.state).toBe('pending');
        expect(res.signerId).toBe(await signerInDb());
        expect(creates()).toHaveLength(1);
        expect(sends()).toHaveLength(2);
        expect(await extraOf()).not.toHaveProperty('firma_last_error');
    });

    it('envoi refusé faute de crédits (402) : FIRMA_NO_CREDITS, brouillon gardé', async () => {
        await insertClient();
        mock.failNext(/\/send$/, { status: 402, code: 'INSUFFICIENT_CREDITS' });
        expect(await rejection(start())).toMatchObject({ status: 503, code: 'FIRMA_NO_CREDITS' });
        const extra = await extraOf();
        expect(extra).toMatchObject({ firma_status: 'draft', firma_last_error: 'FIRMA_NO_CREDITS' });
        expect(mock.requests.get(extra.firma_request_id).deleted).toBe(false);
    });

    it('réglages renvoyés non conformes (email Firma actif) : brouillon supprimé, jamais envoyé, 502', async () => {
        await insertClient();
        mock.setSettingsEcho({ send_signing_email: true });
        expect(await rejection(start())).toMatchObject({ status: 502, code: 'FIRMA_SETTINGS_MISMATCH' });
        const extra = await extraOf();
        expect(sends()).toHaveLength(0);
        expect(mock.requests.get(extra.firma_request_id).deleted).toBe(true);
        expect(extra).toMatchObject({ firma_status: 'cancelled', firma_last_error: 'FIRMA_SETTINGS_MISMATCH' });
    });

    it('création refusée par Firma (repère introuvable) : 502 FIRMA_REJECTED', async () => {
        await insertClient();
        const { buildAnchorTestPdf } = await import('./helpers/firmaMock.js');
        generateFirmaContractPdf.mockReturnValueOnce(buildAnchorTestPdf({ withTokens: false }));
        expect(await rejection(start())).toMatchObject({ status: 502, code: 'FIRMA_REJECTED' });
        expect(await extraOf()).not.toHaveProperty('firma_request_id');
    });

    it('nouvelle demande par l’admin : annule celle en cours, ne renvoie jamais le lien ; refusée à un client', async () => {
        await insertClient();
        await start();
        const oldId = (await extraOf()).firma_request_id;
        expect(await rejection(flow.restartFirmaSignature({ conn, clientId: 'c1', user: { isAdmin: false } }))).toMatchObject({ status: 403 });
        const res = await flow.restartFirmaSignature({ conn, clientId: 'c1', user: { isAdmin: true } });
        expect(res).toEqual({ state: 'pending' });
        expect(mock.calls.find((c) => c.path.endsWith('/cancel')).body.reason).toBe('Nouvelle demande créée par l’administration');
        expect((await extraOf()).firma_request_id).not.toBe(oldId);
        expect(creates()).toHaveLength(2);
    });
});

describe('finalisation idempotente', () => {
    async function signedAtFirma() {
        await insertClient();
        await start();
        const id = (await extraOf()).firma_request_id;
        mock.complete(id, { finishedOn: '2026-12-16T12:34:56.000Z' });
        return id;
    }

    it('pas encore signé : « pending », rien n’est écrit', async () => {
        await insertClient();
        await start();
        const before = await extraOf();
        expect(await finalize()).toEqual({ state: 'pending' });
        expect(await extraOf()).toEqual(before);
        expect(conn.all('SELECT COUNT(*) AS n FROM firma_files')[0].n).toBe(0);
    });

    it('certificat en cours (409) : « pending », contrat pas encore marqué signé', async () => {
        const id = await signedAtFirma();
        mock.setCertificatePending(id, 1);
        expect(await finalize()).toEqual({ state: 'pending' });
        const extra = await extraOf();
        expect(extra.contractSigned).toBeUndefined();
        expect(extra).toMatchObject({ firma_status: 'completed', firma_completed_at: '2026-12-16T12:34:56.000Z' });
        expect((await finalize()).state).toBe('completed');
    });

    it('signé : copie vérifiée en base, clés du contrat signé, une ligne de document, un email avec le PDF', async () => {
        const id = await signedAtFirma();
        const res = await finalize();
        expect(res).toEqual({
            state: 'completed', signedAt: '2026-12-16T12:34:56.000Z',
            patch: { contractSigned: true, contractSignedAt: '2026-12-16T12:34:56.000Z', contractSignedUrl: '#firma-contract', contract_signature_provider: 'firma' },
        });
        const extra = await extraOf();
        const sealed = mock.sealedPdf(id);
        expect(extra).toMatchObject({
            contractSigned: true,
            contractSignedAt: '2026-12-16T12:34:56.000Z',
            contractSignedUrl: '#firma-contract',
            contract_version: CONTRACT_VERSION,
            contract_revision: CONTRACT_REVISION,
            contractAcceptedAt: '2026-12-16T12:34:56.000Z',
            contract_signature_provider: 'firma',
            firma_status: 'completed',
            firma_completed_at: '2026-12-16T12:34:56.000Z',
            firma_pdf_sha256: crypto.createHash('sha256').update(sealed).digest('hex'),
            firma_pdf_bytes: sealed.length,
            stripe_customer_id: 'cus_KEEP',
        });
        expect(extra.contract_snapshot).toEqual(extra.firma_contract_snapshot);
        expect(extra.firma_archived_at).toBeTruthy();
        expect(extra.firma_email_sent_at).toBeTruthy();
        expect(extra).not.toHaveProperty('contractSignatureUrl');
        expect(extra).not.toHaveProperty('contractSignProof');
        expect(extra).not.toHaveProperty('firma_last_error');

        expect(conn.all('SELECT part FROM firma_files WHERE request_id = ? ORDER BY part', [id]).map((r) => r.part)).toEqual([1, 2, 3]);
        expect((await loadSealedPdf(conn, id)).equals(sealed)).toBe(true);

        const docs = conn.all('SELECT name, size, type, owner, folder, url FROM documents WHERE clientId = ?', ['c1']);
        expect(docs).toEqual([{ name: '✅ Contrat signé électroniquement.pdf', size: `${Math.round(sealed.length / 1024)} KB`, type: 'application/pdf', owner: 'client', folder: 'Contrats', url: '#firma-contract' }]);

        expect(sendEmail).toHaveBeenCalledTimes(1);
        const [body, opts] = sendEmail.mock.calls[0];
        expect(body).toEqual({ type: 'post_signature', email: 'ada@x.fr', nom: 'Ada Test' });
        expect(opts).toMatchObject({ baseUrl: 'https://site.test', source: 'auto' });
        expect(opts.attachments).toHaveLength(1);
        expect(opts.attachments[0]).toMatchObject({ filename: 'Contrat_de_domiciliation_signe.pdf', contentType: 'application/pdf' });
        expect(opts.attachments[0].content.equals(sealed)).toBe(true);
    });

    it('trois finalisations simultanées (webhook + client + cron) : 1 copie, 1 document, 1 email', async () => {
        const id = await signedAtFirma();
        const results = await Promise.all([
            finalize({ source: 'client' }),
            flow.finalizeFirmaSignature({ conn, requestId: id, source: 'webhook', waitMs: 0, baseUrl: 'https://site.test', sendEmail }),
            finalize({ source: 'cron' }),
        ]);
        expect(results.map((r) => r.state)).toContain('completed');
        for (const r of results) expect(['completed', 'finalizing']).toContain(r.state);
        const parts = conn.queries.filter((q) => q.startsWith('INSERT INTO firma_files')).length;
        expect(parts).toBe(3);
        expect(conn.all("SELECT COUNT(*) AS n FROM documents WHERE url = '#firma-contract'")[0].n).toBe(1);
        expect(sendEmail).toHaveBeenCalledTimes(1);
        expect(mock.calls.filter((c) => c.path.startsWith('https://files.mock/'))).toHaveLength(1);
    });

    it('finalisation répétée après coup : aucun nouvel email, aucun nouveau téléchargement', async () => {
        await signedAtFirma();
        await finalize();
        const downloads = mock.calls.filter((c) => c.path.endsWith('/download')).length;
        expect((await finalize()).state).toBe('completed');
        expect((await finalize()).state).toBe('completed');
        expect(sendEmail).toHaveBeenCalledTimes(1);
        expect(mock.calls.filter((c) => c.path.endsWith('/download')).length).toBe(downloads);
    });

    it('email en échec : firma_email_sent_at non posé ; la finalisation suivante l’envoie une seule fois', async () => {
        await signedAtFirma();
        sendEmail.mockRejectedValueOnce(new Error('SMTP en panne'));
        expect((await finalize()).state).toBe('completed');
        let extra = await extraOf();
        expect(extra.contractSigned).toBe(true);
        expect(extra.firma_email_sent_at).toBeUndefined();
        expect(extra.firma_email_attempts).toBe(1);
        expect((await finalize()).state).toBe('completed');
        expect((await finalize()).state).toBe('completed');
        extra = await extraOf();
        expect(sendEmail).toHaveBeenCalledTimes(2);
        expect(extra.firma_email_sent_at).toBeTruthy();
        expect(sendEmail.mock.calls[1][1].attachments[0].content.length).toBe(extra.firma_pdf_bytes);
    });

    it('stockage en échec : le contrat n’est PAS marqué signé, l’erreur est notée pour l’admin', async () => {
        await signedAtFirma();
        const realExecute = conn.execute;
        let broken = true;
        conn.execute = async (sql, params) => {
            if (broken && /^INSERT INTO firma_files/.test(String(sql).trim())) throw new Error('base pleine');
            return realExecute(sql, params);
        };
        expect(await finalize()).toEqual({ state: 'error', error: 'FINALIZE_FAILED', firmaDown: false });
        let extra = await extraOf();
        expect(extra.contractSigned).toBeUndefined();
        expect(extra.firma_last_error).toBe('base pleine');
        expect(extra.firma_finalize_attempts).toBe(1);
        expect(sendEmail).not.toHaveBeenCalled();
        broken = false;
        expect((await finalize()).state).toBe('completed');
        extra = await extraOf();
        expect(extra.contractSigned).toBe(true);
        expect(extra).not.toHaveProperty('firma_last_error');
    });

    it('demande d’un autre mode (test ↔ live) : ignorée, rien n’est écrit', async () => {
        await signedAtFirma();
        await mergeClientExtra(conn, 'c1', { firma_mode: 'live' });
        const before = await extraOf();
        expect(await finalize()).toMatchObject({ state: 'ignored' });
        expect(await extraOf()).toEqual(before);
        expect(mock.calls.filter((c) => c.path.endsWith('/download'))).toHaveLength(0);
    });

    it('signé entre-temps par l’ancien système : jamais écrasé', async () => {
        await signedAtFirma();
        await mergeClientExtra(conn, 'c1', { contractSigned: true, contractSignedAt: '2026-12-16T09:00:00.000Z', contractSignedUrl: '#local-signature', contractSignatureUrl: 'data:image/png;base64,AAAA' });
        expect(await finalize()).toMatchObject({ state: 'ignored', reason: 'ALREADY_SIGNED_OTHER_PROVIDER' });
        const extra = await extraOf();
        expect(extra).toMatchObject({ contractSignedUrl: '#local-signature', firma_last_error: 'ALREADY_SIGNED_OTHER_PROVIDER' });
        expect(extra).not.toHaveProperty('contract_signature_provider');
        expect(sendEmail).not.toHaveBeenCalled();
    });

    it('attente bornée : la signature terminée pendant l’attente est archivée', async () => {
        await insertClient();
        await start();
        const id = (await extraOf()).firma_request_id;
        const sleep = vi.fn(async () => { mock.complete(id, { finishedOn: '2026-12-16T13:00:00.000Z' }); });
        expect((await finalize({ waitMs: 20_000, sleep })).state).toBe('completed');
        expect(sleep).toHaveBeenCalledTimes(1);
        const noop = vi.fn(async () => {});
        await mergeClientExtra(conn, 'c1', {}); // fiche inchangée
        expect((await flow.finalizeFirmaSignature({ conn, clientId: 'nobody', waitMs: 5000, sleep: noop, sendEmail })).state).toBe('none');
    });

    it('refusée / expirée chez Firma : état enregistré, pas de contrat signé', async () => {
        await insertClient();
        await start();
        const id = (await extraOf()).firma_request_id;
        mock.decline(id);
        expect(await finalize()).toEqual({ state: 'declined' });
        expect(await extraOf()).toMatchObject({ firma_status: 'declined' });
        expect((await extraOf()).contractSigned).toBeUndefined();
    });

    it('sans demande : « none »', async () => {
        await insertClient();
        expect(await finalize()).toEqual({ state: 'none' });
    });
});

describe('état, statut terminal, téléchargement', () => {
    it('état : lien secret au seul titulaire ; détails techniques à l’admin', async () => {
        await insertClient();
        await start();
        const extra = await extraOf();
        const owner = await flow.getFirmaSignatureState({ conn, clientId: 'c1', user: { isAdmin: false }, ownership: { ids: new Set(['c1']) } });
        expect(owner).toMatchObject({ available: true, ready: true, mode: 'test', reason: null, signed: false, provider: null, signerId: await signerInDb(), hasStoredPdf: false });
        expect(owner.request).toMatchObject({ status: 'sent', archiving: false, otherMode: false, sealed: false, mode: 'test' });
        expect(owner.request).not.toHaveProperty('requestId');
        const admin = await flow.getFirmaSignatureState({ conn, clientId: 'c1', user: { isAdmin: true }, ownership: { ids: new Set() } });
        expect(admin.signerId).toBeNull();
        expect(admin.request).toMatchObject({ requestId: extra.firma_request_id, lastError: null, finalizeAttempts: 0, emailSentAt: null });
    });

    it('état en live sans sceau : pas prêt (SEAL_MISSING)', async () => {
        useMock({ seals: [] }, LIVE_KEY);
        await insertClient();
        expect(await flow.getFirmaSignatureState({ conn, clientId: 'c1', user: {}, ownership: { ids: new Set(['c1']) } })).toMatchObject({ available: true, ready: false, reason: 'SEAL_MISSING' });
    });

    it('markFirmaRequestStatus : expirée enregistrée ; jamais après signature', async () => {
        await insertClient();
        await start();
        const id = (await extraOf()).firma_request_id;
        expect(await flow.markFirmaRequestStatus({ conn, requestId: id, status: 'expired' })).toEqual({ updated: true });
        expect((await extraOf()).firma_status).toBe('expired');
        expect(await flow.markFirmaRequestStatus({ conn, requestId: id, error: 'SEAL_PAUSED' })).toEqual({ updated: true });
        expect((await extraOf()).firma_last_error).toBe('SEAL_PAUSED');
        expect(await flow.markFirmaRequestStatus({ conn, requestId: '00000000-0000-4000-8000-000000000000', status: 'expired' })).toEqual({ updated: false });
        await mergeClientExtra(conn, 'c1', { firma_status: 'completed' });
        expect(await flow.markFirmaRequestStatus({ conn, requestId: id, status: 'cancelled' })).toEqual({ updated: false });
    });

    it('téléchargement : notre copie ; copie abîmée → lien Firma frais ; non signé via Firma → null', async () => {
        await insertClient();
        expect(await flow.getSealedPdfForDownload({ conn, clientId: 'c1' })).toBeNull();
        await start();
        const id = (await extraOf()).firma_request_id;
        mock.complete(id);
        await finalize();
        const file = await flow.getSealedPdfForDownload({ conn, clientId: 'c1' });
        expect(file).toMatchObject({ kind: 'bytes', filename: 'Contrat_Signe_ADA_TEST_SAS.pdf' });
        expect(file.bytes.equals(mock.sealedPdf(id))).toBe(true);
        await conn.execute('DELETE FROM firma_files WHERE part = 2');
        expect(await flow.getSealedPdfForDownload({ conn, clientId: 'c1' })).toEqual({ kind: 'url', url: `https://files.mock/${id}.pdf`, filename: 'Contrat_Signe_ADA_TEST_SAS.pdf' });
    });
});

describe('clé de test et base partagée (dev local, Preview) : jamais de contrat de test compté en production', () => {
    /** Signature complète avec la clé de TEST (client seul, PDF « TESTING »). */
    async function signWithTestKey() {
        await insertClient();
        await start();
        const id = (await extraOf()).firma_request_id;
        mock.complete(id);
        expect(await finalize()).toMatchObject({ state: 'completed' });
        expect(await extraOf()).toMatchObject({ contractSigned: true, contract_signature_provider: 'firma', firma_mode: 'test', firma_seal: false });
        return id;
    }
    /** Change de clé Firma (même base) : nouveau simulateur, caches vidés. */
    const switchTo = (key, options = {}) => {
        __resetFirmaCachesForTests();
        mock = createFirmaMock({ key, ...options });
        process.env.FIRMA_API_KEY = key;
        __setFirmaFetchForTests(mock.fetch);
        return mock;
    };
    const owner = { user: { isAdmin: false }, ownership: { ids: new Set(['c1']) } };

    it('serveur LIVE : la signature de test n’est pas honorée (état, téléchargement) et est retirée du dossier', async () => {
        const testId = await signWithTestKey();
        expect(conn.all("SELECT COUNT(*) AS n FROM documents WHERE clientId = 'c1'")[0].n).toBe(1);
        switchTo(LIVE_KEY, { seals: [DEFAULT_SEAL] });
        expect(await flow.getSealedPdfForDownload({ conn, clientId: 'c1' })).toBeNull();
        const state = await flow.getFirmaSignatureState({ conn, clientId: 'c1', ...owner });
        expect(state).toMatchObject({ signed: false, provider: null, hasStoredPdf: false, testSignatureVoided: true, signerId: null });
        expect(state.request).toMatchObject({ status: 'voided', otherMode: true, archiving: false });
        const extra = await extraOf();
        for (const key of ['contractSigned', 'contractSignedAt', 'contractSignedUrl', 'contract_signature_provider', 'contractAcceptedAt', 'contract_snapshot']) {
            expect(extra, key).not.toHaveProperty(key);
        }
        expect(extra).toMatchObject({ firma_status: 'voided', firma_test_signature: { requestId: testId }, stripe_customer_id: 'cus_KEEP' });
        expect(conn.all("SELECT COUNT(*) AS n FROM documents WHERE clientId = 'c1'")[0].n).toBe(0);
        // Le serveur de test ne reprend jamais une signature retirée.
        switchTo(MOCK_TEST_KEY);
        expect(await finalize()).toEqual({ state: 'ignored', reason: 'VOIDED' });
        expect((await extraOf()).contractSigned).toBeUndefined();
    });

    it('serveur LIVE : le client peut signer pour de vrai (démarrage direct, sans lecture d’état avant), l’admin peut relancer', async () => {
        await signWithTestKey();
        const live = switchTo(LIVE_KEY, { seals: [DEFAULT_SEAL] });
        const res = await start();
        expect(res.state).toBe('pending');
        expect(res.signerId).toMatch(/^[0-9a-f-]{36}$/);
        expect(await extraOf()).toMatchObject({ firma_mode: 'live', firma_status: 'sent', firma_seal: true });
        expect(live.writeCalls().filter((c) => c.path === '/signing-requests')).toHaveLength(1);
        expect(await flow.restartFirmaSignature({ conn, clientId: 'c1', user: { isAdmin: true } })).toEqual({ state: 'pending' });
    });

    it('retrait concurrent d’un démarrage live : la nouvelle demande live n’est jamais écrasée par « voided »', async () => {
        await signWithTestKey();
        switchTo(LIVE_KEY, { seals: [DEFAULT_SEAL] });
        // L'état est lu avec la fiche d'AVANT (signature de test), pendant que le démarrage crée la demande live.
        const realExecute = conn.execute.bind(conn);
        let release;
        const gate = new Promise((resolve) => { release = resolve; });
        let paused = false;
        conn.execute = async (sql, params) => {
            const res = await realExecute(sql, params);
            if (!paused && /^SELECT \* FROM clients WHERE id = \?/.test(sql) && stateReading) { paused = true; await gate; }
            return res;
        };
        let stateReading = true;
        const statePromise = flow.getFirmaSignatureState({ conn, clientId: 'c1', ...owner });
        await new Promise((resolve) => setTimeout(resolve, 10));
        stateReading = false;
        const res = await start();
        expect(res.state).toBe('pending');
        release();
        await statePromise;
        conn.execute = realExecute;
        expect(await extraOf()).toMatchObject({ firma_mode: 'live', firma_status: 'sent' });
    });

    it('Firma coupé (sans clé) : la signature de test est retirée aussi ; un serveur de TEST, lui, l’honore', async () => {
        await signWithTestKey();
        expect(await flow.getFirmaSignatureState({ conn, clientId: 'c1', ...owner })).toMatchObject({ signed: true, provider: 'firma', hasStoredPdf: true });
        expect(await flow.getSealedPdfForDownload({ conn, clientId: 'c1' })).toMatchObject({ kind: 'bytes' });
        delete process.env.FIRMA_API_KEY;
        expect(await flow.getFirmaSignatureState({ conn, clientId: 'c1', ...owner })).toMatchObject({ available: false, signed: false, testSignatureVoided: true });
        expect((await extraOf()).contractSigned).toBeUndefined();
    });

    it('serveur de TEST : une demande LIVE en cours n’est jamais remplacée (409 OTHER_MODE_REQUEST, aucun appel Firma), même par l’admin', async () => {
        switchTo(LIVE_KEY, { seals: [DEFAULT_SEAL] });
        await insertClient();
        await start();
        const liveId = (await extraOf()).firma_request_id;
        const testMock = switchTo(MOCK_TEST_KEY);
        expect(await rejection(start())).toMatchObject({ status: 409, code: 'OTHER_MODE_REQUEST' });
        expect(await rejection(flow.restartFirmaSignature({ conn, clientId: 'c1', user: { isAdmin: true } }))).toMatchObject({ status: 409, code: 'OTHER_MODE_REQUEST' });
        expect(testMock.calls).toEqual([]);
        expect(await extraOf()).toMatchObject({ firma_request_id: liveId, firma_mode: 'live', firma_status: 'sent' });
        // Signée chez Firma mais pas encore archivée : toujours intouchable.
        await mergeClientExtra(conn, 'c1', { firma_status: 'completed' });
        expect(await rejection(start())).toMatchObject({ code: 'OTHER_MODE_REQUEST' });
        // Expirée : le serveur de test peut créer sa propre demande.
        await mergeClientExtra(conn, 'c1', { firma_status: 'sent', firma_expires_at: '2026-01-01T00:00:00.000Z' });
        expect((await start()).state).toBe('pending');
        expect((await extraOf()).firma_mode).toBe('test');
    });

    it('serveur LIVE : une demande de TEST en cours est simplement remplacée (jamais annulée avec la clé live)', async () => {
        await insertClient();
        await start();
        const testId = (await extraOf()).firma_request_id;
        const live = switchTo(LIVE_KEY, { seals: [DEFAULT_SEAL] });
        expect((await start()).state).toBe('pending');
        const extra = await extraOf();
        expect(extra.firma_mode).toBe('live');
        expect(extra.firma_previous_ids).toEqual([testId]);
        expect(live.calls.some((c) => c.path.endsWith('/cancel'))).toBe(false);
    });
});

describe('limites : crédits et débit partagé', () => {
    it('au plus 3 demandes créées par 24 h depuis l’espace client ; la 4e est refusée AVANT toute écriture chez Firma ; l’admin peut relancer', async () => {
        await insertClient();
        await start();
        for (const frequence of ['annuel', 'mensuel']) {
            await mergeClientExtra(conn, 'c1', { frequence });
            expect((await start()).state).toBe('pending');
        }
        expect(creates()).toHaveLength(3);
        const writesBefore = mock.writeCalls().length;
        const current = (await extraOf()).firma_request_id;
        await mergeClientExtra(conn, 'c1', { frequence: 'annuel' });
        expect(await rejection(start())).toMatchObject({ status: 429, code: 'TOO_MANY_REQUESTS' });
        expect(mock.writeCalls()).toHaveLength(writesBefore); // ni annulation, ni création
        expect((await extraOf()).firma_request_id).toBe(current);
        expect(mock.requests.get(current).status.cancelled).toBe(false);
        // Demande inchangée : toujours réutilisable par le client.
        await mergeClientExtra(conn, 'c1', { frequence: 'mensuel' });
        expect((await start()).state).toBe('pending');
        // L'administration n'est pas plafonnée (et ses demandes ne comptent pas pour le client).
        expect(await flow.restartFirmaSignature({ conn, clientId: 'c1', user: { isAdmin: true } })).toEqual({ state: 'pending' });
        expect((await extraOf()).firma_creations).toHaveLength(3);
    });

    it('finalisation par le navigateur : aucun appel Firma pour un brouillon ou une demande terminée', async () => {
        await insertClient();
        mock.failNext(/\/send$/, { network: true });
        await rejection(start());
        const before = mock.calls.length;
        expect(await finalize({ waitMs: 20_000 })).toEqual({ state: 'pending' });
        await mergeClientExtra(conn, 'c1', { firma_status: 'expired' });
        expect(await finalize({ waitMs: 20_000 })).toEqual({ state: 'expired' });
        expect(mock.calls.length).toBe(before);
    });

    it('finalisation par le navigateur : une seule interrogation de Firma à la fois par dossier, puis 3 s de pause', async () => {
        await insertClient();
        await start();
        let release;
        const gate = new Promise((resolve) => { release = resolve; });
        const slow = finalize({ waitMs: 5_000, sleep: () => gate });
        await new Promise((resolve) => setTimeout(resolve, 20));
        const callsBefore = mock.calls.length;
        expect(await finalize({ waitMs: 5_000 })).toEqual({ state: 'finalizing' });
        expect(mock.calls.length).toBe(callsBefore);
        release();
        expect(await slow).toEqual({ state: 'pending' });
        const callsAfter = mock.calls.length;
        expect(await finalize({ waitMs: 5_000 })).toEqual({ state: 'finalizing' }); // pause de 3 s
        expect(mock.calls.length).toBe(callsAfter);
        // Webhook et cron (waitMs 0) ne sont jamais bloqués par cette pause.
        expect(await finalize({ waitMs: 0 })).toEqual({ state: 'pending' });
    });

    it('clé LIVE : sceaux illisibles (Firma lent, 429) → FIRMA_DOWN, jamais « sceau manquant » ; l’état ne retente pas', async () => {
        useMock({ seals: [DEFAULT_SEAL] }, LIVE_KEY);
        await insertClient();
        mock.failNext(/\/seals$/, { status: 429, code: 'RATE_LIMITED' });
        const state = await flow.getFirmaSignatureState({ conn, clientId: 'c1', user: {}, ownership: { ids: new Set(['c1']) } });
        expect(state).toMatchObject({ available: true, ready: false, reason: 'FIRMA_DOWN' });
        expect(mock.calls.filter((c) => c.path === '/seals')).toHaveLength(1); // 3 s au plus, sans nouvel essai
        __resetFirmaCachesForTests();
        mock.failNext(/\/seals$/, { status: 503 });
        mock.failNext(/\/seals$/, { status: 503 });
        const err = await rejection(start());
        expect(err).toMatchObject({ status: 503, code: 'FIRMA_DOWN' });
        expect(err.message).not.toMatch(/sceau/);
        expect(mock.writeCalls()).toEqual([]);
    });

    it('ancien emplacement du signataire (extra_info) : encore lu, puis retiré à la demande suivante', async () => {
        await insertClient();
        await start();
        const signer = await signerInDb();
        await conn.execute('DELETE FROM firma_signers');
        await mergeClientExtra(conn, 'c1', { firma_signer_id: signer });
        expect((await start()).signerId).toBe(signer);
        expect((await flow.getFirmaSignatureState({ conn, clientId: 'c1', user: {}, ownership: { ids: new Set(['c1']) } })).signerId).toBe(signer);
        await mergeClientExtra(conn, 'c1', { frequence: 'annuel' });
        await start();
        expect(await extraOf()).not.toHaveProperty('firma_signer_id');
    });
});
