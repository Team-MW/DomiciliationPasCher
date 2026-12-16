// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React, { useEffect, useState } from 'react';

const firmaApi = vi.hoisted(() => ({
    getFirmaState: vi.fn(),
    startFirmaSignature: vi.fn(),
    finalizeFirmaSignature: vi.fn(),
    restartFirmaSignature: vi.fn(),
    downloadFirmaSignedContract: vi.fn(),
}));
vi.mock('../src/utils/firmaApi', () => firmaApi);

const pdf = vi.hoisted(() => ({
    generateSignedContratBlob: vi.fn(),
    generateSignedProcurationBlob: vi.fn(),
    generateAttestationPdf: vi.fn(),
    generateContratPdf: vi.fn(),
}));
vi.mock('../src/utils/pdfGenerator', () => pdf);

const data = vi.hoisted(() => ({
    getDocuments: vi.fn(),
    getSignatureProof: vi.fn(),
    addDocument: vi.fn(),
    deleteDocument: vi.fn(),
    updateClientExtraInfo: vi.fn(),
    updateClientAddress: vi.fn(),
}));
vi.mock('../src/services/adminDataService', () => ({ adminDataService: data }));

vi.mock('../src/utils/pdfConverter', () => ({ convertPdfToPng: vi.fn() }));
vi.mock('../src/utils/cloudinary', () => ({ uploadFile: vi.fn() }));
vi.mock('../src/utils/emailService', () => ({ sendAdminDocumentUploadedEmail: vi.fn().mockResolvedValue(true) }));
vi.mock('../src/utils/api', () => ({ fetchWithRetry: vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) }) }));
vi.mock('../src/i18n/detectLanguage', () => ({ detectLanguageFromIP: vi.fn().mockResolvedValue(null) }));
vi.mock('../src/components/AddressAutocomplete/AddressAutocomplete', () => ({
    default: ({ value, onChange, placeholder }) => (
        <input aria-label="Adresse personnelle" placeholder={placeholder} value={value} onChange={(e) => onChange(e.target.value)} />
    ),
}));
vi.mock('../src/components/SignatureModal/SignatureModal', () => ({
    default: ({ onSigned }) => (
        <div>Signature modal<button type="button" onClick={() => onSigned('data:image/png;base64,AAAA', { accepted: true })}>mock-sign</button></div>
    ),
}));

import { render, screen, fireEvent, act, waitFor, cleanup } from '@testing-library/react';
import { LanguageProvider } from '../src/i18n/LanguageContext';
import { DialogProvider } from '../src/components/AppDialog/DialogProvider';
import Docs from '../src/pages/EspaceClient/components/Docs.jsx';
import docsI18n from '../src/i18n/espaceClient/docs.js';
import { parseExtraInfo } from '../src/utils/contractLegalFields';
import { fetchWithRetry } from '../src/utils/api';

const fr = docsI18n.fr;
const SIGNER = '3f1c2a4b-1234-4abc-9def-0123456789ab';
const SIGNED_AT = '2026-12-16T10:30:00.000Z';

const legal = { prenom: 'Jean', nom: 'Dupont', nationalite: 'Française', qualite: 'Gérant', dateNaissance: '1990-01-01', lieuNaissance: 'Toulouse' };
const baseClient = {
    id: 'client_123',
    name: 'Jean Dupont',
    email: 'jean@test.fr',
    company: 'DPC SARL',
    plan: 'essentiel',
    status: 'actif',
    since: '2026-12-01',
    address: '1 Place du Capitole, 31000 Toulouse',
    extra_info: JSON.stringify(legal),
};
const withExtra = (extra) => ({ ...baseClient, extra_info: JSON.stringify({ ...legal, ...extra }) });

