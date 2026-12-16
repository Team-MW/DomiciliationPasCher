/**
 * Données structurées schema.org de la page d'accueil (audit du 10/12/2026, point 5.2) : Organization + LocalBusiness
 * (adresse, téléphone, agrément) + offres (les trois formules). Injectées dans index.html au build par vite.config.js
 * (plugin « structured-data ») : prix et adresse lus dans shared/plans.js et shared/company.js, jamais écrits en dur.
 */
import { PLAN_CATALOG, annualHt } from '../shared/plans.js';
import { DOMICILIATION_ADDRESS } from '../shared/company.js';
import { CONTACT_EMAIL, CONTACT_PHONE_HREF } from '../src/constants/contact.js';

export const SITE = 'https://www.domiciliation-pas-cher.com';

export function buildStructuredData() {
    const plans = Object.values(PLAN_CATALOG);
    const lowestMonthly = Math.min(...plans.map((p) => annualHt(p.ht) / 12));
    const highest = Math.max(...plans.map((p) => p.ht));
    const price = (n) => (Math.round(n * 100) / 100).toFixed(2);
    return {
        '@context': 'https://schema.org',
        '@graph': [
            {
                '@type': 'Organization',
                '@id': `${SITE}/#organization`,
                name: 'Domiciliation Pas Cher',
                legalName: 'CASSIN LUDOVIC, SAS',
                url: `${SITE}/`,
                logo: `${SITE}/favicon-512x512.png`,
            },
            {
                '@type': 'LocalBusiness',
                '@id': `${SITE}/#business`,
                name: 'Domiciliation Pas Cher',
                description: "Domiciliation d'entreprise à Toulouse : adresse de siège social, gestion du courrier, centre agréé par la préfecture.",
                url: `${SITE}/`,
                image: `${SITE}/app-icon.png`,
                telephone: CONTACT_PHONE_HREF.replace(/^tel:/, ''),
                email: CONTACT_EMAIL,
                parentOrganization: { '@id': `${SITE}/#organization` },
                address: {
                    '@type': 'PostalAddress',
                    streetAddress: `${DOMICILIATION_ADDRESS.street}, ${DOMICILIATION_ADDRESS.building}`,
                    postalCode: DOMICILIATION_ADDRESS.postalCode,
                    addressLocality: DOMICILIATION_ADDRESS.city,
                    addressCountry: 'FR',
                },
                areaServed: 'FR',
                priceRange: `${price(lowestMonthly).replace('.', ',')} € - ${price(highest).replace('.', ',')} € HT par mois`,
                makesOffer: plans.map((p) => ({
                    '@type': 'Offer',
                    name: `Domiciliation ${p.name}`,
                    url: `${SITE}/tarifs`,
                    priceCurrency: 'EUR',
                    price: price(p.ht),
                    priceSpecification: {
                        '@type': 'UnitPriceSpecification',
                        price: price(p.ht),
                        priceCurrency: 'EUR',
                        unitText: 'MON',
                        valueAddedTaxIncluded: false,
                    },
                })),
            },
        ],
    };
}

/** Remplace le 1er bloc JSON-LD d'index.html par les données complètes (aucun changement si le bloc est absent). */
export function injectStructuredData(html) {
    const json = JSON.stringify(buildStructuredData(), null, 2).replace(/</g, '\\u003c');
    return html.replace(/<script type="application\/ld\+json">[\s\S]*?<\/script>/, `<script type="application/ld+json">\n${json}\n  </script>`);
}
