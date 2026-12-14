/**
 * Messages de l'admin pour la validation et le refus d'une demande (inscription « carte d'abord » :
 * prélèvement à la validation, aucun débit en cas de refus). Partagés par la liste et la fiche détaillée.
 */

/** Texte de confirmation du refus : inscription « carte d'abord » = rien n'est jamais prélevé. */
export const REFUSE_CONFIRM_TEXT = "Refuser ce dossier ?\n\n• Aucun prélèvement : la carte enregistrée est supprimée, aucun abonnement n'est créé.\n• Le client reçoit un email l'informant du refus.\n• La demande, ses documents et le compte de connexion sont supprimés. Action irréversible.";

/** Message affiché à l'admin après une validation : ce qui a été prélevé (ou pas). */
export function approvalSummary(created) {
    const p = created?.firstPayment;
    const euros = (n) => `${Number(n).toFixed(2).replace('.', ',')} €`;
    if (!p) return 'Accès créé avec succès.';
    if (p.kind === 'charged') return `Accès créé. Premier paiement prélevé : ${euros(p.amount)} TTC (abonnement Stripe créé).`;
    return `Accès créé. La banque du client demande une confirmation pour le premier paiement de ${euros(p.amount)} TTC : il a reçu le lien par email, et les relances d'impayé prendront le relais s'il ne confirme pas.`;
}

/** Message affiché à l'admin après un refus. */
export function refusalSummary(report) {
    if (!report) return 'Cette demande avait déjà été traitée.';
    const mail = report.emailSent ? 'Le client a été prévenu par email.' : "L'email au client n'a pas pu être envoyé : prévenez-le.";
    if (report.alreadyCharged) return `Dossier refusé et supprimé. ATTENTION : cette ancienne demande avait déjà été payée au moment de l'inscription. Remboursez le client depuis le Dashboard Stripe. ${mail}`;
    const stripe = {
        card_detached: 'Carte supprimée de Stripe, aucun prélèvement.',
        no_card: 'Aucune carte à supprimer, aucun prélèvement.',
        kept_active_subscription: "Aucun prélèvement pour cette demande ; la carte est conservée car ce client a déjà un abonnement en cours.",
        error: "Aucun prélèvement (aucun abonnement créé). La carte n'a pas pu être supprimée de Stripe : sans conséquence, vous pouvez la retirer depuis le Dashboard.",
        none: 'Aucun prélèvement.',
    }[report.stripe] || 'Aucun prélèvement.';
    return `Dossier refusé et supprimé. ${stripe} ${mail}`;
}