const READY = { available: true, ready: true, mode: 'test', reason: null, signed: false, provider: null, signedAt: null, request: null, signerId: null, hasStoredPdf: false };
const NOT_READY = { ...READY, ready: false, reason: 'SEAL_MISSING' };
const SIGNED_STATE = {
    ...READY, signed: true, provider: 'firma', signedAt: SIGNED_AT, hasStoredPdf: true,
    request: { status: 'completed', archiving: false, createdAt: SIGNED_AT, sentAt: SIGNED_AT, expiresAt: null, completedAt: SIGNED_AT, mode: 'test', otherMode: false, sealed: true },
};
const PATCH = { contractSigned: true, contractSignedAt: SIGNED_AT, contractSignedUrl: '#firma-contract', contract_signature_provider: 'firma' };

let latestClient = null;
const rememberClient = (client) => { latestClient = client; };
function Harness({ initialClient }) {
    const [clientData, setClientData] = useState(initialClient);
    const [documents, setDocuments] = useState([]);
    useEffect(() => { rememberClient(clientData); }, [clientData]);
    return (
        <LanguageProvider>
            <DialogProvider>
                <Docs clientData={clientData} setClientData={setClientData} documents={documents} setDocuments={setDocuments} />
            </DialogProvider>
        </LanguageProvider>
    );
}

async function renderDocs(client) {
    await act(async () => { render(<Harness initialClient={client} />); });
}

const signButton = () => screen.queryByRole('button', { name: /Signer mon contrat maintenant/i });
const firmaDialog = () => document.querySelector('[data-testid="firma-signing-modal"]');

function postCompleted() {
    act(() => {
        window.dispatchEvent(new MessageEvent('message', {
            origin: 'https://app.firma.dev',
            data: { source: 'firma-signing', type: 'signing.completed', signingUserId: SIGNER },
        }));
    });
}

