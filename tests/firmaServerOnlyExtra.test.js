// @vitest-environment node
/**
 * Clés Firma réservées au serveur, garde « signature du contrat dans la fenêtre Firma » (update-client-extra)
 * et effacement de la copie scellée à la suppression d'un client.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createSqlJsConn } from './helpers/sqlJsConn.js';
import { MOCK_TEST_KEY } from './helpers/firmaMock.js';

const ext = vi.hoisted(() => ({ conn: null }));
vi.mock('../api/_db.js', () => ({ getDbConn: () => ext.conn }));

const { sanitizeClientExtra } = await import('../api/_client-extra.js');
const { __setAuthVerifierForTests } = await import('../api/_auth.js');
const updateHandler = (await import('../api/update-client-extra.js')).default;
const logSignatureHandler = (await import('../api/log-signature.js')).default;
const dataHandler = (await import('../api/data.js')).default;
const { createDataService } = await import('../api/_data-service.js');
const { FIRMA_TABLES_SQLITE } = await import('../api/_firma-store.js');

const FIRMA_KEYS = {
    firma_request_id: '11111111-1111-4111-8111-111111111111', firma_signer_id: '22222222-2222-4222-8222-222222222222', firma_mode: 'live',
    firma_status: 'completed', firma_created_at: 'x', firma_sent_at: 'x', firma_expires_at: 'x', firma_completed_at: 'x', firma_archived_at: 'x',
    firma_pdf_sha256: 'x', firma_pdf_bytes: 1, firma_email_sent_at: 'x', firma_email_attempts: 0, firma_finalize_attempts: 0, firma_last_error: 'x',
    firma_seal: true, firma_data_hash: 'x', firma_contract_snapshot: {}, firma_previous_ids: [], contract_signature_provider: 'firma',
};

describe('sanitizeClientExtra : clés Firma jamais écrites par un client', () => {
    it.each([[{}], [{ allowSignature: true }], [{ allowFrequence: true }]])('options %j', (options) => {
        const clean = sanitizeClientExtra({ ...FIRMA_KEYS, telephone: '0600000000', villePerso: 'Toulouse' }, options);
        for (const key of Object.keys(FIRMA_KEYS)) expect(clean, key).not.toHaveProperty(key);
        expect(clean).toEqual({ telephone: '0600000000', villePerso: 'Toulouse' });
    });
});

describe('update-client-extra avec Firma', () => {
    const mockRes = () => { const r = { code: 200, body: null }; r.status = (c) => { r.code = c; return r; }; r.json = (b) => { r.body = b; return r; }; r.setHeader = () => r; return r; };
    const post = async (who, extraInfo) => {
        const res = mockRes();
        await updateHandler({ method: 'POST', headers: { host: 'site.test', authorization: `Bearer ${who}` }, body: { clientId: 'c1', extraInfo } }, res);
        return res;
    };
    const extraOf = async () => JSON.parse((await ext.conn.execute("SELECT extra_info FROM clients WHERE id = 'c1'")).rows[0].extra_info);
    const proof = (ref) => ext.conn.execute("INSERT INTO signature_logs (client_id, contract_ref, signee_name, signee_email, ip_address) VALUES ('c1', ?, 'Ada Test', 'ada@x.fr', '1.2.3.4')", [ref]);
    const contractPayload = { contractSigned: true, contractSignedAt: 'x', contractSignatureUrl: 'data:image/png;base64,AAAA', contractSignedUrl: '#local-signature', contractAccepted: true };

    beforeEach(async () => {
        ext.conn = await createSqlJsConn();
        process.env.VITE_ADMIN_EMAILS = 'mwcrea.agency@gmail.com';
        __setAuthVerifierForTests(async (token) => ({ owner: { userId: 'user_ada', email: 'ada@x.fr' }, admin: { userId: 'user_admin', email: 'mwcrea.agency@gmail.com' } })[token] || null);
        for (const m of ['error', 'warn', 'log']) vi.spyOn(console, m).mockImplementation(() => {});
        await ext.conn.execute("INSERT INTO clients (id, name, email, company, status, clerkId, extra_info) VALUES ('c1', 'Ada Test', 'ada@x.fr', 'ACME', 'actif', 'user_ada', ?)", [JSON.stringify({ payment_status: 'paid', firma_status: 'sent', firma_signer_id: FIRMA_KEYS.firma_signer_id })]);
    });
    afterEach(() => {
        delete process.env.FIRMA_API_KEY;
        __setAuthVerifierForTests(null);
        vi.restoreAllMocks();
    });

    it('Firma actif : un client qui envoie une signature de contrat → 409 FIRMA_REQUIRED, avant toute recherche de preuve', async () => {
        process.env.FIRMA_API_KEY = MOCK_TEST_KEY;
        await proof('contrat_domiciliation');
        const before = ext.conn.queries.length;
        const res = await post('owner', contractPayload);
        expect(res.code).toBe(409);
        expect(res.body).toEqual({ error: 'La signature du contrat se fait désormais dans la fenêtre de signature sécurisée. Rechargez la page.', code: 'FIRMA_REQUIRED' });
        expect(ext.conn.queries.slice(before).some((q) => /signature_logs/.test(q))).toBe(false);
        expect((await extraOf()).contractSigned).toBeUndefined();
    });

    it('Firma actif : la procuration et les autres champs fonctionnent comme avant ; les clés firma_* restent intactes', async () => {
        process.env.FIRMA_API_KEY = MOCK_TEST_KEY;
        await proof('procuration_postale');
        const res = await post('owner', { procurationSigned: true, procurationSignedAt: 'x', procurationSignatureUrl: 'data:image/png;base64,AAAA', procurationSignedUrl: '#local-procuration', firma_status: 'completed', firma_signer_id: 'pirate', contract_signature_provider: 'firma' });
        expect(res.code).toBe(200);
        const extra = await extraOf();
        expect(extra.procurationSigned).toBe(true);
        expect(extra).toMatchObject({ firma_status: 'sent', firma_signer_id: FIRMA_KEYS.firma_signer_id });
        expect(extra).not.toHaveProperty('contract_signature_provider');
    });

    it('Firma actif : l’admin n’est pas concerné (inchangé)', async () => {
        process.env.FIRMA_API_KEY = MOCK_TEST_KEY;
        const res = await post('admin', { contractSigned: true, contractSignedAt: '2026-12-16T10:00:00.000Z', contractSignedUrl: 'https://res.cloudinary.com/x/c.pdf' });
        expect(res.code).toBe(200);
        expect((await extraOf()).contractSigned).toBe(true);
    });

    it('sans FIRMA_API_KEY : signature dans le navigateur exactement comme avant', async () => {
        const refused = await post('owner', contractPayload);
        expect(refused.code).toBe(409);
        expect(refused.body.code).toBeUndefined(); // « Preuve de signature introuvable », pas FIRMA_REQUIRED
        await proof('contrat_domiciliation');
        const res = await post('owner', contractPayload);
        expect(res.code).toBe(200);
        expect(await extraOf()).toMatchObject({ contractSigned: true, contractSignedUrl: '#local-signature', contract_version: '2026-11' });
    });

    it('clé invalide (ni test ni live) : Firma inactif, rien ne change', async () => {
        process.env.FIRMA_API_KEY = 'pas_une_cle_firma';
        await proof('contrat_domiciliation');
        expect((await post('owner', contractPayload)).code).toBe(200);
    });
});

describe('identifiant du signataire Firma (clé d’accès secrète) : jamais dans les données renvoyées au navigateur', () => {
    const SIGNER = '33333333-3333-4333-8333-333333333333';
    const mockRes = () => { const r = { code: 200, body: null }; r.status = (c) => { r.code = c; return r; }; r.json = (b) => { r.body = b; return r; }; r.setHeader = () => r; return r; };
    const call = async (who, method, args) => {
        const res = mockRes();
        await dataHandler({ method: 'POST', headers: { host: 'site.test', authorization: `Bearer ${who}` }, body: { method, args } }, res);
        return res;
    };

    beforeEach(async () => {
        ext.conn = await createSqlJsConn();
        process.env.VITE_ADMIN_EMAILS = 'mwcrea.agency@gmail.com';
        __setAuthVerifierForTests(async (token) => ({ owner: { userId: 'user_ada', email: 'ada@x.fr' }, admin: { userId: 'user_admin', email: 'mwcrea.agency@gmail.com' } })[token] || null);
        for (const m of ['error', 'warn', 'log']) vi.spyOn(console, m).mockImplementation(() => {});
        // Ancienne fiche : identifiant encore dans extra_info (simple et double encodage).
        await ext.conn.execute("INSERT INTO clients (id, name, email, company, status, clerkId, extra_info) VALUES ('c1', 'Ada Test', 'ada@x.fr', 'ACME', 'actif', 'user_ada', ?)", [JSON.stringify({ payment_status: 'paid', firma_status: 'sent', firma_signer_id: SIGNER, prenom: 'Ada' })]);
        await ext.conn.execute("INSERT INTO clients (id, name, email, company, status, clerkId, extra_info) VALUES ('c2', 'Bob', 'bob@x.fr', 'BOB', 'actif', 'user_bob', ?)", [JSON.stringify(JSON.stringify({ firma_signer_id: SIGNER, nom: 'Bob' }))]);
    });
    afterEach(() => {
        __setAuthVerifierForTests(null);
        vi.restoreAllMocks();
    });

    it('getClients, getClientById, getClientByEmail (admin) : aucune trace de l’identifiant, le reste intact', async () => {
        for (const [method, args] of [['getClients', []], ['getClientById', ['c1']], ['getClientById', ['c2']], ['getClientByEmail', ['ada@x.fr']]]) {
            const res = await call('admin', method, args);
            expect(res.code, method).toBe(200);
            expect(JSON.stringify(res.body), method).not.toContain(SIGNER);
            expect(JSON.stringify(res.body), method).not.toContain('firma_signer_id');
        }
        const one = await call('admin', 'getClientById', ['c1']);
        expect(JSON.parse(one.body.result.extra_info)).toEqual({ payment_status: 'paid', firma_status: 'sent', prenom: 'Ada' });
    });

    it('la base n’est jamais modifiée par ce filtre (lecture seule)', async () => {
        await call('admin', 'getClients', []);
        const raw = ext.conn.all("SELECT extra_info FROM clients WHERE id = 'c1'")[0].extra_info;
        expect(JSON.parse(raw).firma_signer_id).toBe(SIGNER);
    });
});

describe('log-signature avec Firma : aucune preuve orpheline pour le contrat', () => {
    const mockRes = () => { const r = { code: 200, body: null }; r.status = (c) => { r.code = c; return r; }; r.json = (b) => { r.body = b; return r; }; r.setHeader = () => r; return r; };
    const log = async (who, contractRef) => {
        const res = mockRes();
        await logSignatureHandler({ method: 'POST', headers: { host: 'site.test', authorization: `Bearer ${who}` }, body: { clientId: 'c1', contractRef, signeeName: 'Ada Test' } }, res);
        return res;
    };
    beforeEach(async () => {
        ext.conn = await createSqlJsConn();
        process.env.VITE_ADMIN_EMAILS = 'mwcrea.agency@gmail.com';
        __setAuthVerifierForTests(async (token) => ({ owner: { userId: 'user_ada', email: 'ada@x.fr' }, admin: { userId: 'user_admin', email: 'mwcrea.agency@gmail.com' } })[token] || null);
        for (const m of ['error', 'warn', 'log']) vi.spyOn(console, m).mockImplementation(() => {});
        await ext.conn.execute("INSERT INTO clients (id, name, email, company, status, clerkId, extra_info) VALUES ('c1', 'Ada Test', 'ada@x.fr', 'ACME', 'actif', 'user_ada', '{}')");
    });
    afterEach(() => {
        delete process.env.FIRMA_API_KEY;
        __setAuthVerifierForTests(null);
        vi.restoreAllMocks();
    });

    it('Firma actif : contrat → 409 FIRMA_REQUIRED sans écrire de preuve ; procuration inchangée', async () => {
        process.env.FIRMA_API_KEY = MOCK_TEST_KEY;
        const refused = await log('owner', 'contrat_domiciliation');
        expect(refused.code).toBe(409);
        expect(refused.body.code).toBe('FIRMA_REQUIRED');
        expect(ext.conn.all('SELECT COUNT(*) AS n FROM signature_logs')[0].n).toBe(0);
        expect((await log('owner', 'procuration_postale')).code).toBe(200);
        expect(ext.conn.all('SELECT COUNT(*) AS n FROM signature_logs')[0].n).toBe(1);
    });

    it('sans FIRMA_API_KEY : preuve du contrat écrite comme avant', async () => {
        expect((await log('owner', 'contrat_domiciliation')).code).toBe(200);
        expect(ext.conn.all('SELECT COUNT(*) AS n FROM signature_logs')[0].n).toBe(1);
    });
});

describe('deleteClient : copie scellée effacée', () => {
    beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}); });
    afterEach(() => { vi.restoreAllMocks(); });

    it('supprime les parts du PDF scellé du client', async () => {
        const calls = [];
        const execute = vi.fn(async (sql, params = []) => {
            calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
            if (/^SELECT \* FROM clients WHERE id = \?/i.test(sql)) return { rows: [{ id: 'cl_42', email: 'a@b.fr', clerkId: '' }] };
            return { rows: [], rowsAffected: 1 };
        });
        await createDataService({ conn: { execute }, findClerkUserIdsByEmail: async () => [] }).deleteClient('cl_42');
        expect(calls.find((c) => c.sql === 'DELETE FROM firma_files WHERE client_id = ?')?.params).toEqual(['cl_42']);
    });

    it('vraie base : parts supprimées, celles d’un autre client gardées ; table absente = pas une erreur', async () => {
        const conn = await createSqlJsConn();
        await conn.execute("INSERT INTO clients (id, name, email, extra_info) VALUES ('c1', 'Ada', 'ada@x.fr', '{}')");
        const without = await createDataService({ conn }).deleteClient('c1');
        expect(without.errors).toEqual([]);

        const conn2 = await createSqlJsConn();
        conn2.db.run(FIRMA_TABLES_SQLITE);
        await conn2.execute("INSERT INTO clients (id, name, email, extra_info) VALUES ('c1', 'Ada', 'ada@x.fr', '{}')");
        for (const [requestId, clientId] of [['r1', 'c1'], ['r2', 'c2']]) {
            await conn2.execute("INSERT INTO firma_files (request_id, part, parts, client_id, mode, byte_size, sha256, data, created_at) VALUES (?, 1, 1, ?, 'test', 1, 'x', 'QQ==', 'now')", [requestId, clientId]);
        }
        const report = await createDataService({ conn: conn2 }).deleteClient('c1');
        expect(report.errors).toEqual([]);
        expect(conn2.all('SELECT client_id FROM firma_files')).toEqual([{ client_id: 'c2' }]);
    });
});
