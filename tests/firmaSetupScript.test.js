// @vitest-environment node
/**
 * scripts/firma-setup-webhook.mjs (FIRMA_SPEC §15.2) : jamais lancé contre Firma pendant les tests.
 * - aperçu par défaut, sans AUCUN appel réseau (fetch remplacé par une fonction qui lève) ;
 * - refus d'une clé live ; FIRMA_API_KEY_LIVE jamais utilisée ;
 * - avec --go (Firma simulé) : secret écrit dans .env.local et FIRMA_CLES.local.md, jamais affiché.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const SCRIPT = path.resolve(__dirname, '..', 'scripts', 'firma-setup-webhook.mjs');
const { runSetup, readEnvValues, upsertEnvLine, upsertClesNote, WEBHOOK_URL, WEBHOOK_EVENTS, FIRMA_API_BASE } = await import('../scripts/firma-setup-webhook.mjs');

const TEST_KEY = 'firma_test_cle_espace_FAUSSE_0123456789';
const ADMIN_KEY = 'firma_test_cle_admin_FAUSSE_9876543210';
const LIVE_KEY = 'firma_live_cle_FAUSSE_ne_jamais_utiliser';
const WS = '0d8f3c2a-1b4e-4f6a-9c7d-5e2f1a0b3c4d';
const SECRET = 'ab12'.repeat(16);
const NO_NETWORK = 'data:text/javascript,globalThis.fetch=()=>{throw new Error("RESEAU_INTERDIT")}';

let dir;
const envFile = () => path.join(dir, '.env.local');
const clesFile = () => path.join(dir, 'FIRMA_CLES.local.md');
const writeEnv = (lines) => fs.writeFileSync(envFile(), `${lines.join('\n')}\n`);
const baseEnv = (over = {}) => {
    const vars = { DATABASE_HOST: 'db.exemple.test', FIRMA_API_KEY: TEST_KEY, FIRMA_API_KEY_LIVE: LIVE_KEY, FIRMA_ADMIN_API_KEY_TEST: ADMIN_KEY, FIRMA_WORKSPACE_ID: WS, ...over };
    return Object.entries(vars).filter(([, v]) => v !== null).map(([k, v]) => `${k}=${v}`);
};
const cli = (args = []) => {
    const env = { ...process.env };
    for (const k of Object.keys(env)) if (k.startsWith('FIRMA_')) delete env[k];
    const out = spawnSync(process.execPath, ['--import', NO_NETWORK, SCRIPT, ...args], { cwd: dir, env, encoding: 'utf8', timeout: 20_000 });
    return { status: out.status, output: `${out.stdout}\n${out.stderr}` };
};
const expectNoSecrets = (output) => {
    for (const s of [TEST_KEY, ADMIN_KEY, LIVE_KEY, SECRET, 'firma_test_cle', 'firma_live_']) expect(output).not.toContain(s);
};

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'firma-setup-'));
});
afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
});

describe('scripts/firma-setup-webhook.mjs : en ligne de commande (réseau interdit)', () => {
    it('clé live dans FIRMA_API_KEY : refus (code 1), rien n’est écrit, la clé n’est pas affichée', () => {
        writeEnv(baseEnv({ FIRMA_API_KEY: LIVE_KEY }));
        const before = fs.readFileSync(envFile(), 'utf8');
        const out = cli(['--go']);
        expect(out.status).toBe(1);
        expect(out.output).toMatch(/Refus/);
        expect(out.output).not.toContain('RESEAU_INTERDIT');
        expectNoSecrets(out.output);
        expect(fs.readFileSync(envFile(), 'utf8')).toBe(before);
        expect(fs.existsSync(clesFile())).toBe(false);
    });

    it('clé de test, sans --go : aperçu, code 0, aucun appel réseau, aucune clé affichée, aucun fichier modifié', () => {
        writeEnv(baseEnv());
        const before = fs.readFileSync(envFile(), 'utf8');
        const out = cli();
        expect(out.status).toBe(0);
        expect(out.output).toContain('Aperçu seulement');
        expect(out.output).toContain(WEBHOOK_URL);
        expect(out.output).not.toContain('RESEAU_INTERDIT');
        expectNoSecrets(out.output);
        expect(fs.readFileSync(envFile(), 'utf8')).toBe(before);
        expect(fs.existsSync(clesFile())).toBe(false);
    });

    it('avec --go, Firma injoignable : échec propre (code 1), fichiers intacts, aucune clé affichée', () => {
        writeEnv(baseEnv());
        const before = fs.readFileSync(envFile(), 'utf8');
        const out = cli(['--go']);
        expect(out.status).toBe(1);
        expect(out.output).toMatch(/Firma injoignable/);
        expectNoSecrets(out.output);
        expect(fs.readFileSync(envFile(), 'utf8')).toBe(before);
    });

    it('FIRMA_WORKSPACE_ID absent, ou .env.local absent : refus', () => {
        writeEnv(baseEnv({ FIRMA_WORKSPACE_ID: null }));
        expect(cli().status).toBe(1);
        fs.rmSync(envFile());
        expect(cli().status).toBe(1);
    });
});

describe('runSetup --go (Firma simulé)', () => {
    function fakeFirma({ hooks = [], patch = {}, patchForbiddenWithKey = false, rotateSecret = SECRET } = {}) {
        const calls = [];
        const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
        const fetchImpl = async (url, init = {}) => {
            const p = String(url).replace(FIRMA_API_BASE, '');
            const auth = init.headers?.Authorization;
            calls.push({ method: init.method, path: p, auth, body: init.body ? JSON.parse(init.body) : undefined });
            if (auth !== TEST_KEY && auth !== ADMIN_KEY) return json(401, { code: 'UNAUTHORIZED' });
            if (init.method === 'GET' && p === '/webhooks') return json(200, { results: hooks, pagination: {} });
            if (init.method === 'POST' && p === '/webhooks') return json(201, { id: 'wh-new', url: WEBHOOK_URL, events: JSON.parse(init.body).events, enabled: true });
            if (init.method === 'PUT' && p.startsWith('/webhooks/')) return json(200, { id: p.split('/')[2], url: WEBHOOK_URL, events: JSON.parse(init.body).events, enabled: true });
            if (init.method === 'PATCH' && p === `/workspaces/${WS}`) {
                if (patchForbiddenWithKey && auth === TEST_KEY) return json(403, { code: 'FORBIDDEN' });
                return json(200, { id: WS, name: 'CASSIN LUDOVIC', api_key: 'firma_live_dans_la_reponse', test_api_key: 'firma_test_dans_la_reponse', ...patch });
            }
            if (init.method === 'POST' && p === `/workspaces/${WS}/webhooks/rotate-secret`) return json(200, { message: 'ok', new_secret: rotateSecret, grace_period_hours: 168 });
            if (init.method === 'POST' && /^\/webhooks\/[\w-]+\/test$/.test(p)) return json(200, { success: true, status_code: 200 });
            return json(404, { code: 'NOT_FOUND' });
        };
        return { calls, fetchImpl };
    }
    const run = async (argv, firma) => {
        const lines = [];
        const code = await runSetup({ argv, cwd: dir, fetchImpl: firma.fetchImpl, log: (...a) => lines.push(a.join(' ')), error: (...a) => lines.push(a.join(' ')) });
        return { code, output: lines.join('\n') };
    };

    it('crée le webhook, allume l’espace (repli admin sur 403), enregistre le secret renvoyé sans l’afficher', async () => {
        writeEnv(baseEnv());
        const firma = fakeFirma({ patch: { webhook_secret: SECRET }, patchForbiddenWithKey: true });
        const { code, output } = await run(['--go'], firma);
        expect(code).toBe(0);
        expectNoSecrets(output);
        expect(output).not.toContain('dans_la_reponse');
        expect(output).toContain(`secret enregistré (${SECRET.length} caractères) dans .env.local et FIRMA_CLES.local.md`);

        const create = firma.calls.find((c) => c.method === 'POST' && c.path === '/webhooks');
        expect(create.body).toEqual({ url: WEBHOOK_URL, events: [...WEBHOOK_EVENTS], workspace_id: WS, description: 'Site domiciliation-pas-cher.com' });
        expect(WEBHOOK_EVENTS).toContain('signing_request.completed');
        const patches = firma.calls.filter((c) => c.method === 'PATCH');
        expect(patches.map((c) => c.auth)).toEqual([TEST_KEY, ADMIN_KEY]);
        expect(patches[0].body).toEqual({ webhook_enabled: true });
        expect(firma.calls.some((c) => c.path.includes('rotate-secret'))).toBe(false);
        // La clé live n'est JAMAIS envoyée ; la clé admin seulement en repli du 403.
        expect(firma.calls.every((c) => c.auth !== LIVE_KEY)).toBe(true);
        expect(firma.calls.filter((c) => c.auth === ADMIN_KEY)).toHaveLength(1);

        const env = fs.readFileSync(envFile(), 'utf8');
        expect(readEnvValues(env, ['FIRMA_WEBHOOK_SECRET', 'FIRMA_API_KEY'])).toEqual({ FIRMA_WEBHOOK_SECRET: SECRET, FIRMA_API_KEY: TEST_KEY });
        expect(env).toContain(`FIRMA_API_KEY_LIVE=${LIVE_KEY}`); // le reste du fichier est conservé
        expect(env).toContain('DATABASE_HOST=db.exemple.test');
        const cles = fs.readFileSync(clesFile(), 'utf8');
        expect(cles).toContain(`FIRMA_WEBHOOK_SECRET=${SECRET}`);
        expect(cles).toMatch(/à copier dans Vercel \(Production\)/);
    });

    it('webhook existant réutilisé (événements complétés), secret absent de la réponse : rotate-secret', async () => {
        writeEnv(baseEnv());
        fs.writeFileSync(clesFile(), '# Mes clés\n\nFIRMA_API_KEY=… (voir .env.local)\n');
        const firma = fakeFirma({ hooks: [{ id: 'wh-old', url: WEBHOOK_URL, events: ['signing_request.completed'], enabled: true }] });
        const { code, output } = await run(['--go', '--test'], firma);
        expect(code).toBe(0);
        expectNoSecrets(output);
        expect(firma.calls.some((c) => c.method === 'POST' && c.path === '/webhooks')).toBe(false);
        const put = firma.calls.find((c) => c.method === 'PUT');
        expect(put.path).toBe('/webhooks/wh-old');
        expect(put.body.events).toEqual(expect.arrayContaining([...WEBHOOK_EVENTS]));
        expect(firma.calls.some((c) => c.path === `/workspaces/${WS}/webhooks/rotate-secret`)).toBe(true);
        expect(firma.calls.some((c) => c.path === '/webhooks/wh-old/test')).toBe(true);
        expect(readEnvValues(fs.readFileSync(envFile(), 'utf8'), ['FIRMA_WEBHOOK_SECRET']).FIRMA_WEBHOOK_SECRET).toBe(SECRET);
        const cles = fs.readFileSync(clesFile(), 'utf8');
        expect(cles.startsWith('# Mes clés\n\nFIRMA_API_KEY=… (voir .env.local)\n')).toBe(true);
        expect(cles).toContain(`FIRMA_WEBHOOK_SECRET=${SECRET}`);
    });

    it('secret déjà présent dans .env.local et non renvoyé : aucune rotation, fichiers inchangés', async () => {
        writeEnv(baseEnv({ FIRMA_WEBHOOK_SECRET: 'deja_la' }));
        const before = fs.readFileSync(envFile(), 'utf8');
        const firma = fakeFirma({ hooks: [{ id: 'wh-old', url: WEBHOOK_URL, events: [...WEBHOOK_EVENTS], enabled: true }] });
        const { code } = await run(['--go'], firma);
        expect(code).toBe(0);
        expect(firma.calls.some((c) => c.path.includes('rotate-secret'))).toBe(false);
        expect(firma.calls.some((c) => c.method === 'PUT')).toBe(false);
        expect(fs.readFileSync(envFile(), 'utf8')).toBe(before);
        expect(fs.existsSync(clesFile())).toBe(false);
    });

    it('nouveau secret renvoyé : remplace l’ancien (une seule ligne)', async () => {
        writeEnv(baseEnv({ FIRMA_WEBHOOK_SECRET: 'ancien_secret' }));
        const firma = fakeFirma({ patch: { webhook_secret: SECRET } });
        expect((await run(['--go'], firma)).code).toBe(0);
        const env = fs.readFileSync(envFile(), 'utf8');
        expect(env.match(/^FIRMA_WEBHOOK_SECRET=/gm)).toHaveLength(1);
        expect(env).not.toContain('ancien_secret');
    });

    it('erreur Firma : code 1, statut et code d’erreur seulement (jamais la réponse complète)', async () => {
        writeEnv(baseEnv());
        const firma = fakeFirma();
        const failing = async (url, init) => {
            if (init.method === 'PATCH') return { ok: false, status: 500, json: async () => ({ code: 'INTERNAL', detail: 'firma_test_fuite_dans_le_detail' }) };
            return firma.fetchImpl(url, init);
        };
        const { code, output } = await run(['--go'], { fetchImpl: failing });
        expect(code).toBe(1);
        expect(output).toContain('→ 500 INTERNAL');
        expect(output).not.toContain('fuite_dans_le_detail');
    });
});

describe('fonctions de fichier', () => {
    it('readEnvValues : seulement les variables demandées (jamais FIRMA_API_KEY_LIVE)', () => {
        const text = `FIRMA_API_KEY_LIVE=${LIVE_KEY}\nFIRMA_API_KEY="${TEST_KEY}"\n# FIRMA_WORKSPACE_ID=commentaire\nexport FIRMA_WORKSPACE_ID=${WS}\n`;
        expect(readEnvValues(text)).toEqual({ FIRMA_API_KEY: TEST_KEY, FIRMA_WORKSPACE_ID: WS });
    });

    it('upsertEnvLine : remplace la ligne existante, sinon l’ajoute en fin de fichier', () => {
        expect(upsertEnvLine('A=1\nB=2\n', 'B', '3')).toBe('A=1\nB=3\n');
        expect(upsertEnvLine('A=1', 'B', '3')).toBe('A=1\nB=3\n');
        expect(upsertEnvLine('', 'B', '3')).toBe('B=3\n');
        expect(upsertEnvLine('B=x\n', 'B', '$&$1')).toBe('B=$&$1\n');
    });

    it('upsertClesNote : crée une note, ou remplace seulement la ligne du secret', () => {
        const created = upsertClesNote('', 'x1');
        expect(created).toContain('FIRMA_WEBHOOK_SECRET=x1');
        expect(upsertClesNote(created, 'x2')).toBe(created.replace('FIRMA_WEBHOOK_SECRET=x1', 'FIRMA_WEBHOOK_SECRET=x2'));
        expect(upsertClesNote('# A\n', 'x3').startsWith('# A\n\n## Secret du webhook Firma')).toBe(true);
    });
});
