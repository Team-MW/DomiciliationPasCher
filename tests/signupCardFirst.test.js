// Inscription « carte d'abord, prélèvement à la validation » (audit du 10/12/2026, section 3), de bout en bout :
// vrais modules serveur (fulfillment, service de données, cron) sur une base SQL en mémoire ; Stripe simulé qui
// enregistre CHAQUE appel. On prouve : 0 € à l'inscription, prélèvement exact à la validation, refus sans débit.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createSqlJsConn } from './helpers/sqlJsConn.js';
import { createDataService } from '../api/_data-service.js';
import { fulfillCheckoutSession, isCheckoutSessionPaid } from '../api/_checkout-fulfillment.js';
import { releaseSavedCard, SignupPaymentDeclined, describeDecline } from '../api/_signup-charge.js';
import { processSignupDocuments } from '../api/_notifications.js';
import { buildTransactionalEmail } from '../api/_email-core.js';
import { cardSavedPatch, isCardSavedOnly, dueSignupDocumentReminder, SIGNUP_DOCUMENT_REMINDER_DAYS } from '../shared/signupPayment.js';
import { computeMissingDocuments } from '../shared/documentRequest.js';
import { planAmountTtc, PLAN_CATALOG } from '../shared/plans.js';
import { parisDaysBetween } from '../shared/parisDate.js';

const EMAIL = 'camille@exemple.fr';

/** Stripe simulé : enregistre les appels ; `behavior` pilote la réponse de subscriptions.create. */
function fakeStripe({ behavior = 'paid', existingSubs = [], cards = [{ id: 'pm_card_1' }], invoiceAmount = null } = {}) {
    const calls = { create: [], detach: [], retrieveSub: [], setupIntents: [], prices: [] };
    const state = { behavior };
    const stripe = {
        calls, state,
        setupIntents: { retrieve: vi.fn(async (id) => { calls.setupIntents.push(id); return { id, payment_method: 'pm_card_1' }; }) },
        paymentMethods: {
            list: vi.fn(async () => ({ data: cards })),
            detach: vi.fn(async (id) => { calls.detach.push(id); return { id }; }),
        },
        invoices: { retrieve: vi.fn(async (id) => ({ id, status: state.behavior === 'action' ? 'open' : 'paid', amount_paid: invoiceAmount ?? stripe.lastAmount, amount_due: stripe.lastAmount, hosted_invoice_url: `https://invoice.stripe.test/${id}` })) },
        prices: { create: vi.fn(async (params, opts) => { const price = { id: `price_${calls.prices.length + 1}`, ...params }; calls.prices.push({ params, opts, id: price.id }); return price; }) },
        subscriptions: {
            list: vi.fn(async () => ({ data: existingSubs })),
            retrieve: vi.fn(async (id) => { calls.retrieveSub.push(id); return { id, status: 'active', latest_invoice: 'in_1', default_payment_method: 'pm_card_1' }; }),
            create: vi.fn(async (params, opts) => {
                calls.create.push({ params, opts });
                // Comme la vraie API : un abonnement n'accepte PAS de produit décrit à la volée (price_data.product_data).
                if (params.items.some((i) => i.price_data)) throw Object.assign(new Error('Received unknown parameter: items[0][price_data][product_data]'), { type: 'StripeInvalidRequestError' });
                const price = calls.prices.find((x) => x.id === params.items[0].price);
                if (!price) throw Object.assign(new Error(`No such price: ${params.items[0].price}`), { type: 'StripeInvalidRequestError' });
                stripe.lastAmount = price.params.unit_amount;
                if (params.payment_behavior === 'error_if_incomplete') {
                    if (state.behavior === 'declined') throw Object.assign(new Error('Your card has insufficient funds.'), { type: 'StripeCardError', code: 'card_declined', decline_code: 'insufficient_funds' });
                    if (state.behavior === 'action') throw Object.assign(new Error('Payment for this subscription requires additional user action'), { type: 'StripeCardError', code: 'subscription_payment_intent_requires_action' });
                    if (state.behavior === 'down') throw Object.assign(new Error('An error occurred with our connection to Stripe'), { type: 'StripeConnectionError' });
                    return { id: 'sub_new_1', status: 'active', latest_invoice: 'in_1' };
                }
                return { id: 'sub_incomplete_1', status: 'incomplete', latest_invoice: 'in_action_1' };
            }),
        },
    };
    return stripe;
}

