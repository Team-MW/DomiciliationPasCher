// @vitest-environment happy-dom
// Audit du 10/12/2026, points 1.3 (contrat et attestation), 1.4 (fenêtre de signature) et 1.6 (écran des formules).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import fs from 'node:fs';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';
import { buildCurrentContractContent, promoInClear } from '../src/utils/contractBuilderCurrent.js';
import { usesContractRevision, CONTRACT_REVISION } from '../shared/contract.js';
import { sanitizeClientExtra } from '../api/_client-extra.js';
import { LanguageProvider } from '../src/i18n/LanguageContext';
import SignatureModal from '../src/components/SignatureModal/SignatureModal.jsx';

vi.mock('../src/i18n/detectLanguage', () => ({ detectLanguageFromIP: vi.fn().mockResolvedValue(null) }));

/** Faux document jsPDF : retient tous les textes et les images dessinés. */
function fakeDoc() {
    const texts = []; const images = [];
    return new Proxy({ texts, images }, {
        get(t, prop) {
            if (prop === 'texts') return t.texts;
            if (prop === 'images') return t.images;
            if (prop === 'text') return (v) => { t.texts.push(Array.isArray(v) ? v.join(' ') : String(v)); };
            if (prop === 'addImage') return (_img, _fmt, x, y, w, h) => { t.images.push({ x, y, w, h }); };
            if (prop === 'splitTextToSize') return (v) => [String(v)];
            if (prop === 'getTextWidth') return () => 10;
            if (prop === 'getNumberOfPages') return () => 1;
            if (prop === 'internal') return { pageSize: { getWidth: () => 210, getHeight: () => 297 } };
            return () => undefined;
        },
    });
}
const PROOF = { signedAt: '2026-12-15T10:12:00.000Z', ipAddress: '203.0.113.7', signeeName: 'Camille Duran' };
const QUESTIONS = { docsComptablesLieu: 'expert_comptable', docsComptablesCabinet: 'Cabinet Dupont', docsComptablesAdresse: '4 place du Capitole, 31000 Toulouse', lieuxActivite: ['en_ligne'] };
const base = { prenom: 'Camille', nom: 'Duran', qualite: 'Président', formeJuridique: 'SASU', grille_tarifaire: '2026-11', contract_version: '2026-11', frequence: 'mensuel', ...QUESTIONS };
const build = (extra, signed = true) => {
    const doc = fakeDoc();
    buildCurrentContractContent(doc, { id: 'c1', name: 'Camille Duran', company: 'EXEMPLE SASU', plan: 'Essentiel' }, extra, signed, signed ? 'data:image/png;base64,AAAA' : null, '15 décembre 2026', '15 décembre 2026', null, signed ? PROOF : null);
    return doc;
};

