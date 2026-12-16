// @vitest-environment node
/**
 * Garantie « octet pour octet » : le mode Firma du constructeur de contrat ne change RIEN au PDF normal.
 * Les empreintes ci-dessous ont été relevées le 16/12/2026 sur le code AVANT l'ajout du mode Firma
 * (vrai jsPDF, version Node, date de création et identifiant de fichier fixés, sans logo).
 * Elles ne doivent jamais changer : si ce test échoue, le contrat normal (à signer, signé révisé ou signé ancien texte)
 * n'est plus identique à celui que les clients ont reçu. Corriger le code, pas les empreintes.
 */
import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import jspdfPkg from 'jspdf';
import { buildContractContent } from '../src/utils/contractBuilder.js';

const JsPDF = jspdfPkg.jsPDF || jspdfPkg.default || jspdfPkg;

// PNG 1 × 1 (signature factice).
const SIGNATURE_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const PLAN_DETAILS = { ht: 24, ttc: '28.80', tva: '4.80', name: 'Scan+' };
const QUESTIONS = { docsComptablesLieu: 'expert_comptable', docsComptablesCabinet: 'Cabinet Dupont', docsComptablesAdresse: '4 place du Capitole, 31000 Toulouse', lieuxActivite: ['en_ligne'] };
const CLIENT = { id: 'c-parite', name: 'Ada Lovelace', company: 'ACME SAS', plan: 'scan-plus', since: '2026-11-06', address: '1 rue de la Paix, 75002 Paris', extra_info: '{}' };
const EXTRA = {
    prenom: 'Ada', nom: 'Lovelace', nomSociete: 'ACME SAS', siren: '123456789', villeRcs: 'Paris',
    dateNaissance: '1990-01-01', lieuNaissance: 'Paris', nationalite: 'Française', qualite: 'Présidente',
    frequence: 'mensuel', grille_tarifaire: '2026-11', adressePerso: '1 rue de la Paix, 75002 Paris',
    adresseReexp: '10 avenue Foch, 75116 Paris', ...QUESTIONS,
};
const PROOF = { signedAt: '2026-12-14T11:30:00Z', ipAddress: '203.0.113.5', signeeName: 'Ada Lovelace' };

const FIXTURES = {
    // 1. Contrat à signer (texte actuel révisé, Annexe 2 présente).
    unsignedCurrent: { extra: EXTRA, isSigned: false, signature: null, proof: null },
    // 2. Contrat signé avec la révision de décembre 2026 (signature + preuve).
    signedRevised: {
        extra: { ...EXTRA, contractSigned: true, contractSignedAt: '2026-12-14T12:00:00Z', contract_version: '2026-11', contract_revision: '2026-12' },
        isSigned: true, signature: SIGNATURE_PNG, proof: PROOF,
    },
    // 3. Contrat signé avec l'ancien texte (pas de contract_version). L'ancien texte formate les dates à l'heure LOCALE de
    // l'appareil : dates locales (sans « Z ») pour une empreinte identique quel que soit le fuseau de la machine de test.
    signedLegacy: {
        extra: { ...EXTRA, dateNaissance: '1990-01-01T12:00:00', contractSigned: true, contractSignedAt: '2026-10-20T12:00:00' },
        isSigned: true, signature: SIGNATURE_PNG, proof: { ...PROOF, signedAt: '2026-10-20T11:30:00' },
    },
};

/** Empreintes relevées sur le code d'avant le mode Firma (ne jamais les modifier). */
const EXPECTED_SHA256 = {
    unsignedCurrent: '09eb01140c60c960de1dd5f04e2432ab9417d139397e92537b063df374de5a2b',
    signedRevised: 'dc1a5c69d5779e39725b819696ef4fae6e5427aef742e07ce671c375aa2fbc03',
    signedLegacy: '1147fcb7e227bdad92a78e0c9ab6ca15ea80144fb102f5b4cfa22f1b2dc034ae',
};

function renderHash({ extra, isSigned, signature, proof }) {
    const doc = new JsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4', compress: true });
    // Date au format PDF avec fuseau explicite : un objet Date serait écrit à l'heure locale (empreinte différente selon le fuseau).
    doc.setCreationDate("D:20260101000000+00'00'");
    doc.setFileId('0'.repeat(32));
    buildContractContent(doc, { ...CLIENT }, { ...extra }, { ...PLAN_DETAILS }, isSigned, signature, '6 novembre 2026', '14 décembre 2026', null, proof);
    return createHash('sha256').update(Buffer.from(doc.output('arraybuffer'))).digest('hex');
}

describe('Contrat PDF normal identique octet pour octet (mode Firma sans effet hors Firma)', () => {
    for (const [name, fixture] of Object.entries(FIXTURES)) {
        it(`${name} : empreinte SHA-256 inchangée`, () => {
            const hash = renderHash(fixture);
            if (process.env.PRINT_PARITY_HASHES) console.log(`PARITY ${name} ${hash}`);
            expect(hash).toBe(EXPECTED_SHA256[name]);
        });
    }

    it('le rendu est déterministe (deux générations identiques)', () => {
        expect(renderHash(FIXTURES.unsignedCurrent)).toBe(renderHash(FIXTURES.unsignedCurrent));
    });
});
