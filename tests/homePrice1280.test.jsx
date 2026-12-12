// Accueil : le prix mis en avant est 12,80 € HT/mois (équivalent mensuel du tarif annuel), plus aucun « 16 € » seul.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import fr from '../src/i18n/fr';
import en from '../src/i18n/en';
import ru from '../src/i18n/ru';
import { PLAN_CATALOG, annualHt } from '../shared/plans.js';
import { HOME_PLAN_IDS, homeMonthlyEquivalent, formatPrice } from '../src/pages/Home/Home';

const nbsp = (s) => String(s).replace(/ /g, ' ');

describe('accueil : 12,80 € partout', () => {
    it('les cartes formules de l’accueil affichent l’équivalent mensuel du tarif annuel, aligné sur shared/plans.js', () => {
        expect(homeMonthlyEquivalent('essentiel')).toBe(12.8);
        expect(annualHt(16)).toBe(153.6);
        for (const [i, planId] of HOME_PLAN_IDS.entries()) {
            const expected = homeMonthlyEquivalent(planId);
            expect(fr.home.pricing.plans[i].price).toBe(formatPrice(expected, 'fr'));
            expect(ru.home.pricing.plans[i].price).toBe(formatPrice(expected, 'ru'));
            expect(en.home.pricing.plans[i].price).toBe(`€${formatPrice(expected, 'en')}`);
        }
        expect(PLAN_CATALOG.essentiel.ht).toBe(16);
    });

    it('compteur, carte hero, bandeau prix, footer, titre et SEO : 12,80 € dans les 3 langues', () => {
        for (const [lang, t] of Object.entries({ fr, en, ru })) {
            const twelve = lang === 'en' ? '12.80' : '12,80';
            expect(t.home.stats[0].target, lang).toBe(12.8);
            expect(t.home.stats[0].decimals, lang).toBe(2);
            expect(t.home.heroCard.priceValue, lang).toBe(twelve);
            expect(nbsp(t.home.pricing.descHighlight), lang).toContain(twelve);
            expect(t.home.pricing.annualNote, lang).toContain('{yearly}');
            expect(nbsp(t.home.hero.priceNote), lang).not.toMatch(/16/);
            expect(nbsp(t.footer.desc), lang).toContain(twelve);
            expect(nbsp(t.home.pageTitle), lang).toContain(twelve);
            expect(nbsp(t.seo.home.description), lang).toContain(twelve);
            expect(nbsp(t.seo.tarifs.description), lang).toContain(twelve);
            // Plus aucun « 16 € » présenté comme prix de départ sur ces textes
            for (const s of [t.footer.desc, t.home.pageTitle, t.home.pricing.descHighlight, t.seo.home.description, t.about.values.items[0].desc]) {
                expect(nbsp(s), `${lang}: ${s}`).not.toMatch(/(dès|from|от) (€)?16\b/);
            }
        }
    });

    it('index.html (balises title / description / og / twitter) annonce 12,80 €', () => {
        const html = nbsp(readFileSync('index.html', 'utf8'));
        expect(html).not.toMatch(/dès 16 €/);
        expect((html.match(/dès 12,80 € HT\/mois/g) || []).length).toBeGreaterThanOrEqual(4);
    });

    it('formatPrice : 12,80 en fr/ru, 12.80 en en', () => {
        expect(formatPrice(12.8, 'fr')).toBe('12,80');
        expect(formatPrice(12.8, 'ru')).toBe('12,80');
        expect(formatPrice(12.8, 'en')).toBe('12.80');
        expect(formatPrice(2000, 'fr', 0)).toBe('2 000');
    });
});
