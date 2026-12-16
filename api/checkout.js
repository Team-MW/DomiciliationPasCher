import { isCardSavedOnly } from '../shared/signupPayment.js';
import { getStripe } from './_stripe-client.js';
import { getDbConn } from './_db.js';
import { getAuthUser, getOwnership, sendServerError } from './_auth.js';
import { PLAN_CATALOG, planAmountTtc, resolvePlanId } from '../shared/plans.js';
import { parseExtraInfo } from '../src/utils/contractLegalFields.js';
import { MEETING_TYPES, MEETING_DURATIONS, meetingPriceTtc } from '../src/utils/meetingPrices.js';

/** Stripe n’ajoute `{CHECKOUT_SESSION_ID}` que si on le met dans l’URL. Sans ça, le retour ne peut pas être vérifié. */
export function withCheckoutSessionId(url, origin) {
    const fallback = `${origin || ''}?success=true&session_id={CHECKOUT_SESSION_ID}`;
    if (!url || typeof url !== 'string') return fallback;
    if (url.includes('{CHECKOUT_SESSION_ID}') || /[?&]session_id=/.test(url)) return url;
    return `${url}${url.includes('?') ? '&' : '?'}session_id={CHECKOUT_SESSION_ID}`;
}

/** URL de retour limitée au site lui-même (pas de redirection ouverte via Stripe). */
export function sameOriginUrl(url, origin, fallback) {
    if (!url || typeof url !== 'string' || !origin) return fallback;
    try {
        const parsed = new URL(url, origin);
        return parsed.origin === new URL(origin).origin ? parsed.toString().replace(/%7B/g, '{').replace(/%7D/g, '}') : fallback;
    } catch {
        return fallback;
    }
}

const MEETING_TYPE_VALUES = new Set(Object.values(MEETING_TYPES));
const MEETING_DURATION_VALUES = new Set(Object.values(MEETING_DURATIONS));

/** « 2026-02-31 » ou « 2026-13-45 » ne sont pas des dates : on refuse (le format seul laissait tout passer). */
export function isRealCalendarDate(value) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    if (!m) return false;
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
    const date = new Date(Date.UTC(y, mo - 1, d));
    return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d;
}

/** Date du jour à Paris (YYYY-MM-DD). */
export function todayInParis(now = new Date()) {
    const parts = new Intl.DateTimeFormat('en-GB', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone: 'Europe/Paris' }).formatToParts(now);
    const get = (type) => parts.find((p) => p.type === type)?.value;
    return `${get('year')}-${get('month')}-${get('day')}`;
}

/**
 * Le prix n'est JAMAIS lu dans la requête : il est déduit du forfait (PLAN_CATALOG) ou de la
 * prestation réservée (meetingPrices). Un `amount` envoyé par le navigateur est ignoré.
 */
export function resolveCheckoutPrice({ planId, interval, metadata = {} }) {
    if (interval === 'one_time') {
        const type = metadata.meeting_type;
        const duration = metadata.duration;
        if (metadata.type !== 'meeting_booking' || !MEETING_TYPE_VALUES.has(type) || !MEETING_DURATION_VALUES.has(duration)) {
            throw Object.assign(new Error('Réservation invalide'), { statusCode: 400 });
        }
        if (!isRealCalendarDate(String(metadata.date || ''))) {
            throw Object.assign(new Error('Date de réservation invalide'), { statusCode: 400 });
        }
        if (String(metadata.date) < todayInParis()) {
            throw Object.assign(new Error('La date de réservation est déjà passée'), { statusCode: 400 });
        }
        // Tarifs affichés HT : on encaisse le TTC (TVA 20 %). Avant, le HT était encaissé tel quel.
        return { amount: meetingPriceTtc(type, duration), mode: 'payment' };
    }
    const catalog = PLAN_CATALOG[planId];
    if (!catalog) throw Object.assign(new Error('Forfait inconnu'), { statusCode: 400 });
    if (interval !== 'month' && interval !== 'year') {
        throw Object.assign(new Error('Fréquence invalide'), { statusCode: 400 });
    }
    return { amount: planAmountTtc(catalog.ht, interval), mode: 'subscription', catalog };
}

