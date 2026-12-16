// @vitest-environment node
/** Client de l'API Firma (api/_firma.js) : configuration, normalisation, reprises, sceau, corps de la demande, secrets. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
    getFirmaConfig, createFirmaClient, getFirmaClient, __setFirmaFetchForTests, getSealStatus, __resetFirmaCachesForTests,
    buildSigningRequestBody, normalizeFirmaRequest, FirmaError, FIRMA_API_BASE,
} from '../api/_firma.js';
import { createFirmaMock, MOCK_TEST_KEY, buildAnchorTestPdf } from './helpers/firmaMock.js';
import { FIRMA_ANCHOR_CLIENT_SIGNATURE, FIRMA_ANCHOR_CLIENT_INITIALS, FIRMA_ANCHOR_CLIENT_DATE, FIRMA_FIELD_SIZE } from '../shared/firmaContract.js';

const ENV_KEYS = ['FIRMA_API_KEY', 'FIRMA_WORKSPACE_ID', 'VERCEL_ENV'];
const saved = {};

const EXTRA = {
    prenom: 'Ada', nom: 'Test', nomSociete: 'ADA TEST SAS', siren: '123456789', villeRcs: 'Toulouse', formeJuridique: 'SAS', qualite: 'Présidente',
    dateNaissance: '1990-05-12', lieuNaissance: 'Toulouse', nationalite: 'Française', adressePerso: '12 rue de l’Essai, 31000 Toulouse',
};
const ROW = { id: 'c1', name: 'Ada Test', email: 'Ada.Test@Example.com', company: 'ADA TEST SAS', extra_info: JSON.stringify(EXTRA) };

beforeEach(() => {
    for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
    __resetFirmaCachesForTests();
    __setFirmaFetchForTests(null);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
    for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    __setFirmaFetchForTests(null);
    vi.useRealTimers();
    vi.restoreAllMocks();
});

/** Demande envoyée dans le simulateur (brouillon + envoi). */
async function sentRequest(mock, client) {
    const pdf = buildAnchorTestPdf();
    const draft = await client.createDraft(buildSigningRequestBody({ pdfBase64: pdf.base64, clientRow: ROW, extra: EXTRA, layout: pdf.layout, withSeal: false }));
    await client.send(draft.id);
    return draft;
}

describe('getFirmaConfig', () => {
    it('sans clé : indisponible (le site garde la signature dans le navigateur)', () => {
        expect(getFirmaConfig()).toEqual({ available: false, mode: null, reason: 'NOT_CONFIGURED', workspaceId: null });
        expect(getFirmaClient()).toBeNull();
    });
    it('clé de test / clé live / espace de travail', () => {
        process.env.FIRMA_API_KEY = MOCK_TEST_KEY;
        process.env.FIRMA_WORKSPACE_ID = 'ws-1';
        expect(getFirmaConfig()).toEqual({ available: true, mode: 'test', reason: null, workspaceId: 'ws-1' });
        process.env.FIRMA_API_KEY = 'firma_live_abc';
        expect(getFirmaConfig()).toMatchObject({ available: true, mode: 'live', reason: null });
        expect(getFirmaClient()).not.toBeNull();
    });
    it('préfixe inconnu : INVALID_KEY, sans jamais journaliser la valeur', () => {
        process.env.FIRMA_API_KEY = 'sk_secret_value_123';
        expect(getFirmaConfig()).toMatchObject({ available: false, reason: 'INVALID_KEY' });
        const logged = console.error.mock.calls.flat().join(' ');
        expect(logged).not.toContain('sk_secret_value_123');
    });
    it('clé de TEST en production : refusée (TEST_KEY_IN_PRODUCTION) ; clé live en production : acceptée', () => {
        process.env.VERCEL_ENV = 'production';
        process.env.FIRMA_API_KEY = MOCK_TEST_KEY;
        expect(getFirmaConfig()).toMatchObject({ available: false, mode: 'test', reason: 'TEST_KEY_IN_PRODUCTION' });
        process.env.FIRMA_API_KEY = 'firma_live_abc';
        expect(getFirmaConfig()).toMatchObject({ available: true, mode: 'live' });
    });
});

