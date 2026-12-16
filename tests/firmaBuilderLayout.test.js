// @vitest-environment node
/**
 * Mode Firma du contrat (src/utils/contractBuilderCurrent.js, options.firma) : même texte que le contrat à signer, repères
 * invisibles aux bons endroits, et champs Firma qui ne chevauchent jamais le texte (le nom du client en particulier : la démo
 * avec un décalage de 3 % posait la signature sur la ligne du nom).
 * Document « enregistreur » : un vrai jsPDF (géométrie réelle : largeurs, sauts de page) dont chaque appel à text() est noté
 * avec la page, la police, la taille et la couleur du moment.
 */
import { describe, it, expect } from 'vitest';
import jspdfPkg from 'jspdf';
import { buildCurrentContractContent } from '../src/utils/contractBuilderCurrent.js';
import {
    FIRMA_ANCHOR_CLIENT_SIGNATURE, FIRMA_ANCHOR_CLIENT_INITIALS, FIRMA_ANCHOR_CLIENT_DATE, FIRMA_ANCHOR_FONT_PT, FIRMA_FIELD_SIZE, mmToPctX, mmToPctY,
} from '../shared/firmaContract.js';

const JsPDF = jspdfPkg.jsPDF || jspdfPkg.default || jspdfPkg;
const PT_MM = 25.4 / 72;
const FIELD_MM = (size) => ({ w: (size.width * 210) / 100, h: (size.height * 297) / 100 });
const SIG = FIELD_MM(FIRMA_FIELD_SIZE.signature);
const INIT = FIELD_MM(FIRMA_FIELD_SIZE.initials);
const DATE = FIELD_MM(FIRMA_FIELD_SIZE.date);
const FRAME = { left: 8, top: 8, right: 202, bottom: 289 }; // doc.rect(8, 8, 194, 281)
const TOKENS = [FIRMA_ANCHOR_CLIENT_SIGNATURE, FIRMA_ANCHOR_CLIENT_INITIALS, FIRMA_ANCHOR_CLIENT_DATE];
const PLACE = 'Fait à Toulouse, le ';
/** Date de validation passée au constructeur : jamais imprimée dans le contrat envoyé à Firma (le client signe plus tard). */
const SINCE_DATE = '6 novembre 2026';
const OLD_FOOTER = 'Paraphe Domiciliataire : _________                        Paraphe Domicilié : _________';
const NEW_FOOTER = 'Paraphe Domicilié :';

function recordingDoc() {
    const doc = new JsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4', compress: true });
    const texts = [];
    const proxy = new Proxy(doc, {
        get(target, prop) {
            if (prop === 'text') {
                return (value, x, y, opts) => {
                    const lines = Array.isArray(value) ? value.map(String) : [String(value)];
                    texts.push({
                        text: lines.join('\n'), lines, x, y,
                        page: target.internal.getCurrentPageInfo().pageNumber,
                        font: target.getFont().fontName, style: target.getFont().fontStyle,
                        size: target.getFontSize(), color: target.getTextColor(),
                        lineHeight: target.getFontSize() * target.getLineHeightFactor() * PT_MM,
                        width: Math.max(...lines.map((l) => target.getTextWidth(l))),
                    });
                    return target.text(value, x, y, opts);
                };
            }
            const v = target[prop];
            return typeof v === 'function' ? v.bind(target) : v;
        },
    });
    return { doc: proxy, texts };
}

const QUESTIONS = { docsComptablesLieu: 'expert_comptable', docsComptablesCabinet: 'Cabinet Dupont', docsComptablesAdresse: '4 place du Capitole, 31000 Toulouse', lieuxActivite: ['en_ligne'] };
const CLIENT = { id: 'c-layout', name: 'Ada Lovelace', company: 'ACME SAS', plan: 'scan-plus', since: '2026-11-06', address: '1 rue de la Paix, 75002 Paris' };
const EXTRA = {
    prenom: 'Ada', nom: 'Lovelace', nomSociete: 'ACME SAS', siren: '123456789', villeRcs: 'Paris', dateNaissance: '1990-01-01',
    lieuNaissance: 'Paris', nationalite: 'Française', qualite: 'Présidente', frequence: 'mensuel', grille_tarifaire: '2026-11',
    adressePerso: '1 rue de la Paix, 75002 Paris', adresseReexp: '10 avenue Foch, 75116 Paris',
};

