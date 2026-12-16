// @vitest-environment node
/**
 * Vitest résout les imports sans extension ; Node ESM (Vercel) non. Ces modules sont donc importés par un VRAI
 * processus `node` : un import cassé ferait tomber la fonction en production alors que les autres tests passent.
 */
import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(__dirname, '..');
const MODULES = [
    'api/firma-webhook.js',
    'api/_firma-catchup.js',
    'api/cron/reminders.js',
    'api/_email-core.js',
    'scripts/firma-setup-webhook.mjs',
];

describe('Node ESM : modules du webhook et du rattrapage Firma', () => {
    it.each(MODULES)('%s se charge avec node (sans Vite)', (file) => {
        const url = pathToFileURL(path.join(ROOT, file)).href;
        const env = { ...process.env, VITEST: 'true', NODE_ENV: 'test' };
        for (const k of Object.keys(env)) if (k.startsWith('FIRMA_')) delete env[k];
        const out = spawnSync(process.execPath, ['--input-type=module', '-e', `const m = await import(${JSON.stringify(url)}); console.log(Object.keys(m).length > 0 ? 'ok' : 'vide');`], {
            cwd: ROOT, env, encoding: 'utf8', timeout: 30_000,
        });
        expect(out.stderr).toBe('');
        expect(out.status).toBe(0);
        // Le script de configuration ne s'exécute pas quand il est importé : rien d'autre que « ok ».
        expect(out.stdout.trim()).toBe('ok');
    });

    it('api/firma-webhook.js : route Vercel valide (export default async function handler, corps brut)', async () => {
        const fs = await import('node:fs');
        const source = fs.readFileSync(path.join(ROOT, 'api/firma-webhook.js'), 'utf8');
        expect(source).toContain('export default async function handler');
        expect(source).toMatch(/bodyParser:\s*false/);
    });
});
