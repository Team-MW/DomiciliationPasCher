import { computeMissingDocuments } from '../../../shared/documentRequest.js';
import { parseExtraInfo } from '../../utils/contractLegalFields';
import { PRE_VALIDATION_DOCUMENTS, isCardSavedOnly } from '../../../shared/signupPayment.js';
import { procurationNeedsDeposit } from '../../../shared/procuration.js';

/**
 * Pastilles du menu (audit du 10/12/2026, 3.1) : « Mes documents » quand une pièce reste à déposer (justificatifs avant
 * validation ; statuts/Kbis ou procuration à déposer ensuite), « Moyen de paiement » quand un paiement a échoué.
 */
export function navAlerts(clientData, documents = []) {
    if (!clientData) return { docs: false, payment: false };
    const extra = parseExtraInfo(clientData.extra_info);
    const pending = clientData.status === 'en_attente_validation' || isCardSavedOnly(extra);
    const docs = pending
        ? computeMissingDocuments(PRE_VALIDATION_DOCUMENTS, { extra, documents }).length > 0
        : computeMissingDocuments(['statuts', 'kbis'], { extra, documents }).length > 0 || procurationNeedsDeposit(extra);
    const payment = ['impayé', 'echec_paiement'].includes(clientData.status) || Boolean(extra.card_declined_at);
    return { docs, payment };
}
