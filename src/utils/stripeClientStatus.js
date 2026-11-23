import { isCoveredOutsideStripe } from '../../shared/manualPayment.js';

const parseExtra = (raw) => {
    try {
        let extra = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (typeof extra === 'string') extra = JSON.parse(extra);
        return extra && typeof extra === 'object' ? extra : {};
    } catch {
        return {};
    }
};

// Statuts d'abonnement Stripe traduisant un problème de paiement.
// `incomplete` = tout premier prélèvement refusé, l'abonnement n'a jamais démarré.
const FAILING_SUB_STATUSES = ['past_due', 'unpaid', 'incomplete'];
const HEALTHY_SUB_STATUSES = ['active', 'trialing'];
const FAILED_CLIENT_STATUSES = ['echec_paiement', 'impayé'];

/**
 * Détermine le statut à écrire sur la fiche client d'après l'état Stripe.
 * Retourne le statut courant si rien ne doit changer.
 *
 * @param {string} currentStatus - statut actuel en base
 * @param {string} subscriptionStatus - statut renvoyé par /api/list-payments
 * @param {object|string} [extraInfo] - extra_info du client (marqueur manual_paid_until)
 * @returns {string} statut à appliquer
 */
export function resolveClientStatusFromStripe(currentStatus, subscriptionStatus, extraInfo = null) {
    // Règlement reçu hors Stripe (virement annuel…) encore valable : l'échec Stripe ne compte pas.
    if (isCoveredOutsideStripe(parseExtra(extraInfo))) {
        return FAILED_CLIENT_STATUSES.includes(currentStatus) ? 'actif' : currentStatus;
    }
    if (!subscriptionStatus) return currentStatus;

    // `canceled` ne résilie JAMAIS la fiche ici : Stripe annule un abonnement ~3 semaines après un refus de
    // carte, alors que le client a 2 mois pour régulariser (seul le cron des impayés résilie, à l'échéance).
    // Un ancien abonnement annulé (client passé au virement, réabonnement) ne doit pas non plus fermer l'espace.
    if (FAILING_SUB_STATUSES.includes(subscriptionStatus) && currentStatus === 'actif') {
        return 'echec_paiement';
    }
    if (HEALTHY_SUB_STATUSES.includes(subscriptionStatus) && FAILED_CLIENT_STATUSES.includes(currentStatus)) {
        return 'actif';
    }
    return currentStatus;
}