describe('1.3 contrat', () => {
    it('remise du code promo écrite en clair, jamais le nom interne du code', () => {
        expect(promoInClear('1er mois : 0 €')).toBe('1er mois offert');
        expect(promoInClear('1re année : 0 €')).toBe('1re année offerte');
        expect(promoInClear('-5,00 € sur le 1er mois')).toBe('Remise de 5,00 € sur le 1er mois');
        expect(promoInClear('')).toBe('Remise promotionnelle appliquée au premier paiement');
        const all = build({ ...base, contractSigned: true, contract_revision: CONTRACT_REVISION, code_promo: 'TESTADMIN1', code_promo_label: '1er mois : 0 €' }).texts.join('\n');
        expect(all).toContain('Offre promotionnelle appliquée : 1er mois offert');
        expect(all).not.toMatch(/TESTADMIN1|conditions du code/);
    });

    it('contrat à signer ou signé avec la révision : article 4.2 sans SEPA, Annexe 2 remplie avec les réponses du formulaire', () => {
        const all = build({ ...base, contractSigned: true, contract_revision: CONTRACT_REVISION }).texts.join('\n');
        expect(all).toContain('Le paiement des Prestations est réalisé par carte bancaire. Le Domicilié maintient');
        expect(all).not.toMatch(/SEPA/);
        expect(all).toContain("Annexe 2 — Attestation sur l'honneur");
        expect(all).toMatch(/Chez mon expert-comptable, Cabinet Dupont, 4 place du Capitole, 31000 Toulouse/);
        expect(all).toMatch(/agissant en qualité de Président de EXEMPLE SASU/);
        expect(all).toMatch(/ne conserve pas les documents comptables du Domicilié/);
        // contrat pas encore signé (aperçu) : même texte révisé
        expect(build({ ...base }, false).texts.join('\n')).toContain("Annexe 2 — Attestation sur l'honneur");
    });

    it('contrat signé AVANT la révision : le texte signé est conservé (SEPA, pas d’Annexe 2)', () => {
        const extra = { ...base, contractSigned: true }; // pas de contract_revision
        expect(usesContractRevision(extra)).toBe(false);
        const all = build(extra).texts.join('\n');
        expect(all).toMatch(/par carte bancaire ou par prélèvement SEPA/);
        expect(all).not.toContain('Annexe 2');
    });

    it('sans réponse aux questions R123-168 : pas d’Annexe 2 vide', () => {
        const { docsComptablesLieu: _a, lieuxActivite: _b, ...noAnswers } = base;
        expect(build({ ...noAnswers, contractSigned: true, contract_revision: CONTRACT_REVISION }).texts.join('\n')).not.toContain('Annexe 2');
    });

    it('signature du Domiciliataire (nom, qualité, société) et preuve sous CHAQUE signature du client, signature agrandie', () => {
        const doc = build({ ...base, contractSigned: true, contract_revision: CONTRACT_REVISION });
        const all = doc.texts.join('\n');
        expect(all).toContain('Ludovic CASSIN, Président de CASSIN LUDOVIC, SAS');
        expect(all).toMatch(/Signé électroniquement pour le Domiciliataire le 15 décembre 2026/);
        expect(all).not.toContain('CONTRAT SIGNÉ EN LIGNE');
        // 3 signatures du client : articles, Annexe 1, Annexe 2 — chacune avec sa preuve
        expect(doc.images).toHaveLength(3);
        for (const img of doc.images) { expect(img.w).toBe(85); expect(img.h).toBeCloseTo(27.2, 1); }
        expect(doc.texts.filter((t) => t === 'Signé électroniquement par Camille Duran')).toHaveLength(3);
        expect(doc.texts.filter((t) => /depuis l'IP 203\.0\.113\.7/.test(t))).toHaveLength(3);
    });

    it('la révision et la date d’acceptation ne sont pas modifiables par le client', () => {
        expect(sanitizeClientExtra({ contract_revision: '2026-12', contractAcceptedAt: '2020-01-01', code_promo_label: 'x', telephone: '06' })).toEqual({ telephone: '06' });
    });
});

describe('1.3 attestation (texte du générateur)', () => {
    const src = fs.readFileSync('src/utils/pdfGenerator.js', 'utf8');
    it('nom légal, articles du Code de commerce, durée, représentant légal, signature du domiciliataire', () => {
        expect(src).toContain("const COMPANY_LEGAL_NAME = 'CASSIN LUDOVIC, SAS';");
        expect(src).toContain('exerçant sous le nom commercial Domiciliation Pas Cher');
        expect(src).toContain('articles L123-11-2 et suivants et R123-166-1 et suivants du Code de commerce');
        expect(src).toContain('pour une durée initiale de trois (3) mois, renouvelable par tacite reconduction');
        expect(src).toContain('Adresse personnelle du représentant légal');
        expect(src).toContain('Ludovic CASSIN, Président');
        expect(src).not.toContain('Nous soussignés, la société DOMICILIATION PAS CHER');
        for (const gone of ['Décret n° 85-1280', 'durée indéterminée', 'M./Mme', 'Adresse personnelle du gérant', 'La Direction de Domiciliation Pas Cher']) expect(src, gone).not.toContain(gone);
    });
});

describe('1.4 fenêtre de signature du contrat', () => {
    beforeEach(() => { window.localStorage.setItem('dpc_lang', 'fr'); HTMLCanvasElement.prototype.getContext = () => new Proxy({}, { get: () => () => ({}) }); HTMLCanvasElement.prototype.toDataURL = () => 'data:image/png;base64,AAAA'; });
    afterEach(() => cleanup());
    const client = { id: 'c1', name: 'Camille Duran', company: 'EXEMPLE SASU', extra_info: '{}' };

    it('« Valider » reste grisé tant que la case « J’ai lu et j’accepte » n’est pas cochée ; lien « Lire mon contrat »', async () => {
        const onSigned = vi.fn(); const onRead = vi.fn();
        render(<LanguageProvider><SignatureModal clientData={client} onClose={() => {}} onSigned={onSigned} onRead={onRead} readLabel="Lire mon contrat" acceptLabel="J'ai lu et j'accepte le contrat et ses annexes." /></LanguageProvider>);
        const validate = screen.getByText('Valider la signature').closest('button');
        // Signature saisie (mode « taper son nom »)
        fireEvent.click(screen.getByText(/Taper/i));
        fireEvent.change(document.querySelector('input[type="text"]'), { target: { value: 'Camille Duran' } });
        expect(validate.disabled).toBe(true); // signée mais pas acceptée
        await act(async () => { fireEvent.click(screen.getByTestId('sign-read-document')); });
        expect(onRead).toHaveBeenCalledTimes(1);
        fireEvent.click(screen.getByTestId('sign-accept'));
        expect(validate.disabled).toBe(false);
        await act(async () => { fireEvent.click(validate); });
        expect(onSigned).toHaveBeenCalledWith('data:image/png;base64,AAAA', { accepted: true });
    });

    it('procuration (sans case) : comportement inchangé', async () => {
        const onSigned = vi.fn();
        render(<LanguageProvider><SignatureModal clientData={client} onClose={() => {}} onSigned={onSigned} /></LanguageProvider>);
        expect(screen.queryByTestId('sign-accept')).toBeNull();
        fireEvent.click(screen.getByText(/Taper/i));
        fireEvent.change(document.querySelector('input[type="text"]'), { target: { value: 'Camille Duran' } });
        const validate = screen.getByText('Valider la signature').closest('button');
        expect(validate.disabled).toBe(false);
    });
});

describe('1.6 écran « Choisissez votre formule »', () => {
    it('les cartes du tunnel sont toujours empilées (règle isolée de celle de la page Services)', () => {
        const css = fs.readFileSync('src/pages/Souscription/Souscription.css', 'utf8');
        expect(css).toMatch(/\.sous-step \.courrier-options \{[^}]*flex-direction: column;[^}]*grid-template-columns: none;/s);
        expect(fs.readFileSync('src/pages/Services/Services.css', 'utf8')).toMatch(/\.courrier-options \{\s*display: grid;/);
    });
});
