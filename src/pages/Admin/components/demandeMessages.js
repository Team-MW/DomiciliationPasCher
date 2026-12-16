/**
 * Messages de l'admin pour la validation et le refus d'une demande (inscription « carte d'abord » :
 * prélèvement à la validation, aucun débit en cas de refus). Partagés par la liste et la fiche détaillée.
 */

/** Texte de confirmation du refus : inscription « carte d'abord » = rien n'est jamais prélevé. */
export const REFUSE_CONFIRM_TEXT_PAID = "Refuser ce dossier DÉJÀ PAYÉ ?\n\n• L'abonnement Stripe de ce dossier est annulé : plus aucun prélèvement.\n• Le paiement déjà encaissé n'est PAS remboursé automatiquement : à faire depuis le Dashboard Stripe si vous le décidez.\n• Le client reçoit un email l'informant du refus et de l'annulation.\n• La demande, ses documents et son compte de connexion (s'il ne sert à rien d'autre) sont supprimés. Action irréversible.";

/** Texte de confirmation adapté au dossier : déjà payé (ancienne inscription ou 1er paiement prélevé) ou carte seule. */
export function refuseConfirmText(demande) {
    let extra = {};
    try { extra = typeof demande?.extra_info === 'string' ? JSON.parse(demande.extra_info || '{}') : (demande?.extra_info || {}); } catch { extra = {}; }
    const cardOnly = extra?.payment_status === 'card_saved' && !extra?.stripe_subscription_id;
    const paid = !cardOnly && Boolean(extra?.stripe_session_id || extra?.stripe_subscription_id || extra?.paid_at);
    return paid ? REFUSE_CONFIRM_TEXT_PAID : REFUSE_CONFIRM_TEXT;
}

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
    if (report.alreadyCharged) {
        const sub = report.stripe === 'subscription_canceled'
            ? 'Son abonnement Stripe a été annulé : plus aucun prélèvement.'
            : 'Aucun abonnement Stripe actif n’a été trouvé pour ce dossier : vérifiez dans le Dashboard Stripe qu’aucun prélèvement ne reste programmé.';
        return `Dossier refusé et supprimé. Ce dossier avait déjà été payé. ${sub} Le paiement encaissé n’est pas remboursé automatiquement : faites-le depuis le Dashboard Stripe si vous le décidez. ${mail}`;
    }
    const stripe = {
        card_detached: 'Carte supprimée de Stripe, aucun prélèvement.',
        no_card: 'Aucune carte à supprimer, aucun prélèvement.',
        kept_active_subscription: "Aucun prélèvement pour cette demande ; la carte est conservée car ce client a déjà un abonnement en cours.",
        error: "Aucun prélèvement (aucun abonnement créé). La carte n'a pas pu être supprimée de Stripe : sans conséquence, vous pouvez la retirer depuis le Dashboard.",
        none: 'Aucun prélèvement.',
    }[report.stripe] || 'Aucun prélèvement.';
    return `Dossier refusé et supprimé. ${stripe} ${mail}`;
}

/**
 * Validation d'un dossier depuis l'admin. Si le code promo de l'inscription n'est plus utilisable dans Stripe, propose de
 * valider au plein tarif (rien n'a été prélevé à ce stade).
 * @returns {Promise<object|undefined>} la fiche créée, ou undefined si déjà traitée / abandonnée
 */
export async function approveDemande(adminDataService, demandeId, showConfirm) {
    try {
        return await adminDataService.traiterDemande(demandeId);
    } catch (err) {
        if (err?.code !== 'PROMO_INVALID_AT_VALIDATION') throw err;
        const ok = await showConfirm(`${err.message}\n\nValider quand même ce dossier SANS le code promo ? Le client sera prélevé au plein tarif.`, { title: 'Code promo inutilisable', confirmText: 'Valider sans le code', isDanger: true });
        if (!ok) throw Object.assign(new Error('Validation annulée : le dossier reste en attente, rien n’a été prélevé.'), { cancelled: true });
        return adminDataService.traiterDemande(demandeId, { withoutPromo: true });
    }
}

const isHttpsUrl = (u) => typeof u === 'string' && /^https:\/\//i.test(u);