describe('Docs : signature du contrat via Firma', () => {
    let fetchSpy;

    beforeEach(() => {
        window.localStorage.setItem('dpc_lang', 'fr');
        latestClient = null;
        Object.values(firmaApi).forEach((fn) => fn.mockReset());
        Object.values(pdf).forEach((fn) => fn.mockReset());
        Object.values(data).forEach((fn) => fn.mockReset());
        data.getDocuments.mockResolvedValue([]);
        data.getSignatureProof.mockResolvedValue(null);
        data.updateClientExtraInfo.mockImplementation(async (id, patch) => ({ ...legal, ...patch }));
        data.updateClientAddress.mockResolvedValue({});
        fetchSpy = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
        globalThis.fetch = fetchSpy;
        URL.createObjectURL = vi.fn(() => 'blob:mock');
        URL.revokeObjectURL = vi.fn();
        const realError = console.error;
        vi.spyOn(console, 'error').mockImplementation((...args) => {
            if (String(args[0]?.message || args[0]).includes('Iframe page loading is disabled')) return;
            realError(...args);
        });
    });

    afterEach(() => {
        cleanup();
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it('Firma prêt : « Signer » → demande au serveur puis fenêtre Firma (pas l’ancienne fenêtre)', async () => {
        firmaApi.getFirmaState.mockResolvedValue(READY);
        firmaApi.startFirmaSignature.mockResolvedValue({ state: 'pending', signerId: SIGNER, expiresAt: '2027-01-15T10:00:00.000Z' });
        await renderDocs(baseClient);
        expect(firmaApi.getFirmaState).toHaveBeenCalledWith('client_123');
        expect(screen.getByText(fr.firmaHint)).toBeInTheDocument();
        await act(async () => { fireEvent.click(signButton()); });
        expect(firmaApi.startFirmaSignature).toHaveBeenCalledWith('client_123', 'fr');
        expect(firmaDialog()).not.toBeNull();
        expect(document.querySelector('iframe').getAttribute('src')).toBe(`https://app.firma.dev/signing/${SIGNER}?lang=fr`);
        expect(screen.queryByText('Signature modal')).toBeNull();
    });

    it('« Signer » alors que Firma a déjà terminé (signerId null) : bandeau d’archivage, pas de fenêtre ni d’erreur', async () => {
        firmaApi.getFirmaState.mockResolvedValue(READY);
        firmaApi.startFirmaSignature.mockResolvedValue({ state: 'pending', signerId: null, expiresAt: null });
        await renderDocs(baseClient);
        await act(async () => { fireEvent.click(signButton()); });
        expect(firmaApi.startFirmaSignature).toHaveBeenCalledWith('client_123', 'fr');
        await waitFor(() => expect(screen.getByTestId('firma-archiving')).toBeInTheDocument());
        expect(firmaDialog()).toBeNull();
        expect(document.querySelector('iframe')).toBeNull();
        expect(console.error).not.toHaveBeenCalledWith('Signature Firma : préparation impossible', expect.anything(), expect.anything());
    });

    it('informations légales manquantes : formulaire d’abord, puis la demande Firma', async () => {
        firmaApi.getFirmaState.mockResolvedValue(READY);
        firmaApi.startFirmaSignature.mockResolvedValue({ state: 'pending', signerId: SIGNER, expiresAt: null });
        const { dateNaissance: _omit, ...partial } = legal;
        await renderDocs({ ...baseClient, extra_info: JSON.stringify(partial) });
        await act(async () => { fireEvent.click(signButton()); });
        expect(screen.getByText(fr.legalModalTitle)).toBeInTheDocument();
        expect(firmaApi.startFirmaSignature).not.toHaveBeenCalled();
        fireEvent.change(document.querySelector('form input[type="date"]'), { target: { value: '1990-01-01' } });
        await act(async () => { fireEvent.submit(document.querySelector('form')); });
        await waitFor(() => expect(firmaApi.startFirmaSignature).toHaveBeenCalledWith('client_123', 'fr'));
        expect(data.updateClientExtraInfo).toHaveBeenCalledWith('client_123', expect.objectContaining({ dateNaissance: '1990-01-01' }));
        await waitFor(() => expect(firmaDialog()).not.toBeNull());
        expect(screen.queryByText(fr.legalModalTitle)).toBeNull();
        expect(screen.queryByText('Signature modal')).toBeNull();
    });

    it('serveur refusant les champs légaux (LEGAL_FIELDS_MISSING) → formulaire légal', async () => {
        firmaApi.getFirmaState.mockResolvedValue(READY);
        firmaApi.startFirmaSignature.mockRejectedValue(Object.assign(new Error('Informations manquantes'), { status: 409, code: 'LEGAL_FIELDS_MISSING' }));
        await renderDocs(baseClient);
        await act(async () => { fireEvent.click(signButton()); });
        await waitFor(() => expect(screen.getByText(fr.legalModalTitle)).toBeInTheDocument());
        expect(firmaDialog()).toBeNull();
    });

    it('Firma non configuré (available:false) : signature actuelle inchangée', async () => {
        firmaApi.getFirmaState.mockResolvedValue({ available: false, ready: false, mode: null, reason: 'NOT_CONFIGURED' });
        await renderDocs(baseClient);
        expect(screen.getByText(fr.legalHint)).toBeInTheDocument();
        fireEvent.click(signButton());
        expect(screen.getByText('Signature modal')).toBeInTheDocument();
        expect(firmaApi.startFirmaSignature).not.toHaveBeenCalled();
        expect(firmaDialog()).toBeNull();
    });

    it('état Firma illisible (réseau, délai) : jamais l’ancienne signature (que le serveur refuserait), « indisponible » + Réessayer', async () => {
        firmaApi.getFirmaState.mockResolvedValueOnce({ available: false, ready: false, error: 'TIMEOUT' });
        await renderDocs(baseClient);
        expect(screen.getByTestId('firma-unavailable')).toHaveTextContent(fr.firmaUnavailable);
        expect(signButton()).toBeNull();
        expect(screen.queryByText('Signature modal')).toBeNull();
        // Réessayer : l'état est relu ; Firma répond, le bouton de signature apparaît.
        firmaApi.getFirmaState.mockResolvedValueOnce(READY);
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: fr.firmaRetry })); });
        expect(firmaApi.getFirmaState).toHaveBeenCalledTimes(2);
        expect(signButton()).not.toBeNull();
        expect(screen.queryByTestId('firma-unavailable')).toBeNull();
    });

    it('état illisible puis « Firma non configuré » après Réessayer : signature actuelle', async () => {
        firmaApi.getFirmaState.mockResolvedValueOnce({ available: false, ready: false, error: 'HTTP_500' });
        firmaApi.getFirmaState.mockResolvedValueOnce({ available: false, ready: false, mode: null, reason: 'NOT_CONFIGURED' });
        await renderDocs(baseClient);
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: fr.firmaRetry })); });
        expect(screen.getByText(fr.legalHint)).toBeInTheDocument();
        fireEvent.click(signButton());
        expect(screen.getByText('Signature modal')).toBeInTheDocument();
    });

    it('ancienne signature refusée par le serveur (409 FIRMA_REQUIRED) : aucune erreur générique, état relu, fenêtre Firma ouverte', async () => {
        let resolveFirst;
        firmaApi.getFirmaState.mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }));
        firmaApi.getFirmaState.mockResolvedValue(READY);
        firmaApi.startFirmaSignature.mockResolvedValue({ state: 'pending', signerId: SIGNER, expiresAt: null });
        fetchWithRetry.mockResolvedValueOnce({ ok: false, status: 409, clone() { return this; }, json: async () => ({ code: 'FIRMA_REQUIRED', error: 'Rechargez la page.' }) });
        await renderDocs(baseClient);
        fireEvent.click(signButton()); // état Firma pas encore connu : ancienne fenêtre
        await act(async () => { fireEvent.click(screen.getByText('mock-sign')); });
        await waitFor(() => expect(firmaDialog()).not.toBeNull());
        expect(firmaApi.startFirmaSignature).toHaveBeenCalledTimes(1);
        expect(pdf.generateSignedContratBlob).not.toHaveBeenCalled();
        expect(screen.queryByText(fr.signError)).toBeNull();
        resolveFirst?.(READY);
    });

    it('signature de TEST retirée par le serveur (clé live) : le contrat redevient « à signer »', async () => {
        firmaApi.getFirmaState.mockResolvedValue({ ...READY, mode: 'live', testSignatureVoided: true });
        await renderDocs(withExtra({ ...PATCH, firma_mode: 'test', firma_request_id: 'r-test' }));
        await waitFor(() => expect(signButton()).not.toBeNull());
        expect(parseExtraInfo(latestClient.extra_info)).not.toHaveProperty('contractSigned');
        expect(parseExtraInfo(latestClient.extra_info)).not.toHaveProperty('contract_signature_provider');
        expect(data.getDocuments).toHaveBeenCalled();
    });

    it('Firma configuré mais pas prêt (sceau absent) : message + Réessayer, ni bouton de signature ni ancienne fenêtre', async () => {
        firmaApi.getFirmaState.mockResolvedValue(NOT_READY);
        await renderDocs(baseClient);
        expect(screen.getByTestId('firma-unavailable')).toHaveTextContent(fr.firmaUnavailable);
        expect(screen.getByRole('button', { name: fr.firmaRetry })).toBeInTheDocument();
        expect(signButton()).toBeNull();
        expect(screen.queryByText('Signature modal')).toBeNull();
        expect(firmaApi.startFirmaSignature).not.toHaveBeenCalled();
    });

    it('ancienne fenêtre ouverte avant la réponse Firma → refermée dès que Firma est actif', async () => {
        let resolveState;
        firmaApi.getFirmaState.mockImplementationOnce(() => new Promise((resolve) => { resolveState = resolve; }));
        firmaApi.getFirmaState.mockResolvedValue(READY);
        await renderDocs(baseClient);
        fireEvent.click(signButton());
        expect(screen.getByText('Signature modal')).toBeInTheDocument();
        await act(async () => { resolveState(READY); });
        expect(screen.queryByText('Signature modal')).toBeNull();
        expect(signButton()).not.toBeNull();
    });

    it('signature terminée → finalisation serveur, contrat signé affiché, documents rechargés, aucun /api/email', async () => {
        firmaApi.getFirmaState.mockResolvedValueOnce(READY).mockResolvedValue(SIGNED_STATE);
        firmaApi.startFirmaSignature.mockResolvedValue({ state: 'pending', signerId: SIGNER, expiresAt: null });
        firmaApi.finalizeFirmaSignature.mockResolvedValue({ state: 'completed', signedAt: SIGNED_AT, patch: PATCH, httpStatus: 200 });
        const signedDoc = { id: 'd1', name: '✅ Contrat signé électroniquement.pdf', owner: 'client', folder: 'Contrats', url: '#firma-contract' };
        data.getDocuments.mockResolvedValue([signedDoc]);
        await renderDocs(baseClient);
        await act(async () => { fireEvent.click(signButton()); });
        await act(async () => { postCompleted(); });
        await waitFor(() => expect(firmaDialog()).toBeNull());
        expect(firmaApi.finalizeFirmaSignature).toHaveBeenCalledTimes(1);
        expect(firmaApi.finalizeFirmaSignature).toHaveBeenCalledWith('client_123');
        expect(data.getDocuments).toHaveBeenCalledWith('client_123');
        expect(parseExtraInfo(latestClient.extra_info)).toMatchObject({ ...legal, ...PATCH });
        expect(screen.getByText(fr.step1Signed)).toBeInTheDocument();
        await waitFor(() => expect(screen.getByText(fr.firmaSignedHint)).toBeInTheDocument());
        expect(screen.getByRole('button', { name: fr.firmaDownloadSealed })).toBeInTheDocument();
        expect(fetchSpy.mock.calls.some(([url]) => String(url).includes('/api/email'))).toBe(false);
        expect(pdf.generateSignedContratBlob).not.toHaveBeenCalled();
    });

    it('archivage pas encore prêt (202) : 3 nouveaux essais puis bandeau « quelques minutes » + Actualiser', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        firmaApi.getFirmaState.mockResolvedValue(READY);
        firmaApi.startFirmaSignature.mockResolvedValue({ state: 'pending', signerId: SIGNER, expiresAt: null });
        firmaApi.finalizeFirmaSignature.mockResolvedValue({ state: 'pending', httpStatus: 202 });
        await renderDocs(baseClient);
        await act(async () => { fireEvent.click(signButton()); });
        await act(async () => { postCompleted(); });
        for (let i = 0; i < 3; i += 1) {
            await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
        }
        await waitFor(() => expect(screen.getByTestId('firma-archiving')).toBeInTheDocument());
        expect(firmaApi.finalizeFirmaSignature).toHaveBeenCalledTimes(4);
        expect(firmaDialog()).toBeNull();
        expect(screen.getByText(fr.firmaPendingArchive)).toBeInTheDocument();
        firmaApi.finalizeFirmaSignature.mockResolvedValue({ state: 'completed', signedAt: SIGNED_AT, patch: PATCH, httpStatus: 200 });
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: fr.firmaRefresh })); });
        await waitFor(() => expect(screen.getByText(fr.step1Signed)).toBeInTheDocument());
    });

    it('signé chez Firma, archivage en attente au chargement : bandeau + une finalisation automatique', async () => {
        firmaApi.getFirmaState.mockResolvedValue({ ...READY, request: { status: 'completed', archiving: true, sealed: true, mode: 'test', otherMode: false } });
        firmaApi.finalizeFirmaSignature.mockResolvedValue({ state: 'pending', httpStatus: 202 });
        await renderDocs(baseClient);
        expect(screen.getByTestId('firma-archiving')).toBeInTheDocument();
        await waitFor(() => expect(firmaApi.finalizeFirmaSignature).toHaveBeenCalledTimes(1));
        expect(signButton()).toBeNull();
    });

    it('échec de la finalisation → message d’erreur + Actualiser', async () => {
        firmaApi.getFirmaState.mockResolvedValue(READY);
        firmaApi.startFirmaSignature.mockResolvedValue({ state: 'pending', signerId: SIGNER, expiresAt: null });
        firmaApi.finalizeFirmaSignature.mockRejectedValue(Object.assign(new Error('Archivage impossible'), { status: 503, code: 'FINALIZE_FAILED' }));
        await renderDocs(baseClient);
        await act(async () => { fireEvent.click(signButton()); });
        await act(async () => { postCompleted(); });
        await waitFor(() => expect(screen.getByTestId('firma-error')).toBeInTheDocument());
        // Le client a signé : jamais « impossible de préparer votre contrat ».
        expect(screen.getByText(fr.firmaFinalizeError)).toBeInTheDocument();
        expect(screen.queryByText(fr.firmaStartError)).toBeNull();
        expect(screen.getByRole('button', { name: fr.firmaRefresh })).toBeInTheDocument();
        expect(firmaDialog()).toBeNull();
    });

    it('contrat signé via Firma : téléchargement du PDF scellé, jamais regénéré', async () => {
        firmaApi.getFirmaState.mockResolvedValue(SIGNED_STATE);
        firmaApi.downloadFirmaSignedContract.mockResolvedValue(undefined);
        await renderDocs(withExtra({ ...PATCH, contract_version: '2026-11', contract_revision: '2026-12' }));
        expect(firmaApi.getFirmaState).toHaveBeenCalledWith('client_123');
        expect(screen.getByText(fr.firmaSignedHint)).toBeInTheDocument();
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: fr.firmaDownloadSealed })); });
        expect(firmaApi.downloadFirmaSignedContract).toHaveBeenCalledWith('client_123', 'Contrat_Signe_DPC SARL.pdf');
        expect(pdf.generateSignedContratBlob).not.toHaveBeenCalled();
        expect(screen.queryByText(fr.downloadSignedContract)).toBeNull();
    });

    it('téléchargement du PDF scellé en échec → message avec la raison', async () => {
        firmaApi.getFirmaState.mockResolvedValue(SIGNED_STATE);
        firmaApi.downloadFirmaSignedContract.mockRejectedValue(Object.assign(new Error('Aucun contrat scellé'), { status: 404, code: 'NO_SIGNED_PDF' }));
        await renderDocs(withExtra(PATCH));
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: fr.firmaDownloadSealed })); });
        await waitFor(() => expect(screen.getByText(fr.firmaDownloadError.replace('{message}', 'Aucun contrat scellé'))).toBeInTheDocument());
    });

    it('contrat signé avec l’ancien système : aucun appel Firma, PDF regénéré comme avant', async () => {
        pdf.generateSignedContratBlob.mockResolvedValue(new Blob(['%PDF'], { type: 'application/pdf' }));
        vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
        await renderDocs(withExtra({ contractSigned: true, contractSignedAt: SIGNED_AT, contractSignatureUrl: 'data:image/png;base64,AAAA', contractSignedUrl: '#local-signature' }));
        expect(firmaApi.getFirmaState).not.toHaveBeenCalled();
        expect(screen.queryByRole('button', { name: fr.firmaDownloadSealed })).toBeNull();
        await act(async () => { fireEvent.click(screen.getByText(fr.downloadSignedContract)); });
        await waitFor(() => expect(pdf.generateSignedContratBlob).toHaveBeenCalledTimes(1));
        expect(firmaApi.downloadFirmaSignedContract).not.toHaveBeenCalled();
    });

    it('dossier en attente (demande temporaire) : aucun appel Firma', async () => {
        await renderDocs({ ...baseClient, id: 'dem_1', isTemporary: true, status: 'en_attente_validation' });
        expect(firmaApi.getFirmaState).not.toHaveBeenCalled();
    });

    it('premier paiement non encaissé (refus serveur) → fenêtre « Paiement en attente »', async () => {
        firmaApi.getFirmaState.mockResolvedValue(READY);
        firmaApi.startFirmaSignature.mockRejectedValue(Object.assign(new Error('Paiement en attente'), { status: 409, code: 'FIRST_PAYMENT_PENDING' }));
        await renderDocs(baseClient);
        await act(async () => { fireEvent.click(signButton()); });
        await waitFor(() => expect(screen.getByText(fr.paymentPendingTitle)).toBeInTheDocument());
        expect(firmaDialog()).toBeNull();
    });

    it('dossier non validé (refus serveur) → fenêtre « en attente de validation »', async () => {
        firmaApi.getFirmaState.mockResolvedValue(READY);
        firmaApi.startFirmaSignature.mockRejectedValue(Object.assign(new Error('Dossier non validé'), { status: 409, code: 'DOSSIER_NOT_VALIDATED' }));
        await renderDocs(baseClient);
        await act(async () => { fireEvent.click(signButton()); });
        await waitFor(() => expect(screen.getByText(fr.pendingTitle)).toBeInTheDocument());
    });

    it('Firma en panne / sceau absent au démarrage → « momentanément indisponible »', async () => {
        firmaApi.getFirmaState.mockResolvedValue(READY);
        firmaApi.startFirmaSignature.mockRejectedValue(Object.assign(new Error('Firma indisponible'), { status: 503, code: 'FIRMA_DOWN' }));
        await renderDocs(baseClient);
        await act(async () => { fireEvent.click(signButton()); });
        await waitFor(() => expect(screen.getAllByText(fr.firmaUnavailable).length).toBeGreaterThan(0));
        expect(firmaDialog()).toBeNull();
    });

    it('aperçu (écriture bloquée, 403) → message du serveur affiché', async () => {
        firmaApi.getFirmaState.mockResolvedValue(READY);
        firmaApi.startFirmaSignature.mockRejectedValue(Object.assign(new Error('Aperçu : action désactivée (aucune donnée réelle n’est modifiée).'), { status: 403, code: null }));
        await renderDocs(baseClient);
        await act(async () => { fireEvent.click(signButton()); });
        await waitFor(() => expect(screen.getByText('Aperçu : action désactivée (aucune donnée réelle n’est modifiée).')).toBeInTheDocument());
    });

    it('préparation déjà en cours (START_IN_PROGRESS) → nouvel essai après 2 s', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        firmaApi.getFirmaState.mockResolvedValue(READY);
        firmaApi.startFirmaSignature
            .mockRejectedValueOnce(Object.assign(new Error('En cours'), { status: 409, code: 'START_IN_PROGRESS' }))
            .mockResolvedValue({ state: 'pending', signerId: SIGNER, expiresAt: null });
        await renderDocs(baseClient);
        await act(async () => { fireEvent.click(signButton()); });
        expect(screen.getByText(fr.firmaPreparing)).toBeInTheDocument();
        await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
        await waitFor(() => expect(firmaDialog()).not.toBeNull());
        expect(firmaApi.startFirmaSignature).toHaveBeenCalledTimes(2);
    });

    it('le serveur répond « déjà terminé » au démarrage → contrat signé sans ouvrir la fenêtre', async () => {
        firmaApi.getFirmaState.mockResolvedValueOnce(READY).mockResolvedValue(SIGNED_STATE);
        firmaApi.startFirmaSignature.mockResolvedValue({ state: 'completed', signedAt: SIGNED_AT, patch: PATCH });
        await renderDocs(baseClient);
        await act(async () => { fireEvent.click(signButton()); });
        await waitFor(() => expect(screen.getByText(fr.step1Signed)).toBeInTheDocument());
        expect(firmaDialog()).toBeNull();
    });

    it('fermer la fenêtre sans signer → état rechargé, bouton toujours disponible', async () => {
        firmaApi.getFirmaState.mockResolvedValue(READY);
        firmaApi.startFirmaSignature.mockResolvedValue({ state: 'pending', signerId: SIGNER, expiresAt: null });
        await renderDocs(baseClient);
        await act(async () => { fireEvent.click(signButton()); });
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: fr.firmaClose })); });
        expect(firmaDialog()).toBeNull();
        expect(firmaApi.getFirmaState).toHaveBeenCalledTimes(2);
        expect(signButton()).not.toBeNull();
        expect(firmaApi.finalizeFirmaSignature).not.toHaveBeenCalled();
    });
});
