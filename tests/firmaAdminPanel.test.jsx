// @vitest-environment happy-dom
// Panneau admin de la signature Firma (SPEC §14) : chaque situation affiche son texte, les actions appellent
// firmaApi (simulé), les erreurs sont toujours montrées à l'admin (showAlert), rien pour un ancien contrat signé.
import { describe, test, expect, vi, beforeEach } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';

const { firmaApi } = vi.hoisted(() => ({
    firmaApi: {
        getFirmaState: vi.fn(),
        startFirmaSignature: vi.fn(),
        finalizeFirmaSignature: vi.fn(),
        restartFirmaSignature: vi.fn(),
        downloadFirmaSignedContract: vi.fn(),
    },
}));
vi.mock('../src/utils/firmaApi', () => firmaApi);

import FirmaAdminPanel from '../src/pages/Admin/components/FirmaAdminPanel.jsx';

const DAY = 86_400_000;
const day = (iso) => new Date(iso).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/Paris' });
const time = (iso) => new Date(iso).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Paris' });

const createdAt = new Date(Date.now() - 2 * DAY).toISOString();
const expiresAt = new Date(Date.now() + 28 * DAY).toISOString();
const pastExpiry = new Date(Date.now() - 1 * DAY).toISOString();
const completedAt = new Date(Date.now() - 3_600_000).toISOString();

const baseState = (over = {}) => ({
    available: true, ready: true, mode: 'test', reason: null,
    signed: false, provider: null, signedAt: null,
    request: null, signerId: null, hasStoredPdf: false,
    ...over,
});
const req = (over = {}) => ({
    status: 'sent', archiving: false,
    createdAt, sentAt: createdAt, expiresAt, completedAt: null,
    mode: 'test', otherMode: false, sealed: true,
    requestId: '11111111-2222-4333-8444-555555555555', lastError: null, finalizeAttempts: 0, emailSentAt: null,
    ...over,
});

const client = (extra = {}) => ({ id: 'cli_firma', name: 'Ada Test', email: 'ada@example.com', company: 'ACME', extra_info: JSON.stringify(extra) });

let showConfirm;
let showAlert;
let onUpdate;

async function renderPanel(state, extra = {}) {
    if (state !== undefined) firmaApi.getFirmaState.mockResolvedValue(state);
    let view;
    await act(async () => {
        view = render(<FirmaAdminPanel client={client(extra)} showConfirm={showConfirm} showAlert={showAlert} onUpdate={onUpdate} />);
    });
    return view;
}

beforeEach(() => {
    vi.clearAllMocks();
    showConfirm = vi.fn().mockResolvedValue(true);
    showAlert = vi.fn().mockResolvedValue(undefined);
    onUpdate = vi.fn();
});

