// @vitest-environment node
// Carte d'abord, par les VRAIS points d'entrée HTTP (api/checkout, api/stripe-webhook, api/data, contrôle quotidien) :
// prouve le câblage complet (Stripe réellement appelé depuis l'admin, droits, remplacement de carte).
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { createSqlJsConn } from './helpers/sqlJsConn.js';

const ext = vi.hoisted(() => ({ conn: null, outbox: [], sessions: [], subs: [], prices: [], detached: [], behavior: 'paid', subStatus: 'active' }));
vi.mock('../api/_db.js', () => ({ getDbConn: () => ext.conn }));
vi.mock('nodemailer', () => ({ default: { createTransport: () => ({ sendMail: async (m) => { ext.outbox.push(m); return { messageId: '<m@test>' }; } }) } }));
vi.mock('../api/_stripe-client.js', () => ({
    getStripe: () => ({
        webhooks: { constructEvent: (raw) => JSON.parse(Buffer.from(raw).toString()) },
        customers: { list: async () => ({ data: [{ id: 'cus_API', name: 'Camille Duran' }] }), update: async () => ({}), create: async () => ({ id: 'cus_API' }) },
        promotionCodes: { list: async () => ({ data: [] }) },
        checkout: { sessions: { create: async (params) => { const s = { id: `cs_api_${ext.sessions.length + 1}`, url: 'https://checkout.stripe.test/x', params }; ext.sessions.push(s); return s; } } },
        setupIntents: { retrieve: async (id) => ({ id, payment_method: id === 'seti_2' ? 'pm_2' : 'pm_1' }) },
        paymentMethods: { list: async () => ({ data: [{ id: 'pm_1' }] }), detach: async (id) => { ext.detached.push(id); return { id }; } },
        prices: { create: async (params) => { const price = { id: `price_api_${ext.prices.length + 1}`, ...params }; ext.prices.push(price); return price; } },
        invoices: { retrieve: async (id) => ({ id, status: 'paid', amount_paid: ext.prices.at(-1)?.unit_amount, hosted_invoice_url: 'https://inv' }), list: () => ({ [Symbol.asyncIterator]: async function* () {} }) },
        subscriptions: {
            list: async () => ({ data: [], has_more: false }),
            retrieve: async (id) => ({ id, status: ext.subStatus, latest_invoice: 'in_1' }),
            create: async (params, opts) => {
                ext.subs.push({ params, opts });
                if (params.items.some((i) => i.price_data) || !ext.prices.some((p) => p.id === params.items[0].price)) throw Object.assign(new Error('invalid items'), { type: 'StripeInvalidRequestError' });
                if (ext.behavior === 'declined') throw Object.assign(new Error('declined'), { type: 'StripeCardError', code: 'card_declined', decline_code: 'expired_card' });
                return { id: `sub_api_${ext.subs.length}`, status: 'active', latest_invoice: 'in_1' };
            },
        },
        paymentIntents: { list: async () => ({ data: [] }) },
    }),
}));
vi.mock('@clerk/backend', () => ({ createClerkClient: () => ({ users: { getUserList: async () => ({ data: [] }), deleteUser: async () => {} } }), verifyToken: async () => ({}) }));

const { __setAuthVerifierForTests } = await import('../api/_auth.js');
const dataHandler = (await import('../api/data.js')).default;
const checkout = (await import('../api/checkout.js')).default;
const webhook = (await import('../api/stripe-webhook.js')).default;
const { collectHealthIssues } = await import('../api/_health-check.js');

const mockRes = () => { const r = { code: 200, body: null }; r.status = (c) => { r.code = c; return r; }; r.json = (b) => { r.body = b; return r; }; r.setHeader = () => r; r.end = () => r; return r; };
const call = async (handler, { who, body, headers = {} } = {}) => { const res = mockRes(); await handler({ method: 'POST', headers: { host: 'site.test', origin: 'https://site.test', ...(who ? { authorization: `Bearer ${who}` } : {}), ...headers }, body, query: {} }, res); return res; };
const data = async (who, method, ...args) => { const r = await call(dataHandler, { who, body: { method, args } }); return { code: r.code, result: r.body?.result, error: r.body?.error }; };
const rows = (sql, p) => ext.conn.all(sql, p);
const EMAIL = 'camille.api@exemple.fr';
const FUNNEL = { typeProjet: 'domiciliation', formeJuridique: 'SASU', nom: 'Duran', prenom: 'Camille', email: EMAIL, telephone: '0612345678', dateNaissance: '1999-11-11', lieuNaissance: 'Toulouse', nomSociete: 'EXEMPLE SASU', activite: 'Conseil', ville: 'Toulouse (31)', offre: 'notification', frequence: 'mensuel', cgv: true, adressePerso: '1 rue Test, 31000 Toulouse', docsComptablesLieu: 'domicile', lieuxActivite: ['en_ligne'] };
const webhookSetup = async (demandeId, id, setupIntent) => call(webhook, { headers: { 'stripe-signature': 'sig' }, body: Buffer.from(JSON.stringify({ type: 'checkout.session.completed', data: { object: { id, mode: 'setup', status: 'complete', payment_status: 'no_payment_required', customer: 'cus_API', setup_intent: setupIntent, metadata: ext.sessions.at(-1).params.metadata, customer_details: { email: EMAIL } } } })) });