async function setup({ stripe = fakeStripe(), plan = 'Confort', offre = 'scan', frequence = 'mensuel', extra = {} } = {}) {
    const conn = await createSqlJsConn();
    const outbox = [];
    const sendEmail = vi.fn(async (body) => { outbox.push(body); });
    const service = createDataService({ conn, sendEmail, getStripe: () => stripe });
    await service.init();
    const demande = await service.addDemande({
        clientName: 'Camille Duran - 📞 0612345678', email: EMAIL, company: 'EXEMPLE SASU', city: 'Toulouse (31)', plan, amount: '28.80',
        extra_info: { prenom: 'Camille', nom: 'Duran', telephone: '0612345678', offre, frequence, typeProjet: 'domiciliation', ...extra },
    });
    const all = (sql, p) => conn.all(sql, p);
    return { conn, service, stripe, outbox, sendEmail, demande, all };
}

const setupSession = (demandeId, over = {}) => ({
    id: 'cs_setup_1', mode: 'setup', status: 'complete', payment_status: 'no_payment_required', customer: 'cus_CAMILLE', setup_intent: 'seti_1',
    metadata: { demande_id: demandeId, planId: 'scan-plus', interval: 'month', email: EMAIL, clientName: 'Camille Duran', amount_ttc: '28.8' },
    customer_details: { email: EMAIL }, ...over,
});

const extraOf = async (ctx, table = 'demandes') => JSON.parse((ctx.all(`SELECT extra_info FROM ${table}`))[0].extra_info);

