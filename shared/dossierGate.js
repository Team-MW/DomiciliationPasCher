/**
 * Accès au contrat et à l'attestation (audit du 10/12/2026, question 1) : aucun compte — y compris un dossier créé à la
 * main par l'admin — ne signe le contrat ni n'obtient l'attestation tant que le dossier n'est pas validé ET que le
 * premier paiement n'est pas encaissé.
 */
import { isCoveredOutsideStripe } from './manualPayment.js';

/**
 * Vrai si le premier paiement d'une fiche client n'est pas encore encaissé :
 *  - « pending » : dossier créé par l'admin, lien de paiement envoyé, carte jamais enregistrée ;
 *  - « card_saved » : carte enregistrée mais rien de prélevé.
 * Un règlement hors Stripe en cours de validité (virement, chèque) lève le blocage.
 */
export function firstPaymentPending(extra = {}, now = new Date()) {
    const status = extra?.payment_status;
    if (status !== 'pending' && status !== 'card_saved') return false;
    // Un règlement hors Stripe a été saisi : le 1er paiement est encaissé, même une fois sa période de couverture passée
    // (avant : le client était rebloqué au bout d'un mois, contrat signé et attestation compris).
    if (extra?.manual_paid_at) return false;
    return !isCoveredOutsideStripe(extra, now);
}

export const FIRST_PAYMENT_PENDING_MESSAGE = 'Votre premier paiement n’est pas encore reçu : la signature et l’attestation seront disponibles dès son encaissement.';
