// @vitest-environment node
/**
 * Contrat généré côté serveur pour Firma (api/_contract-pdf.js) : vrai PDF compressé, logo embarqué, repères présents dans
 * les flux (Firma les cherche après décompression), taille raisonnable (corps de requête Firma, limites Vercel).
 */
import { describe, it, expect } from 'vitest';
import { inflateSync } from 'node:zlib';
import { generateFirmaContractPdf } from '../api/_contract-pdf.js';
import { FIRMA_ANCHOR_CLIENT_SIGNATURE, FIRMA_ANCHOR_CLIENT_INITIALS } from '../shared/firmaContract.js';

const QUESTIONS = { docsComptablesLieu: 'expert_comptable', docsComptablesCabinet: 'Cabinet Dupont', docsComptablesAdresse: '4 place du Capitole, 31000 Toulouse', lieuxActivite: ['en_ligne'] };
const EXTRA = {
    prenom: 'Ada', nom: 'Lovelace', nomSociete: 'ACME SAS', siren: '123456789', dateNaissance: '1990-01-01', lieuNaissance: 'Paris',
    nationalite: 'Française', qualite: 'Présidente', frequence: 'mensuel', grille_tarifaire: '2026-11', adressePerso: '1 rue de la Paix, 75002 Paris',
};
const row = (extra) => ({ id: 'c-serveur', name: 'Ada Lovelace', email: 'ada@example.com', company: 'ACME SAS', plan: 'scan-plus', since: '2026-11-06', status: 'actif', extra_info: JSON.stringify(extra) });

/** Contenu de tous les flux du PDF, décompressés quand ils sont en FlateDecode. */
function pdfStreams(bytes) {
    const raw = bytes.toString('latin1');
    const out = [];
    const re = />>\s*stream\r?\n/g;
    let m;
    while ((m = re.exec(raw))) {
        const start = m.index + m[0].length;
        const end = raw.indexOf('endstream', start);
        const dict = raw.slice(raw.lastIndexOf(' obj', m.index), m.index + 2); // dictionnaire de l'objet (dictionnaires imbriqués compris)
        const data = bytes.subarray(start, end);
        let text = data.toString('latin1');
        if (/\/FlateDecode/.test(dict)) {
            try { text = inflateSync(data).toString('latin1'); } catch { /* flux image : ignoré */ }
        }
        out.push({ dict, text });
        re.lastIndex = end;
    }
    return out;
}
const pageCount = (bytes) => (bytes.toString('latin1').match(/\/Type \/Page[^s]/g) || []).length;
const count = (haystack, needle) => haystack.split(needle).length - 1;

describe('generateFirmaContractPdf (contrat généré côté serveur)', () => {
    const withAnnex2 = generateFirmaContractPdf(row({ ...EXTRA, ...QUESTIONS }), { ...EXTRA, ...QUESTIONS });
    const withoutAnnex2 = generateFirmaContractPdf(row(EXTRA), { ...EXTRA });

    it('renvoie un vrai PDF (Buffer), sa version base64 et la description des champs', () => {
        const { bytes, base64, layout } = withAnnex2;
        expect(Buffer.isBuffer(bytes)).toBe(true);
        expect(bytes.subarray(0, 5).toString('latin1')).toBe('%PDF-');
        expect(bytes.subarray(-6).toString('latin1')).toMatch(/%%EOF\s*$/);
        expect(base64).toBe(bytes.toString('base64'));
        expect(layout).toMatchObject({ signatureFields: 3, initialsFields: layout.pageCount, sealField: { page_number: expect.any(Number) } });
        expect(withoutAnnex2.layout.signatureFields).toBe(2);
    });

    it('taille < 1,5 Mo (requête Firma, limites Vercel)', () => {
        expect(withAnnex2.bytes.length).toBeLessThan(1.5 * 1024 * 1024);
        expect(withAnnex2.base64.length).toBeLessThan(1.5 * 1024 * 1024 * 1.4);
    });

    it('le logo est embarqué (image XObject du PNG 1600 px)', () => {
        const images = pdfStreams(withAnnex2.bytes).filter((s) => /\/Subtype \/Image/.test(s.dict));
        expect(images.length).toBeGreaterThan(0);
        expect(images.some((s) => /\/Width 1600\b/.test(s.dict))).toBe(true);
    });

    it('les repères sont dans les flux décompressés : signature ×2/×3, un paraphe par page', () => {
        for (const { bytes, layout } of [withAnnex2, withoutAnnex2]) {
            const content = pdfStreams(bytes).map((s) => s.text).join('\n');
            expect(count(content, `(${FIRMA_ANCHOR_CLIENT_SIGNATURE})`)).toBe(layout.signatureFields);
            expect(count(content, `(${FIRMA_ANCHOR_CLIENT_INITIALS})`)).toBe(layout.pageCount);
            // Texte compressé : jamais lisible tel quel dans le fichier.
            expect(bytes.toString('latin1')).not.toContain(FIRMA_ANCHOR_CLIENT_SIGNATURE);
            expect(content).toContain('Paraphe Domicili');
            expect(content).not.toContain('Paraphe Domiciliataire');
        }
    });

    it('layout.pageCount = nombre de pages du PDF ; le cachet est sur une page existante', () => {
        for (const { bytes, layout } of [withAnnex2, withoutAnnex2]) {
            expect(layout.pageCount).toBe(pageCount(bytes));
            expect(layout.sealField.page_number).toBeGreaterThanOrEqual(1);
            expect(layout.sealField.page_number).toBeLessThanOrEqual(layout.pageCount);
        }
        expect(withAnnex2.layout.pageCount).toBe(withoutAnnex2.layout.pageCount + 1); // Annexe 2 = une page de plus
    });

    it('données du client dans le contrat (nom, société, formule)', () => {
        const content = pdfStreams(withAnnex2.bytes).map((s) => s.text).join('\n');
        expect(content).toContain('Ada Lovelace');
        expect(content).toContain('ACME SAS');
        expect(content).toContain('CONTRAT-c-serveur');
    });
});