const clip = (value, max = 200) => String(value ?? '').slice(0, max);

/** Paramètres promo d'une session Checkout : `discounts` OU `allow_promotion_codes`, jamais les deux (règle Stripe). */
/** Montant TTC en euros → texte « 19,20 € » (page Stripe). */
export const euroText = (n) => `${Number(n).toFixed(2).replace('.', ',')} €`;

/**
 * Paramètres Checkout d'une inscription : enregistrement de la carte (0 € aujourd'hui), avec le montant et la
 * périodicité annoncés noir sur blanc sur la page Stripe. `mode: 'setup'` n'accepte ni line_items ni codes promo
 * (le code du tunnel est déjà vérifié et sera appliqué à l'abonnement).
 */
export function signupSetupSessionParams({ amountTtc, interval, planName, metadata, promo = null }) {
    const period = interval === 'year' ? 'par an' : 'par mois';
    // Code valable plusieurs mois ou à vie : on ne chiffre pas « 1er paiement X, puis Y » (les mois suivants sont aussi remisés).
    if (promo && promo.firstMonthOnly === false) {
        return {
            mode: 'setup',
            currency: 'eur',
            setup_intent_data: { metadata },
            custom_text: {
                submit: { message: `Aucun prélèvement aujourd’hui. Forfait ${planName} : ${euroText(amountTtc)} TTC ${period}, avec votre code promo « ${String(promo.label || '').slice(0, 60)} ». Le 1er paiement sera effectué à la validation de votre dossier par notre équipe, en général sous 24 h ouvrées. Dossier refusé : rien n’est débité.` },
            },
        };
    }
    const first = discountedFirstPaymentTtc(amountTtc, promo);
    // Même montant que le récapitulatif du tunnel : avec un code promo, le 1er paiement remisé puis le tarif normal.
    if (first === 0) {
        const offered = interval === 'year' ? 'la 1re année est offerte' : 'le 1er mois est offert';
        return {
            mode: 'setup',
            currency: 'eur',
            setup_intent_data: { metadata },
            custom_text: {
                submit: { message: `Aucun prélèvement aujourd’hui. Avec votre code promo, ${offered} dès la validation de votre dossier par notre équipe (en général sous 24 h ouvrées), puis ${euroText(amountTtc)} TTC ${period} (forfait ${planName}). Dossier refusé : rien n’est débité.` },
            },
        };
    }
    const amounts = first !== null && first !== Number(amountTtc)
        ? `Le 1er paiement de ${euroText(first)} TTC (code promo appliqué), puis ${euroText(amountTtc)} TTC ${period} (forfait ${planName}),`
        : `Le 1er paiement de ${euroText(amountTtc)} TTC (forfait ${planName}, ${period})`;
    return {
        mode: 'setup',
        currency: 'eur',
        setup_intent_data: { metadata },
        custom_text: {
            submit: { message: `Aucun prélèvement aujourd’hui. ${amounts} sera effectué à la validation de votre dossier par notre équipe, en général sous 24 h ouvrées. Dossier refusé : rien n’est débité.` },
        },
    };
}

/** Montant TTC du 1er paiement après le code promo vérifié (résultat de checkPromo), ou null sans remise chiffrable. */
export function discountedFirstPaymentTtc(amountTtc, promo) {
    const base = Number(amountTtc);
    if (!promo || !Number.isFinite(base)) return null;
    if (Number(promo.percentOff) > 0) return Math.max(0, Math.round(base * (100 - Number(promo.percentOff))) / 100);
    if (Number(promo.amountOffCents) > 0) return Math.max(0, Math.round(base * 100 - Number(promo.amountOffCents)) / 100);
    return null;
}

export function promoSessionParams({ promoEligible, promotionCodeId }) {
    if (promotionCodeId) return { discounts: [{ promotion_code: promotionCodeId }] };
    return promoEligible ? { allow_promotion_codes: true } : {};
}