/** Variantes : avec / sans Annexe 2, annuel + code promo, et des textes de longueurs différentes (blocs de signature à des hauteurs variées). */
const FIXTURES = [
    { name: 'sans questions (pas d’Annexe 2)', extra: EXTRA, expectedSignatures: 2 },
    { name: 'avec questions (Annexe 2)', extra: { ...EXTRA, ...QUESTIONS }, expectedSignatures: 3 },
    { name: 'annuel + code promo, Premium', client: { plan: 'physique' }, extra: { ...EXTRA, ...QUESTIONS, frequence: 'annuel', code_promo: 'BIENVENUE', code_promo_label: '1re année : 0 €' }, expectedSignatures: 3 },
    { name: 'Essentiel, création sans SIREN', client: { plan: 'essentiel' }, extra: { ...EXTRA, siren: '', typeProjet: 'creation' }, expectedSignatures: 2 },
    ...[1, 3, 6, 9, 12, 16, 20, 25].map((n) => ({
        name: `adresse et activité longues (×${n})`,
        extra: { ...EXTRA, ...QUESTIONS, qualite: `Présidente ${'et directrice générale déléguée '.repeat(n)}`.trim(), lieuxActivite: ['clients_chantiers', 'domicile', 'en_ligne'], docsComptablesAdresse: `${'Bâtiment A, '.repeat(n)}4 place du Capitole, 31000 Toulouse` },
        expectedSignatures: 3,
    })),
];

function render(fixture, { firma }) {
    const { doc, texts } = recordingDoc();
    const client = { ...CLIENT, ...(fixture.client || {}) };
    const result = buildCurrentContractContent(doc, client, { ...fixture.extra }, false, null, '6 novembre 2026', '6 novembre 2026', null, null, firma ? { firma: true } : undefined);
    return { doc, texts, result, clientName: `${fixture.extra.prenom} ${fixture.extra.nom}` };
}

const isToken = (r) => TOKENS.includes(r.text);
const isFooter = (r) => r.text === OLD_FOOTER || r.text === NEW_FOOTER;
// « Fait à Toulouse, le <date> » (mode normal) ↔ « Fait à Toulouse, le » + repère de date (mode Firma) : seule différence admise.
const placeLine = (text) => (text.startsWith(PLACE) ? PLACE : text);
const comparable = (r) => ({ text: placeLine(r.text), x: r.x, y: r.y, page: r.page, font: r.font, style: r.style, size: r.size, color: r.color });
const top = (r) => r.y - FIRMA_ANCHOR_FONT_PT * PT_MM; // haut du champ Firma = ligne de base − taille de police