describe('normalisation de l’état', () => {
    it('statut OBJET de booléens (GET /{id})', () => {
        const base = { id: 'r', timestamps: { sent_on: '2026-12-16T10:00:00Z', finished_on: null }, expires_at: '2099-01-01T00:00:00Z', certificate: { generated: false, has_error: false } };
        expect(normalizeFirmaRequest({ ...base, status: { sent: true, finished: false, cancelled: false, declined: false, expired: false } })).toMatchObject({ state: 'sent', sent: true, sentOn: '2026-12-16T10:00:00.000Z' });
        expect(normalizeFirmaRequest({ ...base, status: { sent: true, finished: true }, certificate: { generated: true } })).toMatchObject({ state: 'completed', certificateGenerated: true });
        expect(normalizeFirmaRequest({ ...base, status: { sent: true, declined: true } }).state).toBe('declined');
        expect(normalizeFirmaRequest({ ...base, status: { sent: true, cancelled: true } }).state).toBe('cancelled');
        expect(normalizeFirmaRequest({ ...base, status: { sent: true, expired: true } }).state).toBe('expired');
        expect(normalizeFirmaRequest({ ...base, status: { sent: true }, expires_at: '2020-01-01T00:00:00Z' }).state).toBe('expired');
        expect(normalizeFirmaRequest({ ...base, status: { sent: false } }).state).toBe('draft');
        expect(normalizeFirmaRequest({ ...base, status: { finished: true }, certificate: { generated: true, has_error: true } }).certificateError).toBe(true);
    });
    it('statut CHAÎNE (liste, /download) : accepté par prudence', () => {
        expect(normalizeFirmaRequest({ status: 'finished' }).state).toBe('completed');
        expect(normalizeFirmaRequest({ status: 'in_progress' }).state).toBe('sent');
        expect(normalizeFirmaRequest({ status: 'not_sent' }).state).toBe('draft');
        expect(normalizeFirmaRequest({ status: 'draft' }).state).toBe('draft');
        expect(normalizeFirmaRequest({ status: 'cancelled' }).state).toBe('cancelled');
        expect(normalizeFirmaRequest({ status: 'expired' }).state).toBe('expired');
    });
});

