// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { buildLlmsTxt, LLMS_PATH } from '../scripts/generate-llms.mjs';
import { PLAN_CATALOG } from '../shared/plans.js';
import { DOMICILIATION_ADDRESS_ONE_LINE } from '../shared/company.js';

describe('llms.txt (audit 5.2)', () => {
    it('est à jour (sinon : node scripts/generate-llms.mjs)', () => {
        expect(readFileSync(LLMS_PATH, 'utf8')).toBe(buildLlmsTxt());
    });
    it('prix et adresse viennent des sources officielles (shared/plans.js, shared/company.js)', () => {
        const text = buildLlmsTxt();
        for (const p of Object.values(PLAN_CATALOG)) expect(text).toContain(`${p.name} : ${p.ht} € HT par mois`);
        expect(text).toContain('12,80 € HT par mois en paiement annuel');
        expect(text).toContain(DOMICILIATION_ADDRESS_ONE_LINE);
        expect(text).toMatch(/^# Domiciliation Pas Cher\n\n> /);
    });
    it('généré à chaque build (prebuild)', () => {
        const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
        expect(pkg.scripts.prebuild).toContain('generate-llms.mjs');
    });
});

describe('Données structurées LocalBusiness + offres (audit 5.2)', () => {
    it('générées depuis shared/plans.js et shared/company.js, injectées dans index.html', async () => {
        const { buildStructuredData, injectStructuredData } = await import('../scripts/structured-data.mjs');
        const data = buildStructuredData();
        const business = data['@graph'].find((n) => n['@type'] === 'LocalBusiness');
        expect(business.address).toMatchObject({ postalCode: '31100', addressLocality: 'Toulouse', addressCountry: 'FR' });
        expect(business.address.streetAddress).toContain('Bâtiment B, Lot 308');
        expect(business.makesOffer.map((o) => o.price)).toEqual(Object.values(PLAN_CATALOG).map((p) => p.ht.toFixed(2)));
        expect(business.priceRange).toBe('12,80 € - 38,00 € HT par mois');
        const html = injectStructuredData(readFileSync(new URL('../index.html', import.meta.url), 'utf8'));
        const json = JSON.parse(html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);
        expect(json['@graph'].map((n) => n['@type'])).toEqual(['Organization', 'LocalBusiness']);
    });
});
