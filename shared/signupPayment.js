/**
 * Inscription « carte d'abord, prélèvement à la validation » (audit du 10/12/2026, section 3 ; décision du 14/12/2026).
 *
 * Parcours :
 *  1. Fin du tunnel : Stripe Checkout en mode `setup` → la carte est ENREGISTRÉE, 0 € prélevé
 *     (extra_info de la demande : payment_status 'card_saved', stripe_customer_id, stripe_setup_intent_id).
 *  2. Le client dépose ses justificatifs (pièce d'identité, justificatif de domicile) depuis son espace client.
 *  3. Validation par l'admin : création de l'abonnement Stripe avec la carte enregistrée → 1er prélèvement ce jour-là
 *     (payment_status 'paid', paid_at, stripe_subscription_id). Refus : carte détachée, rien n'est jamais prélevé.
 *
 * Les anciennes demandes payées directement au tunnel (paid_at sans card_saved) restent traitées comme avant.
 */

/** Justificatifs attendus AVANT la validation du dossier (déposés dans l'espace client). */
export const PRE_VALIDATION_DOCUMENTS = Object.freeze(['identite', 'justificatif']);

/** Relances « déposez vos justificatifs » (jours après l'enregistrement de la carte). */
export const SIGNUP_DOCUMENT_REMINDER_DAYS = Object.freeze([1, 3, 7, 14]);

/** Au-delà de ce délai, un dossier complet non validé est signalé à l'admin par le contrôle quotidien. */
export const VALIDATION_ALERT_AFTER_DAYS = 2;

/** Vrai si la demande a seulement une carte enregistrée (aucun prélèvement encore effectué). */
export function isCardSavedOnly(extra = {}) {
    return Boolean(extra) && extra.payment_status === 'card_saved';
}

/** Vrai si la session Checkout est une session d'enregistrement de carte (0 € dû). */
export function isSetupSession(session) {
    return Boolean(session) && session.mode === 'setup';
}

/**
 * Champs d'extra_info posés quand la carte est enregistrée (session Checkout `setup` terminée).
 * `paid_at` n'est PAS posé : il le sera au prélèvement, à la validation.
 */
export function cardSavedPatch(session, now = new Date()) {
    const customerId = typeof session.customer === 'string' ? session.customer : session.customer?.id || null;
    const setupIntentId = typeof session.setup_intent === 'string' ? session.setup_intent : session.setup_intent?.id || null;
    const patch = {
        payment_status: 'card_saved',
        card_saved_at: now.toISOString(),
        stripe_session_id: session.id,
    };
    if (customerId) patch.stripe_customer_id = customerId;
    if (setupIntentId) patch.stripe_setup_intent_id = setupIntentId;
    if (session.metadata?.promo_code_id) patch.stripe_promotion_code_id = String(session.metadata.promo_code_id);
    if (session.metadata?.promo_code) patch.code_promo = String(session.metadata.promo_code).slice(0, 40);
    // Remise en clair (« 1er mois : 0 € ») pour l'Annexe 1 du contrat : jamais le nom interne du code.
    if (session.metadata?.promo_label) patch.code_promo_label = String(session.metadata.promo_label).slice(0, 80);
    // Une carte refusée à la validation puis remplacée : le marqueur d'échec disparaît.
    patch.card_declined_at = null;
    patch.card_declined_reason = null;
    return patch;
}

/** Texte « Carte enregistrée le … » pour l'espace client et l'admin. */
export function cardSavedLabel(extra = {}, locale = 'fr-FR') {
    const d = extra?.card_saved_at ? new Date(extra.card_saved_at) : null;
    if (!d || Number.isNaN(d.getTime())) return '';
    return d.toLocaleDateString(locale, { day: 'numeric', month: 'long', year: 'numeric' });
}

/** Relance « justificatifs » due pour une demande dont la carte est enregistrée, ou null. */
export function dueSignupDocumentReminder(extra = {}, now = new Date(), daysBetween) {
    if (!isCardSavedOnly(extra) || !extra.card_saved_at) return null;
    const elapsed = daysBetween(extra.card_saved_at, now);
    if (!Number.isFinite(elapsed)) return null;
    const sent = new Set(extra.doc_reminders_sent || []);
    const due = SIGNUP_DOCUMENT_REMINDER_DAYS.filter((day) => elapsed >= day && !sent.has(day));
    if (due.length === 0) return null;
    const day = due[due.length - 1];
    return { day, covered: due, isLast: day === SIGNUP_DOCUMENT_REMINDER_DAYS[SIGNUP_DOCUMENT_REMINDER_DAYS.length - 1] };
}