/* ── Codes promo : toutes les formules, mensuel et annuel (demande client du 03/12/2026 ; avant : Essentiel mensuel
 *    uniquement). La remise (montant, %, durée, première souscription seulement…) est celle définie dans Stripe. ── */
export const PROMO_NOT_ELIGIBLE = 'Ce code promo ne s’applique pas aux abonnements.';
export const PROMO_NOT_ELIGIBLE_OTHER = PROMO_NOT_ELIGIBLE;
export const PROMO_UNKNOWN = 'Ce code promo n’existe pas ou n’est plus valable.';
export const PROMO_ALREADY_CUSTOMER = 'Ce code est réservé à une première souscription.';

export function normalizePromoCode(value) {
    const code = String(value ?? '').trim().toUpperCase();
    return /^[A-Z0-9_-]{2,40}$/.test(code) ? code : '';
}

/** Toute formule du catalogue, en mensuel comme en annuel, accepte un code promo. */
export function isPromoEligible(planId, interval) {
    return Boolean(PLAN_CATALOG[planId]) && (interval === 'month' || interval === 'year');
}

export function promoNotEligibleMessage() {
    return PROMO_NOT_ELIGIBLE;
}

/** Code actif dans Stripe (désactivé dans Stripe = refusé ici aussi), coupon développé. */
export async function findActivePromotionCode(stripe, code) {
    const list = await stripe.promotionCodes.list({ code, active: true, limit: 1 });
    const promotion = list?.data?.[0] || null;
    if (!promotion) return null;
    // Selon la version d'API, le coupon arrive développé ou sous forme d'identifiant : on le charge si besoin.
    const couponRef = promotion.coupon ?? promotion.promotion?.coupon;
    if (typeof couponRef === 'string' && typeof stripe.coupons?.retrieve === 'function') {
        try {
            promotion.coupon = await stripe.coupons.retrieve(couponRef);
        } catch (err) {
            console.warn('[checkout] coupon illisible :', err?.message || err);
        }
    }
    return promotion;
}

/**
 * Libellé du récapitulatif d'après le coupon Stripe : « 1er mois : 0 € » (100 % une fois en mensuel),
 * « 1re année : 0 € » (en annuel), « -10 % sur le 1er mois », « -10 % pendant 3 mois », « -5,00 € »…
 */
export function promoSummary(promotionCode, interval = 'month') {
    const coupon = promotionCode?.coupon || promotionCode?.promotion?.coupon || {};
    const percent = Number(coupon.percent_off) || 0;
    const amount = Number(coupon.amount_off) || 0;
    const firstMonthOnly = coupon.duration === 'once';
    const period = interval === 'year' ? { zero: '1re année : 0 €', once: ' sur la 1re année' } : { zero: '1er mois : 0 €', once: ' sur le 1er mois' };
    const months = Number(coupon.duration_in_months) || 0;
    const span = firstMonthOnly ? period.once : (coupon.duration === 'repeating' && months > 0 ? ` pendant ${months} mois` : '');
    if (percent >= 100 && firstMonthOnly) return { label: period.zero, percentOff: 100, firstMonthOnly };
    if (percent > 0) return { label: `-${percent} %${span}`, percentOff: percent, firstMonthOnly };
    if (amount > 0) return { label: `-${(amount / 100).toFixed(2).replace('.', ',')} €${span}`, amountOffCents: amount, firstMonthOnly };
    return { label: 'Code promo appliqué', firstMonthOnly };
}

/** Le client a-t-il déjà eu un abonnement ? (codes « première souscription seulement » définis ainsi dans Stripe) */
async function hadSubscriptionBefore(stripe, email) {
    if (!email) return false;
    const customers = await stripe.customers.list({ email, limit: 3 });
    for (const c of customers?.data || []) {
        const subs = await stripe.subscriptions.list({ customer: c.id, status: 'all', limit: 1 });
        if (subs?.data?.length) return true;
    }
    return false;
}