/**
 * Tous les fichiers envoyés dans le tunnel, pour l'écran où l'admin valide (et fait prélever) ou refuse : recto/verso,
 * CHAQUE justificatif de domicile (attestation d'hébergement + pièce et facture de l'hébergeur), statuts, Kbis.
 */
export function tunnelDocuments(extra = {}) {
    const x = extra || {};
    const justifs = (Array.isArray(x.justificatifDomicileUrls) ? x.justificatifDomicileUrls : []).filter(isHttpsUrl);
    if (justifs.length === 0 && isHttpsUrl(x.justificatifDomicileUrl)) justifs.push(x.justificatifDomicileUrl);
    return [
        isHttpsUrl(x.pieceIdentiteUrl) && { key: 'id-recto', label: "Pièce d'identité (recto)", url: x.pieceIdentiteUrl },
        isHttpsUrl(x.pieceIdentiteVersoUrl) && { key: 'id-verso', label: "Pièce d'identité (verso)", url: x.pieceIdentiteVersoUrl },
        ...justifs.map((url, i) => ({ key: `justif-${i}`, label: justifs.length > 1 ? `Justificatif de domicile (${i + 1}/${justifs.length})` : 'Justificatif de domicile', url })),
        isHttpsUrl(x.statutsUrl) && { key: 'statuts', label: 'Statuts', url: x.statutsUrl },
        isHttpsUrl(x.kbisUrl) && { key: 'kbis', label: 'Extrait Kbis', url: x.kbisUrl },
    ].filter(Boolean);
}

/** Libellé et montant de l'encart paiement : rien n'est « encaissé » tant que la carte est seulement enregistrée. */
export function demandePaymentInfo(demande = {}, extra = {}) {
    const n = Number(demande.amount);
    const amount = Number.isFinite(n) ? `${n.toFixed(2).replace('.', ',')} €` : `${demande.amount ?? ''} €`;
    if (extra?.payment_status === 'card_saved') {
        return {
            label: '1er prélèvement à la validation :',
            amount,
            note: `Carte enregistrée, rien n'a encore été prélevé.${extra.code_promo ? ` Code promo : ${extra.code_promo_label || extra.code_promo} (le 1er prélèvement sera remisé).` : ''}`,
        };
    }
    if (extra?.paid_at) return { label: 'Montant encaissé :', amount, note: '' };
    return { label: 'Montant (pas encore payé) :', amount, note: '' };
}

/**
 * Message affiché après « Approuver » : demande déjà traitée (2e clic, autre admin), dossier validé, email non parti.
 * @returns {{ text: string, options: object }}
 */
export function approvalAlert(created) {
    if (!created) {
        return { text: 'Cette demande a déjà été traitée (par vous ou un autre administrateur) ou n’existe plus : rien n’a été fait, aucun email renvoyé. La liste est mise à jour.', options: { title: 'Déjà traitée', isWarning: true } };
    }
    const emailFailed = created.emailSent === false;
    return {
        text: `${approvalSummary(created)}${emailFailed ? "\n\nAttention : l'email de validation n'a pas pu être envoyé. Vérifiez la configuration SMTP." : "\n\nL'email de validation a été envoyé."}`,
        options: emailFailed ? { title: 'Email non envoyé', isWarning: true } : { title: 'Dossier validé' },
    };
}

/** Échec de « Approuver » : la cause exacte (carte refusée, code promo, Stripe…) ; « doublon » seulement pour une erreur inconnue. */
export function approvalFailureAlert(err) {
    if (err?.cancelled) return { text: err.message, options: { title: 'Validation annulée' } };
    if (err?.code === 'CARD_DECLINED') return { text: err.message, options: { title: 'Carte refusée', isWarning: true } };
    if (err?.code && err?.message) return { text: err.message, options: { title: 'Dossier non validé', isDanger: true } };
    return { text: `La demande n’a pas pu être validée : ${err?.message || 'erreur inconnue'}. Vérifiez la liste des clients avant de réessayer (pour éviter un doublon).`, options: { title: 'Échec de la validation', isDanger: true } };
}

/** Échec du refus : la cause donnée par le serveur (ex. abonnement Stripe non annulé, rien supprimé). */
export function refusalFailureText(err) {
    return err?.status === 409 && err?.message ? err.message : 'La demande n’a pas pu être refusée. Réessayez.';
}
