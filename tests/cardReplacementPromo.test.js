// @vitest-environment node
/** Remplacement de carte d'une demande avec code promo : la page Stripe annonce la remise qui sera prélevée (relecture du 16/12). */
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { createSqlJsConn } from './helpers/sqlJsConn.js';

const ext = vi.hoisted(() => ({ conn: null, sessions: [] }));
vi.mock('../api/_db.js', () => ({ getDbConn: () => ext.conn }));
vi.mock('../api/_stripe-client.js', () => ({
    getStripe: () => ({
        customers: { list: async () => ({ data: [{ id: 'cus_R', name: 'Camille' }] }), update: async () => ({}), create: async () => ({ id: 'cus_R' }) },
        promotionCodes: {
            list: async () => ({ data: [] }),
            retrieve: async (id) => ({ id, coupon: { percent_off: 100, duration: 'once' } }),
        },
        checkout: { sessions: { create: async (params) => { const s = { id: `cs_r_${ext.sessions.length + 1}`, url: 'https://checkout.stripe.test/r', params }; ext.sessions.push(s); return s; } } },
    }),
}));
vi.mock('@clerk/backend', () => ({ createClerkClient: () => ({ users: { getUserList: async () => ({ data: [] }) } }), verifyToken: async () => ({}) }));

const { __setAuthVerifierForTests } = await import('../api/_auth.js');
const checkout = (await import('../api/checkout.js')).default;
const mockRes = () => { const r = { code: 200, body: null }; r.status = (c) => { r.code = c; return r; }; r.json = (b) => { r.body = b; return r; }; r.setHeader = () => r; r.end = () => r; return r; };

beforeAll(async () => {
    ext.conn = await createSqlJsConn();
    Object.assign(process.env, { STRIPE_SECRET_KEY: 'sk_test_x', VITE_ADMIN_EMAILS: 'admin@test.fr' });
    __setAuthVerifierForTests(async (token) => (token === 'client' ? { userId: 'u_client', email: 'camille@exemple.fr' } : null));
    for (const m of ['error', 'warn', 'log']) vi.spyOn(console, m).mockImplementation(() => {});
});

describe('Remplacement de carte avec code promo enregistré', () => {
    it('page Stripe : « le 1er mois est offert », pas le plein tarif', async () => {
        const extra = { frequence: 'mensuel', offre: 'notification', payment_status: 'card_saved', card_saved_at: '2026-12-15T10:00:00Z', card_declined_at: '2026-12-16T09:00:00Z', stripe_customer_id: 'cus_R', stripe_promotion_code_id: 'promo_1', code_promo: 'BIENVENUE', code_promo_label: '1er mois : 0 €' };
        await ext.conn.execute("INSERT INTO demandes (id, clientName, email, company, city, plan, amount, status, date, extra_info) VALUES ('req_promo1', 'Camille Duran', 'camille@exemple.fr', 'EXEMPLE', 'Toulouse (31)', 'Essentiel', '19.20', 'en_attente', '2026-12-15', ?)", [JSON.stringify(extra)]);
        const res = mockRes();
        await checkout({ method: 'POST', headers: { host: 'site.test', origin: 'https://site.test', authorization: 'Bearer client' }, body: { interval: 'month', metadata: { demande_id: 'req_promo1' } }, query: {} }, res);
        expect(res.code).toBe(200);
        const params = ext.sessions.at(-1).params;
        expect(params.mode).toBe('setup');
        expect(params.custom_text.submit.message).toContain('le 1er mois est offert');
        expect(params.custom_text.submit.message).not.toContain('Le 1er paiement de 19,20 € TTC (forfait');
    });
});
