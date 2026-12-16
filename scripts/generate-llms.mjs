#!/usr/bin/env node
/**
 * Génère public/llms.txt (audit du 10/12/2026, point 5.2) : résumé lisible par les assistants IA (ChatGPT, Claude,
 * Perplexité…) de l'offre, des prix et des pages utiles. Prix et adresse lus dans shared/plans.js et shared/company.js :
 * jamais écrits en dur (relancé à chaque build par « prebuild », comme le sitemap).
 *
 * Usage : node scripts/generate-llms.mjs           → écrit public/llms.txt
 *         node scripts/generate-llms.mjs --check   → code 1 si le fichier n'est pas à jour
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLAN_CATALOG, EXTRA_FEES_HT, MIN_COMMITMENT_MONTHS, NOTICE_MONTHS, ANNUAL_DISCOUNT, annualHt } from '../shared/plans.js';
import { DOMICILIATION_ADDRESS_ONE_LINE, AGREMENT_NUMBER, COMPANY_SIREN } from '../shared/company.js';
import { CONTACT_EMAIL, CONTACT_PHONE_DISPLAY } from '../src/constants/contact.js';
import { SITE_URL } from './generate-sitemap.mjs';

const euro = (n) => `${Number.isInteger(n) ? n : n.toFixed(2).replace('.', ',')} €`;
const sirenSpaced = COMPANY_SIREN.replace(/(\d{3})(\d{3})(\d{3})/, '$1 $2 $3');

function planLine(p) {
    const monthlyInAnnual = Math.round((annualHt(p.ht) / 12) * 100) / 100;
    const extras = ["réception et stockage du courrier", "notification par email avec photo de l'enveloppe"];
    if (p.scanQuota > 0) extras.push(`numérisation de ${p.scanQuota} plis par mois`);
    if (p.forwardsIncluded > 0) extras.push(`${p.forwardsIncluded} réexpéditions par mois incluses`);
    if (p.parcelsIncluded) extras.push('colis de 5 kg maximum inclus');
    return `- ${p.name} : ${euro(p.ht)} HT par mois, ou ${euro(monthlyInAnnual)} HT par mois en paiement annuel (${euro(annualHt(p.ht))} HT par an). Comprend : ${extras.join(', ')}.`;
}

export function buildLlmsTxt() {
    const plans = Object.values(PLAN_CATALOG).map(planLine);
    return [
        '# Domiciliation Pas Cher',
        '',
        `> Domiciliation d'entreprise à Toulouse : adresse de siège social et d'établissement pour sociétés, entrepreneurs individuels et associations. Centre agréé par la préfecture (agrément ${AGREMENT_NUMBER}), souscription 100 % en ligne, attestation de domiciliation sous 24 h.`,
        '',
        `Domiciliataire : CASSIN LUDOVIC, SAS (SIREN ${sirenSpaced}). Adresse de domiciliation : ${DOMICILIATION_ADDRESS_ONE_LINE}. Téléphone : ${CONTACT_PHONE_DISPLAY}. Email : ${CONTACT_EMAIL}.`,
        '',
        '## Formules (prix hors taxes, TVA 20 % en sus)',
        '',
        ...plans,
        '',
        `Paiement annuel : remise de ${Math.round(ANNUAL_DISCOUNT * 100)} %. Engagement de ${MIN_COMMITMENT_MONTHS} mois minimum, puis résiliation avec un préavis de ${NOTICE_MONTHS} mois. Prestations à l'unité : numérisation au-delà du forfait ${euro(EXTRA_FEES_HT.scanPerPage)} HT par pli, réexpédition ${euro(EXTRA_FEES_HT.forward)} HT (plus affranchissement), salle de réunion ${euro(EXTRA_FEES_HT.meetingRoomHour)} HT de l'heure.`,
        '',
        "Inscription : le client choisit sa formule en ligne et enregistre sa carte (aucun prélèvement à l'inscription), dépose ses justificatifs, puis le premier paiement a lieu à la validation du dossier.",
        '',
        '## Pages utiles',
        '',
        `- [Tarifs](${SITE_URL}/tarifs) : détail des trois formules et des options`,
        `- [Services](${SITE_URL}/services) : gestion du courrier, numérisation, réexpédition, salles de réunion`,
        `- [Domiciliation à Toulouse](${SITE_URL}/villes) : l'adresse et le quartier`,
        `- [Souscription en ligne](${SITE_URL}/souscription) : inscription en quelques minutes`,
        `- [Fiches pratiques](${SITE_URL}/fiches-pratiques) : guides sur la domiciliation et la création d'entreprise`,
        `- [Rendez-vous](${SITE_URL}/rendez-vous) : prendre rendez-vous avec un conseiller`,
        '',
        '## Informations légales',
        '',
        `- [Conditions générales de vente](${SITE_URL}/cgv)`,
        `- [Mentions légales](${SITE_URL}/mentions-legales)`,
        `- [Politique de confidentialité](${SITE_URL}/confidentialite)`,
        '',
    ].join('\n');
}

export const LLMS_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '../public/llms.txt');

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
    const text = buildLlmsTxt();
    if (process.argv.includes('--check')) {
        let current = '';
        try { current = readFileSync(LLMS_PATH, 'utf8'); } catch { /* absent */ }
        if (current !== text) {
            console.error('public/llms.txt n’est pas à jour : lancez node scripts/generate-llms.mjs');
            process.exit(1);
        }
        console.log('public/llms.txt est à jour.');
    } else {
        writeFileSync(LLMS_PATH, text);
        console.log('public/llms.txt généré.');
    }
}
