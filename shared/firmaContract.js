/** Constantes partagées (navigateur + serveur) de la signature Firma du contrat. Aucune clé ici. */
export const FIRMA_SIGNING_ORIGIN = 'https://app.firma.dev';
export const FIRMA_ANCHOR_CLIENT_SIGNATURE = '{{FIRMA_SIG_CLIENT}}';
export const FIRMA_ANCHOR_CLIENT_INITIALS = '{{FIRMA_INIT_CLIENT}}';
/** Date de « Fait à Toulouse, le … » : posée par Firma au moment où le client signe (jamais la date de validation du dossier). */
export const FIRMA_ANCHOR_CLIENT_DATE = '{{FIRMA_DATE_CLIENT}}';
/** Taille de police (pt) des repères invisibles (blancs). Le coin haut-gauche du champ Firma = (x, ligne de base − taille). */
export const FIRMA_ANCHOR_FONT_PT = 2;
/** Tailles des champs, en % de la page (A4 : 210 × 297 mm). */
export const FIRMA_FIELD_SIZE = Object.freeze({
    signature: Object.freeze({ width: 40, height: 8 }),   // 84 × 23,76 mm
    initials: Object.freeze({ width: 8, height: 3 }),     // 16,8 × 8,91 mm
    seal: Object.freeze({ width: 33.33, height: 8 }),     // 70 × 23,76 mm
    date: Object.freeze({ width: 20, height: 2 }),        // 42 × 5,94 mm, sur la ligne « Fait à Toulouse, le »
});
/** Marqueur de `extra_info.contractSignedUrl` et de `documents.url` : « copie scellée stockée chez nous ». */
export const FIRMA_DOC_URL = '#firma-contract';
export const FIRMA_SIGNED_DOC_NAME = '✅ Contrat signé électroniquement.pdf';
export const FIRMA_PROVIDER = 'firma';
export const FIRMA_LANGS = Object.freeze(['fr', 'en', 'ru']);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function isFirmaSignerId(id) { return typeof id === 'string' && UUID.test(id); }

/** Lien de la page de signature (secret : à n'afficher qu'au titulaire du dossier). null si l'identifiant est invalide. */
export function firmaSigningUrl(signerId, lang = 'fr') {
    if (!isFirmaSignerId(signerId)) return null;
    const l = FIRMA_LANGS.includes(lang) ? lang : 'fr';
    return `${FIRMA_SIGNING_ORIGIN}/signing/${signerId}?lang=${l}`;
}

/** Contrat signé via Firma (PDF scellé stocké chez nous) ? */
export function isFirmaSignedContract(extra) {
    return extra?.contract_signature_provider === FIRMA_PROVIDER && Boolean(extra?.contractSigned);
}

/**
 * Contrat « signé » avec une clé Firma de TEST (filigrane « TESTING », sans valeur juridique). Seul un serveur en mode test
 * l'honore ; tout autre serveur (clé live, Firma coupé) le retire du dossier (api/_firma-flow.js).
 */
export function isFirmaTestSignature(extra) {
    return isFirmaSignedContract(extra) && extra?.firma_mode === 'test';
}

/** mm → % de page A4, arrondi à 2 décimales. */
export const mmToPctX = (mm) => Math.round((mm / 210) * 10000) / 100;
export const mmToPctY = (mm) => Math.round((mm / 297) * 10000) / 100;
