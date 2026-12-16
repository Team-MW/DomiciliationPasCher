// @vitest-environment node
/**
 * Webhook Firma (api/firma-webhook.js, FIRMA_SPEC §9) : signature HMAC sur le corps BRUT, ordre des contrôles,
 * idempotence par événement, budget de 4 s pour la finalisation, statuts expirée/annulée/refusée.
 * La finalisation elle-même (api/_firma-flow.js) est simulée ici ; le parcours réel est dans tests/e2e/firma.test.js.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';

const h = vi.hoisted(() => ({
    config: { available: true, mode: 'test', reason: null, workspaceId: 'ws-1' },
    finalize: null,
    mark: null,
    events: new Map(),
    recorded: [],
    processed: [],
    conn: { execute: async () => ({ rows: [], rowsAffected: 0 }) },
}));
vi.mock('../api/_firma.js', () => ({ getFirmaConfig: () => h.config }));
vi.mock('../api/_firma-flow.js', () => ({
    finalizeFirmaSignature: (...args) => h.finalize(...args),
    markFirmaRequestStatus: (...args) => h.mark(...args),
}));
vi.mock('../api/_firma-store.js', () => ({
    ensureFirmaTables: async () => {},
    recordWebhookEvent: async (_conn, { eventId, type, requestId }) => {
        h.recorded.push({ eventId, type, requestId });
        const known = h.events.get(eventId);
        if (!known) h.events.set(eventId, { processed: false });
        return { alreadyProcessed: Boolean(known?.processed) };
    },
    markWebhookEventProcessed: async (_conn, eventId) => {
        h.processed.push(eventId);
        h.events.set(eventId, { processed: true });
    },
}));
vi.mock('../api/_db.js', () => ({ getDbConn: () => h.conn }));

const { default: handler, verifyFirmaSignature, config } = await import('../api/firma-webhook.js');

const SECRET = 'f3'.repeat(32); // 64 caractères hexadécimaux, comme un vrai secret Firma
const OLD_SECRET = '9c'.repeat(32);
const REQUEST_ID = '5b0c9a52-3f1e-4a8e-9d36-2f7b8c1d0e42';
const nowSec = () => Math.floor(Date.now() / 1000);

const hmac = (key, t, raw) => crypto.createHmac('sha256', key).update(Buffer.concat([Buffer.from(`${t}.`), Buffer.from(raw)])).digest('hex');
const sign = (raw, { secret = SECRET, t = nowSec() } = {}) => `t=${t},v1=${hmac(secret, t, raw)}`;

const event = (type, extra = {}) => ({
    id: `evt_${type}_${Math.random().toString(36).slice(2, 8)}`,
    type,
    created_at: '2026-12-16T10:00:00Z',
    workspace_id: 'ws-1',
    data: {
        signing_request: { id: REQUEST_ID, name: 'Contrat de domiciliation — ADA SAS', test: true },
        recipients: [{ id: 'r1', email: 'ada.lovelace@client.fr', name: 'Ada Lovelace', order: 1 }],
    },
    ...extra,
});

function streamReq(raw, headers = {}, method = 'POST') {
    const req = Readable.from(raw === undefined ? [] : [Buffer.from(raw)]);
    req.method = method;
    req.headers = { host: 'www.domiciliation-pas-cher.com', ...headers };
    req.query = {};
    return req;
}
function mockRes() {
    const res = { statusCode: 200, body: undefined };
    res.status = (c) => { res.statusCode = c; return res; };
    res.json = (b) => { res.body = b; return res; };
    res.send = (b) => { res.body = b; return res; };
    res.setHeader = () => res;
    return res;
}
async function post(evt, { headers, raw = typeof evt === 'string' ? evt : JSON.stringify(evt), signWith = SECRET } = {}) {
    const res = mockRes();
    const sig = signWith ? { 'x-firma-signature': sign(raw, { secret: signWith }) } : {};
    await handler(streamReq(raw, { ...sig, 'x-firma-delivery': 'dlv_1', ...headers }), res);
    return res;
}

let logs;
beforeEach(() => {
    h.config = { available: true, mode: 'test', reason: null, workspaceId: 'ws-1' };
    h.finalize = vi.fn(async () => ({ state: 'completed', signedAt: '2026-12-16T10:00:00Z', patch: {} }));
    h.mark = vi.fn(async () => ({ updated: true }));
    h.events.clear();
    h.recorded.length = 0;
    h.processed.length = 0;
    vi.stubEnv('FIRMA_WEBHOOK_SECRET', SECRET);
    vi.stubEnv('PUBLIC_SITE_URL', 'https://www.domiciliation-pas-cher.com');
    logs = [];
    for (const level of ['log', 'warn', 'error', 'info']) {
        vi.spyOn(console, level).mockImplementation((...args) => { logs.push(args.map(String).join(' ')); });
    }
});
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
});

describe('verifyFirmaSignature', () => {
    const raw = Buffer.from('{"id":"evt_1","type":"signing_request.completed"}');
    const t = 1_800_000_000;

    it('signature valide (clé = secret tel quel, message = « t. » + octets bruts)', () => {
        expect(verifyFirmaSignature(raw, `t=${t},v1=${hmac(SECRET, t, raw)}`, SECRET, { nowSec: t })).toBe(true);
        expect(verifyFirmaSignature(raw.toString(), `t=${t}, v1=${hmac(SECRET, t, raw).toUpperCase()}`, SECRET, { nowSec: t + 10 })).toBe(true);
    });

    it('mauvais secret, ou secret décodé en hexadécimal par erreur : refusé', () => {
        expect(verifyFirmaSignature(raw, `t=${t},v1=${hmac(OLD_SECRET, t, raw)}`, SECRET, { nowSec: t })).toBe(false);
        const hexDecoded = crypto.createHmac('sha256', Buffer.from(SECRET, 'hex')).update(`${t}.${raw}`).digest('hex');
        expect(verifyFirmaSignature(raw, `t=${t},v1=${hexDecoded}`, SECRET, { nowSec: t })).toBe(false);
    });

    it('corps modifié ou JSON re-sérialisé : refusé', () => {
        const header = `t=${t},v1=${hmac(SECRET, t, raw)}`;
        expect(verifyFirmaSignature(Buffer.from(raw.toString().replace('evt_1', 'evt_2')), header, SECRET, { nowSec: t })).toBe(false);
        const spaced = Buffer.from(JSON.stringify(JSON.parse(raw.toString()), null, 1));
        expect(verifyFirmaSignature(spaced, header, SECRET, { nowSec: t })).toBe(false);
    });

    it('v1 non hexadécimal, t absent ou non numérique, en-tête vide : refusé', () => {
        const good = hmac(SECRET, t, raw);
        expect(verifyFirmaSignature(raw, `t=${t},v1=${good.slice(0, -1)}z`, SECRET, { nowSec: t })).toBe(false);
        expect(verifyFirmaSignature(raw, `t=${t},v1=${good.slice(0, 20)}`, SECRET, { nowSec: t })).toBe(false);
        expect(verifyFirmaSignature(raw, `v1=${good}`, SECRET, { nowSec: t })).toBe(false);
        expect(verifyFirmaSignature(raw, `t=abc,v1=${good}`, SECRET, { nowSec: t })).toBe(false);
        expect(verifyFirmaSignature(raw, '', SECRET, { nowSec: t })).toBe(false);
        expect(verifyFirmaSignature(raw, undefined, SECRET, { nowSec: t })).toBe(false);
        expect(verifyFirmaSignature(raw, `t=${t},v1=${good}`, '', { nowSec: t })).toBe(false);
    });

    it('horodatage à plus de 300 s (avant ou après) : refusé ; à 300 s : accepté', () => {
        const header = `t=${t},v1=${hmac(SECRET, t, raw)}`;
        expect(verifyFirmaSignature(raw, header, SECRET, { nowSec: t + 301 })).toBe(false);
        expect(verifyFirmaSignature(raw, header, SECRET, { nowSec: t - 301 })).toBe(false);
        expect(verifyFirmaSignature(raw, header, SECRET, { nowSec: t + 300 })).toBe(true);
    });

    it('plusieurs v1 dont un seul valide : accepté', () => {
        const header = `t=${t},v1=${'0'.repeat(64)},v1=nothex,v1=${hmac(SECRET, t, raw)}`;
        expect(verifyFirmaSignature(raw, header, SECRET, { nowSec: t })).toBe(true);
        expect(verifyFirmaSignature(raw, `t=${t},v1=${'0'.repeat(64)},v1=${'1'.repeat(64)}`, SECRET, { nowSec: t })).toBe(false);
    });
});

describe('handler : ordre des contrôles', () => {
    it('config Vercel : corps brut (bodyParser désactivé), 30 s max', () => {
        expect(config).toEqual({ api: { bodyParser: false }, maxDuration: 30 });
    });

    it('autre méthode que POST : 405 (avant toute lecture)', async () => {
        for (const method of ['GET', 'PATCH', 'PUT']) {
            const res = mockRes();
            await handler(streamReq('{}', {}, method), res);
            expect(res.statusCode, method).toBe(405);
        }
        expect(h.recorded).toEqual([]);
    });

    it('FIRMA_WEBHOOK_SECRET absent : 503', async () => {
        vi.stubEnv('FIRMA_WEBHOOK_SECRET', '');
        const res = await post(event('signing_request.completed'));
        expect(res.statusCode).toBe(503);
        expect(h.finalize).not.toHaveBeenCalled();
    });

    it('signature absente ou fausse : 401, rien n’est traité', async () => {
        expect((await post(event('signing_request.completed'), { signWith: null })).statusCode).toBe(401);
        expect((await post(event('signing_request.completed'), { signWith: OLD_SECRET })).statusCode).toBe(401);
        expect(h.finalize).not.toHaveBeenCalled();
        expect(h.recorded).toEqual([]);
    });

    it('seul X-Firma-Signature-Old est valide (rotation du secret) : accepté', async () => {
        const raw = JSON.stringify(event('signing_request.completed'));
        const res = mockRes();
        await handler(streamReq(raw, { 'x-firma-signature': sign(raw, { secret: OLD_SECRET }), 'x-firma-signature-old': sign(raw) }), res);
        expect(res.statusCode).toBe(200);
        expect(h.finalize).toHaveBeenCalledTimes(1);
    });

    it('corps déjà converti en objet (signature invérifiable) : 400', async () => {
        const res = mockRes();
        await handler({ method: 'POST', headers: { 'x-firma-signature': 't=1,v1=00' }, body: { type: 'signing_request.completed' } }, res);
        expect(res.statusCode).toBe(400);
    });

    it('le corps fourni en Buffer (serveur de dev) est vérifié tel quel', async () => {
        const raw = JSON.stringify(event('signing_request.completed'));
        const res = mockRes();
        await handler({ method: 'POST', headers: { 'x-firma-signature': sign(raw) }, body: Buffer.from(raw), readableEnded: true }, res);
        expect(res.statusCode).toBe(200);
    });

    it('JSON invalide mais bien signé : 400', async () => {
        expect((await post('{pas du json')).statusCode).toBe(400);
    });

    it('webhook.test (sans id) : 200, aucun traitement', async () => {
        const res = await post({ type: 'webhook.test', webhook_id: 'wh_1', timestamp: '2026-12-16T10:00:00Z', data: {} });
        expect(res.statusCode).toBe(200);
        expect(h.recorded).toEqual([]);
        expect(h.finalize).not.toHaveBeenCalled();
    });

    it('Firma non configuré sur ce serveur : 200 ignoré', async () => {
        h.config = { available: false, mode: null, reason: 'NOT_CONFIGURED', workspaceId: null };
        const res = await post(event('signing_request.completed'));
        expect(res.statusCode).toBe(200);
        expect(res.body).toMatchObject({ ignored: 'not_configured' });
        expect(h.finalize).not.toHaveBeenCalled();
    });

    it('événement de test reçu par un serveur en clé live (et inversement) : 200 ignoré, finalisation jamais appelée', async () => {
        h.config = { available: true, mode: 'live', reason: null, workspaceId: 'ws-1' };
        const res = await post(event('signing_request.completed'));
        expect(res.statusCode).toBe(200);
        expect(res.body).toMatchObject({ ignored: 'mode' });
        h.config = { available: true, mode: 'test', reason: null, workspaceId: 'ws-1' };
        const live = event('signing_request.completed');
        live.data.signing_request.test = false;
        expect((await post(live)).body).toMatchObject({ ignored: 'mode' });
        expect(h.finalize).not.toHaveBeenCalled();
        expect(h.recorded).toEqual([]);
    });

    it('ni id d’événement ni X-Firma-Delivery : 400', async () => {
        const evt = event('signing_request.completed');
        delete evt.id;
        const raw = JSON.stringify(evt);
        const res = mockRes();
        await handler(streamReq(raw, { 'x-firma-signature': sign(raw) }), res);
        expect(res.statusCode).toBe(400);
        expect(h.finalize).not.toHaveBeenCalled();
    });
});

describe('handler : traitement', () => {
    it('signing_request.completed : finalisation par l’identifiant de la demande, source webhook, sans attente', async () => {
        const evt = event('signing_request.completed');
        const res = await post(evt);
        expect(res.statusCode).toBe(200);
        expect(res.body).toMatchObject({ received: true });
        expect(h.finalize).toHaveBeenCalledTimes(1);
        expect(h.finalize.mock.calls[0][0]).toMatchObject({ requestId: REQUEST_ID, source: 'webhook', waitMs: 0, baseUrl: 'https://www.domiciliation-pas-cher.com', conn: h.conn });
        expect(h.finalize.mock.calls[0][0].clientId).toBeUndefined();
        expect(h.recorded).toEqual([{ eventId: evt.id, type: 'signing_request.completed', requestId: REQUEST_ID }]);
        expect(h.processed).toEqual([evt.id]);
    });

    it('même événement livré deux fois : finalisation une seule fois, 2e réponse { duplicate: true }', async () => {
        const evt = event('signing_request.completed');
        expect((await post(evt)).statusCode).toBe(200);
        const again = await post(evt);
        expect(again.statusCode).toBe(200);
        expect(again.body).toMatchObject({ duplicate: true });
        expect(h.finalize).toHaveBeenCalledTimes(1);
    });

    it('sans id : X-Firma-Delivery sert de clé d’idempotence', async () => {
        const evt = event('signing_request.completed');
        delete evt.id;
        await post(evt, { headers: { 'x-firma-delivery': 'dlv_42' } });
        await post(evt, { headers: { 'x-firma-delivery': 'dlv_42' } });
        expect(h.recorded[0].eventId).toBe('delivery:dlv_42');
        expect(h.finalize).toHaveBeenCalledTimes(1);
    });

    it('finalisation « en attente » : 200 mais l’événement n’est PAS marqué traité (une nouvelle livraison réessaie)', async () => {
        h.finalize.mockResolvedValueOnce({ state: 'pending' });
        const evt = event('signing_request.completed');
        expect((await post(evt)).statusCode).toBe(200);
        expect(h.processed).toEqual([]);
        await post(evt);
        expect(h.finalize).toHaveBeenCalledTimes(2);
        expect(h.processed).toEqual([evt.id]);
    });

    it('« ignored » et « none » sont définitifs (marqués traités)', async () => {
        h.finalize.mockResolvedValueOnce({ state: 'ignored' }).mockResolvedValueOnce({ state: 'none' });
        const a = event('signing_request.completed');
        const b = event('signing_request.completed');
        await post(a);
        await post(b);
        expect(h.processed).toEqual([a.id, b.id]);
    });

    it.each([
        ['signing_request.expired', 'expired'],
        ['signing_request.cancelled', 'cancelled'],
        ['signing_request.recipient.declined', 'declined'],
    ])('%s : statut « %s » enregistré, marqué traité', async (type, status) => {
        const evt = event(type);
        const res = await post(evt);
        expect(res.statusCode).toBe(200);
        expect(h.mark).toHaveBeenCalledTimes(1);
        expect(h.mark.mock.calls[0][0]).toMatchObject({ conn: h.conn, requestId: REQUEST_ID, status });
        expect(h.finalize).not.toHaveBeenCalled();
        expect(h.processed).toEqual([evt.id]);
    });

    it('signing_request.seal.paused : erreur SEAL_PAUSED pour l’admin, sans changer le statut', async () => {
        await post(event('signing_request.seal.paused'));
        expect(h.mark).toHaveBeenCalledTimes(1);
        const arg = h.mark.mock.calls[0][0];
        expect(arg).toMatchObject({ requestId: REQUEST_ID, error: 'SEAL_PAUSED' });
        expect(arg.status).toBeUndefined();
    });

    it('autre type d’événement : 200, marqué traité, rien d’autre', async () => {
        const evt = event('signing_request.viewed');
        expect((await post(evt)).statusCode).toBe(200);
        expect(h.finalize).not.toHaveBeenCalled();
        expect(h.mark).not.toHaveBeenCalled();
        expect(h.processed).toEqual([evt.id]);
    });

    it('identifiant de demande absent ou suspect (« % ») : aucune recherche, marqué traité', async () => {
        const evt = event('signing_request.completed');
        evt.data.signing_request.id = '%';
        expect((await post(evt)).statusCode).toBe(200);
        expect(h.finalize).not.toHaveBeenCalled();
        const exp = event('signing_request.expired');
        delete exp.data.signing_request.id;
        expect((await post(exp)).statusCode).toBe(200);
        expect(h.mark).not.toHaveBeenCalled();
    });

    it('finalisation plus longue que 4 s : réponse 200 sans attendre, événement non marqué (le cron rattrape)', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        let started;
        const called = new Promise((resolve) => { started = resolve; });
        h.finalize.mockImplementationOnce(() => { started(); return new Promise(() => {}); });
        const evt = event('signing_request.completed');
        const raw = JSON.stringify(evt);
        const res = mockRes();
        let done = false;
        const pending = handler(streamReq(raw, { 'x-firma-signature': sign(raw) }), res).then(() => { done = true; });
        await called;
        await vi.advanceTimersByTimeAsync(3900);
        expect(done).toBe(false);
        await vi.advanceTimersByTimeAsync(200);
        await pending;
        expect(res.statusCode).toBe(200);
        expect(res.body).toMatchObject({ received: true });
        expect(h.processed).toEqual([]);
        expect(logs.some((l) => l.includes('finalisation poursuivie par le rattrapage'))).toBe(true);
    });

    it('exception inattendue : 500 (Firma réessaie)', async () => {
        h.finalize.mockRejectedValueOnce(new Error('base indisponible'));
        const evt = event('signing_request.completed');
        const res = await post(evt);
        expect(res.statusCode).toBe(500);
        expect(h.processed).toEqual([]);
        h.mark.mockRejectedValueOnce(new Error('base indisponible'));
        expect((await post(event('signing_request.expired'))).statusCode).toBe(500);
    });

    it('les journaux ne contiennent jamais le contenu de l’événement (nom, email) ni le secret', async () => {
        await post(event('signing_request.completed'));
        await post(event('signing_request.expired'));
        await post(event('signing_request.completed'), { signWith: OLD_SECRET });
        h.finalize.mockRejectedValueOnce(new Error('x'));
        await post(event('signing_request.completed'));
        const all = logs.join('\n');
        expect(all).not.toContain('ada.lovelace@client.fr');
        expect(all).not.toContain('Ada Lovelace');
        expect(all).not.toContain('ADA SAS');
        expect(all).not.toContain(SECRET);
    });
});
