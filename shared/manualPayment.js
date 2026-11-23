/**
 * Paiements reçus HORS Stripe (virement, chèque, espèces) saisis par l'admin dans la fiche client.
 * Le logiciel ne sait rien de ces règlements : sans marqueur, Stripe (abonnement en échec) continuait à
 * déclencher relances, statut « echec_paiement » et résiliation automatique alors que le client avait payé.
 * Marqueur dans extra_info du client : `manual_paid_until` (AAAA-MM-JJ) = à jour jusqu'à cette date.
 */
import { addCalendarMonths } from './paymentGrace.js';

export const MANUAL_PAYMENT_METHODS = ['Virement bancaire', 'Chèque', 'Espèces', 'Carte (hors site)', 'Autre (hors Stripe)'];

/** Paiement remonté de Stripe (facture `in_…` ou paiement `pi_…`). */
export function isStripePayment(p) {
    return /^(in|pi)_/.test(String(p?.id || ''));
}

/** Paiement saisi à la main avec un mode de règlement explicite (affichable au client). */
export function isManualPayment(p) {
    return !isStripePayment(p) && MANUAL_PAYMENT_METHODS.includes(String(p?.method || ''));
}

const isoDay = (d) => (d instanceof Date ? d : new Date(d)).toISOString().slice(0, 10);

/** Fin de période couverte par un règlement : 12 mois (annuel) ou 1 mois à partir de la date du paiement. */
export function coveredUntilFor(paymentDateIso, frequence) {
    const months = String(frequence || '').toLowerCase().startsWith('annu') ? 12 : 1;
    return addCalendarMonths(paymentDateIso, months, { clamp: true });
}

/** Vrai si la fiche porte un règlement hors Stripe encore valable aujourd'hui. */
export function isCoveredOutsideStripe(extra, now = new Date()) {
    const until = String(extra?.manual_paid_until || '').slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(until) && until >= isoDay(now);
}