/**
 * Vérifie un code AVANT l'envoi des documents et le paiement (bouton « Appliquer » du tunnel) :
 * le client voit tout de suite si son code marche, au lieu d'un refus sur la page Stripe.
 */
export async function checkPromo(stripe, { code: rawCode, planId, interval, email }) {
    const code = normalizePromoCode(rawCode);
    if (!code) return { valid: false, message: 'Saisissez un code promo valide.' };
    if (!isPromoEligible(planId, interval)) return { valid: false, code, message: promoNotEligibleMessage(code) };
    const promotion = await findActivePromotionCode(stripe, code);
    if (!promotion) return { valid: false, code, message: PROMO_UNKNOWN };
    // Restriction « première transaction » cochée dans Stripe : refusé aux clients qui ont déjà eu un abonnement.
    if (promotion.restrictions?.first_time_transaction && await hadSubscriptionBefore(stripe, email)) {
        return { valid: false, code, message: PROMO_ALREADY_CUSTOMER };
    }
    return { valid: true, code, promotionCodeId: promotion.id, ...promoSummary(promotion, interval) };
}

export default async function handler(req, res) {
    if (req.method !== 'POST') {
        return res.status(405).json({ message: 'Method Not Allowed' });
    }

    let stripe;
    let promotionCodeId = null;
    try {
        stripe = getStripe();
    } catch (error) {
        console.error('[checkout]', error);
        return res.status(500).json({ error: 'La Clé Secrète Stripe (STRIPE_SECRET_KEY) est manquante ou invalide.' });
    }

    // Vérification d'un code promo depuis le tunnel (aucune demande ni paiement créé).
    if (req.body?.action === 'checkPromo') {
        try {
            const planId = resolvePlanId(req.body.planId);
            const interval = req.body.interval === 'annuel' || req.body.interval === 'year' ? 'year' : 'month';
            const result = await checkPromo(stripe, { code: req.body.code, planId, interval, email: String(req.body.email || '').trim().toLowerCase() });
            const { promotionCodeId: _id, ...publicResult } = result;
            return res.status(200).json(publicResult);
        } catch (error) {
            return sendServerError(res, error, 'checkout:promo');
        }
    }

    try {
        const { productName, successUrl, cancelUrl, clientName } = req.body || {};
        let { planId } = req.body || {};
        const rawMetadata = (req.body?.metadata && typeof req.body.metadata === 'object') ? req.body.metadata : {};
        let interval = req.body?.interval;
        if (interval === 'annuel') interval = 'year';
        if (interval === 'mensuel') interval = 'month';
        let email = String(req.body?.email || '').trim().toLowerCase();

        // Abonnement : le forfait et la fréquence sont ceux de la demande enregistrée,
        // pas ceux de la requête (sinon : payer Essentiel et être validé en Premium).
        let demandeId;
        // Remplacement de carte d'une demande qui a déjà un code promo : il reste appliqué à la validation, la page Stripe
        // doit donc annoncer le même 1er paiement (avant : plein tarif affiché, puis remise prélevée).
        let savedPromo = null;
        if (interval !== 'one_time') {
            demandeId = /^req_[A-Za-z0-9]+$/.test(String(rawMetadata.demande_id || '')) ? rawMetadata.demande_id : null;
            if (!demandeId) return res.status(400).json({ error: 'Demande de souscription manquante' });
            const conn = getDbConn();
            const found = conn ? await conn.execute('SELECT plan, email, status, extra_info FROM demandes WHERE id = ?', [demandeId]) : { rows: [] };
            const demande = found.rows?.[0];
            const extra = parseExtraInfo(demande?.extra_info);
            // Demande en attente de validation dont la carte est seulement enregistrée (rien de prélevé) : le client peut
            // enregistrer une AUTRE carte (carte refusée à la validation). Jamais si un abonnement existe déjà.
            const cardReplacement = demande?.status === 'en_attente' && isCardSavedOnly(extra) && !extra.stripe_subscription_id;
            if (!demande || (demande.status !== 'en_attente_paiement' && !cardReplacement)) {
                return res.status(400).json({ error: 'Demande introuvable ou déjà payée' });
            }
            // Remplacer la carte d'un dossier déjà inscrit : réservé à son titulaire connecté (ou à l'admin). Le tunnel
            // public ne sert qu'aux demandes pas encore inscrites.
            if (cardReplacement) {
                const user = await getAuthUser(req);
                if (!user || !user.email) return res.status(401).json({ error: 'Connectez-vous à votre espace client pour enregistrer une autre carte.' });
                if (!user.isAdmin) {
                    const ownership = await getOwnership(conn, user);
                    if (!ownership.ids.has(String(demandeId))) return res.status(403).json({ error: 'Accès refusé' });
                }
            }
            planId = resolvePlanId(demande.plan || extra.offre);
            interval = extra.frequence === 'annuel' ? 'year' : 'month';
            email = String(demande.email || email).trim().toLowerCase();
            if (cardReplacement && extra.stripe_promotion_code_id) {
                try {
                    const promotion = await stripe.promotionCodes.retrieve(String(extra.stripe_promotion_code_id));
                    savedPromo = promoSummary(promotion, interval);
                } catch (err) {
                    console.warn('[checkout] code promo de la demande illisible (page Stripe au tarif plein):', err?.message || err);
                }
            }
        }

        let price;
        try {
            price = resolveCheckoutPrice({ planId, interval, metadata: rawMetadata });
        } catch (err) {
            return res.status(err.statusCode || 400).json({ error: err.message });
        }

        // Métadonnées : liste blanche, et les valeurs serveur passent en dernier.
        let metadata;
        if (price.mode === 'payment') {
            // Réservation : client connecté et titulaire de la fiche indiquée.
            const user = await getAuthUser(req);
            if (!user || !user.email) return res.status(401).json({ error: 'Authentification requise' });
            const clientId = clip(rawMetadata.client_id, 50);
            if (!user.isAdmin) {
                const ownership = await getOwnership(getDbConn(), user);
                if (!ownership.ids.has(clientId)) return res.status(403).json({ error: 'Accès refusé' });
            }
            if (!email) email = user.email;
            metadata = {
                type: 'meeting_booking',
                client_id: clientId,
                meeting_type: rawMetadata.meeting_type,
                duration: rawMetadata.duration,
                date: clip(rawMetadata.date, 10),
                city: clip(rawMetadata.city, 80),
            };
        } else {
            metadata = { demande_id: demandeId, planId, interval };
        }
        metadata = { ...metadata, email, clientName: clip(clientName, 120) };
        if (price.mode === 'subscription') metadata = { ...metadata, amount_ttc: String(price.amount) };

        const priceData = {
            currency: 'eur',
            // Abonnement : nom de la formule lu dans le catalogue (jamais celui envoyé par le navigateur).
            product_data: { name: price.catalog ? `Forfait ${price.catalog.name}` : (clip(productName, 200) || `Forfait ${planId}`) },
            unit_amount: Math.round(price.amount * 100), // centimes
        };
        if (price.mode === 'subscription') priceData.recurring = { interval };

        // Code promo saisi dans le tunnel : revérifié ici (le navigateur ne décide de rien).
        const promoCode = price.mode === 'subscription' && isPromoEligible(planId, interval) ? normalizePromoCode(req.body?.promoCode) : '';
        let promoCheck = null;
        if (promoCode) {
            const check = await checkPromo(stripe, { code: promoCode, planId, interval, email });
            promoCheck = check;
            if (!check.valid) return res.status(400).json({ error: check.message, code: 'PROMO_INVALID' });
            promotionCodeId = check.promotionCodeId;
            // Le code est conservé en métadonnée : appliqué à l'abonnement créé à la validation (api/_signup-charge.js).
            metadata = { ...metadata, promo_code: promoCode, promo_code_id: promotionCodeId, ...(check.label ? { promo_label: String(check.label).slice(0, 80) } : {}) };
        }

        // --- Client Stripe : réutiliser l'existant, sinon créer (clé d'idempotence anti double-clic) ---
        let customerId = null;
        if (email) {
            try {
                const customers = await stripe.customers.list({ email, limit: 1 });
                if (customers.data.length > 0) {
                    customerId = customers.data[0].id;
                    if (clientName && !customers.data[0].name) {
                        await stripe.customers.update(customerId, { name: clip(clientName, 120) });
                    }
                } else {
                    const newCustomer = await stripe.customers.create(
                        { email, name: clip(clientName, 120) || undefined, metadata },
                        { idempotencyKey: `customer-create-${email}` }
                    );
                    customerId = newCustomer.id;
                }
            } catch (err) {
                console.error('Erreur lors de la recherche/création du client Stripe:', err);
            }
        }

        const origin = req.headers?.origin || (req.headers?.host ? `https://${req.headers.host}` : '');
        const defaultSuccess = `${origin}/?success=true&session_id={CHECKOUT_SESSION_ID}`;
        const sessionOptions = {
            payment_method_types: ['card'],
            success_url: withCheckoutSessionId(sameOriginUrl(successUrl, origin, defaultSuccess), origin),
            cancel_url: sameOriginUrl(cancelUrl, origin, `${origin}/souscription`),
            metadata,
        };

        if (price.mode === 'subscription' && !customerId) {
            // Sans fiche client Stripe, la carte enregistrée ne serait rattachée à personne et ne pourrait jamais être
            // prélevée (en mode setup, Checkout ne crée pas la fiche tout seul). Mieux vaut un nouvel essai.
            return res.status(503).json({ error: 'Le service de paiement est momentanément indisponible. Réessayez dans un instant.', code: 'STRIPE_UNAVAILABLE' });
        }
        if (price.mode === 'subscription') {
            // Inscription : la carte est ENREGISTRÉE sans débit (mode setup). L'abonnement n'est créé, et le 1er
            // prélèvement effectué, qu'à la validation du dossier par l'admin (api/_signup-charge.js). Un dossier refusé
            // n'est donc jamais débité (audit du 10/12/2026, section 3). Le code promo du tunnel est conservé pour
            // être appliqué à la création de l'abonnement.
            Object.assign(sessionOptions, signupSetupSessionParams({ amountTtc: price.amount, interval, planName: price.catalog?.name || planId, metadata, promo: promoCheck?.valid ? promoCheck : savedPromo }));
        } else {
            sessionOptions.line_items = [{ price_data: priceData, quantity: 1 }];
            sessionOptions.mode = 'payment';
            sessionOptions.payment_intent_data = { metadata };
        }

        if (customerId) sessionOptions.customer = customerId;
        else if (email) sessionOptions.customer_email = email;

        const session = await stripe.checkout.sessions.create(sessionOptions);
        return res.status(200).json({ id: session.id, url: session.url });
    } catch (error) {
        // Requête refusée par Stripe (code promo inapplicable à cette formule, devise, paramètres…) : le client
        // voit la cause au lieu d'un « Erreur serveur », et l'admin est alerté par le journal.
        if (error?.type === 'StripeInvalidRequestError') {
            console.error('[checkout] refus Stripe :', error?.raw?.message || error.message);
            const promoProblem = Boolean(promotionCodeId) || /promotion|coupon|discount/i.test(String(error?.raw?.message || ''));
            return res.status(400).json({
                error: promoProblem
                    ? 'Le paiement n’a pas pu être préparé avec ce code promo. Retirez le code et réessayez, ou contactez-nous.'
                    : 'Le paiement n’a pas pu être préparé. Réessayez, ou contactez-nous au 09 60 39 69 07.',
                code: promoProblem ? 'PROMO_INVALID' : 'STRIPE_REJECTED',
                detail: String(error?.raw?.message || error.message || '').slice(0, 300),
            });
        }
        return sendServerError(res, error, 'checkout');
    }
}
