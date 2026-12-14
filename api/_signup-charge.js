/**
 * Premier prélèvement d'une inscription « carte d'abord » : création de l'abonnement Stripe à la VALIDATION du dossier,
 * avec la carte enregistrée au tunnel (voir shared/signupPayment.js).
 *
 * Garanties :
 *  - `payment_behavior: 'error_if_incomplete'` : si la banque refuse la carte, Stripe ne crée PAS l'abonnement et
 *    renvoie une erreur → SignupPaymentDeclined (le dossier reste en attente, rien n'est prélevé).
 *  - Clé d'idempotence par demande ET par carte : un double clic, ou une nouvelle tentative après une panne de base,
 *    ne crée jamais deux abonnements (Stripe rejoue la même réponse pendant 24 h).
 *  - Authentification bancaire exigée hors session (3-D Secure) : l'abonnement est créé « incomplet » et le client
 *    reçoit le lien Stripe de la facture pour confirmer ; les relances d'impayé existantes prennent le relais.
 */
import { PLAN_CATALOG, planAmountTtc, resolvePlanId } from '../shared/plans.js';

export class SignupPaymentDeclined extends Error {
    constructor(message, { code, declineCode } = {}) {
        super(message);
        this.name = 'SignupPaymentDeclined';
        this.code = code || null;
        this.declineCode = declineCode || null;
    }
}

const DECLINE_MESSAGES = {
    insufficient_funds: 'provision insuffisante',
    expired_card: 'carte expirée',
    incorrect_cvc: 'cryptogramme incorrect',
    lost_card: 'carte déclarée perdue',
    stolen_card: 'carte déclarée volée',
    card_velocity_exceeded: 'plafond de la carte dépassé',
    do_not_honor: 'refus de la banque',
    generic_decline: 'refus de la banque',
    processing_error: 'erreur de traitement bancaire',
};

/** Message lisible pour l'admin et le client à partir d'une erreur Stripe de paiement. */
export function describeDecline(err) {
    const declineCode = err?.decline_code || err?.raw?.decline_code || null;
    const code = err?.code || err?.raw?.code || null;
    const known = DECLINE_MESSAGES[declineCode] || DECLINE_MESSAGES[code];
    if (known) return known;
    const raw = String(err?.raw?.message || err?.message || '').trim();
    return raw ? raw.slice(0, 160) : 'carte refusée';
}

const isCardDecline = (err) => err?.type === 'StripeCardError'
    || ['card_declined', 'expired_card', 'incorrect_cvc', 'incorrect_number', 'processing_error', 'insufficient_funds'].includes(err?.code || err?.raw?.code);
const needsAction = (err) => (err?.code || err?.raw?.code) === 'subscription_payment_intent_requires_action'
    || /requires_action|authentication/i.test(String(err?.raw?.message || err?.message || ''));

/** Carte enregistrée à l'inscription : SetupIntent de la session Checkout, sinon dernière carte du client Stripe. */
export async function savedPaymentMethodId(stripe, extra = {}) {
    if (extra.stripe_payment_method_id) return extra.stripe_payment_method_id;
    if (extra.stripe_setup_intent_id) {
        try {
            const si = await stripe.setupIntents.retrieve(extra.stripe_setup_intent_id);
            const pm = typeof si?.payment_method === 'string' ? si.payment_method : si?.payment_method?.id;
            if (pm) return pm;
        } catch (err) {
            console.warn('[signup-charge] SetupIntent illisible:', err?.message || err);
        }
    }
    if (extra.stripe_customer_id) {
        const list = await stripe.paymentMethods.list({ customer: extra.stripe_customer_id, type: 'card', limit: 1 });
        if (list?.data?.[0]) return list.data[0].id;
    }
    return null;
}

/** Montant réellement payé (facture) et lien hébergé, sans faire échouer la validation si Stripe ne répond pas. */
async function describeInvoice(stripe, invoiceRef) {
    const id = typeof invoiceRef === 'string' ? invoiceRef : invoiceRef?.id;
    if (!id) return typeof invoiceRef === 'object' && invoiceRef ? invoiceRef : {};
    if (typeof invoiceRef === 'object' && invoiceRef && 'status' in invoiceRef) return invoiceRef;
    try {
        return await stripe.invoices.retrieve(id);
    } catch (err) {
        console.warn('[signup-charge] facture illisible:', err?.message || err);
        return { id };
    }
}

/**
 * @param {object} stripe client Stripe
 * @param {{ demandeId: string, email: string, clientName: string, planId: string, interval: 'month'|'year', extra: object }} args
 * @returns {Promise<{ kind: 'charged'|'requires_action', subscriptionId: string, invoiceId: string|null, amountCents: number, hostedInvoiceUrl: string|null, paymentMethodId: string }>}
 * @throws {SignupPaymentDeclined} carte refusée : aucun abonnement créé
 */