describe('appels réels au simulateur strict', () => {
    it('brouillon → envoi → état, puis envoi en double = « déjà envoyée »', async () => {
        const mock = createFirmaMock();
        const client = createFirmaClient({ apiKey: MOCK_TEST_KEY, fetchImpl: mock.fetch });
        const draft = await sentRequest(mock, client);
        expect(draft.recipients[0]).toMatchObject({ order: 1, tempId: 'temp_1', email: 'ada.test@example.com' });
        expect(draft.settings).toMatchObject({ send_signing_email: false, require_otp_verification: false });
        expect(await client.send(draft.id)).toEqual({ alreadySent: true });
        expect(await client.getRequest(draft.id)).toMatchObject({ id: draft.id, state: 'sent', finished: false });
        expect(mock.calls[0]).toMatchObject({ method: 'POST', path: '/signing-requests' });
        expect(mock.calls[0].body.document).toMatch(/^<base64 \d+ chars>$/);
        expect(mock.emailsThatWouldBeSent).toEqual([]);
    });

    it('/download : partiel avant la fin, complet après ; 409 → CERTIFICATE_PENDING ; PDF téléchargé sans la clé', async () => {
        const mock = createFirmaMock({ pdfSize: 50_000 });
        __setFirmaFetchForTests(mock.fetch);
        const client = createFirmaClient({ apiKey: MOCK_TEST_KEY });
        const draft = await sentRequest(mock, client);
        expect(await client.download(draft.id)).toMatchObject({ status: 'in_progress', isPartial: true });
        mock.complete(draft.id, { finishedOn: '2026-12-16T12:00:00.000Z' });
        mock.setCertificatePending(draft.id, 1);
        await expect(client.download(draft.id)).rejects.toMatchObject({ status: 409, code: 'CERTIFICATE_PENDING' });
        const dl = await client.download(draft.id);
        expect(dl).toMatchObject({ status: 'finished', isPartial: false });
        const bytes = await client.fetchPdf(dl.downloadUrl);
        expect(bytes.equals(mock.sealedPdf(draft.id))).toBe(true);
        // Le simulateur refuse un en-tête Authorization envoyé au lien pré-signé : la clé ne quitte jamais l'API Firma.
        expect(mock.calls.filter((c) => c.path.startsWith('https://files.mock/')).length).toBe(1);
        const users = await client.getUsers(draft.id);
        expect(users[0]).toMatchObject({ order: 1, finishedOn: '2026-12-16T12:00:00.000Z' });
    });

    it('fetchPdf : refuse un fichier qui n’est pas un PDF, trop petit, ou un lien non https', async () => {
        const client = createFirmaClient({ apiKey: MOCK_TEST_KEY, fetchImpl: async () => ({ ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => new TextEncoder().encode('<html>').buffer }) });
        await expect(client.fetchPdf('https://x.test/a.pdf')).rejects.toMatchObject({ code: 'NOT_A_PDF' });
        const tiny = createFirmaClient({ apiKey: MOCK_TEST_KEY, fetchImpl: async () => ({ ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => new TextEncoder().encode('%PDF-1.7 tiny').buffer }) });
        await expect(tiny.fetchPdf('https://x.test/a.pdf')).rejects.toMatchObject({ code: 'PDF_SIZE' });
        await expect(tiny.fetchPdf('http://x.test/a.pdf')).rejects.toMatchObject({ code: 'BAD_DOWNLOAD_URL' });
    });

    it('annulation : la seconde répond « déjà annulée » ; jamais de notification au signataire', async () => {
        const mock = createFirmaMock();
        const client = createFirmaClient({ apiKey: MOCK_TEST_KEY, fetchImpl: mock.fetch });
        const draft = await sentRequest(mock, client);
        expect(await client.cancel(draft.id, 'x'.repeat(800))).toEqual({ alreadyCancelled: false });
        expect(await client.cancel(draft.id, 'encore')).toEqual({ alreadyCancelled: true });
        const cancel = mock.calls.find((c) => c.path.endsWith('/cancel'));
        expect(cancel.body).toEqual({ reason: 'x'.repeat(500), notify_signers: false });
        expect(mock.emailsThatWouldBeSent).toEqual([]);
    });
});