describe('1. Inscription : la carte est enregistrée, RIEN n’est prélevé', () => {
    it('session Stripe « setup » terminée → demande en attente de validation, carte enregistrée, aucun abonnement', async () => {
        const ctx = await setup();
        const session = setupSession(ctx.demande.id);
        expect(isCheckoutSessionPaid(session)).toBe(true);
        const r = await fulfillCheckoutSession(session, { conn: ctx.conn, baseUrl: 'https://s', sendEmail: ctx.sendEmail });
        expect(r).toMatchObject({ kind: 'demande', ok: true, firstTime: true });

        expect(ctx.all('SELECT status FROM demandes')[0].status).toBe('en_attente');
        const extra = await extraOf(ctx);
        expect(extra).toMatchObject({ payment_status: 'card_saved', stripe_customer_id: 'cus_CAMILLE', stripe_setup_intent_id: 'seti_1', stripe_session_id: 'cs_setup_1' });
        expect(extra.card_saved_at).toBeTruthy();
        expect(extra.paid_at).toBeUndefined(); // pas payé : le paiement viendra à la validation
        expect(extra.stripe_subscription_id).toBeUndefined();
        expect(isCardSavedOnly(extra)).toBe(true);
        // Stripe : aucun abonnement créé, aucune facture
        expect(ctx.stripe.subscriptions.create).not.toHaveBeenCalled();

        // Email de bienvenue : variante « carte enregistrée »
        expect(ctx.outbox).toHaveLength(1);
        expect(ctx.outbox[0]).toMatchObject({ email: EMAIL, cardSaved: true });
        const mail = buildTransactionalEmail(ctx.outbox[0], { baseUrl: 'https://s' });
        expect(mail.text).toMatch(/votre carte est enregistrée et aucun montant n'a été prélevé/);
        expect(mail.text).toMatch(/Déposez vos justificatifs/);
        expect(mail.text).toMatch(/Dossier refusé : rien n'est débité/);
        expect(mail.text).not.toMatch(/votre paiement est confirmé/);
        expect(mail.adminCopy.html).toMatch(/carte est enregistrée, rien n’est prélevé/);
    });

    it('rejeu (webhook + retour navigateur) : pas de 2e email ; ancienne session payée : toujours « payée » comme avant', async () => {
        const ctx = await setup();
        const session = setupSession(ctx.demande.id);
        await fulfillCheckoutSession(session, { conn: ctx.conn, baseUrl: 'https://s', sendEmail: ctx.sendEmail });
        const again = await fulfillCheckoutSession(session, { conn: ctx.conn, baseUrl: 'https://s', sendEmail: ctx.sendEmail });
        expect(again.firstTime).toBe(false);
        expect(ctx.outbox).toHaveLength(1);

        const legacy = await setup();
        await fulfillCheckoutSession({ id: 'cs_old', mode: 'subscription', status: 'complete', payment_status: 'paid', customer: 'cus_OLD', metadata: { demande_id: legacy.demande.id, planId: 'scan-plus', interval: 'month', email: EMAIL } }, { conn: legacy.conn, baseUrl: 'https://s', sendEmail: legacy.sendEmail });
        const extra = await extraOf(legacy);
        expect(extra.paid_at).toBeTruthy();
        expect(extra.payment_status).toBeUndefined();
        expect(legacy.outbox[0].cardSaved).toBe(false);
    });

    it('champs posés par une session setup (code promo conservé pour l’abonnement)', () => {
        const patch = cardSavedPatch(setupSession('req_1', { metadata: { promo_code: 'TESTADMIN1', promo_code_id: 'promo_9' } }), new Date('2026-12-14T10:00:00Z'));
        expect(patch).toMatchObject({ payment_status: 'card_saved', card_saved_at: '2026-12-14T10:00:00.000Z', stripe_promotion_code_id: 'promo_9', code_promo: 'TESTADMIN1', card_declined_at: null });
        expect('paid_at' in patch).toBe(false);
    });
});

const PLAN_ID_OF = { notification: 'essentiel', scan: 'scan-plus', reexpedition: 'physique' };
async function signedUp(options = {}) {
    const ctx = await setup(options);
    // La session Stripe porte la formule de la demande (sinon le garde-fou « formule différente » la rejette).
    const metadata = { demande_id: ctx.demande.id, planId: PLAN_ID_OF[options.offre || 'scan'], interval: options.frequence === 'annuel' ? 'year' : 'month', email: EMAIL, clientName: 'Camille Duran' };
    const r = await fulfillCheckoutSession(setupSession(ctx.demande.id, { metadata }), { conn: ctx.conn, baseUrl: 'https://s', sendEmail: ctx.sendEmail });
    expect(r).toMatchObject({ ok: true, firstTime: true });
    ctx.outbox.length = 0;
    return ctx;
}

describe('2. Validation : le 1er paiement est prélevé à ce moment-là, au bon montant', () => {
    it('Confort mensuel : abonnement créé avec la carte enregistrée, 28,80 € TTC, clé d’idempotence, client actif', async () => {
        const ctx = await signedUp();
        const created = await ctx.service.traiterDemande(ctx.demande.id);

        // Un seul appel de prélèvement, avec les bons paramètres
        expect(ctx.stripe.calls.create).toHaveLength(1);
        const { params, opts } = ctx.stripe.calls.create[0];
        expect(params.customer).toBe('cus_CAMILLE');
        expect(params.default_payment_method).toBe('pm_card_1');
        expect(params.payment_behavior).toBe('error_if_incomplete'); // carte refusée = aucun abonnement
        expect(params.off_session).toBe(true);
        // Prix Stripe créé d'abord (produit + montant + périodicité), puis abonnement sur ce prix
        expect(ctx.stripe.calls.prices).toHaveLength(1);
        expect(ctx.stripe.calls.prices[0].params).toMatchObject({ currency: 'eur', unit_amount: 2880, recurring: { interval: 'month' }, product_data: { name: 'Forfait Confort' } });
        expect(ctx.stripe.calls.prices[0].opts.idempotencyKey).toBe(`signup-sub-${ctx.demande.id}-pm_card_1-price`);
        expect(params.items).toEqual([{ price: 'price_1', quantity: 1 }]);
        expect(params.metadata).toMatchObject({ demande_id: ctx.demande.id, planId: 'scan-plus', interval: 'month', email: EMAIL });
        expect(params.discounts).toBeUndefined();
        expect(opts.idempotencyKey).toBe(`signup-sub-${ctx.demande.id}-pm_card_1`);
        expect(ctx.stripe.calls.setupIntents).toEqual(['seti_1']);

        // Résultat pour l'admin
        expect(created.firstPayment).toEqual({ kind: 'charged', amount: 28.8, subscriptionId: 'sub_new_1' });
        // Fiche client : active, payée, abonnement relié, date de souscription = jour du prélèvement
        const client = ctx.all('SELECT status, since, plan, extra_info FROM clients')[0];
        expect(client.status).toBe('actif');
        const extra = JSON.parse(client.extra_info);
        expect(extra).toMatchObject({ payment_status: 'paid', stripe_subscription_id: 'sub_new_1', stripe_customer_id: 'cus_CAMILLE', stripe_payment_method_id: 'pm_card_1' });
        expect(extra.paid_at.slice(0, 10)).toBe(new Date().toISOString().slice(0, 10));
        expect(extra.first_payment).toMatchObject({ kind: 'charged', amountCents: 2880, invoiceId: 'in_1' });
        expect(ctx.all('SELECT COUNT(*) AS n FROM demandes')[0].n).toBe(0);
        // Pas de faux paiement « Ajout Manuel » : le vrai paiement est celui de Stripe
        expect(ctx.all('SELECT COUNT(*) AS n FROM payments')[0].n).toBe(0);

        // Email « dossier validé » avec le montant prélevé
        const approval = ctx.outbox.find((m) => m.type === 'approval');
        expect(approval).toMatchObject({ email: EMAIL, amountCharged: 28.8, frequence: 'mensuel' });
        const mail = buildTransactionalEmail(approval, { baseUrl: 'https://s' });
        expect(mail.text).toMatch(/Le premier paiement de 28,80 € TTC pour le premier mois a été prélevé aujourd'hui/);
    });

    it.each([
        ['Essentiel', 'notification', 'mensuel', 'essentiel', 'month'],
        ['Essentiel', 'notification', 'annuel', 'essentiel', 'year'],
        ['Confort', 'scan', 'annuel', 'scan-plus', 'year'],
        ['Premium', 'reexpedition', 'mensuel', 'physique', 'month'],
        ['Premium', 'reexpedition', 'annuel', 'physique', 'year'],
    ])('%s %s %s : montant prélevé = prix TTC du catalogue', async (plan, offre, frequence, planId, interval) => {
        const ctx = await signedUp({ plan, offre, frequence });
        await ctx.service.traiterDemande(ctx.demande.id);
        const { params } = ctx.stripe.calls.create[0];
        const price = ctx.stripe.calls.prices[0].params;
        const expected = Math.round(planAmountTtc(PLAN_CATALOG[planId].ht, interval) * 100);
        expect(params.items).toEqual([{ price: 'price_1', quantity: 1 }]);
        expect(price.unit_amount).toBe(expected);
        expect(price.recurring.interval).toBe(interval);
        expect(price.product_data.name).toBe(`Forfait ${PLAN_CATALOG[planId].name}`);
    });

    it('code promo du tunnel : appliqué à l’abonnement ; l’email annonce le montant réellement payé (0 €)', async () => {
        const ctx = await signedUp({ stripe: fakeStripe({ invoiceAmount: 0 }) });
        // Code promo saisi dans le tunnel : conservé sur la demande par la session (promo_code_id)
        const row = ctx.all('SELECT id, extra_info FROM demandes')[0];
        await ctx.conn.execute('UPDATE demandes SET extra_info = ? WHERE id = ?', [JSON.stringify({ ...JSON.parse(row.extra_info), stripe_promotion_code_id: 'promo_9', code_promo: 'TESTADMIN1' }), row.id]);
        const created = await ctx.service.traiterDemande(row.id);
        expect(ctx.stripe.calls.create[0].params.discounts).toEqual([{ promotion_code: 'promo_9' }]);
        expect(created.firstPayment).toMatchObject({ kind: 'charged', amount: 0 });
        const mail = buildTransactionalEmail(ctx.outbox.find((m) => m.type === 'approval'), { baseUrl: 'https://s' });
        expect(mail.text).toMatch(/Le premier paiement de 0,00 € TTC/);
    });

    it('double validation : la demande n’existe plus, aucun 2e prélèvement', async () => {
        const ctx = await signedUp();
        await ctx.service.traiterDemande(ctx.demande.id);
        expect(await ctx.service.traiterDemande(ctx.demande.id)).toBeUndefined();
        expect(ctx.stripe.calls.create).toHaveLength(1);
    });

    it('panne après le prélèvement : une nouvelle validation REPREND l’abonnement, sans redébiter', async () => {
        const ctx = await signedUp();
        const row = ctx.all('SELECT id, extra_info FROM demandes')[0];
        // État laissé par une validation interrompue : abonnement déjà noté sur la demande
        await ctx.conn.execute('UPDATE demandes SET extra_info = ? WHERE id = ?', [JSON.stringify({ ...JSON.parse(row.extra_info), stripe_subscription_id: 'sub_new_1' }), row.id]);
        const created = await ctx.service.traiterDemande(row.id);
        expect(ctx.stripe.subscriptions.create).not.toHaveBeenCalled();
        expect(ctx.stripe.calls.retrieveSub).toEqual(['sub_new_1']);
        expect(created.firstPayment).toMatchObject({ kind: 'charged', subscriptionId: 'sub_new_1' });
        expect(ctx.all('SELECT status FROM clients')[0].status).toBe('actif');
    });

    it('ancienne demande déjà payée au tunnel : validée sans aucun appel de prélèvement', async () => {
        const ctx = await setup();
        await fulfillCheckoutSession({ id: 'cs_old', mode: 'subscription', status: 'complete', payment_status: 'paid', customer: 'cus_OLD', metadata: { demande_id: ctx.demande.id, planId: 'scan-plus', interval: 'month', email: EMAIL } }, { conn: ctx.conn, baseUrl: 'https://s', sendEmail: ctx.sendEmail });
        const created = await ctx.service.traiterDemande(ctx.demande.id);
        expect(ctx.stripe.subscriptions.create).not.toHaveBeenCalled();
        expect(created.firstPayment).toBeNull();
        expect(ctx.all('SELECT status FROM clients')[0].status).toBe('actif');
    });
});

describe('3. Carte refusée ou banque à confirmer : jamais d’état bancal', () => {
    it('carte refusée : AUCUN abonnement, dossier toujours en attente, client prévenu, message clair pour l’admin', async () => {
        const ctx = await signedUp({ stripe: fakeStripe({ behavior: 'declined' }) });
        await expect(ctx.service.traiterDemande(ctx.demande.id)).rejects.toThrow(/Carte refusée par la banque \(provision insuffisante\)\. Rien n'a été prélevé et le dossier reste en attente/);
        expect(ctx.all('SELECT COUNT(*) AS n FROM clients')[0].n).toBe(0);
        expect(ctx.all('SELECT status FROM demandes')[0].status).toBe('en_attente');
        const extra = await extraOf(ctx);
        expect(extra.card_declined_reason).toBe('provision insuffisante');
        expect(extra.card_declined_at).toBeTruthy();
        expect(extra.stripe_subscription_id).toBeUndefined();
        expect(extra.payment_status).toBe('card_saved');
        const mail = ctx.outbox.find((m) => m.type === 'card_declined');
        expect(mail).toMatchObject({ email: EMAIL, notes: 'provision insuffisante' });
        const built = buildTransactionalEmail(mail, { baseUrl: 'https://s' });
        expect(built.text).toMatch(/Rien n'a été prélevé/);
        expect(built.html).toContain('https://s/app/espace-client?tab=paiement');
        expect(ctx.outbox.some((m) => m.type === 'approval')).toBe(false);
    });

    it('le client enregistre une autre carte, puis la validation prélève avec la NOUVELLE carte', async () => {
        const stripe = fakeStripe({ behavior: 'declined' });
        const ctx = await signedUp({ stripe });
        await expect(ctx.service.traiterDemande(ctx.demande.id)).rejects.toThrow(/Carte refusée/);
        // Nouvelle session setup pour la même demande (bouton « Enregistrer une autre carte »)
        stripe.setupIntents.retrieve.mockImplementation(async (id) => ({ id, payment_method: 'pm_card_2' }));
        const r = await fulfillCheckoutSession(setupSession(ctx.demande.id, { id: 'cs_setup_2', setup_intent: 'seti_2' }), { conn: ctx.conn, baseUrl: 'https://s', sendEmail: ctx.sendEmail });
        expect(r).toMatchObject({ ok: true, firstTime: false, cardUpdated: true });
        const extra = await extraOf(ctx);
        expect(extra).toMatchObject({ stripe_setup_intent_id: 'seti_2', stripe_session_id: 'cs_setup_2', card_declined_at: null });
        expect(ctx.outbox.filter((m) => !m.type)).toHaveLength(0); // pas de 2e email de bienvenue

        stripe.state.behavior = 'paid';
        const created = await ctx.service.traiterDemande(ctx.demande.id);
        const last = stripe.calls.create[stripe.calls.create.length - 1];
        expect(last.params.default_payment_method).toBe('pm_card_2');
        expect(last.opts.idempotencyKey).toBe(`signup-sub-${ctx.demande.id}-pm_card_2`); // nouvelle clé : la tentative refusée n'est pas rejouée
        expect(created.firstPayment.kind).toBe('charged');
    });

    it('3-D Secure exigé : abonnement créé « à confirmer », lien de paiement envoyé au client, dossier validé', async () => {
        const ctx = await signedUp({ stripe: fakeStripe({ behavior: 'action' }) });
        const created = await ctx.service.traiterDemande(ctx.demande.id);
        expect(ctx.stripe.calls.create.map((c) => c.params.payment_behavior)).toEqual(['error_if_incomplete', 'allow_incomplete']);
        expect(created.firstPayment).toMatchObject({ kind: 'requires_action', subscriptionId: 'sub_incomplete_1', amount: 28.8 });
        const extra = JSON.parse(ctx.all('SELECT extra_info FROM clients')[0].extra_info);
        expect(extra.payment_status).toBe('card_saved'); // pas encore payé : les relances d'impayé prennent le relais
        expect(extra.paid_at).toBeUndefined();
        expect(extra.payment_action_url).toBe('https://invoice.stripe.test/in_action_1');
        const approval = ctx.outbox.find((m) => m.type === 'approval');
        expect(approval.paymentActionUrl).toBe('https://invoice.stripe.test/in_action_1');
        const built = buildTransactionalEmail(approval, { baseUrl: 'https://s' });
        expect(built.html).toContain('Confirmer mon paiement');
        expect(built.html).toContain('https://invoice.stripe.test/in_action_1');
    });

    it('Stripe injoignable : erreur remontée, rien de créé, on peut réessayer', async () => {
        const ctx = await signedUp({ stripe: fakeStripe({ behavior: 'down' }) });
        await expect(ctx.service.traiterDemande(ctx.demande.id)).rejects.toThrow(/connection to Stripe/);
        expect(ctx.all('SELECT COUNT(*) AS n FROM clients')[0].n).toBe(0);
        expect(ctx.all('SELECT status FROM demandes')[0].status).toBe('en_attente');
        ctx.stripe.state.behavior = 'paid';
        expect((await ctx.service.traiterDemande(ctx.demande.id)).firstPayment.kind).toBe('charged');
    });

    it('sans Stripe configuré : validation refusée plutôt qu’un client actif jamais prélevé', async () => {
        const ctx = await signedUp();
        const service = createDataService({ conn: ctx.conn, sendEmail: ctx.sendEmail });
        await expect(service.traiterDemande(ctx.demande.id)).rejects.toThrow(/Stripe indisponible/);
        expect(ctx.all('SELECT COUNT(*) AS n FROM clients')[0].n).toBe(0);
    });

    it('messages de refus lisibles', () => {
        expect(describeDecline({ decline_code: 'expired_card' })).toBe('carte expirée');
        expect(describeDecline({ code: 'card_declined', raw: { message: 'Your card was declined.' } })).toBe('Your card was declined.');
        expect(new SignupPaymentDeclined('x', { code: 'card_declined' }).code).toBe('card_declined');
    });
});

describe('4. Refus du dossier : rien n’est débité, le client est prévenu', () => {
    it('carte détachée, AUCUN abonnement créé, email de refus avec le motif, demande et documents supprimés', async () => {
        const ctx = await signedUp();
        await ctx.service.addDocument(ctx.demande.id, { name: "Pièce d'identité.png", url: 'https://res.cloudinary.com/x/id.png', owner: 'client' });
        const report = await ctx.service.refuserDemande(ctx.demande.id, { reason: 'Justificatif de domicile de plus de 3 mois' });
        expect(report).toMatchObject({ stripe: 'card_detached', emailSent: true, alreadyCharged: false });
        expect(ctx.stripe.calls.detach).toEqual(['pm_card_1']);
        expect(ctx.stripe.subscriptions.create).not.toHaveBeenCalled();
        expect(ctx.all('SELECT COUNT(*) AS n FROM demandes')[0].n).toBe(0);
        expect(ctx.all('SELECT COUNT(*) AS n FROM documents')[0].n).toBe(0);
        expect(ctx.all('SELECT COUNT(*) AS n FROM clients')[0].n).toBe(0);
        const mail = ctx.outbox.find((m) => m.type === 'demande_refusee');
        const built = buildTransactionalEmail(mail, { baseUrl: 'https://s' });
        expect(built.text).toMatch(/Aucun montant n'a été prélevé/);
        expect(built.text).toMatch(/Motif : Justificatif de domicile de plus de 3 mois/);
        expect(`${built.text}${built.html}`).not.toMatch(/undefined|NaN/);
    });

    it('ancien client avec un abonnement en cours sur la même fiche Stripe : sa carte n’est PAS détachée', async () => {
        const ctx = await signedUp({ stripe: fakeStripe({ existingSubs: [{ id: 'sub_old', status: 'active' }] }) });
        const report = await ctx.service.refuserDemande(ctx.demande.id);
        expect(report.stripe).toBe('kept_active_subscription');
        expect(ctx.stripe.calls.detach).toEqual([]);
        expect(await releaseSavedCard(fakeStripe({ cards: [] }), { customerId: 'cus_x' })).toBe('no_card');
    });

    it('Stripe en panne au moment du refus : le refus aboutit quand même (sans abonnement, rien ne peut être prélevé)', async () => {
        const stripe = fakeStripe();
        stripe.subscriptions.list.mockRejectedValue(new Error('timeout'));
        const ctx = await signedUp({ stripe });
        const report = await ctx.service.refuserDemande(ctx.demande.id);
        expect(report).toMatchObject({ stripe: 'error', emailSent: true });
        expect(ctx.all('SELECT COUNT(*) AS n FROM demandes')[0].n).toBe(0);
    });

    it('ancienne demande déjà payée : signalée « à rembourser », jamais « rien prélevé »', async () => {
        const ctx = await setup();
        await fulfillCheckoutSession({ id: 'cs_old', mode: 'subscription', status: 'complete', payment_status: 'paid', customer: 'cus_OLD', metadata: { demande_id: ctx.demande.id, planId: 'scan-plus', interval: 'month', email: EMAIL } }, { conn: ctx.conn, baseUrl: 'https://s', sendEmail: ctx.sendEmail });
        const report = await ctx.service.refuserDemande(ctx.demande.id);
        expect(report).toMatchObject({ alreadyCharged: true, stripe: 'already_charged' });
        expect(ctx.stripe.calls.detach).toEqual([]);
    });

    it('demande inconnue : rien', async () => {
        const ctx = await setup();
        expect(await ctx.service.refuserDemande('req_inconnue')).toBeUndefined();
    });
});

describe('5. Justificatifs après l’inscription : suivi et relances', () => {
    it('pièces manquantes calculées depuis les documents déposés dans l’espace client', () => {
        expect(computeMissingDocuments(['identite', 'justificatif'], { extra: {}, documents: [] })).toEqual(['identite', 'justificatif']);
        expect(computeMissingDocuments(['identite', 'justificatif'], { extra: {}, documents: [{ name: "Pièce d'identité recto.png" }] })).toEqual(['justificatif']);
        expect(computeMissingDocuments(['identite', 'justificatif'], { extra: {}, documents: [{ name: 'CNI.pdf' }, { name: 'Justificatif de domicile.pdf' }] })).toEqual([]);
        expect(computeMissingDocuments(['identite', 'justificatif'], { extra: { pieceIdentiteUrl: 'https://x', justificatifDomicileUrl: 'https://y' }, documents: [] })).toEqual([]);
    });

    it('la liste admin indique carte enregistrée et justificatifs manquants', async () => {
        const ctx = await signedUp();
        let [d] = await ctx.service.getDemandes();
        expect(d).toMatchObject({ cardSaved: true, documentsCount: 0, missingDocuments: ['identite', 'justificatif'] });
        await ctx.service.addDocument(ctx.demande.id, { name: "Pièce d'identité.png", url: 'https://res.cloudinary.com/x/id.png', owner: 'client' });
        await ctx.service.addDocument(ctx.demande.id, { name: 'Justificatif de domicile.pdf', url: 'https://res.cloudinary.com/x/dom.png', owner: 'client' });
        [d] = await ctx.service.getDemandes();
        expect(d).toMatchObject({ documentsCount: 2, missingDocuments: [] });
    });

    it('relances à J+1, J+3, J+7, J+14 tant que les pièces manquent ; arrêt dès qu’elles sont déposées', async () => {
        const ctx = await signedUp();
        const saved = new Date((await extraOf(ctx)).card_saved_at);
        const at = (days) => new Date(saved.getTime() + days * 86400000 + 3600000);
        const transporter = { sendMail: vi.fn(async () => ({ messageId: 'm' })) };
        const run = (now) => processSignupDocuments({ conn: ctx.conn, transporter, from: 's@x.fr', baseUrl: 'https://s', now });

        expect((await run(at(0))).signupDocumentRemindersSent).toBe(0);
        expect((await run(at(1))).signupDocumentRemindersSent).toBe(1);
        expect((await run(at(1))).signupDocumentRemindersSent).toBe(0); // pas deux fois le même jour
        const first = transporter.sendMail.mock.calls[0][0];
        expect(first.to).toBe(EMAIL);
        expect(first.text).toMatch(/Pour que nous puissions VALIDER votre dossier, il nous manque/);
        expect(first.text).toMatch(/pièce d’identité \(recto et verso\) et justificatif de domicile de moins de 3 mois/i);
        expect(first.text).not.toMatch(/est validé\. Pour le finaliser/);
        expect((await run(at(3))).signupDocumentRemindersSent).toBe(1);
        expect((await extraOf(ctx)).doc_reminders_sent).toEqual([1, 3]);
        const logs = ctx.all('SELECT type FROM email_logs');
        expect(logs.every((l) => l.type === 'signup_documents_reminder')).toBe(true);

        await ctx.service.addDocument(ctx.demande.id, { name: "Pièce d'identité.png", url: 'https://res.cloudinary.com/x/id.png', owner: 'client' });
        await ctx.service.addDocument(ctx.demande.id, { name: 'Justificatif de domicile.pdf', url: 'https://res.cloudinary.com/x/dom.png', owner: 'client' });
        expect((await run(at(7))).signupDocumentRemindersSent).toBe(0);
        expect(transporter.sendMail).toHaveBeenCalledTimes(2);
    });

    it('calendrier des relances', () => {
        const extra = { payment_status: 'card_saved', card_saved_at: '2026-12-01T10:00:00.000Z' };
        const due = (d, sent = []) => dueSignupDocumentReminder({ ...extra, doc_reminders_sent: sent }, new Date(`2026-12-${String(d).padStart(2, '0')}T09:00:00Z`), parisDaysBetween);
        expect(due(1)).toBeNull();
        expect(due(2)).toMatchObject({ day: 1, isLast: false });
        expect(due(9, [1])).toMatchObject({ day: 7, covered: [3, 7] });
        expect(due(16, [1, 3, 7])).toMatchObject({ day: 14, isLast: true });
        expect(due(30, [...SIGNUP_DOCUMENT_REMINDER_DAYS])).toBeNull();
        expect(dueSignupDocumentReminder({ payment_status: 'paid', card_saved_at: extra.card_saved_at }, new Date('2026-12-20'), parisDaysBetween)).toBeNull();
    });
});

beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}); vi.spyOn(console, 'warn').mockImplementation(() => {}); });
