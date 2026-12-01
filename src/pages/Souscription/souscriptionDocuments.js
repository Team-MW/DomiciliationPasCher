/**
 * Les fichiers (File) ne survivent ni à un rechargement ni au lien de reprise des emails : seuls leurs
 * noms étaient restaurés, l'étape « Requis » passait, et le dossier arrivait chez l'admin SANS documents.
 * À chaque restauration, on remet donc fichiers ET noms à vide : le client doit les rejoindre.
 *
 * Justificatif de domicile : PLUSIEURS fichiers possibles (hébergé chez un tiers : attestation d'hébergement,
 * pièce d'identité de l'hébergeur, facture). Statuts : facultatifs à l'inscription (demande client du 01/12/2026).
 */
export const NO_DOCUMENT_FILES = Object.freeze({
    pieceIdentiteFile: null,
    pieceIdentiteVersoFile: null,
    justificatifDomicileFiles: [],
    statutsFile: null,
    pieceIdentiteRecto: '',
    pieceIdentiteVerso: '',
    justificatifDomicileNames: [],
    statuts: '',
});

/** Pièces obligatoires : champ du fichier → champ du nom affiché. `multiple` = liste de fichiers. */
export const REQUIRED_DOCUMENTS = Object.freeze([
    { file: 'pieceIdentiteFile', name: 'pieceIdentiteRecto', label: 'pièce d’identité (recto)' },
    { file: 'pieceIdentiteVersoFile', name: 'pieceIdentiteVerso', label: 'pièce d’identité (verso)' },
    { file: 'justificatifDomicileFiles', name: 'justificatifDomicileNames', label: 'justificatif de domicile', multiple: true, errorKey: 'justificatifDomicile' },
]);

/** Pièce facultative à l'inscription (peut être envoyée plus tard depuis l'espace client). */
export const OPTIONAL_DOCUMENTS = Object.freeze([
    { file: 'statutsFile', name: 'statuts', label: 'statuts de l’entreprise' },
]);

export const STATUTS_HELP_EMAIL = 'contact@domiciliation-pas-cher.com';

const hasValue = (v) => (Array.isArray(v) ? v.length > 0 : Boolean(v));

/** Erreurs de l'étape documents : se base sur le FICHIER réellement présent, pas sur le nom affiché. */
export function missingDocumentErrors(data) {
    const errors = {};
    for (const doc of REQUIRED_DOCUMENTS) {
        if (!hasValue(data[doc.file])) errors[doc.errorKey || doc.name] = hasValue(data[doc.name]) ? 'Fichier à joindre à nouveau' : 'Requis';
    }
    return errors;
}