describe('reprises : GET seulement, jamais de POST rejoué (Firma facture les doublons)', () => {
    it('429 sur un GET : attend Retry-After puis réessaie UNE fois', async () => {
        const mock = createFirmaMock();
        const client = createFirmaClient({ apiKey: MOCK_TEST_KEY, fetchImpl: mock.fetch });
        const draft = await sentRequest(mock, client);
        mock.failNext(/^GET \/signing-requests\//, { status: 429, code: 'RATE_LIMIT_EXCEEDED', headers: { 'Retry-After': '0' } });
        expect((await client.getRequest(draft.id)).state).toBe('sent');
        expect(mock.calls.filter((c) => c.method === 'GET').length).toBe(2);
        mock.failNext(/^GET \/signing-requests\//, { status: 429, code: 'RATE_LIMIT_EXCEEDED', headers: { 'Retry-After': '0' } });
        mock.failNext(/^GET \/signing-requests\//, { status: 429, code: 'RATE_LIMIT_EXCEEDED', headers: { 'Retry-After': '0' } });
        await expect(client.getRequest(draft.id)).rejects.toMatchObject({ status: 429, code: 'RATE_LIMIT_EXCEEDED' });
    });

    it('5xx / réseau sur un GET : un seul nouvel essai après 1 s', async () => {
        const mock = createFirmaMock();
        const client = createFirmaClient({ apiKey: MOCK_TEST_KEY, fetchImpl: mock.fetch });
        const draft = await sentRequest(mock, client);
        mock.failNext(/^GET \/signing-requests\//, { network: true });
        expect((await client.getRequest(draft.id)).state).toBe('sent');
        expect(mock.calls.filter((c) => c.method === 'GET').length).toBe(2);
    });

    it('POST création / envoi / annulation : jamais rejoués (5xx, réseau, 429)', async () => {
        const mock = createFirmaMock();
        const client = createFirmaClient({ apiKey: MOCK_TEST_KEY, fetchImpl: mock.fetch });
        const pdf = buildAnchorTestPdf();
        const body = buildSigningRequestBody({ pdfBase64: pdf.base64, clientRow: ROW, extra: EXTRA, layout: pdf.layout, withSeal: false });
        mock.failNext(/^POST \/signing-requests$/, { status: 500 });
        await expect(client.createDraft(body)).rejects.toMatchObject({ status: 500 });
        mock.failNext(/^POST \/signing-requests$/, { status: 429, code: 'RATE_LIMIT_EXCEEDED', headers: { 'Retry-After': '0' } });
        await expect(client.createDraft(body)).rejects.toMatchObject({ status: 429 });
        mock.failNext(/^POST \/signing-requests$/, { network: true });
        await expect(client.createDraft(body)).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
        expect(mock.calls.filter((c) => c.method === 'POST' && c.path === '/signing-requests').length).toBe(3);

        const draft = await client.createDraft(body);
        mock.failNext(/\/send$/, { network: true });
        await expect(client.send(draft.id)).rejects.toBeInstanceOf(FirmaError);
        expect(mock.calls.filter((c) => c.path.endsWith('/send')).length).toBe(1);
        mock.failNext(/\/send$/, { status: 503 });
        await expect(client.send(draft.id)).rejects.toMatchObject({ status: 503 });
        expect(mock.calls.filter((c) => c.path.endsWith('/send')).length).toBe(2);
    });

    it('délai dépassé : erreur TIMEOUT (AbortController)', async () => {
        vi.useFakeTimers();
        const client = createFirmaClient({
            apiKey: MOCK_TEST_KEY,
            fetchImpl: (_url, init) => new Promise((_resolve, rejectFn) => init.signal.addEventListener('abort', () => rejectFn(new Error('aborted')))),
        });
        const pending = client.cancel('11111111-1111-4111-8111-111111111111', 'x').catch((err) => err);
        await vi.advanceTimersByTimeAsync(15_001);
        expect(await pending).toMatchObject({ code: 'TIMEOUT', status: 0 });
    });
});

describe('aucune clé dans les erreurs', () => {
    it('clé refusée, erreur de validation, panne réseau : le message ne contient jamais la clé ni le document', async () => {
        const secretKey = 'firma_test_THIS_IS_SECRET_42';
        const mock = createFirmaMock();
        const wrong = createFirmaClient({ apiKey: secretKey, fetchImpl: mock.fetch });
        const err1 = await wrong.listSeals({}).catch((e) => e);
        expect(err1).toMatchObject({ status: 401, code: 'UNAUTHORIZED' });
        const client = createFirmaClient({ apiKey: MOCK_TEST_KEY, fetchImpl: mock.fetch });
        const pdf = buildAnchorTestPdf({ withTokens: false });
        const err2 = await client.createDraft(buildSigningRequestBody({ pdfBase64: pdf.base64, clientRow: ROW, extra: EXTRA, layout: pdf.layout, withSeal: false })).catch((e) => e);
        expect(err2).toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });
        expect(err2.detail).toMatch(/Anchor tag not found/);
        const down = createFirmaClient({ apiKey: secretKey, fetchImpl: async () => { throw new Error(`connect failed with ${secretKey}`); } });
        const err3 = await down.send('11111111-1111-4111-8111-111111111111').catch((e) => e);
        for (const err of [err1, err2, err3]) {
            const text = `${String(err)} ${err.message} ${err.detail || ''} ${JSON.stringify(err)}`;
            expect(text).not.toContain(MOCK_TEST_KEY);
            expect(text).not.toContain(pdf.base64.slice(0, 40));
        }
        // Panne réseau : même si le texte d'origine contient la clé, elle est retirée du message et du détail.
        expect(`${err3.message} ${err3.detail}`).not.toContain(secretKey);
        expect(`${err1.message} ${err1.detail}`).not.toContain(secretKey);
    });
});

describe('getSealStatus (D2 : sceau par défaut de l’espace « CASSIN LUDOVIC »)', () => {
    const client = (seals) => ({ listSeals: vi.fn(async () => seals) });
    const ws = { workspaceId: 'ws-1' };
    const seal = (over = {}) => ({ id: 's', companies_workspaces_id: 'ws-1', is_default: 1, deleted: 0, revoked_on: null, ...over });

    it.each([
        ['aucun sceau', [], { ready: false, reason: 'NO_WORKSPACE_SEAL' }],
        ['sceau de société seulement (MICRODIDACT)', [seal({ companies_workspaces_id: null })], { ready: false, reason: 'NO_WORKSPACE_SEAL' }],
        ['sceau d’un autre espace', [seal({ companies_workspaces_id: 'ws-2' })], { ready: false, reason: 'NO_WORKSPACE_SEAL' }],
        ['sceau d’espace non par défaut', [seal({ is_default: 0 })], { ready: false, reason: 'NO_DEFAULT_SEAL' }],
        ['sceau d’espace par défaut', [seal()], { ready: true, reason: null }],
        ['sceau par défaut révoqué', [seal({ revoked_on: '2026-12-01T00:00:00Z' })], { ready: false, reason: 'NO_WORKSPACE_SEAL' }],
        ['sceau par défaut supprimé', [seal({ deleted: 1 })], { ready: false, reason: 'NO_WORKSPACE_SEAL' }],
        ['is_default booléen', [seal({ is_default: true })], { ready: true, reason: null }],
    ])('%s', async (_label, seals, expected) => {
        expect(await getSealStatus(client(seals), ws)).toEqual(expected);
    });

    it('erreur de lecture : pas prêt (ERROR), jamais « sceau manquant » ; nouvel essai après 15 s', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date('2026-12-16T10:00:00Z'));
        const failing = { listSeals: vi.fn(async () => { throw new FirmaError('x', { status: 429 }); }) };
        expect(await getSealStatus(failing, ws)).toEqual({ ready: false, reason: 'ERROR' });
        vi.setSystemTime(new Date('2026-12-16T10:00:14Z'));
        await getSealStatus(failing, ws);
        expect(failing.listSeals).toHaveBeenCalledTimes(1);
        vi.setSystemTime(new Date('2026-12-16T10:00:16Z'));
        await getSealStatus(failing, ws);
        expect(failing.listSeals).toHaveBeenCalledTimes(2);
    });

    it('sceau vu actif il y a moins d’une heure : une panne de lecture ne bloque pas (prêt, « stale ») ; au-delà : ERROR', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date('2026-12-16T10:00:00Z'));
        let fail = false;
        const c = { listSeals: vi.fn(async () => { if (fail) throw new FirmaError('lent', { status: 0, code: 'TIMEOUT' }); return [seal()]; }) };
        expect(await getSealStatus(c, ws)).toEqual({ ready: true, reason: null });
        fail = true;
        vi.setSystemTime(new Date('2026-12-16T10:06:00Z'));
        expect(await getSealStatus(c, ws)).toEqual({ ready: true, reason: null, stale: true });
        vi.setSystemTime(new Date('2026-12-16T11:00:30Z'));
        expect(await getSealStatus(c, ws)).toEqual({ ready: false, reason: 'ERROR' });
    });

    it('cache : 5 min quand prêt, 60 s sinon', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date('2026-12-16T10:00:00Z'));
        const ready = client([seal()]);
        await getSealStatus(ready, ws);
        vi.setSystemTime(new Date('2026-12-16T10:04:59Z'));
        await getSealStatus(ready, ws);
        expect(ready.listSeals).toHaveBeenCalledTimes(1);
        vi.setSystemTime(new Date('2026-12-16T10:05:01Z'));
        await getSealStatus(ready, ws);
        expect(ready.listSeals).toHaveBeenCalledTimes(2);

        __resetFirmaCachesForTests();
        const missing = client([]);
        await getSealStatus(missing, ws);
        vi.setSystemTime(new Date('2026-12-16T10:05:59Z'));
        await getSealStatus(missing, ws);
        expect(missing.listSeals).toHaveBeenCalledTimes(1);
        vi.setSystemTime(new Date('2026-12-16T10:06:02Z'));
        await getSealStatus(missing, ws);
        expect(missing.listSeals).toHaveBeenCalledTimes(2);
    });

    it('lit les sceaux de l’espace (paramètre workspace_id)', async () => {
        const mock = createFirmaMock({ workspaceId: 'ws-1', seals: [seal()] });
        const c = createFirmaClient({ apiKey: MOCK_TEST_KEY, fetchImpl: mock.fetch });
        expect(await getSealStatus(c, ws)).toEqual({ ready: true, reason: null });
        expect(mock.calls[0]).toMatchObject({ method: 'GET', path: '/seals', query: { workspace_id: 'ws-1' } });
    });
});

