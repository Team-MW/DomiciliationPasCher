// @vitest-environment node
/**
 * api/_contract-logo.js (logo du contrat généré côté serveur) doit être exactement le PNG des PDF du navigateur.
 * Échoue si le logo change sans relancer `node scripts/generate-contract-logo.mjs`.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { CONTRACT_LOGO_DATA_URL } from '../api/_contract-logo.js';
import { buildContractLogoModule, LOGO_SOURCE, LOGO_MODULE } from '../scripts/generate-contract-logo.mjs';

const ROOT = resolve(__dirname, '..');

describe('Logo du contrat côté serveur', () => {
    const png = readFileSync(resolve(ROOT, 'src/assets/DomiciliationPasCher-Logo.png'));

    it('data URL = PNG de src/assets en base64', () => {
        expect(CONTRACT_LOGO_DATA_URL).toBe(`data:image/png;base64,${png.toString('base64')}`);
        expect(Buffer.from(CONTRACT_LOGO_DATA_URL.split(',')[1], 'base64').subarray(1, 4).toString('latin1')).toBe('PNG');
    });

    it('le fichier versionné est exactement la sortie du script', () => {
        expect(LOGO_SOURCE).toBe(resolve(ROOT, 'src/assets/DomiciliationPasCher-Logo.png'));
        expect(LOGO_MODULE).toBe(resolve(ROOT, 'api/_contract-logo.js'));
        expect(readFileSync(LOGO_MODULE, 'utf8')).toBe(buildContractLogoModule(png));
    });
});
