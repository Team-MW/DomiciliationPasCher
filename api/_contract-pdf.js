/**
 * Contrat de domiciliation généré CÔTÉ SERVEUR pour la signature Firma : le navigateur ne fournit jamais le PDF à signer
 * (il ne peut donc pas le modifier). Même texte que le contrat à signer téléchargé dans l'espace client
 * (src/utils/contractBuilderCurrent.js), avec les repères invisibles des champs Firma.
 * Imports relatifs avec extension `.js` : obligatoire pour Node ESM sur Vercel.
 */
import jspdfPkg from 'jspdf'; // Node charge la version « node » (CommonJS) de jsPDF
import { buildCurrentContractContent } from '../src/utils/contractBuilderCurrent.js';
import { CONTRACT_LOGO_DATA_URL } from './_contract-logo.js';

const JsPDF = jspdfPkg.jsPDF || jspdfPkg.default || jspdfPkg;

/**
 * PDF du contrat NON signé, généré côté serveur, avec les repères Firma. Ne lit aucune variable d'environnement.
 * `clientRow` = la ligne `SELECT * FROM clients` (même forme que `clientData` dans le navigateur),
 * `extra` = `parseExtraInfo(clientRow.extra_info)`.
 * @returns {{ bytes: Buffer, base64: string, layout: { pageCount: number, signatureFields: number, initialsFields: number, sealField: object } }}
 */
export function generateFirmaContractPdf(clientRow, extra) {
    const doc = new JsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4', compress: true });
    const rawDate = clientRow.since || new Date().toISOString().split('T')[0];
    // Même calcul que generateContratPdf (src/utils/pdfGenerator.js) ; le constructeur le remplace par la date de Paris.
    const dateDebut = new Date(rawDate).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' });
    const result = buildCurrentContractContent(doc, clientRow, extra, false, null, dateDebut, dateDebut, CONTRACT_LOGO_DATA_URL, null, { firma: true });
    const bytes = Buffer.from(doc.output('arraybuffer'));
    return { bytes, base64: bytes.toString('base64'), layout: result.firma };
}