describe('temps borné (cron) et liste des demandes terminées', () => {
    it('noRetry : un GET en échec n’est pas retenté', async () => {
        const fetchImpl = vi.fn(async () => { throw new TypeError('fetch failed'); });
        const c = createFirmaClient({ apiKey: MOCK_TEST_KEY, fetchImpl, noRetry: true });
        await expect(c.getRequest('11111111-1111-4111-8111-111111111111')).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
        expect(fetchImpl).toHaveBeenCalledTimes(1);
    });

    it('deadline : délai de l’appel raccourci, aucun nouvel essai sans le temps, aucun appel une fois l’heure passée', async () => {
        // Firma qui ne répond jamais : seul l'abandon (AbortSignal) termine l'appel.
        const fetchImpl = vi.fn((url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')))));
        const c = createFirmaClient({ apiKey: MOCK_TEST_KEY, fetchImpl, deadline: Date.now() + 1500 });
        const t0 = Date.now();
        await expect(c.getRequest('11111111-1111-4111-8111-111111111111')).rejects.toMatchObject({ code: 'TIMEOUT' });
        const elapsed = Date.now() - t0;
        expect(elapsed).toBeLessThan(2500); // sans heure limite : 15 s + 1 s + 15 s
        expect(fetchImpl).toHaveBeenCalledTimes(1);
        await expect(c.getRequest('11111111-1111-4111-8111-111111111111')).rejects.toMatchObject({ code: 'TIMEOUT' });
        expect(fetchImpl).toHaveBeenCalledTimes(1); // plus le temps : aucun appel
    });

    it('listFinishedRequests : filtre status=finished, tri finished_on décroissant, statut vérifié', async () => {
        const mock = createFirmaMock();
        const c = createFirmaClient({ apiKey: MOCK_TEST_KEY, fetchImpl: mock.fetch });
        const pdf = buildAnchorTestPdf();
        const ids = [];
        for (let i = 0; i < 3; i++) {
            const draft = await c.createDraft(buildSigningRequestBody({ pdfBase64: pdf.base64, clientRow: ROW, extra: EXTRA, layout: pdf.layout, withSeal: false }));
            await c.send(draft.id);
            ids.push(draft.id);
        }
        mock.complete(ids[0], { finishedOn: '2026-12-15T10:00:00.000Z' });
        mock.complete(ids[2], { finishedOn: '2026-12-16T10:00:00.000Z' });
        expect(await c.listFinishedRequests({ pageSize: 50 })).toEqual([
            { id: ids[2], finishedOn: '2026-12-16T10:00:00.000Z' },
            { id: ids[0], finishedOn: '2026-12-15T10:00:00.000Z' },
        ]);
        expect(mock.calls.at(-1)).toMatchObject({ method: 'GET', path: '/signing-requests', query: { status: 'finished', sort_by: 'finished_on', sort_order: 'desc', page_size: '50' } });
    });
});

describe('buildSigningRequestBody', () => {
    const pdf = { base64: 'JVBERi0xLjM=', layout: { sealField: { page_number: 7, position: { x: 7.14, y: 50.92, width: 33.33, height: 8 } } } };
    const expectedBase = {
        name: 'Contrat de domiciliation — ADA TEST SAS — dossier c1',
        document: 'JVBERi0xLjM=',
        language: 'fr',
        expiration_hours: 720,
        recipients: [{ id: 'temp_1', first_name: 'Ada', last_name: 'Test', email: 'ada.test@example.com', designation: 'Signer', order: 1, company: 'ADA TEST SAS', title: 'Présidente' }],
        anchor_tags: [
            { anchor_string: FIRMA_ANCHOR_CLIENT_SIGNATURE, type: 'signature', recipient_id: 'temp_1', occurrence: 0, width: FIRMA_FIELD_SIZE.signature.width, height: FIRMA_FIELD_SIZE.signature.height, required: true },
            { anchor_string: FIRMA_ANCHOR_CLIENT_INITIALS, type: 'initial', recipient_id: 'temp_1', occurrence: 0, width: FIRMA_FIELD_SIZE.initials.width, height: FIRMA_FIELD_SIZE.initials.height, required: true },
            // « Fait à Toulouse, le … » = jour de la signature, rempli par Firma, non modifiable.
            { anchor_string: FIRMA_ANCHOR_CLIENT_DATE, type: 'date', recipient_id: 'temp_1', occurrence: 0, width: FIRMA_FIELD_SIZE.date.width, height: FIRMA_FIELD_SIZE.date.height, required: false, read_only: true, date_signing_default: true, format_rules: { dateFormat: 'dd/MM/yyyy' }, font_size: 10 },
        ],
        settings: {
            use_signing_order: true, send_signing_email: false, send_finish_email: false, send_expiration_email: false, send_cancellation_email: false,
            require_otp_verification: false, allow_decline: false, allow_download: true, attach_pdf_on_finish: false,
        },
    };

    it('sans sceau : un seul signataire, aucun email Firma, pas d’OTP, ni sceau ni champ placé', () => {
        expect(buildSigningRequestBody({ pdfBase64: pdf.base64, clientRow: ROW, extra: EXTRA, layout: pdf.layout, withSeal: false })).toEqual(expectedBase);
    });

    it('avec sceau : participant d’ordre 2 SANS seal_id (sceau par défaut) + champ « stamp » placé par coordonnées', () => {
        const body = buildSigningRequestBody({ pdfBase64: pdf.base64, clientRow: ROW, extra: EXTRA, layout: pdf.layout, withSeal: true });
        expect(body).toEqual({
            ...expectedBase,
            seal_participants: [{ temp_id: 'seal-1', order: 2 }],
            fields: [{ type: 'stamp', seal_participant_temp_id: 'seal-1', page_number: 7, position: { x: 7.14, y: 50.92, width: 33.33, height: 8 } }],
        });
        expect(body.seal_participants[0]).not.toHaveProperty('seal_id');
        expect(body.recipients.some((r) => r.designation === 'CC')).toBe(false);
    });

    it('accepté tel quel par le simulateur strict (avec et sans sceau), sans aucun email Firma', async () => {
        const mock = createFirmaMock({ workspaceId: 'ws-1', seals: [{ id: 's', companies_workspaces_id: 'ws-1', is_default: 1, deleted: 0 }] });
        const client = createFirmaClient({ apiKey: MOCK_TEST_KEY, fetchImpl: mock.fetch });
        const real = buildAnchorTestPdf({ pages: 5, signatures: 3 });
        for (const withSeal of [false, true]) {
            const draft = await client.createDraft(buildSigningRequestBody({ pdfBase64: real.base64, clientRow: ROW, extra: EXTRA, layout: real.layout, withSeal }));
            await client.send(draft.id);
            const req = mock.requests.get(draft.id);
            expect(req.fields.filter((f) => f.type === 'signature').length).toBe(3);
            expect(req.fields.filter((f) => f.type === 'initial').length).toBe(5);
            expect(req.fields.filter((f) => f.type === 'date').length).toBe(3);
            expect(req.fields.filter((f) => f.type === 'stamp').length).toBe(withSeal ? 1 : 0);
        }
        expect(mock.emailsThatWouldBeSent).toEqual([]);
    });

    it('noms et société tronqués aux limites de Firma', () => {
        const long = { ...EXTRA, prenom: 'A'.repeat(150), nom: 'B'.repeat(150), qualite: 'Q'.repeat(150) };
        const body = buildSigningRequestBody({ pdfBase64: 'x', clientRow: { ...ROW, company: 'C'.repeat(300) }, extra: long, layout: {}, withSeal: false });
        expect(body.recipients[0].first_name).toHaveLength(100);
        expect(body.recipients[0].last_name).toHaveLength(100);
        expect(body.recipients[0].title).toHaveLength(100);
        expect(body.recipients[0].company).toHaveLength(255);
        expect(body.name.length).toBeLessThanOrEqual(255);
    });

    it('URL de base de l’API vérifiée', () => {
        expect(FIRMA_API_BASE).toBe('https://api.firma.dev/functions/v1/signing-request-api');
    });
});
