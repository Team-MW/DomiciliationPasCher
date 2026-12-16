// @vitest-environment happy-dom
// Fiche admin : un contrat signé via Firma (`#firma-contract`) se télécharge TOUJOURS par firmaApi (PDF scellé stocké
// chez nous), jamais par generateSignedContratBlob ; les anciens contrats (#local-signature) gardent leur régénération.
import { describe, test, expect, vi, beforeEach } from 'vitest';
import React from 'react';

vi.mock('../src/utils/pdfConverter', () => ({ convertPdfToPng: vi.fn() }));
vi.mock('../src/utils/cloudinary', () => ({ uploadFile: vi.fn() }));
vi.mock('../src/utils/emailService', () => ({
    sendFailedPaymentEmail: vi.fn().mockResolvedValue(undefined),
    sendAdminMessageEmail: vi.fn().mockResolvedValue(true),
}));
vi.mock('../src/utils/api', () => ({ fetchWithRetry: vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) }) }));

const { mockAdminDataService, firmaApi, pdf } = vi.hoisted(() => ({
    mockAdminDataService: {
        getDocuments: vi.fn(),
        getPayments: vi.fn(),
        getInvoices: vi.fn(),
        getMessages: vi.fn(),
        getClientMail: vi.fn(),
        getClientReexpeditions: vi.fn(),
        syncStripePayments: vi.fn(),
        updateClientExtraInfo: vi.fn(),
        getSignatureProof: vi.fn(),
        deleteDocument: vi.fn(),
    },
    firmaApi: {
        getFirmaState: vi.fn(),
        startFirmaSignature: vi.fn(),
        finalizeFirmaSignature: vi.fn(),
        restartFirmaSignature: vi.fn(),
        downloadFirmaSignedContract: vi.fn(),
    },
    pdf: {
        generateSignedContratBlob: vi.fn(),
        generateSignedProcurationBlob: vi.fn(),
        generateAttestationPdf: vi.fn(),
        generateContratPdf: vi.fn(),
    },
}));

vi.mock('../src/services/adminDataService', () => ({ adminDataService: mockAdminDataService }));
vi.mock('../src/utils/firmaApi', () => firmaApi);
vi.mock('../src/utils/pdfGenerator', () => pdf);

import { render, screen, fireEvent, act } from '@testing-library/react';
import DossierClient from '../src/pages/Admin/components/DossierClient.jsx';

const SIGNED_AT = '2026-12-16T10:15:00.000Z';

const firmaClient = {
    id: 'cli_firma',
    name: 'Ada Test',
    email: 'ada@example.com',
    company: 'ACME',
    plan: 'scan-plus',
    status: 'actif',
    since: '2026-12-01',
    extra_info: JSON.stringify({
        contractSigned: true,
        contractSignedAt: SIGNED_AT,
        contractSignedUrl: '#firma-contract',
        contract_signature_provider: 'firma',
        contract_version: '2026-11',
        firma_request_id: '11111111-2222-4333-8444-555555555555',
        firma_archived_at: SIGNED_AT,
    }),
};

const legacyClient = {
    ...firmaClient,
    id: 'cli_legacy',
    extra_info: JSON.stringify({
        contractSigned: true,
        contractSignedAt: SIGNED_AT,
        contractSignedUrl: '#local-signature',
        contractSignatureUrl: 'data:image/png;base64,iVBORw0KGgo=',
        contract_version: '2026-11',
    }),
};

const firmaState = {
    available: true, ready: true, mode: 'test', reason: null,
    signed: true, provider: 'firma', signedAt: SIGNED_AT, hasStoredPdf: true, signerId: null,
    request: {
        status: 'completed', archiving: false, createdAt: SIGNED_AT, sentAt: SIGNED_AT, expiresAt: null, completedAt: SIGNED_AT,
        mode: 'test', otherMode: false, sealed: true, requestId: '11111111-2222-4333-8444-555555555555',
        lastError: null, finalizeAttempts: 0, emailSentAt: SIGNED_AT,
    },
};

let showAlert;

async function openDocsTab(client) {
    await act(async () => {
        render(<DossierClient client={client} onBack={vi.fn()} onUpdate={vi.fn()} showConfirm={vi.fn().mockResolvedValue(true)} showAlert={showAlert} />);
    });
    await act(async () => { fireEvent.click(screen.getByTestId('tab-docs')); });
}