describe('FirmaAdminPanel : textes de chaque situation', () => {
    test('sceau manquant (clé live) : alerte rouge, aucune action de relance', async () => {
        await renderPanel(baseState({ ready: false, mode: 'live', reason: 'SEAL_MISSING' }));
        expect(firmaApi.getFirmaState).toHaveBeenCalledWith('cli_firma');
        expect(screen.getByRole('alert').textContent).toBe('Signature Firma indisponible : aucun sceau d’organisation par défaut dans l’espace Firma « CASSIN LUDOVIC ». Créez-le (Settings > Organization Seals), puis rechargez.');
        expect(screen.queryByText('Relancer une nouvelle demande')).toBeNull();
    });

    test('Firma lent ou en panne (lecture du sceau impossible) : jamais « sceau manquant »', async () => {
        await renderPanel(baseState({ ready: false, mode: 'live', reason: 'FIRMA_DOWN' }));
        expect(screen.getByRole('alert').textContent).toMatch(/Firma ne répond pas pour le moment/);
        expect(screen.getByRole('alert').textContent).not.toMatch(/aucun sceau/);
    });

    test('signature de TEST retirée par le serveur (clé live) : expliquée, relance possible, fiche rechargée une fois', async () => {
        await renderPanel(baseState({ mode: 'live', testSignatureVoided: true, request: req({ status: 'voided', mode: 'test', otherMode: true }) }), { contractSigned: true, contract_signature_provider: 'firma', firma_mode: 'test' });
        expect(screen.getByText('Signature faite avec la clé de TEST (sans valeur juridique) : retirée du dossier, le client doit signer à nouveau.')).toBeTruthy();
        expect(screen.getByText('Relancer une nouvelle demande')).toBeTruthy();
        expect(onUpdate).toHaveBeenCalledTimes(1);
    });

    test('sceau manquant avec une demande expirée : pas de bouton de relance (le serveur refuserait)', async () => {
        await renderPanel(baseState({ ready: false, mode: 'live', reason: 'SEAL_MISSING', request: req({ status: 'expired', mode: 'live', expiresAt: pastExpiry }) }));
        expect(screen.getByRole('alert')).toBeTruthy();
        expect(screen.getByText(`Demande expirée le ${day(pastExpiry)}`)).toBeTruthy();
        expect(screen.queryByText('Relancer une nouvelle demande')).toBeNull();
    });

    test('clé de test en production : alerte dédiée', async () => {
        await renderPanel({ available: false, ready: false, mode: null, reason: 'TEST_KEY_IN_PRODUCTION', signed: false, provider: null, request: null, signerId: null, hasStoredPdf: false });
        expect(screen.getByRole('alert').textContent).toBe('Clé Firma de test installée en production : signature désactivée.');
    });

    test('aucune demande, contrat non signé', async () => {
        await renderPanel(baseState());
        expect(screen.getByText('Signature Firma : aucune demande en cours (le client n’a pas encore ouvert la fenêtre de signature).')).toBeTruthy();
        expect(screen.queryByRole('alert')).toBeNull();
        expect(screen.queryByRole('button')).toBeNull();
    });

    test('demande envoyée : attente du client, dates, badge TEST, « sans sceau », bouton de relance', async () => {
        await renderPanel(baseState({ request: req({ sealed: false }) }));
        expect(screen.getByText(`En attente de la signature du client · demande du ${day(createdAt)} · expire le ${day(expiresAt)}`)).toBeTruthy();
        expect(screen.getByText('TEST')).toBeTruthy();
        expect(screen.getByText('sans sceau')).toBeTruthy();
        expect(screen.getByRole('button', { name: 'Relancer une nouvelle demande' })).toBeTruthy();
    });

    test('brouillon (pas encore de date d’expiration) en mode live avec sceau : ni badge TEST ni « sans sceau »', async () => {
        await renderPanel(baseState({ mode: 'live', request: req({ status: 'draft', expiresAt: null, mode: 'live' }) }));
        expect(screen.getByText(`En attente de la signature du client · demande du ${day(createdAt)}`)).toBeTruthy();
        expect(screen.queryByText('TEST')).toBeNull();
        expect(screen.queryByText('sans sceau')).toBeNull();
    });

    test('demande « envoyée » dont la date d’expiration est passée : affichée comme expirée', async () => {
        await renderPanel(baseState({ request: req({ expiresAt: pastExpiry }) }));
        expect(screen.getByText(`Demande expirée le ${day(pastExpiry)}`)).toBeTruthy();
    });

    test.each([
        ['expired', `Demande expirée le ${day(pastExpiry)}`],
        ['declined', 'Signature refusée par le client'],
        ['cancelled', 'Demande annulée'],
    ])('demande %s : texte + « Relancer une nouvelle demande »', async (status, text) => {
        await renderPanel(baseState({ request: req({ status, expiresAt: pastExpiry }) }));
        expect(screen.getByText(text)).toBeTruthy();
        expect(screen.getByRole('button', { name: 'Relancer une nouvelle demande' })).toBeTruthy();
    });

    test('demande créée dans l’autre mode : ignorée par ce serveur', async () => {
        await renderPanel(baseState({ request: req({ mode: 'live', otherMode: true }) }));
        expect(screen.getByText('Demande créée en mode live : ignorée par ce serveur.')).toBeTruthy();
        expect(screen.getByRole('button', { name: 'Relancer une nouvelle demande' })).toBeTruthy();
    });

    test('signé chez Firma, archivage en attente : erreur technique et tentatives visibles', async () => {
        await renderPanel(baseState({ request: req({ status: 'completed', archiving: true, completedAt, lastError: 'CERTIFICATE_PENDING', finalizeAttempts: 2 }) }));
        expect(screen.getByText(`Signé chez Firma le ${day(completedAt)} à ${time(completedAt)} · archivage du PDF scellé en attente`)).toBeTruthy();
        expect(screen.getByText(/Dernière erreur : CERTIFICATE_PENDING/).textContent).toContain('2 tentative(s) d’archivage');
        expect(screen.getByRole('button', { name: 'Relancer l’archivage' })).toBeTruthy();
        expect(screen.queryByText('Relancer une nouvelle demande')).toBeNull();
    });

    test('signé via Firma : date, PDF scellé, état de l’e-mail, bouton de téléchargement', async () => {
        const signedAt = completedAt;
        await renderPanel(baseState({ signed: true, provider: 'firma', signedAt, hasStoredPdf: true, request: req({ status: 'completed', completedAt, emailSentAt: signedAt }) }),
            { contractSigned: true, contract_signature_provider: 'firma', contractSignedUrl: '#firma-contract', contractSignedAt: signedAt });
        expect(screen.getByText(`Signé le ${day(signedAt)} à ${time(signedAt)} · PDF scellé Firma`)).toBeTruthy();
        expect(screen.getByText(`e-mail envoyé le ${day(signedAt)}`)).toBeTruthy();
        expect(screen.getByRole('button', { name: /Télécharger le contrat scellé \(PDF\)/ })).toBeTruthy();
        expect(screen.queryByText('Relancer une nouvelle demande')).toBeNull();
    });

    test('signé via Firma sans e-mail envoyé : « e-mail non envoyé »', async () => {
        await renderPanel(baseState({ signed: true, provider: 'firma', signedAt: completedAt, request: req({ status: 'completed', completedAt, emailSentAt: null }) }),
            { contractSigned: true, contract_signature_provider: 'firma', contractSignedUrl: '#firma-contract', contractSignedAt: completedAt });
        expect(screen.getByText('e-mail non envoyé')).toBeTruthy();
    });
});