describe.each(FIXTURES)('Contrat mode Firma — $name', (fixture) => {
    const normal = render(fixture, { firma: false });
    const firma = render(fixture, { firma: true });
    const layout = firma.result?.firma;
    const pages = firma.doc.getNumberOfPages();

    it('mode normal : rien de renvoyé, aucun repère ; mode Firma : description des champs', () => {
        expect(normal.result).toBeUndefined();
        expect(normal.texts.some(isToken)).toBe(false);
        expect(layout).toEqual({ pageCount: pages, signatureFields: fixture.expectedSignatures, initialsFields: pages, dateFields: fixture.expectedSignatures, sealField: expect.any(Object) });
        expect(pages).toBe(normal.doc.getNumberOfPages());
    });

    it('même texte que le contrat à signer, à l’exception du pied de page et des repères', () => {
        const strip = (texts) => texts.filter((r) => !isToken(r) && !isFooter(r)).map(comparable);
        expect(strip(firma.texts)).toEqual(strip(normal.texts));
        expect(firma.texts.some((r) => r.text.includes('Paraphe Domiciliataire'))).toBe(false);
        expect(normal.texts.filter((r) => r.text === OLD_FOOTER)).toHaveLength(pages);
        const footers = firma.texts.filter((r) => r.text === NEW_FOOTER);
        expect(footers.map((r) => r.page)).toEqual(Array.from({ length: pages }, (_, i) => i + 1));
        const oldFooter = normal.texts.find((r) => r.text === OLD_FOOTER);
        for (const f of footers) {
            // Même police, taille et gris (148, 163, 184) que l'ancien pied de page.
            expect(f).toMatchObject({ x: 130, y: 275, size: 8, color: oldFooter.color, font: oldFooter.font, style: oldFooter.style });
            expect(f.x + f.width).toBeLessThan(158 - 1); // le libellé s'arrête avant la case du paraphe
        }
    });

    it('« Fait à Toulouse, le » : jamais la date de validation en mode Firma, un repère de date juste après « le » (mode normal inchangé)', () => {
        const normalPlaces = normal.texts.filter((r) => r.text.startsWith(PLACE));
        expect(normalPlaces.map((r) => r.text)).toEqual(Array(fixture.expectedSignatures).fill(`${PLACE}${SINCE_DATE}`));
        const places = firma.texts.filter((r) => r.text.startsWith('Fait à Toulouse'));
        expect(places.map((r) => r.text)).toEqual(Array(fixture.expectedSignatures).fill(PLACE));
        expect(firma.texts.some((r) => r.color !== '#ffffff' && r.text.includes(SINCE_DATE) && r.text.startsWith('Fait'))).toBe(false);
        const dates = firma.texts.filter((r) => r.text === FIRMA_ANCHOR_CLIENT_DATE);
        expect(dates).toHaveLength(places.length);
        dates.forEach((d, i) => {
            const place = places[i];
            expect(d.page).toBe(place.page);
            expect(d.x).toBeCloseTo(place.x + place.width, 6); // juste après « le »
            const boxTop = top(d);
            const boxBottom = boxTop + DATE.h;
            // La case de date tient sur la ligne : du haut des majuscules à un peu sous la ligne de base, sans toucher la suite.
            expect(boxTop).toBeLessThan(place.y - place.size * PT_MM * 0.7);
            expect(boxBottom).toBeGreaterThan(place.y);
            expect(boxBottom).toBeLessThan(place.y + 3);
            expect(d.x + DATE.w).toBeLessThan(110); // ne déborde pas sur la colonne du Domicilié
            const overlap = firma.texts.filter((r) => r.page === d.page && !isToken(r) && r !== place && r.color !== '#ffffff'
                && r.y + 1 >= boxTop && r.y - r.size * PT_MM <= boxBottom && r.x < d.x + DATE.w && r.x + r.width > d.x);
            expect(overlap.map((r) => r.text)).toEqual([]);
        });
    });

    it('repères : signature ×2 ou ×3, paraphe une fois par page, date ×2 ou ×3, blancs, 2 pt, police standard', () => {
        const sigs = firma.texts.filter((r) => r.text === FIRMA_ANCHOR_CLIENT_SIGNATURE);
        const inits = firma.texts.filter((r) => r.text === FIRMA_ANCHOR_CLIENT_INITIALS);
        const dates = firma.texts.filter((r) => r.text === FIRMA_ANCHOR_CLIENT_DATE);
        expect(sigs).toHaveLength(fixture.expectedSignatures);
        expect(dates).toHaveLength(fixture.expectedSignatures);
        expect(inits.map((r) => r.page)).toEqual(Array.from({ length: pages }, (_, i) => i + 1));
        for (const t of [...sigs, ...inits, ...dates]) {
            expect(t).toMatchObject({ size: FIRMA_ANCHOR_FONT_PT, color: '#ffffff', font: 'helvetica', style: 'normal' });
        }
    });

    it('champ de signature : 5 mm au moins sous la ligne du nom, au-dessus de la limite du contenu (270 mm), rien dessous', () => {
        const sigs = firma.texts.filter((r) => r.text === FIRMA_ANCHOR_CLIENT_SIGNATURE);
        for (const s of sigs) {
            const names = firma.texts.filter((r) => r.page === s.page && r.x === 110 && r.text === firma.clientName && r.y < s.y);
            expect(names.length, `nom du client avant le repère page ${s.page}`).toBeGreaterThan(0);
            const nameBaseline = Math.max(...names.map((r) => r.y));
            const boxTop = top(s);
            const boxBottom = boxTop + SIG.h;
            expect(s.x).toBe(110);
            expect(boxTop).toBeGreaterThanOrEqual(nameBaseline + 5 - 1e-9);
            expect(boxBottom).toBeLessThan(270);
            expect(boxBottom).toBeLessThan(272); // au-dessus de la rangée des paraphes
            expect(s.x + SIG.w).toBeLessThanOrEqual(FRAME.right);
            // Aucun autre texte visible dans la case de signature.
            const inside = firma.texts.filter((r) => r.page === s.page && !isToken(r) && r.color !== '#ffffff'
                && r.y + 1 >= boxTop && r.y - r.size * PT_MM <= boxBottom && r.x < s.x + SIG.w && r.x + r.width > s.x);
            expect(inside.map((r) => r.text)).toEqual([]);
        }
    });

    it('case de paraphe : (158, 272) → 16,8 × 8,9 mm, dans le cadre et sous tout le contenu', () => {
        for (const i of firma.texts.filter((r) => r.text === FIRMA_ANCHOR_CLIENT_INITIALS)) {
            expect(i.x).toBe(158);
            expect(top(i)).toBeCloseTo(272, 9);
            expect(i.x).toBeGreaterThanOrEqual(FRAME.left);
            expect(i.x + INIT.w).toBeLessThanOrEqual(FRAME.right);
            expect(top(i)).toBeGreaterThanOrEqual(FRAME.top);
            expect(top(i) + INIT.h).toBeLessThanOrEqual(FRAME.bottom);
        }
        // Contenu (hors en-tête, pied de page et repères) : dernière ligne de base ≤ 270 mm, donc au-dessus des paraphes.
        for (const r of firma.texts.filter((t) => !isToken(t) && !isFooter(t))) {
            const lastBaseline = r.y + (r.lines.length - 1) * r.lineHeight;
            expect(lastBaseline, r.text.slice(0, 60)).toBeLessThanOrEqual(270);
        }
    });

    it('cachet du Domiciliataire : page de « Pour le Domiciliataire », en face de la signature du client', () => {
        const label = firma.texts.find((r) => r.text === 'Pour le Domiciliataire');
        const mainSig = firma.texts.find((r) => r.text === FIRMA_ANCHOR_CLIENT_SIGNATURE);
        expect(layout.sealField.page_number).toBe(label.page);
        expect(mainSig.page).toBe(label.page);
        expect(layout.sealField.position).toEqual({ x: mmToPctX(15), y: mmToPctY(top(mainSig)), width: FIRMA_FIELD_SIZE.seal.width, height: FIRMA_FIELD_SIZE.seal.height });
        expect(layout.sealField.position.x).toBe(7.14);
        const sealTopMm = (layout.sealField.position.y * 297) / 100;
        const sealBottomMm = sealTopMm + (FIRMA_FIELD_SIZE.seal.height * 297) / 100;
        const presidentLine = firma.texts.find((r) => r.page === label.page && r.x === 15 && r.text === 'Ludovic CASSIN, Président');
        expect(sealTopMm).toBeGreaterThanOrEqual(presidentLine.y + 5 - 0.01);
        expect(sealBottomMm).toBeLessThan(270);
        expect(15 + (FIRMA_FIELD_SIZE.seal.width * 210) / 100).toBeLessThan(110); // ne touche pas la case du client
    });
});

