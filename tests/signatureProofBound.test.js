// @vitest-environment node
/** Preuve réimprimée sur un contrat signé : celle de LA signature, jamais un journal ajouté après coup (relecture du 16/12). */
import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest';
import { createSqlJsConn } from './helpers/sqlJsConn.js';

const ext = vi.hoisted(() => ({ conn: null }));
vi.mock('../api/_db.js', () => ({ getDbConn: () => ext.conn }));

const { __setAuthVerifierForTests } = await import('../api/_auth.js');
const dataHandler = (await import('../api/data.js')).default;

const mockRes = () => { const r = { code: 200, body: null }; r.status = (c) => { r.code = c; return r; }; r.json = (b) => { r.body = b; return r; }; r.setHeader = () => r; r.end = () => r; return r; };
const call = async (who, method, ...args) => {
    const res = mockRes();
    await dataHandler({ method: 'POST', headers: { host: 'site.test', authorization: `Bearer ${who}` }, body: { method, args }, query: {} }, res);
    return { code: res.code, result: res.body?.result, error: res.body?.error };
};

beforeAll(() => { for (const m of ['error', 'warn', 'log']) vi.spyOn(console, m).mockImplementation(() => {}); });
beforeEach(async () => {
    ext.conn = await createSqlJsConn();
    process.env.VITE_ADMIN_EMAILS = 'mwcrea.agency@gmail.com';
    __setAuthVerifierForTests(async (token) => (token === 'owner' ? { userId: 'user_ada', email: 'ada@x.fr' } : null));
});

describe('getSignatureProof : bornée à la date de signature de la fiche', () => {
    it('un journal posté APRÈS la signature (autre nom) n’est pas réimprimé', async () => {
        await ext.conn.execute("INSERT INTO clients (id, name, email, company, city, plan, status, since, renewal, clerkId, clerkStatus, extra_info, address, phone) VALUES ('c1', 'Ada', 'ada@x.fr', 'ACME', 'Toulouse', 'Essentiel', 'actif', '2026-12-01', '2026-12-01', 'user_ada', 'actif', ?, '', '')",
            [JSON.stringify({ contractSigned: true, contractSignedAt: '2026-12-01T10:00:30.000Z' })]);
        await ext.conn.execute("INSERT INTO signature_logs (client_id, contract_ref, signee_name, signee_email, ip_address, signed_at) VALUES ('c1', 'contrat_domiciliation', 'Ada Lovelace', 'ada@x.fr', '1.2.3.4', '2026-12-01 10:00:00')");
        await ext.conn.execute("INSERT INTO signature_logs (client_id, contract_ref, signee_name, signee_email, ip_address, signed_at) VALUES ('c1', 'contrat_domiciliation', 'Quelqu’un d’autre', 'ada@x.fr', '9.9.9.9', '2026-12-16 08:00:00')");
        const r = await call('owner', 'getSignatureProof', 'c1', 'contrat_domiciliation');
        expect(r.code).toBe(200);
        expect(r.result).toMatchObject({ signeeName: 'Ada Lovelace', ipAddress: '1.2.3.4', signedAt: '2026-12-01T10:00:00.000Z' });
    });
});