describe('FirmaAdminPanel : rien pour les anciens contrats ni sans Firma', () => {
    test('contrat signé avec l’ancien système : aucun appel à Firma, rien affiché', async () => {
        const { container } = await renderPanel(baseState(), { contractSigned: true, contractSignatureUrl: 'data:image/png;base64,AAAA', contractSignedAt: completedAt });
        expect(firmaApi.getFirmaState).not.toHaveBeenCalled();
        expect(container.innerHTML).toBe('');
    });

    test('le serveur classe le contrat « legacy » : rien affiché', async () => {
        const { container } = await renderPanel(baseState({ signed: true, provider: 'legacy' }));
        expect(container.innerHTML).toBe('');
    });

    test('Firma non configuré (pas de FIRMA_API_KEY) et aucune demande : rien affiché', async () => {
        const { container } = await renderPanel({ available: false, ready: false, mode: null, reason: 'NOT_CONFIGURED', signed: false, provider: null, signedAt: null, request: null, signerId: null, hasStoredPdf: false });
        expect(firmaApi.getFirmaState).toHaveBeenCalledTimes(1);
        expect(container.innerHTML).toBe('');
    });

    test('état illisible (réseau) pour un dossier sans demande : rien affiché', async () => {
        const { container } = await renderPanel({ available: false, ready: false, error: 'NETWORK_ERROR' });
        expect(container.innerHTML).toBe('');
    });

    test('état illisible mais contrat scellé connu : le téléchargement reste proposé', async () => {
        await renderPanel({ available: false, ready: false, error: 'NETWORK_ERROR' },
            { contractSigned: true, contract_signature_provider: 'firma', contractSignedUrl: '#firma-contract', contractSignedAt: completedAt, firma_request_id: 'r1' });
        expect(screen.getByText(`Signé le ${day(completedAt)} à ${time(completedAt)} · PDF scellé Firma`)).toBeTruthy();
        expect(screen.getByText('État Firma momentanément illisible (NETWORK_ERROR).')).toBeTruthy();
        expect(screen.getByRole('button', { name: /Télécharger le contrat scellé/ })).toBeTruthy();
    });
});