export async function chargeSignupSubscription(stripe, { demandeId, email, clientName, planId, interval, extra = {} }) {
    const catalog = PLAN_CATALOG[resolvePlanId(planId)];
    if (!catalog) throw new Error(`Formule inconnue : ${planId}`);
    const period = interval === 'year' ? 'year' : 'month';
    const amountTtc = planAmountTtc(catalog.ht, period);
    const customerId = extra.stripe_customer_id;
    if (!customerId) throw new Error('Client Stripe introuvable sur cette demande : prélèvement impossible.');

    // Validation déjà prélevée (nouvelle tentative après une panne) : on reprend l'abonnement existant, sans redébiter.
    if (extra.stripe_subscription_id) {
        const existing = await stripe.subscriptions.retrieve(extra.stripe_subscription_id);
        if (existing && !['canceled', 'incomplete_expired'].includes(existing.status)) {
            const invoice = await describeInvoice(stripe, existing.latest_invoice);
            return {
                kind: invoice?.status === 'paid' || existing.status === 'active' ? 'charged' : 'requires_action',
                subscriptionId: existing.id,
                invoiceId: invoice?.id || null,
                amountCents: Number.isFinite(Number(invoice?.amount_paid)) ? Number(invoice.amount_paid) : Math.round(amountTtc * 100),
                hostedInvoiceUrl: invoice?.hosted_invoice_url || null,
                paymentMethodId: typeof existing.default_payment_method === 'string' ? existing.default_payment_method : null,
                resumed: true,
            };
        }
    }

    const paymentMethodId = await savedPaymentMethodId(stripe, extra);
    if (!paymentMethodId) throw new Error('Aucune carte enregistrée sur cette demande : le client doit en enregistrer une depuis son espace client.');

    const metadata = { demande_id: String(demandeId), planId: catalog.id, interval: period, email: String(email || ''), clientName: String(clientName || '').slice(0, 120) };
    const idempotencyKey = `signup-sub-${demandeId}-${paymentMethodId}`;
    // Un abonnement Stripe exige un prix rattaché à un produit EXISTANT : `price_data.product_data` n'est accepté que par
    // Checkout, pas par subscriptions.create (vérifié dans les types du SDK le 14/12/2026). On crée donc le prix d'abord,
    // comme api/change-plan.js. Même clé d'idempotence : une nouvelle tentative réutilise le même prix.
    const price = await stripe.prices.create({
        currency: 'eur',
        unit_amount: Math.round(amountTtc * 100),
        recurring: { interval: period },
        product_data: { name: `Forfait ${catalog.name}` },
        metadata: { demande_id: String(demandeId), planId: catalog.id },
    }, { idempotencyKey: `${idempotencyKey}-price` });
    const params = {
        customer: customerId,
        default_payment_method: paymentMethodId,
        items: [{ price: price.id, quantity: 1 }],
        metadata,
        off_session: true,
        payment_behavior: 'error_if_incomplete',
        ...(extra.stripe_promotion_code_id ? { discounts: [{ promotion_code: extra.stripe_promotion_code_id }] } : {}),
    };
    let subscription;
    try {
        subscription = await stripe.subscriptions.create(params, { idempotencyKey });
    } catch (err) {
        if (needsAction(err)) {
            // Authentification 3-D Secure exigée hors session : `allow_incomplete` (prévu par Stripe pour ce cas) crée
            // l'abonnement « incomplet » ; le client confirme le paiement sur la page de facture hébergée par Stripe.
            subscription = await stripe.subscriptions.create({ ...params, payment_behavior: 'allow_incomplete' }, { idempotencyKey: `${idempotencyKey}-action` });
            const invoice = await describeInvoice(stripe, subscription.latest_invoice);
            return {
                kind: 'requires_action',
                subscriptionId: subscription.id,
                invoiceId: invoice?.id || null,
                amountCents: Number.isFinite(Number(invoice?.amount_due)) ? Number(invoice.amount_due) : Math.round(amountTtc * 100),
                hostedInvoiceUrl: invoice?.hosted_invoice_url || null,
                paymentMethodId,
            };
        }
        if (isCardDecline(err)) {
            throw new SignupPaymentDeclined(describeDecline(err), { code: err?.code || err?.raw?.code, declineCode: err?.decline_code || err?.raw?.decline_code });
        }
        throw err;
    }

    const invoice = await describeInvoice(stripe, subscription.latest_invoice);
    const paid = invoice?.status === 'paid' || subscription.status === 'active';
    return {
        kind: paid ? 'charged' : 'requires_action',
        subscriptionId: subscription.id,
        invoiceId: invoice?.id || null,
        amountCents: Number.isFinite(Number(invoice?.amount_paid)) && invoice.status === 'paid' ? Number(invoice.amount_paid) : Math.round(amountTtc * 100),
        hostedInvoiceUrl: invoice?.hosted_invoice_url || null,
        paymentMethodId,
    };
}

/**
 * Refus du dossier : la carte enregistrée est détachée du client Stripe, sauf si ce client Stripe porte déjà un
 * abonnement en cours (ancien client qui se réinscrit : on ne touche pas à sa carte).
 * @returns {Promise<'card_detached'|'no_card'|'kept_active_subscription'>}
 */
export async function releaseSavedCard(stripe, { customerId }) {
    if (!customerId) return 'no_card';
    const subs = await stripe.subscriptions.list({ customer: customerId, status: 'all', limit: 20 });
    const live = (subs?.data || []).some((s) => ['active', 'trialing', 'past_due', 'unpaid', 'incomplete'].includes(s.status));
    if (live) return 'kept_active_subscription';
    const cards = await stripe.paymentMethods.list({ customer: customerId, type: 'card', limit: 20 });
    for (const pm of cards?.data || []) await stripe.paymentMethods.detach(pm.id);
    return (cards?.data || []).length ? 'card_detached' : 'no_card';
}
