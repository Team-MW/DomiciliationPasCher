// @vitest-environment node
/**
 * Rattrapage horaire Firma (api/_firma-catchup.js + api/cron/reminders.js, FIRMA_SPEC §10).
 * - sans Firma configuré : `{}` et AUCUNE requête (la réponse du cron reste celle d'avant) ;
 * - sélection des dossiers (extra_info double-encodé, autre mode ignoré, ancien système jamais repris) ;
 * - limite, budget de temps, une erreur n'arrête pas la boucle ;
 * - le cron l'appelle à chaque passage, la nuit comme le jour, et son échec ne bloque pas les autres tâches.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { createSqlJsConn } from './helpers/sqlJsConn.js';

const h = vi.hoisted(() => ({
    config: { available: true, mode: 'test', reason: null, workspaceId: 'ws-1' },
    client: null,
    clientOptions: [],
    flowFinalize: null,
    catchUpOverride: null,
    catchUpCalls: [],
    tasks: [],
    conn: null,
}));
vi.mock('../api/_firma.js', () => ({
    getFirmaConfig: () => h.config,
    getFirmaClient: (options) => { h.clientOptions.push(options); return h.client; },
}));
vi.mock('../api/_firma-flow.js', () => ({ finalizeFirmaSignature: (...args) => h.flowFinalize(...args) }));
// Le module réel est utilisé, sauf quand un test du cron remplace son comportement.
vi.mock('../api/_firma-catchup.js', async (importOriginal) => {
    const real = await importOriginal();
    return {
        ...real,
        processFirmaCatchUp: (...args) => {
            h.catchUpCalls.push(args[0]);
            return h.catchUpOverride ? h.catchUpOverride(...args) : real.processFirmaCatchUp(...args);
        },
    };
});
vi.mock('../api/_db.js', () => ({ getDbConn: () => h.conn }));
vi.mock('../api/_smtp.js', async (importOriginal) => ({ ...(await importOriginal()), getTransporter: () => null, getSmtpConfig: () => null }));
vi.mock('../api/_notifications.js', () => {
    const task = (name) => Object.defineProperty(async () => { h.tasks.push(name); return { [`${name}Ran`]: true }; }, 'name', { value: name });
    return {
        processMailNotifications: task('processMailNotifications'),
        processSouscriptionLeads: task('processSouscriptionLeads'),
        processDocumentRequests: task('processDocumentRequests'),
        processPendingPayments: task('processPendingPayments'),
        processReviewRequests: task('processReviewRequests'),
        processProcurationDeposits: task('processProcurationDeposits'),
        processSignupDocuments: task('processSignupDocuments'),
    };
});

const { processFirmaCatchUp, firmaCatchUpReason, FIRMA_EMAIL_MAX_ATTEMPTS } = await import('../api/_firma-catchup.js');
const cron = (await import('../api/cron/reminders.js')).default;

let conn;
beforeAll(async () => {
    conn = await createSqlJsConn();
});

let seq = 0;
async function addClient(extra, { doubleEncoded = false } = {}) {
    const id = `cli_${++seq}`;
    const json = JSON.stringify(extra);
    await conn.execute('INSERT INTO clients (id, name, email, status, extra_info) VALUES (?, ?, ?, ?, ?)', [id, 'Client', `${id}@test.fr`, 'actif', doubleEncoded ? JSON.stringify(json) : json]);
    return id;
}
const firma = (over = {}) => ({ firma_request_id: `req-${++seq}-0000-0000`, firma_mode: 'test', firma_status: 'sent', firma_sent_at: '2026-12-10T10:00:00.000Z', ...over });

beforeEach(async () => {
    await conn.execute('DELETE FROM clients');
    h.config = { available: true, mode: 'test', reason: null, workspaceId: 'ws-1' };
    h.flowFinalize = vi.fn(async () => ({ state: 'pending' }));
    h.client = { listFinishedRequests: vi.fn(async () => []) };
    h.clientOptions.length = 0;
    h.catchUpOverride = null;
    h.catchUpCalls.length = 0;
    h.tasks.length = 0;
    h.conn = conn;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
});

describe('firmaCatchUpReason', () => {
    it('classe chaque situation', () => {
        expect(firmaCatchUpReason({}, 'test')).toBeNull();
        expect(firmaCatchUpReason(firma(), 'test')).toBe('pending');
        // Brouillon (envoi échoué) : jamais signable, jamais interrogé (il prenait des places aux demandes signées).
        expect(firmaCatchUpReason(firma({ firma_status: 'draft' }), 'test')).toBeNull();
        expect(firmaCatchUpReason(firma({ firma_status: 'voided' }), 'test')).toBeNull();
        expect(firmaCatchUpReason(firma(), 'live')).toBeNull();
        expect(firmaCatchUpReason(firma({ firma_status: 'expired' }), 'test')).toBeNull();
        expect(firmaCatchUpReason(firma({ firma_status: 'completed' }), 'test')).toBe('archive');
        expect(firmaCatchUpReason(firma({ firma_status: 'completed', firma_archived_at: 'x', contractSigned: true, contract_signature_provider: 'firma' }), 'test')).toBe('email');
        expect(firmaCatchUpReason(firma({ firma_status: 'completed', firma_archived_at: 'x', contractSigned: true, contract_signature_provider: 'firma', firma_email_sent_at: 'y' }), 'test')).toBeNull();
        expect(firmaCatchUpReason(firma({ firma_status: 'completed', contractSigned: true, contract_signature_provider: 'firma', firma_email_attempts: FIRMA_EMAIL_MAX_ATTEMPTS }), 'test')).toBeNull();
        // Signé par l'ancien système entre-temps : jamais repris (jamais écrasé).
        expect(firmaCatchUpReason(firma({ contractSigned: true, contractSignedUrl: '#local-signature' }), 'test')).toBeNull();
        expect(firmaCatchUpReason(firma({ firma_status: 'completed', contractSigned: true }), 'test')).toBeNull();
    });
});

describe('processFirmaCatchUp', () => {
    it('Firma non configuré : {} sans aucune requête', async () => {
        h.config = { available: false, mode: null, reason: 'NOT_CONFIGURED', workspaceId: null };
        const execute = vi.fn();
        expect(await processFirmaCatchUp({ conn: { execute }, baseUrl: 'https://x' })).toEqual({});
        expect(execute).not.toHaveBeenCalled();
        expect(await processFirmaCatchUp({ conn: null, baseUrl: 'https://x' })).toEqual({});
    });

    it('sélection : extra_info double-encodé trouvé, autre mode / expiré / ancien système / sans Firma ignorés', async () => {
        const sent = await addClient(firma({ firma_sent_at: '2026-12-11T00:00:00Z' }), { doubleEncoded: true });
        const archive = await addClient(firma({ firma_status: 'completed', firma_sent_at: '2026-12-12T00:00:00Z' }));
        const email = await addClient(firma({ firma_status: 'completed', firma_archived_at: '2026-12-13', contractSigned: true, contract_signature_provider: 'firma', firma_email_attempts: 2 }));
        await addClient(firma({ firma_mode: 'live' }));
        await addClient(firma({ firma_status: 'expired' }));
        await addClient(firma({ contractSigned: true, contractSignedUrl: '#local-signature' }));
        await addClient({ prenom: 'Sans Firma' });
        await addClient(firma({ firma_status: 'completed', firma_archived_at: 'x', contractSigned: true, contract_signature_provider: 'firma', firma_email_attempts: 5 }));

        const finalize = vi.fn(async ({ clientId }) => ({ state: clientId === sent ? 'pending' : 'completed' }));
        const out = await processFirmaCatchUp({ conn, baseUrl: 'https://www.domiciliation-pas-cher.com', finalize });
        // Ordre : signé chez Firma mais non archivé, puis email à renvoyer, puis demandes en attente.
        expect(finalize.mock.calls.map(([a]) => a.clientId)).toEqual([archive, email, sent]);
        for (const [arg] of finalize.mock.calls) {
            expect(arg).toMatchObject({ conn, source: 'cron', waitMs: 0, baseUrl: 'https://www.domiciliation-pas-cher.com', client: h.client });
        }
        // Client Firma du passage : appels de 8 s au plus, sans nouvel essai, heure limite.
        expect(h.clientOptions).toEqual([{ timeoutMs: 8000, noRetry: true, deadline: expect.any(Number) }]);
        expect(out).toEqual({ firma: { checked: 3, completed: 1, emailsRetried: 1, errors: 0 } });
    });

    it('dossiers terminés (email parti) : exclus dès la requête SQL (leur fiche n’est jamais relue)', async () => {
        const pending = await addClient(firma());
        const done = await addClient(firma({ firma_status: 'completed', firma_archived_at: 'x', contractSigned: true, contract_signature_provider: 'firma', firma_email_sent_at: '2026-12-14T10:00:00Z' }), { doubleEncoded: true });
        const fetched = [];
        const spyConn = { execute: async (sql, params) => { const res = await conn.execute(sql, params); fetched.push(...res.rows.map((r) => r.id)); return res; } };
        await processFirmaCatchUp({ conn: spyConn, baseUrl: 'https://x', finalize: async () => ({ state: 'pending' }) });
        expect(fetched).toContain(pending);
        expect(fetched).not.toContain(done);
    });

    it('demandes en attente : les plus anciennes d’abord, au plus `limit`', async () => {
        const ids = [];
        for (const day of [15, 11, 13, 12, 14]) ids.push([day, await addClient(firma({ firma_sent_at: `2026-12-${day}T08:00:00Z` }))]);
        const finalize = vi.fn(async () => ({ state: 'pending' }));
        const out = await processFirmaCatchUp({ conn, baseUrl: 'https://x', finalize, limit: 3 });
        const expected = ids.sort((a, b) => a[0] - b[0]).slice(0, 3).map(([, id]) => id);
        expect(finalize.mock.calls.map(([a]) => a.clientId)).toEqual(expected);
        expect(out.firma.checked).toBe(3);
    });

    it('limite par défaut : 8 dossiers par passage', async () => {
        for (let i = 0; i < 11; i++) await addClient(firma());
        const finalize = vi.fn(async () => ({ state: 'pending' }));
        await processFirmaCatchUp({ conn, baseUrl: 'https://x', finalize });
        expect(finalize).toHaveBeenCalledTimes(8);
    });

    it('budget de temps épuisé : plus aucun nouveau dossier n’est commencé', async () => {
        for (let i = 0; i < 5; i++) await addClient(firma());
        let clock = 0;
        const now = () => new Date(clock);
        const finalize = vi.fn(async () => { clock += 20_000; return { state: 'pending' }; });
        const out = await processFirmaCatchUp({ conn, baseUrl: 'https://x', finalize, now, budgetMs: 35_000 });
        expect(finalize).toHaveBeenCalledTimes(2); // 0 s, 20 s ; à 40 s le budget est dépassé
        expect(out.firma.checked).toBe(2);
    });

    it('un dossier en échec (exception ou état « error ») n’arrête pas les suivants', async () => {
        const a = await addClient(firma({ firma_sent_at: '2026-12-01T00:00:00Z' }));
        const b = await addClient(firma({ firma_sent_at: '2026-12-02T00:00:00Z' }));
        const c = await addClient(firma({ firma_status: 'completed', firma_sent_at: '2026-12-03T00:00:00Z' }));
        const finalize = vi.fn(async ({ clientId }) => {
            if (clientId === a) throw new Error('Firma injoignable');
            if (clientId === c) return { state: 'error', error: 'FINALIZE_FAILED' };
            return { state: 'completed' };
        });
        const out = await processFirmaCatchUp({ conn, baseUrl: 'https://x', finalize });
        expect(finalize.mock.calls.map(([x]) => x.clientId)).toEqual([c, a, b]);
        expect(out).toEqual({ firma: { checked: 3, completed: 1, emailsRetried: 0, errors: 2 } });
    });

    it('webhook perdu : une demande signée chez Firma passe devant les 8 plus anciennes (liste des demandes terminées, un seul appel)', async () => {
        const older = [];
        for (let i = 0; i < 8; i++) older.push(await addClient(firma({ firma_sent_at: `2026-11-0${i + 1}T08:00:00Z` })));
        await addClient(firma({ firma_status: 'draft', firma_sent_at: '2026-10-01T08:00:00Z' }));
        const signed = firma({ firma_sent_at: '2026-12-15T08:00:00Z' });
        const signedId = await addClient(signed);
        h.client.listFinishedRequests = vi.fn(async () => [{ id: signed.firma_request_id, finishedOn: '2026-12-16T09:00:00Z' }]);
        const finalize = vi.fn(async ({ clientId }) => ({ state: clientId === signedId ? 'completed' : 'pending' }));
        const out = await processFirmaCatchUp({ conn, baseUrl: 'https://x', finalize });
        expect(h.client.listFinishedRequests).toHaveBeenCalledTimes(1);
        expect(finalize.mock.calls[0][0].clientId).toBe(signedId);
        expect(finalize).toHaveBeenCalledTimes(8);
        expect(out.firma).toMatchObject({ completed: 1 });
    });

    it('rotation : chaque demande en attente vérifiée passe derrière les autres au passage suivant (aucune n’est oubliée)', async () => {
        const ids = [];
        for (let i = 0; i < 5; i++) ids.push(await addClient(firma({ firma_sent_at: `2026-12-0${i + 1}T08:00:00Z` })));
        const seen = [];
        const finalize = vi.fn(async ({ clientId }) => { seen.push(clientId); return { state: 'pending' }; });
        let clock = Date.parse('2026-12-16T10:00:00Z');
        const now = () => new Date(clock);
        for (let run = 0; run < 3; run++) {
            await processFirmaCatchUp({ conn, baseUrl: 'https://x', finalize, limit: 2, now });
            clock += 3_600_000;
        }
        expect(seen).toEqual([ids[0], ids[1], ids[2], ids[3], ids[4], ids[0]]);
        const extra = JSON.parse(conn.all('SELECT extra_info FROM clients WHERE id = ?', [ids[0]])[0].extra_info);
        expect(extra.firma_checked_at).toBe('2026-12-16T12:00:00.000Z');
    });

    it('Firma en panne : plus aucun appel à Firma après le premier échec ; l’email (sans Firma) part quand même', async () => {
        const a = await addClient(firma({ firma_status: 'completed', firma_sent_at: '2026-12-01T00:00:00Z' }));
        await addClient(firma({ firma_status: 'completed', firma_sent_at: '2026-12-02T00:00:00Z' }));
        const email = await addClient(firma({ firma_status: 'completed', firma_archived_at: 'x', contractSigned: true, contract_signature_provider: 'firma' }));
        await addClient(firma());
        const finalize = vi.fn(async ({ clientId }) => (clientId === email ? { state: 'completed' } : { state: 'error', error: 'FIRMA_DOWN', firmaDown: true }));
        const out = await processFirmaCatchUp({ conn, baseUrl: 'https://x', finalize });
        expect(finalize.mock.calls.map(([x]) => x.clientId)).toEqual([a, email]);
        expect(out.firma).toEqual({ checked: 2, completed: 0, emailsRetried: 1, errors: 1 });
    });

    it('liste des demandes terminées en panne : rien n’est demandé à Firma, l’email part quand même', async () => {
        await addClient(firma());
        const email = await addClient(firma({ firma_status: 'completed', firma_archived_at: 'x', contractSigned: true, contract_signature_provider: 'firma' }));
        h.client.listFinishedRequests = vi.fn(async () => { throw Object.assign(new Error('Firma : délai dépassé'), { name: 'FirmaError', status: 0, code: 'TIMEOUT' }); });
        const finalize = vi.fn(async () => ({ state: 'completed' }));
        await processFirmaCatchUp({ conn, baseUrl: 'https://x', finalize });
        expect(finalize.mock.calls.map(([x]) => x.clientId)).toEqual([email]);
    });

    it('heure limite (deadline) : aucun dossier commencé sans 8 s devant lui', async () => {
        for (let i = 0; i < 3; i++) await addClient(firma());
        const finalize = vi.fn(async () => ({ state: 'pending' }));
        await processFirmaCatchUp({ conn, baseUrl: 'https://x', finalize, deadline: Date.now() + 5_000 });
        expect(finalize).not.toHaveBeenCalled();
        await processFirmaCatchUp({ conn, baseUrl: 'https://x', finalize, deadline: Date.now() + 30_000 });
        expect(finalize).toHaveBeenCalledTimes(3);
    });

    it('rien à faire : { firma } à zéro, la finalisation n’est même pas chargée', async () => {
        await addClient(firma({ firma_status: 'cancelled' }));
        expect(await processFirmaCatchUp({ conn, baseUrl: 'https://x' })).toEqual({ firma: { checked: 0, completed: 0, emailsRetried: 0, errors: 0 } });
        expect(h.flowFinalize).not.toHaveBeenCalled();
    });

    it('par défaut : finalizeFirmaSignature de api/_firma-flow.js', async () => {
        const id = await addClient(firma());
        h.flowFinalize = vi.fn(async () => ({ state: 'completed' }));
        const out = await processFirmaCatchUp({ conn, baseUrl: 'https://x' });
        expect(h.flowFinalize).toHaveBeenCalledWith(expect.objectContaining({ conn, clientId: id, source: 'cron', waitMs: 0 }));
        expect(out.firma.completed).toBe(1);
    });
});

describe('api/cron/reminders.js : rattrapage Firma à chaque passage', () => {
    const mockRes = () => {
        const r = { code: 200, body: null };
        r.status = (c) => { r.code = c; return r; };
        r.json = (b) => { r.body = b; return r; };
        return r;
    };
    const runCron = async (isoUtc) => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date(isoUtc));
        const res = mockRes();
        try {
            await cron({ method: 'GET', headers: { authorization: 'Bearer cron-secret', host: 'site.test' }, query: {} }, res);
        } finally {
            vi.useRealTimers();
        }
        return res;
    };
    beforeEach(() => {
        vi.stubEnv('CRON_SECRET', 'cron-secret');
        vi.stubEnv('PUBLIC_SITE_URL', 'https://www.domiciliation-pas-cher.com');
    });

    it('la nuit (3 h à Paris, pas de passage quotidien) : le rattrapage tourne quand même', async () => {
        h.catchUpOverride = async () => ({ firma: { checked: 1, completed: 1, emailsRetried: 0, errors: 0 } });
        const res = await runCron('2026-12-16T02:00:00Z');
        expect(res.code).toBe(200);
        expect(h.catchUpCalls).toHaveLength(1);
        expect(h.catchUpCalls[0]).toMatchObject({ conn, baseUrl: 'https://www.domiciliation-pas-cher.com' });
        expect(h.tasks).toEqual([]); // récap courrier et relances : seulement de 8 h à 20 h
        expect(res.body).toEqual({ success: true, daily: false, firma: { checked: 1, completed: 1, emailsRetried: 0, errors: 0 } });
    });

    it('en journée : tâches horaires habituelles PUIS rattrapage, avec une heure limite (50 s après le début)', async () => {
        h.catchUpOverride = async () => { h.tasks.push('firma'); return { firma: { checked: 0, completed: 0, emailsRetried: 0, errors: 0 } }; };
        const res = await runCron('2026-12-16T10:00:00Z');
        expect(res.code).toBe(200);
        expect(h.catchUpCalls).toHaveLength(1);
        expect(h.tasks).toEqual(['processMailNotifications', 'processSouscriptionLeads', 'firma']);
        expect(h.catchUpCalls[0].deadline - Date.parse('2026-12-16T10:00:00Z')).toBe(50_000);
        expect(res.body).toMatchObject({ success: true, daily: false, firma: { checked: 0 }, processMailNotificationsRan: true });
    });

    it('passage quotidien : relances, impayés et contrôle de santé AVANT le rattrapage Firma', async () => {
        vi.stubEnv('STRIPE_SECRET_KEY', '');
        h.catchUpOverride = async () => { h.tasks.push('firma'); return {}; };
        const res = await runCron('2026-12-16T08:00:00Z');
        // Sans Stripe : 500 « Stripe indisponible », mais les tâches quotidiennes sans Stripe sont passées et le rattrapage aussi.
        expect(h.tasks.at(-1)).toBe('firma');
        expect(h.tasks).toEqual(expect.arrayContaining(['processDocumentRequests', 'processPendingPayments', 'processSignupDocuments']));
        expect(h.tasks.indexOf('firma')).toBeGreaterThan(h.tasks.indexOf('processSignupDocuments'));
        expect([200, 500]).toContain(res.code);
    });

    it('le rattrapage en échec ne bloque pas les autres tâches', async () => {
        h.catchUpOverride = async () => { throw new Error('Firma injoignable'); };
        const res = await runCron('2026-12-16T10:00:00Z');
        expect(res.code).toBe(200);
        expect(h.tasks).toEqual(['processMailNotifications', 'processSouscriptionLeads']);
        expect(res.body).not.toHaveProperty('firma');
        expect(console.error).toHaveBeenCalledWith('Cron processFirmaCatchUp:', expect.any(Error));
    });

    it('sans FIRMA_API_KEY : réponse du cron identique à avant (aucune clé firma, aucune requête Firma)', async () => {
        h.config = { available: false, mode: null, reason: 'NOT_CONFIGURED', workspaceId: null };
        const before = conn.queries.length;
        const res = await runCron('2026-12-16T02:00:00Z');
        expect(res.body).toEqual({ success: true, daily: false });
        expect(conn.queries.slice(before).some((q) => /firma/i.test(q))).toBe(false);
    });

    it('sans le bon secret : 401, aucun rattrapage', async () => {
        const res = mockRes();
        await cron({ method: 'GET', headers: { authorization: 'Bearer faux' }, query: {} }, res);
        expect(res.code).toBe(401);
        expect(h.catchUpCalls).toHaveLength(0);
    });
});