describe('FirmaAdminPanel : actions', () => {
    test('« Relancer une nouvelle demande » demande confirmation (1 crédit), appelle restart puis recharge l’état', async () => {
        firmaApi.restartFirmaSignature.mockResolvedValue({ state: 'pending' });
        firmaApi.getFirmaState
            .mockResolvedValueOnce(baseState({ request: req({ status: 'expired', expiresAt: pastExpiry }) }))
            .mockResolvedValueOnce(baseState({ request: req() }));
        await renderPanel(undefined);
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Relancer une nouvelle demande' })); });
        expect(showConfirm).toHaveBeenCalledTimes(1);
        expect(showConfirm.mock.calls[0][0]).toBe('Annuler la demande en cours et en créer une nouvelle ? Cela consomme 1 crédit Firma.');
        expect(firmaApi.restartFirmaSignature).toHaveBeenCalledWith('cli_firma');
        expect(firmaApi.getFirmaState).toHaveBeenCalledTimes(2);
        await waitFor(() => expect(screen.getByText(`En attente de la signature du client · demande du ${day(createdAt)} · expire le ${day(expiresAt)}`)).toBeTruthy());
    });

    test('confirmation refusée : aucune nouvelle demande', async () => {
        showConfirm.mockResolvedValue(false);
        await renderPanel(baseState({ request: req({ status: 'declined' }) }));
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Relancer une nouvelle demande' })); });
        expect(firmaApi.restartFirmaSignature).not.toHaveBeenCalled();
    });

    test('échec de la relance : message du serveur montré à l’admin', async () => {
        firmaApi.restartFirmaSignature.mockRejectedValue(Object.assign(new Error('Signature indisponible : aucun sceau'), { status: 503, code: 'SEAL_MISSING' }));
        await renderPanel(baseState({ request: req({ status: 'cancelled' }) }));
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Relancer une nouvelle demande' })); });
        expect(showAlert).toHaveBeenCalledWith(expect.stringContaining('Signature indisponible : aucun sceau'), expect.objectContaining({ isDanger: true }));
    });

    test('« Relancer l’archivage » appelle finalize ; terminé → fiche rafraîchie + message', async () => {
        firmaApi.finalizeFirmaSignature.mockResolvedValue({ state: 'completed', signedAt: completedAt, httpStatus: 200 });
        await renderPanel(baseState({ request: req({ status: 'completed', archiving: true, completedAt }) }));
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Relancer l’archivage' })); });
        expect(firmaApi.finalizeFirmaSignature).toHaveBeenCalledWith('cli_firma');
        expect(onUpdate).toHaveBeenCalledTimes(1);
        expect(showAlert).toHaveBeenCalledWith(expect.stringContaining('Contrat archivé'), expect.anything());
        expect(firmaApi.getFirmaState).toHaveBeenCalledTimes(2);
    });

    test('archivage encore en attente (202) : l’admin est prévenu, la fiche n’est pas rafraîchie', async () => {
        firmaApi.finalizeFirmaSignature.mockResolvedValue({ state: 'pending', httpStatus: 202 });
        await renderPanel(baseState({ request: req({ status: 'completed', archiving: true, completedAt }) }));
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Relancer l’archivage' })); });
        expect(onUpdate).not.toHaveBeenCalled();
        expect(showAlert).toHaveBeenCalledWith(expect.stringContaining('pas encore fourni le PDF scellé'), expect.anything());
    });

    test('échec de l’archivage : message montré à l’admin', async () => {
        firmaApi.finalizeFirmaSignature.mockRejectedValue(Object.assign(new Error('Archivage du contrat impossible.'), { status: 503, code: 'FINALIZE_FAILED' }));
        await renderPanel(baseState({ request: req({ status: 'completed', archiving: true, completedAt }) }));
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Relancer l’archivage' })); });
        expect(showAlert).toHaveBeenCalledWith(expect.stringContaining('Archivage du contrat impossible.'), expect.objectContaining({ isDanger: true }));
    });

    test('téléchargement du PDF scellé via firmaApi, erreur montrée à l’admin', async () => {
        firmaApi.downloadFirmaSignedContract.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('Contrat signé introuvable.'));
        await renderPanel(baseState({ signed: true, provider: 'firma', signedAt: completedAt, request: req({ status: 'completed', completedAt }) }),
            { contractSigned: true, contract_signature_provider: 'firma', contractSignedUrl: '#firma-contract', contractSignedAt: completedAt });
        const button = screen.getByRole('button', { name: /Télécharger le contrat scellé \(PDF\)/ });
        await act(async () => { fireEvent.click(button); });
        expect(firmaApi.downloadFirmaSignedContract).toHaveBeenCalledWith('cli_firma', 'Contrat_Signe_ACME.pdf');
        expect(showAlert).not.toHaveBeenCalled();
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Télécharger le contrat scellé \(PDF\)/ })); });
        expect(showAlert).toHaveBeenCalledWith(expect.stringContaining('Contrat signé introuvable.'), expect.objectContaining({ isDanger: true }));
    });
});
