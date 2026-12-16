/**
 * Premier prélèvement d'une inscription « carte d'abord » : création de l'abonnement Stripe à la VALIDATION du dossier,
 * avec la carte enregistrée au tunnel (voir shared/signupPayment.js).
 *
 * Garanties :
 *  - `payment_behavior: 'error_if_incomplete'` : si la banque refuse la carte, Stripe ne crée PAS l'abonnement et
 *    renvoie une erreur → SignupPaymentDeclined (le dossier reste en attente, rien n'est prélevé).
 *  - Clé d'idempotence par demande ET par carte : un double clic, ou une nouvelle tentative après une panne de base,
 *    ne crée jamais deux abonnements (Stripe rejoue la même réponse pendant 24 h).
 *  - Authentification bancaire exigée hors session (3-D Secure) : traitée comme un refus, le client ré-enregistre sa
 *    carte (aucun abonnement « à confirmer », qui expirerait en laissant un client actif non payé).
 *  - Abonnement déjà créé par un autre chemin après l'inscription (lien de paiement admin) : repris, jamais doublé.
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
    || ['card_declined', 'expired_card', 'incorrect_cvc', 'incorrect_number', 'processing_error', 'insufficient_funds', 'authentication_required'].includes(err?.code || err?.raw?.code);
/** La banque exige une authentification (3-D Secure) impossible hors session : le client doit ré-enregistrer sa carte. */
const needsAction = (err) => ['subscription_payment_intent_requires_action', 'authentication_required'].includes(err?.code || err?.raw?.code)
    || (err?.decline_code || err?.raw?.decline_code) === 'authentication_required';
/** Erreur Stripe due au code promo (désactivé, expiré, plafond atteint, réservé aux nouveaux clients…). */
const isPromoError = (err) => err?.type === 'StripeInvalidRequestError'
    && (/promotion|coupon|discount/i.test(String(err?.raw?.message || err?.message || '')) || /discounts|promotion_code/.test(String(err?.param || err?.raw?.param || '')));

/** Code promo de l'inscription devenu inutilisable au moment de la validation. */
export class SignupPromoInvalid extends Error {
    constructor(message) {
        super(message);
        this.name = 'SignupPromoInvalid';
    }
}

/** Carte enregistrée à l'inscription : SetupIntent de la session Checkout, sinon dernière carte du client Stripe. */
export async function savedPaymentMethodId(stripe, extra = {}) {
    if (extra.stripe_payment_method_id) return extra.stripe_payment_method_id;
    if (extra.stripe_setup_intent_id) {
        try {
            const si = await stripe.setupIntents.retrieve(extra.stripe_setup_intent_id);
            const pm = typeof si?.payment_method === 'string' ? si.payment_method : si?.payment_method?.id;
            if (pm) {
                // Carte retirée depuis (portail Stripe) : on prend la carte encore rattachée au client.
                let attached = true;
                if (typeof stripe.paymentMethods.retrieve === 'function' && extra.stripe_customer_id) {
                    try {
                        const pmObj = await stripe.paymentMethods.retrieve(pm);
                        const owner = typeof pmObj?.customer === 'string' ? pmObj.customer : pmObj?.customer?.id;
                        attached = owner === extra.stripe_customer_id;
                    } catch { attached = false; }
                }
                if (attached) return pm;
            }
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

    // Le client a pu payer entre-temps par un AUTRE chemin (lien de paiement d'un dossier créé par l'admin) : un abonnement
    // en cours, créé APRÈS l'enregistrement de sa carte, existe déjà sur sa fiche Stripe. On le reprend au lieu d'en créer
    // un second (double prélèvement). Un abonnement plus ancien (autre société du même client) n'est pas concerné.
    const savedAt = Date.parse(extra.card_saved_at || '');
    if (Number.isFinite(savedAt)) {
        const list = await stripe.subscriptions.list({ customer: customerId, status: 'all', limit: 20 });
        const paidElsewhere = (list?.data || []).find((sub) => ['active', 'trialing'].includes(sub.status) && Number(sub.created) * 1000 >= savedAt);
        if (paidElsewhere) {
            const invoice = await describeInvoice(stripe, paidElsewhere.latest_invoice);
            return {
                kind: 'charged',
                subscriptionId: paidElsewhere.id,
                invoiceId: invoice?.id || null,
                amountCents: Number.isFinite(Number(invoice?.amount_paid)) ? Number(invoice.amount_paid) : Math.round(amountTtc * 100),
                hostedInvoiceUrl: invoice?.hosted_invoice_url || null,
                paymentMethodId: typeof paidElsewhere.default_payment_method === 'string' ? paidElsewhere.default_payment_method : null,
                reusedExisting: true,
            };
        }
    }

    const paymentMethodId = await savedPaymentMethodId(stripe, extra);
    if (!paymentMethodId) throw new Error('Aucune carte enregistrée sur cette demande : le client doit en enregistrer une depuis son espace client.');

    const metadata = { demande_id: String(demandeId), planId: catalog.id, interval: period, email: String(email || ''), clientName: String(clientName || '').slice(0, 120) };
    // Clé par demande, par carte ET par tentative : Stripe rejoue pendant 24 h la réponse d'une clé, refus compris. Sans le
    // compteur, revalider avec la même carte après un refus (client qui a réapprovisionné) rejouait l'ancien refus sans
    // interroger la banque. Le double clic reste couvert : même tentative = même clé.
    const attempt = Number(extra.card_decline_count) || 0;
    // … et selon le code promo : « valider sans le code » (ou après réactivation du code) envoie d'autres paramètres, donc
    // une autre clé (Stripe refuse de rejouer une clé avec des paramètres différents).
    const promoPart = extra.stripe_promotion_code_id ? `-p${Number(extra.card_promo_error_count) || 0}` : '';
    const idempotencyKey = `signup-sub-${demandeId}-${paymentMethodId}-${attempt}${promoPart}`;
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
        // Authentification bancaire (3-D Secure) exigée : impossible sans le client. On ne crée PAS d'abonnement « à
        // confirmer » (il expirait au bout de 23 h et laissait un client actif non payé) : même traitement qu'un refus,
        // le client ré-enregistre sa carte depuis son espace, ce qui lui fait passer l'authentification.
        if (needsAction(err)) {
            throw new SignupPaymentDeclined('votre banque demande une authentification : enregistrez à nouveau votre carte', { code: 'authentication_required' });
        }
        if (isCardDecline(err)) {
            throw new SignupPaymentDeclined(describeDecline(err), { code: err?.code || err?.raw?.code, declineCode: err?.decline_code || err?.raw?.decline_code });
        }
        if (extra.stripe_promotion_code_id && isPromoError(err)) {
            throw new SignupPromoInvalid(`Le code promo ${extra.code_promo || ''} n'est plus utilisable dans Stripe (désactivé, expiré ou plafond atteint). Rien n'a été prélevé.`.replace(/\s+/g, ' '));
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
