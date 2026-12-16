#!/usr/bin/env node
/**
 * Génère api/_contract-logo.js : le logo des PDF (src/assets/DomiciliationPasCher-Logo.png) en data URL base64, pour le contrat
 * généré côté serveur (signature Firma, api/_contract-pdf.js).
 *
 * Pourquoi un module et pas une lecture du fichier PNG au moment de la requête : un import ES statique est suivi et embarqué
 * automatiquement par Vercel (pas de `includeFiles`, pas de chemin `fs` différent entre Vercel, `vite dev` et Vitest), et ce
 * sont les mêmes octets que le logo du navigateur (rendu identique).
 *
 * Usage : node scripts/generate-contract-logo.mjs   (à relancer si le logo change ; tests/contractLogoModule.test.js le vérifie)
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const LOGO_SOURCE = resolve(ROOT, 'src/assets/DomiciliationPasCher-Logo.png');
export const LOGO_MODULE = resolve(ROOT, 'api/_contract-logo.js');

/** Contenu exact du module généré pour ces octets PNG. */
export function buildContractLogoModule(pngBytes) {
    const base64 = Buffer.from(pngBytes).toString('base64');
    return '// Généré par scripts/generate-contract-logo.mjs — ne pas modifier à la main.\n'
        + `export const CONTRACT_LOGO_DATA_URL = 'data:image/png;base64,${base64}';\n`;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const png = readFileSync(LOGO_SOURCE);
    if (png.subarray(1, 4).toString('latin1') !== 'PNG') {
        console.error(`✗ ${LOGO_SOURCE} n'est pas un PNG.`);
        process.exit(1);
    }
    writeFileSync(LOGO_MODULE, buildContractLogoModule(png));
    console.log(`✓ api/_contract-logo.js généré (${png.length} octets de PNG).`);
}
