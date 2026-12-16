// @vitest-environment node
/**
 * Vercel exécute api/ en Node ESM : un import relatif SANS extension « .js » fonctionne sous Vitest mais casse la fonction
 * en production. On charge donc les modules Firma avec un vrai processus `node`, hors de Vitest.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(__dirname, '..');
const FILES = ['api/_firma.js', 'api/_firma-store.js', 'api/_firma-flow.js', 'api/firma-signature.js', 'api/update-client-extra.js'];

describe('modules Firma chargés par Node (ESM, comme sur Vercel)', () => {
    it.each(FILES)('%s', (file) => {
        const url = pathToFileURL(path.join(ROOT, file)).href;
        const env = { ...process.env };
        for (const key of Object.keys(env)) if (/^(FIRMA_|DATABASE_|VITE_DATABASE_|VITEST)/.test(key)) delete env[key];
        const run = spawnSync(process.execPath, ['--input-type=module', '-e', `const m = await import(${JSON.stringify(url)}); console.log(Object.keys(m).length > 0 ? 'ok' : 'vide');`], {
            cwd: ROOT, env: { ...env, NODE_ENV: 'test' }, encoding: 'utf8', timeout: 60_000,
        });
        expect(run.stderr).not.toMatch(/ERR_MODULE_NOT_FOUND|ERR_UNSUPPORTED_DIR_IMPORT|SyntaxError/);
        expect(run.status, run.stderr).toBe(0);
        expect(run.stdout.trim()).toBe('ok');
    });
});
