import { parisDaysBetween, parisDateIso } from './parisDate.js';
/** Pièces que le domiciliataire peut réclamer après validation du dossier. */
export const DOC_LABELS = {
    identite: 'Pièce d’identité (recto et verso)',
    justificatif: 'Justificatif de domicile de moins de 3 mois',
    statuts: 'Statuts',
    kbis: 'Extrait Kbis',
};

/** Relances après la première demande (en jours). La dernière est le dernier rappel. */
export const DOC_REMINDER_DAYS = [7, 30, 60, 80];



function hasDoc(documents, pattern) {
    return (documents || []).some((d) => d && pattern.test(String(d.name || '')));
}

/** Liste des pièces encore manquantes parmi `requested`, d'après l'extra_info et les documents du client. */
export function computeMissingDocuments(requested, { extra = {}, documents = [] } = {}) {
    const hasKbis = Boolean(extra.kbisUrl) || hasDoc(documents, /kbis/i);
    return (requested || []).filter((doc) => {
        if (doc === 'kbis') return !hasKbis;
        // La carte « Projet Statut » de l'espace client accepte « Statuts ou extrait KBIS » : un Kbis vaut statuts.
        if (doc === 'statuts') return !(Boolean(extra.statutsUrl) || hasDoc(documents, /statut/i) || hasKbis);
        // Pièces demandées AVANT la validation depuis le 14/12/2026 (plus de dépôt dans le tunnel).
        if (doc === 'identite') return !(Boolean(extra.pieceIdentiteUrl) || hasDoc(documents, /identit|cni|passeport|s[ée]jour/i));
        if (doc === 'justificatif') return !(Boolean(extra.justificatifDomicileUrl) || hasDoc(documents, /justificatif|domicile/i));
        return false;
    });
}

/**
 * Documents déposés par le client (dépôt libre, nom quelconque) depuis la demande : on ne peut pas savoir si ce sont
 * les pièces demandées. On suspend les relances et on prévient l'admin, plutôt que d'envoyer un « dernier rappel » à tort.
 */
export function clientUploadsSince(documents, requestedAt) {
    const since = Date.parse(requestedAt || '');
    if (!Number.isFinite(since)) return [];
    // Jour de Paris, comme uploadedAt, et STRICTEMENT après le jour de la demande : les pièces du tunnel recopiées à la
    // validation (même jour) ne sont pas un « nouveau dépôt » (avant : relances suspendues avant même la 1re demande).
    const sinceDay = parisDateIso(new Date(since));
    return (documents || []).filter((d) => d && d.owner === 'client' && String(d.uploadedAt || '').slice(0, 10) > sinceDay);
}

export function formatDocumentList(missing) {
    const labels = (missing || []).map((d) => DOC_LABELS[d] || d);
    if (labels.length <= 1) return labels[0] || '';
    return `${labels.slice(0, -1).join(', ')} et ${labels[labels.length - 1]}`;
}

/** Date limite d'envoi du Kbis pour une société en création : 3 mois après la signature du contrat. */
export function kbisDeadline(contractSignedAt) {
    if (!contractSignedAt) return null;
    const d = new Date(contractSignedAt);
    if (Number.isNaN(d.getTime())) return null;
    d.setMonth(d.getMonth() + 3);
    return d;
}

/**
 * Relance due pour une demande de documents, ou null.
 * Si plusieurs paliers sont dépassés (cron manqué), on n'envoie que le plus récent.
 */
export function dueDocumentReminder(request, now = new Date()) {
    if (!request?.requested_at || request.completed_at) return null;
    // Demande créée à la validation du dossier : premier email au prochain passage du cron,
    // pour ne pas arriver en même temps que l'email « Dossier validé ».
    if (request.initial_pending) return { day: 0, initial: true, isLast: false, covered: [] };
    // Jours calendaires (Paris) : le cron passe à 8 h, une demande faite à 15 h recevait sa relance J+7 au 8e jour.
    const elapsedDays = parisDaysBetween(request.requested_at, now);
    const sent = new Set(request.reminders_sent || []);
    const due = DOC_REMINDER_DAYS.filter((day) => elapsedDays >= day && !sent.has(day));
    if (due.length === 0) return null;
    const day = due[due.length - 1];
    return { day, isLast: day === DOC_REMINDER_DAYS[DOC_REMINDER_DAYS.length - 1], covered: due };
}
