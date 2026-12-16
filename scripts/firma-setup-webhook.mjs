#!/usr/bin/env node
/**
 * Mise en service du webhook Firma (signature électronique du contrat). À lancer UNE fois, depuis la racine du
 * projet, APRÈS le déploiement du code (voir FIRMA_CLES_ET_MISE_EN_PRODUCTION.md) :
 *
 *   node scripts/firma-setup-webhook.mjs             → aperçu du plan, AUCUN appel réseau
 *   node scripts/firma-setup-webhook.mjs --go        → exécute :
 *       1. réutilise (ou crée) le webhook de l'espace pour https://www.domiciliation-pas-cher.com/api/firma-webhook ;
 *       2. allume l'interrupteur des webhooks de l'espace (PATCH /workspaces/{id} { webhook_enabled: true }) ;
 *       3. récupère le secret de signature (renvoyé à l'allumage, sinon rotate-secret si .env.local n'en a pas) ;
 *       4. l'écrit dans .env.local et FIRMA_CLES.local.md (tous deux ignorés par git), SANS jamais l'afficher.
 *   node scripts/firma-setup-webhook.mjs --go --test → envoie en plus un événement de test (site déployé uniquement).
 *
 * Clés : FIRMA_API_KEY de .env.local, et seulement si c'est une clé de TEST (firma_test_…), sinon refus.
 * FIRMA_ADMIN_API_KEY_TEST ne sert qu'en repli si l'espace refuse (403). FIRMA_API_KEY_LIVE n'est jamais lue.
 * Aucune clé, aucun secret et aucune réponse complète de Firma n'est affiché (elles peuvent contenir des clés).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const FIRMA_API_BASE = 'https://api.firma.dev/functions/v1/signing-request-api';
/** URL finale exacte (Firma ne suit pas les redirections : avec www, sans barre finale). */
export const WEBHOOK_URL = 'https://www.domiciliation-pas-cher.com/api/firma-webhook';
export const WEBHOOK_EVENTS = Object.freeze([
    'signing_request.completed',
    'signing_request.expired',
    'signing_request.cancelled',
    'signing_request.recipient.declined',
    'signing_request.seal.paused',
]);
const TEST_KEY_PREFIX = 'firma_test_';
/** Seules variables lues dans .env.local (jamais FIRMA_API_KEY_LIVE). */
const ENV_NAMES = Object.freeze(['FIRMA_API_KEY', 'FIRMA_ADMIN_API_KEY_TEST', 'FIRMA_WORKSPACE_ID', 'FIRMA_WEBHOOK_SECRET']);

