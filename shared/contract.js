/**
 * Version du texte du contrat de domiciliation.
 *
 * Les contrats « signés » sont souvent REGÉNÉRÉS à la demande à partir de l'image de signature
 * (#local-signature). Un contrat déjà signé doit donc toujours être regénéré avec le texte que le
 * client a réellement signé : jamais sa signature sous un texte plus récent.
 *
 * - Nouvelle signature → `extra_info.contract_version = CONTRACT_VERSION` (posé par le serveur).
 * - Signé sans version → ancien texte (signé avant novembre 2026).
 * - Pas encore signé → texte actuel.
 */
export const CONTRACT_VERSION = '2026-11';
/**
 * Révision du texte du contrat 2026-11 (audit du 10/12/2026) : article 4.2 sans prélèvement SEPA, Annexe 2 « Attestation sur
 * l'honneur ». Posée à la signature (`extra_info.contract_revision`) : un contrat signé AVANT garde le texte qu'il a signé.
 */
export const CONTRACT_REVISION = '2026-12';

/** Le contrat (à signer, ou signé avec la révision de décembre 2026) porte-t-il le texte révisé ? */
export function usesContractRevision(extra = {}) {
    return !hasSignedContract(extra) || extra?.contract_revision === CONTRACT_REVISION;
}

const SIGNED_KEYS = ['contractSigned', 'contractSignedAt', 'contractSignatureUrl', 'contractSignedUrl'];

export function hasSignedContract(extra = {}) {
    return SIGNED_KEYS.some((key) => Boolean(extra?.[key]));
}

/** Contrat signé avant l'entrée en vigueur du texte actuel → regénérer l'ancien texte. */
export function isLegacySignedContract(extra = {}) {
    return hasSignedContract(extra) && extra?.contract_version !== CONTRACT_VERSION;
}

/**
 * Données du contrat figées à la PREMIÈRE signature (`extra_info.contract_snapshot`, posé par le serveur).
 * Un contrat signé regénéré plus tard (client ou admin) reprend exactement ces valeurs, même si la fiche a changé
 * depuis (changement de formule, de fréquence, de raison sociale, d'adresse…) : jamais une signature sous un autre texte.
 */
export const CONTRACT_SNAPSHOT_KEY = 'contract_snapshot';
export const CONTRACT_SNAPSHOT_CLIENT_KEYS = Object.freeze(['name', 'company', 'plan', 'address', 'since']);
export const CONTRACT_SNAPSHOT_EXTRA_KEYS = Object.freeze([
    'nom', 'prenom', 'nomSociete', 'siren', 'siret', 'villeRcs', 'greffe', 'ville', 'typeProjet', 'formeJuridique',
    'dateNaissance', 'lieuNaissance', 'nationalite', 'qualite',
    'frequence', 'offre', 'code_promo', 'code_promo_label', 'grille_tarifaire',
    'address', 'adresse', 'adresseComplete', 'adressePerso', 'adresseReexp', 'adresseReexpedition',
    'codePostal', 'complement', 'pays', 'villePerso',
    'docsComptablesLieu', 'docsComptablesCabinet', 'docsComptablesAdresse', 'lieuxActivite', 'lieuActiviteAdresse',
]);

const pick = (source, keys) => {
    const out = {};
    for (const key of keys) {
        const value = source?.[key];
        if (value !== undefined && value !== null && value !== '') out[key] = value;
    }
    return out;
};

/** Copie des champs lus par le contrat, au moment de la signature. */
export function buildContractSnapshot(clientRow = {}, extra = {}, now = new Date()) {
    return {
        at: now.toISOString(),
        client: pick(clientRow, CONTRACT_SNAPSHOT_CLIENT_KEYS),
        extra: pick(extra, CONTRACT_SNAPSHOT_EXTRA_KEYS),
    };
}

/** Fiche « telle que signée » : la copie figée remplace les valeurs actuelles des champs du contrat. */
export function applyContractSnapshot(clientData = {}, extra = {}) {
    const snap = extra?.[CONTRACT_SNAPSHOT_KEY];
    if (!snap || typeof snap !== 'object') return { clientData, extra };
    const frozenExtra = { ...extra };
    for (const key of CONTRACT_SNAPSHOT_EXTRA_KEYS) delete frozenExtra[key];
    const frozenClient = { ...clientData };
    for (const key of CONTRACT_SNAPSHOT_CLIENT_KEYS) delete frozenClient[key];
    return {
        clientData: { ...frozenClient, ...(snap.client || {}) },
        extra: { ...frozenExtra, ...(snap.extra || {}) },
    };
}
