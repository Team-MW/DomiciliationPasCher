/**
 * Audit du 10/12/2026 (3.4) : l'avis Google n'est demandé qu'à un client dont la domiciliation est ACTIVE et qui a déjà
 * reçu au moins un courrier (avant : dès l'inscription, avant même la validation du dossier).
 */
export function canAskForReview(clientData, mailCount = 0) {
    return clientData?.status === 'actif' && !clientData?.isTemporary && Number(mailCount) > 0;
}
