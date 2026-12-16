// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import {
    getFirmaState,
    startFirmaSignature,
    finalizeFirmaSignature,
    restartFirmaSignature,
    downloadFirmaSignedContract,
} from '../src/utils/firmaApi.js';

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('firmaApi (navigateur → /api/firma-signature)', () => {
    let fetchMock;
    const originalFetch = globalThis.fetch;

    beforeEach(() => {
        fetchMock = vi.fn();
        globalThis.fetch = fetchMock;
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    describe('getFirmaState', () => {
        it('lit l’état du dossier (GET, identifiant encodé)', async () => {
            const state = { available: true, ready: true, mode: 'test', signed: false, request: null, signerId: null };
            fetchMock.mockResolvedValue(json(state));
            await expect(getFirmaState('cli 1&x')).resolves.toEqual(state);
            const [url, init] = fetchMock.mock.calls[0];
            expect(url).toBe('/api/firma-signature?clientId=cli%201%26x');
            expect(init.method).toBe('GET');
            expect(init.body).toBeUndefined();
        });

        it('ne lève jamais : réseau coupé → indisponible', async () => {
            fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
            await expect(getFirmaState('c1')).resolves.toEqual({ available: false, ready: false, error: 'NETWORK_ERROR' });
        });

        it('session expirée, route absente ou réponse non JSON → indisponible', async () => {
            fetchMock.mockResolvedValueOnce(json({ error: 'Non authentifié' }, 401));
            await expect(getFirmaState('c1')).resolves.toMatchObject({ available: false, ready: false, error: 'HTTP_401' });
            fetchMock.mockResolvedValueOnce(new Response('<!doctype html><html></html>', { status: 200, headers: { 'Content-Type': 'text/html' } }));
            await expect(getFirmaState('c1')).resolves.toMatchObject({ available: false, ready: false });
            fetchMock.mockResolvedValueOnce(json({ error: 'Accès refusé', code: 'FORBIDDEN' }, 403));
            await expect(getFirmaState('c1')).resolves.toMatchObject({ available: false, error: 'FORBIDDEN' });
        });

        it('sans dossier : aucun appel', async () => {
            await expect(getFirmaState(null)).resolves.toMatchObject({ available: false, ready: false });
            expect(fetchMock).not.toHaveBeenCalled();
        });

        it('serveur muet : abandon après 10 s (jamais de chargement infini)', async () => {
            vi.useFakeTimers();
            fetchMock.mockImplementation((url, init) => new Promise((resolve, reject) => {
                init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
            }));
            const pending = getFirmaState('c1');
            await vi.advanceTimersByTimeAsync(10_000);
            await expect(pending).resolves.toEqual({ available: false, ready: false, error: 'TIMEOUT' });
        });
    });

    describe('startFirmaSignature', () => {
        it('POST { action: start, clientId, lang } → lien du signataire', async () => {
            const body = { state: 'pending', signerId: '3f1c2a4b-1234-4abc-9def-0123456789ab', expiresAt: '2027-01-15T10:00:00.000Z' };
            fetchMock.mockResolvedValue(json(body));
            await expect(startFirmaSignature('c1', 'en')).resolves.toEqual(body);
            const [url, init] = fetchMock.mock.calls[0];
            expect(url).toBe('/api/firma-signature');
            expect(init.method).toBe('POST');
            expect(init.headers['Content-Type']).toBe('application/json');
            expect(JSON.parse(init.body)).toEqual({ action: 'start', clientId: 'c1', lang: 'en' });
        });

        it('erreur serveur → Error avec .status, .code, message du serveur', async () => {
            fetchMock.mockResolvedValue(json({ error: 'Premier paiement en attente', code: 'FIRST_PAYMENT_PENDING' }, 409));
            const err = await startFirmaSignature('c1', 'fr').catch((e) => e);
            expect(err).toBeInstanceOf(Error);
            expect(err.status).toBe(409);
            expect(err.code).toBe('FIRST_PAYMENT_PENDING');
            expect(err.message).toBe('Premier paiement en attente');
        });

        it('champs légaux manquants : la liste est transmise', async () => {
            fetchMock.mockResolvedValue(json({ error: 'Informations manquantes', code: 'LEGAL_FIELDS_MISSING', missing: ['dateNaissance'] }, 409));
            const err = await startFirmaSignature('c1', 'fr').catch((e) => e);
            expect(err.code).toBe('LEGAL_FIELDS_MISSING');
            expect(err.missing).toEqual(['dateNaissance']);
        });

        it('réseau coupé → Error status 0 / NETWORK_ERROR, sans nouvel essai automatique', async () => {
            fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
            const err = await startFirmaSignature('c1', 'fr').catch((e) => e);
            expect(err.status).toBe(0);
            expect(err.code).toBe('NETWORK_ERROR');
            expect(fetchMock).toHaveBeenCalledTimes(1);
        });
    });

    describe('finalizeFirmaSignature', () => {
        it('200 terminé et 202 en cours résolvent avec httpStatus', async () => {
            fetchMock.mockResolvedValueOnce(json({ state: 'completed', signedAt: '2026-12-16T10:00:00.000Z', patch: { contractSigned: true } }));
            await expect(finalizeFirmaSignature('c1')).resolves.toMatchObject({ state: 'completed', httpStatus: 200, patch: { contractSigned: true } });
            expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ action: 'finalize', clientId: 'c1' });
            fetchMock.mockResolvedValueOnce(json({ state: 'pending' }, 202));
            await expect(finalizeFirmaSignature('c1')).resolves.toEqual({ state: 'pending', httpStatus: 202 });
        });

        it('409 / 503 → erreur avec .status et .code', async () => {
            fetchMock.mockResolvedValueOnce(json({ error: 'Aucune demande', code: 'NO_REQUEST' }, 409));
            await expect(finalizeFirmaSignature('c1')).rejects.toMatchObject({ status: 409, code: 'NO_REQUEST' });
            fetchMock.mockResolvedValueOnce(json({ error: 'Archivage impossible', code: 'FINALIZE_FAILED' }, 503));
            await expect(finalizeFirmaSignature('c1')).rejects.toMatchObject({ status: 503, code: 'FINALIZE_FAILED' });
        });
    });

    describe('restartFirmaSignature', () => {
        it('POST { action: restart } ; refus → .status/.code', async () => {
            fetchMock.mockResolvedValueOnce(json({ state: 'pending' }));
            await expect(restartFirmaSignature('c1')).resolves.toEqual({ state: 'pending' });
            expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ action: 'restart', clientId: 'c1' });
            fetchMock.mockResolvedValueOnce(json({ error: 'Réservé à l’administration', code: 'FORBIDDEN' }, 403));
            await expect(restartFirmaSignature('c1')).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN', message: 'Réservé à l’administration' });
        });
    });

    describe('downloadFirmaSignedContract', () => {
        let clicks;
        beforeEach(() => {
            clicks = [];
            vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function click() {
                clicks.push({ href: this.getAttribute('href'), download: this.getAttribute('download') });
            });
            URL.createObjectURL = vi.fn(() => 'blob:mock-pdf');
            URL.revokeObjectURL = vi.fn();
        });

        it('PDF (notre copie) → téléchargement direct sous le nom demandé', async () => {
            fetchMock.mockResolvedValue(new Response(new Uint8Array([37, 80, 68, 70, 45]), { status: 200, headers: { 'Content-Type': 'application/pdf' } }));
            const openSpy = vi.spyOn(window, 'open').mockReturnValue(null);
            await downloadFirmaSignedContract('c 1', 'Contrat_Signe_ACME.pdf');
            expect(fetchMock.mock.calls[0][0]).toBe('/api/firma-signature?clientId=c%201&download=1');
            expect(fetchMock.mock.calls[0][1].method).toBe('GET');
            expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
            expect(URL.createObjectURL.mock.calls[0][0]).toBeInstanceOf(Blob);
            expect(clicks).toEqual([{ href: 'blob:mock-pdf', download: 'Contrat_Signe_ACME.pdf' }]);
            expect(openSpy).not.toHaveBeenCalled();
        });

        it('copie absente → lien Firma temporaire ouvert dans un nouvel onglet (noopener)', async () => {
            fetchMock.mockResolvedValue(json({ fallbackUrl: 'https://files.firma.dev/signed/abc.pdf?sig=1' }));
            const openSpy = vi.spyOn(window, 'open').mockReturnValue(null);
            await downloadFirmaSignedContract('c1', 'x.pdf');
            expect(openSpy).toHaveBeenCalledWith('https://files.firma.dev/signed/abc.pdf?sig=1', '_blank', 'noopener,noreferrer');
            expect(clicks).toEqual([]);
        });

        it('lien de repli non https (javascript:) → refusé', async () => {
            fetchMock.mockResolvedValue(json({ fallbackUrl: 'javascript:alert(1)' }));
            const openSpy = vi.spyOn(window, 'open').mockReturnValue(null);
            await expect(downloadFirmaSignedContract('c1', 'x.pdf')).rejects.toBeInstanceOf(Error);
            expect(openSpy).not.toHaveBeenCalled();
        });

        it('404 → erreur avec le message, .status et .code du serveur', async () => {
            fetchMock.mockResolvedValue(json({ error: 'Aucun contrat scellé', code: 'NO_SIGNED_PDF' }, 404));
            await expect(downloadFirmaSignedContract('c1', 'x.pdf')).rejects.toMatchObject({ status: 404, code: 'NO_SIGNED_PDF', message: 'Aucun contrat scellé' });
        });
    });

    it('fetch simple : jamais fetchWithRetry (démarrer/finaliser ne sont jamais rejoués par le transport), aucun journal', () => {
        const src = fs.readFileSync(path.resolve(__dirname, '../src/utils/firmaApi.js'), 'utf8');
        expect(src).not.toMatch(/^import .*(fetchWithRetry|utils\/api)/m);
        expect(src).not.toMatch(/fetchWithRetry\(/);
        expect(src).not.toMatch(/console\./);
    });
});