describe('Contrat mode Firma : balayage des longueurs de texte (blocs de signature à toutes les hauteurs)', () => {
    it('signature toujours ≥ 5 mm sous le nom et au-dessus de 270 mm ; un paraphe par page', () => {
        const seen = new Set();
        for (let n = 0; n <= 400; n += 8) {
            const fixture = { extra: { ...EXTRA, ...QUESTIONS, qualite: `Présidente${' abc'.repeat(n)}`, docsComptablesAdresse: `${'Bât A, '.repeat(n)}4 place du Capitole` } };
            const { texts, result, doc, clientName } = render(fixture, { firma: true });
            expect(result.firma.initialsFields).toBe(doc.getNumberOfPages());
            expect(texts.filter((r) => r.text === FIRMA_ANCHOR_CLIENT_INITIALS)).toHaveLength(doc.getNumberOfPages());
            for (const s of texts.filter((r) => r.text === FIRMA_ANCHOR_CLIENT_SIGNATURE)) {
                const nameBaseline = Math.max(...texts.filter((r) => r.page === s.page && r.x === 110 && r.text === clientName && r.y < s.y).map((r) => r.y));
                expect(top(s)).toBeGreaterThanOrEqual(nameBaseline + 5 - 1e-9);
                expect(top(s) + SIG.h).toBeLessThan(270);
                seen.add(Math.round(top(s)));
            }
        }
        expect(seen.size).toBeGreaterThan(5); // le balayage couvre bien plusieurs hauteurs
    });
});

describe('Contrat mode Firma : contrat non signé uniquement', () => {
    it('refuse un contrat signé (jamais de champ Firma sous une signature existante)', () => {
        const { doc } = recordingDoc();
        expect(() => buildCurrentContractContent(doc, { ...CLIENT }, { ...EXTRA, contractSigned: true }, true, null, '6 novembre 2026', '6 novembre 2026', null, null, { firma: true }))
            .toThrow('Firma : contrat non signé uniquement');
    });
    it('seul `firma: true` active le mode (valeur « vraie » quelconque ignorée)', () => {
        const { doc, texts } = recordingDoc();
        expect(buildCurrentContractContent(doc, { ...CLIENT }, { ...EXTRA }, false, null, '6 novembre 2026', '6 novembre 2026', null, null, { firma: 'oui' })).toBeUndefined();
        expect(texts.some(isToken)).toBe(false);
    });
});
