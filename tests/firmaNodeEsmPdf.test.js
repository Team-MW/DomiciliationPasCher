// @vitest-environment node
/**
 * Vercel exécute api/ avec Node ESM pur : un import relatif sans extension `.js` y plante alors que Vitest le résout.
 * On importe donc les modules du contrat Firma dans un vrai processus `node`.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = resolve(__dirname, '..');
const url = (rel) => pathToFileURL(resolve(ROOT, rel)).href;
const runNode = (code) => spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: ROOT, encoding: 'utf8', timeout: 30000 });

describe('Modules du contrat Firma chargés par Node (ESM, sans Vitest)', () => {
    it.each(['api/_contract-pdf.js', 'shared/firmaContract.js', 'shared/pdfText.js', 'api/_contract-logo.js', 'src/utils/contractBuilderCurrent.js'])('%s', (file) => {
        const r = runNode(`await import(${JSON.stringify(url(file))}); console.log('ok');`);
        expect(r.stderr).toBe('');
        expect(r.status).toBe(0);
        expect(r.stdout.trim()).toBe('ok');
    });

    it('generateFirmaContractPdf produit un PDF sous Node pur (jsPDF version node)', () => {
        const code = `
            const { generateFirmaContractPdf } = await import(${JSON.stringify(url('api/_contract-pdf.js'))});
            const extra = { prenom: 'Ada', nom: 'Lovelace', grille_tarifaire: '2026-11', frequence: 'mensuel' };
            const r = generateFirmaContractPdf({ id: 'c1', plan: 'essentiel', since: '2026-11-06', extra_info: JSON.stringify(extra) }, extra);
            console.log(r.bytes.subarray(0, 5).toString('latin1') === '%PDF-' && r.layout.pageCount > 1 ? 'ok' : 'ko');`;
        const r = runNode(code);
        expect(r.stderr).toBe('');
        expect(r.status).toBe(0);
        expect(r.stdout.trim()).toBe('ok');
    });
});