/** Valeurs des variables demandées uniquement ; les autres lignes ne sont pas interprétées. */
export function readEnvValues(text, names = ENV_NAMES) {
    const out = {};
    for (const line of String(text || '').split(/\r?\n/)) {
        const head = /^\s*(?:export\s+)?([A-Za-z0-9_]+)\s*=/.exec(line);
        if (!head || !names.includes(head[1]) || head[1] in out) continue;
        out[head[1]] = line.slice(head[0].length).trim().replace(/^(['"])(.*)\1$/, '$2');
    }
    return out;
}

/** Remplace la ligne `NOM=…` ou l'ajoute en fin de fichier (le reste du fichier est conservé tel quel). */
export function upsertEnvLine(text, name, value) {
    const base = String(text || '');
    const line = `${name}=${value}`;
    const re = new RegExp(`^[ \\t]*${name}[ \\t]*=.*$`, 'm');
    if (re.test(base)) return base.replace(re, () => line);
    return `${base}${base && !base.endsWith('\n') ? '\n' : ''}${line}\n`;
}

/** FIRMA_CLES.local.md : remplace la ligne du secret, sinon ajoute une courte section (fichier créé s'il manque). */
export function upsertClesNote(text, secret) {
    const base = String(text || '');
    const line = `FIRMA_WEBHOOK_SECRET=${secret}`;
    const re = /^[ \t]*FIRMA_WEBHOOK_SECRET[ \t]*=.*$/m;
    if (re.test(base)) return base.replace(re, () => line);
    const section = '## Secret du webhook Firma\n\n'
        + 'Secret du webhook Firma, à copier dans Vercel (Production) sous le nom `FIRMA_WEBHOOK_SECRET`. '
        + 'Ne jamais le committer ni le coller dans une conversation.\n\n'
        + `\`\`\`\n${line}\n\`\`\`\n`;
    if (!base) return `# Clés Firma (fichier local, ignoré par git)\n\n${section}`;
    return `${base}${base.endsWith('\n') ? '' : '\n'}\n${section}`;
}

function createCaller(fetchImpl) {
    return async function call(method, apiPath, key, body) {
        let res;
        try {
            res = await fetchImpl(`${FIRMA_API_BASE}${apiPath}`, {
                method,
                headers: { Authorization: key, 'Content-Type': 'application/json' },
                body: body === undefined ? undefined : JSON.stringify(body),
                signal: AbortSignal.timeout(15000),
            });
        } catch {
            throw Object.assign(new Error(`${method} ${apiPath} : Firma injoignable`), { status: 0 });
        }
        let json = null;
        try { json = await res.json(); } catch { json = null; }
        if (!res.ok) {
            // Statut + code d'erreur seulement : jamais la réponse complète.
            const code = json && typeof json.code === 'string' ? ` ${json.code.slice(0, 60)}` : '';
            throw Object.assign(new Error(`${method} ${apiPath} → ${res.status}${code}`), { status: res.status });
        }
        return json && typeof json === 'object' ? json : {};
    };
}

/**
 * @returns {Promise<number>} code de sortie (0 = succès, 1 = refus ou échec).
 */
export async function runSetup({
    argv = process.argv.slice(2), cwd = process.cwd(), fetchImpl = globalThis.fetch,
    log = (...a) => console.log(...a), error = (...a) => console.error(...a),
} = {}) {
    const go = argv.includes('--go');
    const sendTest = argv.includes('--test');
    const envPath = path.join(cwd, '.env.local');
    const clesPath = path.join(cwd, 'FIRMA_CLES.local.md');

    if (!fs.existsSync(envPath)) {
        error('Refus : .env.local introuvable (lancez le script depuis la racine du projet).');
        return 1;
    }
    const env = readEnvValues(fs.readFileSync(envPath, 'utf8'));
    const key = env.FIRMA_API_KEY || '';
    if (!key.startsWith(TEST_KEY_PREFIX)) {
        error('Refus : FIRMA_API_KEY (.env.local) doit être la clé de TEST de l’espace (firma_test_…). Aucune clé live n’est utilisée par ce script.');
        return 1;
    }
    const workspaceId = env.FIRMA_WORKSPACE_ID || '';
    if (!/^[A-Za-z0-9-]{8,64}$/.test(workspaceId)) {
        error('Refus : FIRMA_WORKSPACE_ID manquant ou invalide dans .env.local.');
        return 1;
    }
    const adminKey = (env.FIRMA_ADMIN_API_KEY_TEST || '').startsWith(TEST_KEY_PREFIX) ? env.FIRMA_ADMIN_API_KEY_TEST : null;

    log('Webhook Firma : plan');
    log(`  espace         : ${workspaceId.slice(0, 8)}…`);
    log(`  URL            : ${WEBHOOK_URL}`);
    log(`  événements     : ${WEBHOOK_EVENTS.join(', ')}`);
    log('  clé            : clé de test de l’espace (valeur jamais affichée)'
        + (adminKey ? ' ; repli admin de test si 403' : ''));
    log('  1. réutiliser ou créer le webhook ; 2. allumer l’interrupteur de l’espace ;');
    log('  3. récupérer le secret ; 4. l’écrire dans .env.local et FIRMA_CLES.local.md (sans l’afficher)'
        + (sendTest ? ' ; 5. événement de test' : ''));
    if (!go) {
        log('Aperçu seulement : aucun appel à Firma. Relancez avec --go pour exécuter.');
        return 0;
    }
    if (typeof fetchImpl !== 'function') {
        error('Échec : fetch indisponible (Node 18 ou plus requis).');
        return 1;
    }

    const call = createCaller(fetchImpl);
    // Écritures sur l'espace : clé de l'espace d'abord, clé admin de test seulement si l'espace refuse (403).
    const callWorkspace = async (method, apiPath, body) => {
        try {
            return await call(method, apiPath, key, body);
        } catch (err) {
            if (err.status !== 403 || !adminKey) throw err;
            log(`  ${method} ${apiPath} refusé (403) : nouvel essai avec la clé admin de test`);
            return call(method, apiPath, adminKey, body);
        }
    };

    try {
        // 1. Webhook
        const list = await call('GET', '/webhooks', key);
        const hooks = Array.isArray(list.results) ? list.results : Array.isArray(list.webhooks) ? list.webhooks : [];
        let hook = hooks.find((h) => h && h.url === WEBHOOK_URL);
        if (hook) {
            const missing = WEBHOOK_EVENTS.filter((e) => !(Array.isArray(hook.events) && hook.events.includes(e)));
            if (missing.length) {
                const events = [...new Set([...(Array.isArray(hook.events) ? hook.events : []), ...WEBHOOK_EVENTS])];
                hook = { ...hook, ...(await call('PUT', `/webhooks/${hook.id}`, key, { url: WEBHOOK_URL, events })) };
                log(`1. webhook existant réutilisé, événements ajoutés : ${missing.join(', ')}`);
            } else {
                log('1. webhook existant réutilisé');
            }
            if (hook.enabled === false) log('   ATTENTION : ce webhook est désactivé chez Firma (réactivez-le dans le tableau de bord).');
        } else {
            hook = await call('POST', '/webhooks', key, {
                url: WEBHOOK_URL, events: [...WEBHOOK_EVENTS], workspace_id: workspaceId, description: 'Site domiciliation-pas-cher.com',
            });
            log('1. webhook créé');
        }
        if (Array.isArray(hook.warnings) && hook.warnings.length) log(`   avertissements Firma : ${hook.warnings.map(String).join(' ; ').slice(0, 300)}`);
        if (!hook.id) throw new Error('Firma n’a pas renvoyé l’identifiant du webhook');

        // 2. Interrupteur de l'espace (sans lui, les événements sont perdus sans bruit)
        const workspace = await callWorkspace('PATCH', `/workspaces/${workspaceId}`, { webhook_enabled: true });
        log('2. interrupteur des webhooks de l’espace allumé');
        let secret = typeof workspace.webhook_secret === 'string' && workspace.webhook_secret ? workspace.webhook_secret : null;

        // 3. Secret : renvoyé au premier allumage ; sinon un nouveau, seulement si .env.local n'en a pas déjà un.
        if (!secret && !env.FIRMA_WEBHOOK_SECRET) {
            const rotated = await callWorkspace('POST', `/workspaces/${workspaceId}/webhooks/rotate-secret`);
            secret = typeof rotated.new_secret === 'string' && rotated.new_secret ? rotated.new_secret : null;
            if (!secret) throw new Error('Firma n’a pas renvoyé de secret (rotate-secret)');
            log('3. nouveau secret généré par Firma');
        } else {
            log(secret ? '3. secret reçu à l’allumage' : '3. secret déjà présent dans .env.local : inchangé');
        }

        // 4. Enregistrement local (jamais affiché)
        if (secret) {
            if (/[\r\n]/.test(secret)) throw new Error('secret reçu invalide');
            fs.writeFileSync(envPath, upsertEnvLine(fs.readFileSync(envPath, 'utf8'), 'FIRMA_WEBHOOK_SECRET', secret));
            const cles = fs.existsSync(clesPath) ? fs.readFileSync(clesPath, 'utf8') : '';
            fs.writeFileSync(clesPath, upsertClesNote(cles, secret));
            log(`4. secret enregistré (${secret.length} caractères) dans .env.local et FIRMA_CLES.local.md`);
        }

        // 5. Événement de test (facultatif)
        if (sendTest) {
            const test = await call('POST', `/webhooks/${hook.id}/test`, key);
            log(`5. événement de test : ${test.success === true ? 'reçu par le site' : 'ÉCHEC'} (HTTP ${Number(test.status_code) || '?'})`);
        }

        log('Ensuite : copier FIRMA_WEBHOOK_SECRET dans Vercel (Production), puis redéployer.');
        return 0;
    } catch (err) {
        error(`Échec : ${err?.message || err}`);
        return 1;
    }
}

const isMain = (() => {
    try {
        return Boolean(process.argv[1]) && fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url));
    } catch {
        return false;
    }
})();

if (isMain) {
    runSetup().then((code) => { process.exitCode = code; });
}