beforeAll(async () => {
    ext.conn = await createSqlJsConn();
    Object.assign(process.env, { SMTP_HOST: 'smtp.test', SMTP_PORT: '465', SMTP_USER: 'site@test.fr', SMTP_PASS: 'abcdabcdabcdabcd', STRIPE_WEBHOOK_SECRET: 'whsec_x', CLERK_SECRET_KEY: 'sk_test_x', VITE_ADMIN_EMAILS: 'admin@test.fr' });
    __setAuthVerifierForTests(async (token) => ({ admin: { userId: 'u_admin', email: 'admin@test.fr' }, client: { userId: 'u_client', email: EMAIL }, pirate: { userId: 'u_p', email: 'pirate@x.fr' } }[token] || null));
    for (const m of ['error', 'warn', 'log']) vi.spyOn(console, m).mockImplementation(() => {});
});

describe('carte d’abord par les points d’entrée HTTP', () => {
    let demandeId;

    it('tunnel → /api/checkout : session d’enregistrement de carte, 0 € dû', async () => {
        const d = await data(null, 'addDemande', { clientName: 'Camille Duran - 📞 0612345678', email: EMAIL, company: 'EXEMPLE SASU', plan: 'Essentiel', extra_info: FUNNEL });
        expect(d.code).toBe(200);
        demandeId = d.result.id;
        const r = await call(checkout, { body: { interval: 'month', metadata: { demande_id: demandeId } } });
        expect(r.code).toBe(200);
        expect(ext.sessions[0].params).toMatchObject({ mode: 'setup', customer: 'cus_API', metadata: { demande_id: demandeId, planId: 'essentiel', amount_ttc: '19.2' } });
        expect(ext.sessions[0].params.line_items).toBeUndefined();
    });

    it('webhook Stripe : carte enregistrée, email de bienvenue « aucun prélèvement », aucun abonnement', async () => {
        expect((await webhookSetup(demandeId, 'cs_done_1', 'seti_1')).code).toBe(200);
        const d = rows('SELECT status, extra_info FROM demandes')[0];
        expect(d.status).toBe('en_attente');
        expect(JSON.parse(d.extra_info)).toMatchObject({ payment_status: 'card_saved', stripe_customer_id: 'cus_API', stripe_setup_intent_id: 'seti_1' });
        expect(ext.subs).toHaveLength(0);
        const welcome = ext.outbox.find((m) => m.to === EMAIL);
        expect(welcome.text).toMatch(/aucun montant n'a été prélevé/);
    });

    it('le client (compte lié) dépose ses pièces sur sa demande ; l’admin voit le dossier complet', async () => {
        for (const name of ["Pièce d'identité.png", 'Justificatif de domicile.png']) {
            expect((await data('client', 'addDocument', demandeId, { name, url: 'https://res.cloudinary.com/demo/x.png', type: 'image/png' })).code).toBe(200);
        }
        expect((await data('pirate', 'addDocument', demandeId, { name: 'x.png', url: 'https://res.cloudinary.com/demo/x.png' })).code).toBe(403);
        const list = await data('admin', 'getDemandes');
        expect(list.result[0]).toMatchObject({ cardSaved: true, missingDocuments: [], documentsCount: 2 });
    });

    it('un client ne peut ni valider ni refuser un dossier', async () => {
        expect((await data('client', 'traiterDemande', demandeId)).code).toBe(403);
        expect((await data('client', 'refuserDemande', demandeId)).code).toBe(403);
        expect(ext.subs).toHaveLength(0);
    });

    it('validation avec carte refusée : rien n’est créé ; le client enregistre une autre carte via /api/checkout', async () => {
        ext.behavior = 'declined';
        const r = await data('admin', 'traiterDemande', demandeId);
        // L'admin lit la cause (avant : « Erreur serveur, réessayez plus tard »)
        expect(r.code).toBe(409);
        expect(r.error).toMatch(/Carte refusée par la banque \(carte expirée\)\. Rien n'a été prélevé/);
        expect(rows('SELECT COUNT(*) AS n FROM clients')[0].n).toBe(0);
        expect(ext.outbox.some((m) => m.to === EMAIL && /moyen de paiement valide/.test(m.subject))).toBe(true);

        // Nouvelle carte : la demande est « en attente » avec carte enregistrée → session setup acceptée
        // Remplacement de carte : refusé sans connexion et à un autre compte, accepté pour le titulaire
        expect((await call(checkout, { body: { interval: 'month', metadata: { demande_id: demandeId } } })).code).toBe(401);
        expect((await call(checkout, { who: 'pirate', body: { interval: 'month', metadata: { demande_id: demandeId } } })).code).toBe(403);
        const again = await call(checkout, { who: 'client', body: { interval: 'month', metadata: { demande_id: demandeId } } });
        expect(again.code).toBe(200);
        expect(ext.sessions.at(-1).params.mode).toBe('setup');
        expect((await webhookSetup(demandeId, 'cs_done_2', 'seti_2')).code).toBe(200);
        const extra = JSON.parse(rows('SELECT extra_info FROM demandes')[0].extra_info);
        expect(extra).toMatchObject({ stripe_setup_intent_id: 'seti_2', card_declined_at: null });
    });

    it('validation par l’admin : abonnement créé avec la nouvelle carte, 19,20 € prélevés, client actif', async () => {
        ext.behavior = 'paid';
        const r = await data('admin', 'traiterDemande', demandeId);
        expect(r.code).toBe(200);
        expect(r.result.firstPayment).toMatchObject({ kind: 'charged', amount: 19.2 });
        const last = ext.subs.at(-1);
        expect(last.params).toMatchObject({ customer: 'cus_API', default_payment_method: 'pm_2', payment_behavior: 'error_if_incomplete' });
        expect(last.params.items).toEqual([{ price: ext.prices.at(-1).id, quantity: 1 }]);
        expect(ext.prices.at(-1)).toMatchObject({ unit_amount: 1920, currency: 'eur', recurring: { interval: 'month' }, product_data: { name: 'Forfait Essentiel' } });
        const c = rows('SELECT status, extra_info FROM clients')[0];
        expect(c.status).toBe('actif');
        expect(JSON.parse(c.extra_info)).toMatchObject({ payment_status: 'paid', stripe_subscription_id: last && `sub_api_${ext.subs.length}` });
        // Les pièces déposées avant validation suivent le client
        expect(rows('SELECT COUNT(*) AS n FROM documents')[0].n).toBe(2);
        const approval = ext.outbox.find((m) => m.to === EMAIL && /validé/.test(m.subject));
        expect(approval.text).toMatch(/Le premier paiement de 19,20 € TTC/);
        // Après validation, plus de remplacement de carte possible par ce chemin
        expect((await call(checkout, { who: 'client', body: { interval: 'month', metadata: { demande_id: demandeId } } })).code).toBe(400);
    });

    it('refus par l’admin d’un autre dossier : carte détachée, aucun abonnement, email de refus', async () => {
        const before = ext.subs.length;
        const d = await data(null, 'addDemande', { clientName: 'Refus Test', email: 'refus@exemple.fr', company: 'R', plan: 'Essentiel', extra_info: { ...FUNNEL, email: 'refus@exemple.fr', nom: 'Refus' } });
        await call(checkout, { body: { interval: 'month', metadata: { demande_id: d.result.id } } });
        await call(webhook, { headers: { 'stripe-signature': 'sig' }, body: Buffer.from(JSON.stringify({ type: 'checkout.session.completed', data: { object: { id: 'cs_refus', mode: 'setup', status: 'complete', payment_status: 'no_payment_required', customer: 'cus_API', setup_intent: 'seti_1', metadata: ext.sessions.at(-1).params.metadata } } })) });
        const r = await data('admin', 'refuserDemande', d.result.id, { reason: 'Pièce illisible' });
        expect(r.code).toBe(200);
        expect(r.result).toMatchObject({ stripe: 'card_detached', emailSent: true });
        expect(ext.detached).toEqual(['pm_1']);
        expect(ext.subs.length).toBe(before);
        expect(rows("SELECT COUNT(*) AS n FROM demandes WHERE email = 'refus@exemple.fr'")[0].n).toBe(0);
        const mail = ext.outbox.find((m) => m.to === 'refus@exemple.fr' && /n’a pas pu être acceptée/.test(m.subject));
        expect(mail.text).toMatch(/Aucun montant n'a été prélevé/);
        expect(mail.text).toMatch(/Pièce illisible/);
    });

    it('contrôle quotidien : dossier validé avec paiement à confirmer signalé, puis régularisé quand Stripe dit « actif »', async () => {
        await ext.conn.execute("INSERT INTO clients (id, name, email, company, city, plan, status, since, renewal, clerkId, clerkStatus, extra_info) VALUES ('c_3ds', 'Trois DS', 'tds@x.fr', 'X', 'T', 'Essentiel', 'actif', '2026-12-14', '2026-12-14', 'u_x', 'linked', ?)", [JSON.stringify({ payment_status: 'card_saved', stripe_subscription_id: 'sub_3ds', stripe_customer_id: 'cus_3' })]);
        const stripe = (await import('../api/_stripe-client.js')).getStripe();
        ext.subStatus = 'incomplete';
        let issues = await collectHealthIssues({ conn: ext.conn, stripe, clerk: null });
        expect(issues.some((i) => i.kind === 'first_payment_pending' && i.email === 'tds@x.fr')).toBe(true);
        ext.subStatus = 'active';
        issues = await collectHealthIssues({ conn: ext.conn, stripe, clerk: null });
        expect(issues.some((i) => i.kind === 'first_payment_pending')).toBe(false);
        expect(JSON.parse(rows("SELECT extra_info FROM clients WHERE id = 'c_3ds'")[0].extra_info).payment_status).toBe('paid');
    });
});