beforeEach(() => {
    vi.clearAllMocks();
    showAlert = vi.fn().mockResolvedValue(undefined);
    mockAdminDataService.getDocuments.mockResolvedValue([]);
    mockAdminDataService.getPayments.mockResolvedValue([]);
    mockAdminDataService.getClientMail.mockResolvedValue([]);
    mockAdminDataService.getClientReexpeditions.mockResolvedValue([]);
    mockAdminDataService.syncStripePayments.mockResolvedValue({});
    mockAdminDataService.getSignatureProof.mockResolvedValue(null);
    firmaApi.getFirmaState.mockResolvedValue(firmaState);
    firmaApi.downloadFirmaSignedContract.mockResolvedValue(undefined);
    pdf.generateSignedContratBlob.mockResolvedValue(new Blob(['%PDF-1.7'], { type: 'application/pdf' }));
    URL.createObjectURL = vi.fn(() => 'blob:contrat');
    URL.revokeObjectURL = vi.fn();
});

describe('DossierClient : contrat signé via Firma', () => {
    test('« Voir le Contrat » télécharge le PDF scellé par firmaApi, sans regénérer', async () => {
        await openDocsTab(firmaClient);
        const link = screen.getByRole('link', { name: /Voir le Contrat/ });
        expect(link.getAttribute('href')).toBe('#');
        expect(link.getAttribute('target')).toBe('_self');
        await act(async () => { fireEvent.click(link); });
        expect(firmaApi.downloadFirmaSignedContract).toHaveBeenCalledWith('cli_firma', 'Contrat_Signe_ACME.pdf');
        expect(pdf.generateSignedContratBlob).not.toHaveBeenCalled();
    });

    test('cadre « statut signature » : un seul bouton, celui du PDF scellé (panneau Firma)', async () => {
        await openDocsTab(firmaClient);
        expect(screen.getByText('Contrat signé électroniquement')).toBeTruthy();
        expect(screen.queryByText(/Télécharger le contrat signé \(PDF\)/)).toBeNull();
        const button = screen.getByRole('button', { name: /Télécharger le contrat scellé \(PDF\)/ });
        await act(async () => { fireEvent.click(button); });
        expect(firmaApi.downloadFirmaSignedContract).toHaveBeenCalledWith('cli_firma', 'Contrat_Signe_ACME.pdf');
        expect(pdf.generateSignedContratBlob).not.toHaveBeenCalled();
    });

    test('liste des documents : une ligne `#firma-contract` passe par firmaApi', async () => {
        mockAdminDataService.getDocuments.mockResolvedValue([
            { id: 'doc_firma', name: 'Contrat Firma.pdf', owner: 'client', url: '#firma-contract', folder: 'Contrats' },
        ]);
        await openDocsTab(firmaClient);
        const open = screen.getByRole('link', { name: 'Ouvrir' });
        expect(open.getAttribute('href')).toBe('#');
        await act(async () => { fireEvent.click(open); });
        expect(firmaApi.downloadFirmaSignedContract).toHaveBeenCalledWith('cli_firma', 'Contrat_Signe_ACME.pdf');
        expect(pdf.generateSignedContratBlob).not.toHaveBeenCalled();
    });

    test('échec du téléchargement : l’admin voit l’erreur', async () => {
        firmaApi.downloadFirmaSignedContract.mockRejectedValue(new Error('Contrat signé introuvable.'));
        await openDocsTab(firmaClient);
        await act(async () => { fireEvent.click(screen.getByRole('link', { name: /Voir le Contrat/ })); });
        expect(showAlert).toHaveBeenCalledWith(expect.stringContaining('Contrat signé introuvable.'), expect.objectContaining({ isDanger: true }));
    });
});

describe('DossierClient : ancien contrat signé (#local-signature) inchangé', () => {
    test('régénération par generateSignedContratBlob, aucun appel à Firma', async () => {
        await openDocsTab(legacyClient);
        expect(screen.queryByTestId('firma-admin-panel')).toBeNull();
        await act(async () => { fireEvent.click(screen.getByRole('link', { name: /Voir le Contrat/ })); });
        expect(pdf.generateSignedContratBlob).toHaveBeenCalledTimes(1);
        expect(firmaApi.downloadFirmaSignedContract).not.toHaveBeenCalled();
        expect(firmaApi.getFirmaState).not.toHaveBeenCalled();
        expect(screen.getByText(/Télécharger le contrat signé \(PDF\)/)).toBeTruthy();
    });
});
