// @vitest-environment happy-dom
// Audit du 10/12/2026 (1.5) : espace client → onglet Documents, bloc « Procuration postale ».
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';

const api = vi.hoisted(() => ({ fetchWithRetry: vi.fn() }));
vi.mock('../src/utils/api', () => ({ fetchWithRetry: (...args) => api.fetchWithRetry(...args) }));
vi.mock('../src/utils/pdfConverter', () => ({ convertPdfToPng: vi.fn() }));
vi.mock('../src/utils/cloudinary', () => ({ uploadFile: vi.fn().mockResolvedValue({ url: 'https://res.cloudinary.com/test.pdf', publicId: 'test' }) }));
vi.mock('../src/utils/emailService', () => ({ sendAdminDocumentUploadedEmail: vi.fn().mockResolvedValue(true) }));
vi.mock('@clerk/clerk-react', () => ({
    useUser: () => ({ isLoaded: true, user: { primaryEmailAddress: { emailAddress: 'c@x.fr' } } }),
    SignedIn: ({ children }) => <>{children}</>,
    SignedOut: ({ children }) => <>{children}</>,
}));
vi.mock('../src/i18n/detectLanguage', () => ({ detectLanguageFromIP: vi.fn().mockResolvedValue(null) }));
vi.mock('../src/components/AddressAutocomplete/AddressAutocomplete', () => ({ default: ({ value, onChange }) => <input aria-label="Adresse" value={value} onChange={(e) => onChange(e.target.value)} /> }));
vi.mock('../src/services/adminDataService', () => ({
    adminDataService: {
        getDocuments: vi.fn().mockResolvedValue([]), getPayments: vi.fn().mockResolvedValue([]), getInvoices: vi.fn().mockResolvedValue([]),
        getMessages: vi.fn().mockResolvedValue([]), syncStripePayments: vi.fn().mockResolvedValue([]), addDocument: vi.fn().mockResolvedValue({ id: 'd' }),
        deleteDocument: vi.fn().mockResolvedValue({}), updateClientExtraInfo: vi.fn().mockResolvedValue({}), updateClientAddress: vi.fn().mockResolvedValue({}),
    },
}));
vi.mock('../src/utils/pdfGenerator', () => ({ generateSignedContratBlob: vi.fn(), generateSignedProcurationBlob: vi.fn(), generateAttestationPdf: vi.fn(), generateContratPdf: vi.fn() }));
vi.mock('../src/components/SignatureModal/SignatureModal', () => ({ default: () => <div>Signature modal</div> }));

import { render, screen, fireEvent, act, cleanup, waitFor } from '@testing-library/react';
import { LanguageProvider } from '../src/i18n/LanguageContext';
import { DialogProvider } from '../src/components/AppDialog/DialogProvider';
import Docs from '../src/pages/EspaceClient/components/Docs.jsx';

const client = (extra) => ({
    id: 'client_1', name: 'Camille Duran', email: 'c@x.fr', company: 'EXEMPLE SASU', plan: 'essentiel', status: 'actif', since: '2026-10-01',
    extra_info: JSON.stringify({ contractSigned: true, kbisUrl: 'https://res.cloudinary.com/kbis.pdf', ...extra }),
});
const renderDocs = (clientData, setClientData = vi.fn()) => render(
    <LanguageProvider><DialogProvider><Docs clientData={clientData} documents={[]} setDocuments={vi.fn()} setClientData={setClientData} /></DialogProvider></LanguageProvider>
);

describe('procuration postale : dernière étape et formulaire', () => {
    beforeEach(() => {
        api.fetchWithRetry.mockReset();
        window.localStorage.clear();
        window.sessionStorage.clear();
        window.localStorage.setItem('dpc_lang', 'fr');
    });
    afterEach(() => cleanup());

    test('signée mais pas déposée : « Dernière étape », PDF téléchargeable, bouton de dépôt qui enregistre la date serveur', async () => {
        const setClientData = vi.fn();
        const merged = { contractSigned: true, procurationSigned: true, procurationSignedAt: '2026-12-01T10:00:00.000Z', procurationDepositedAt: '2026-12-13T09:30:00.000Z' };
        api.fetchWithRetry.mockResolvedValue({ ok: true, json: async () => ({ success: true, merged }) });
        await act(async () => { renderDocs(client({ procurationSigned: true, procurationSignedAt: '2026-12-01T10:00:00.000Z', procurationSignatureUrl: 'data:image/png;base64,AAAA' }), setClientData); });

        expect(screen.getByText('Étape 2 : Procuration à déposer à La Poste')).toBeTruthy();
        expect(screen.getByTestId('proc-last-step').textContent).toMatch(/Dernière étape : déposez-la à La Poste/);
        expect(screen.getByTestId('proc-last-step').textContent).toMatch(/pièce d’identité originale/);
        expect(screen.getByText(/Télécharger ma Procuration \(PDF\)/)).toBeTruthy();
        expect(screen.queryByText(/générée et signée avec succès/)).toBeNull();

        await act(async () => { fireEvent.click(screen.getByText(/Je l’ai déposée à La Poste/)); });
        expect(api.fetchWithRetry).toHaveBeenCalledTimes(1);
        const [url, init] = api.fetchWithRetry.mock.calls[0];
        expect(url).toBe('/api/update-client-extra');
        expect(JSON.parse(init.body)).toEqual({ clientId: 'client_1', extraInfo: { procurationDepositedAt: true } });
        await waitFor(() => expect(screen.getByTestId('proc-deposited').textContent).toMatch(/Déposée à La Poste le 13 décembre 2026/));
        expect(screen.getByText('Étape 2 : Procuration déposée à La Poste')).toBeTruthy();
        expect(setClientData).toHaveBeenCalled();
    });

    test('déjà déposée : état final, plus de bouton de dépôt, annulation possible', async () => {
        await act(async () => { renderDocs(client({ procurationSigned: true, procurationSignedAt: '2026-12-01T10:00:00.000Z', procurationDepositedAt: '2026-12-10T09:00:00.000Z' })); });
        expect(screen.getByTestId('proc-deposited').textContent).toMatch(/Déposée à La Poste le 10 décembre 2026/);
        expect(screen.queryByText(/Je l’ai déposée à La Poste/)).toBeNull();
        expect(screen.getByText(/Pas encore déposée \? Annuler/)).toBeTruthy();
    });

    test('formulaire : naissance et SIRET préremplis, adresse de distribution = domiciliation, champs obligatoires et date future refusée', async () => {
        await act(async () => { renderDocs(client({ dateNaissance: '1999-11-11', lieuNaissance: 'Toulouse', siren: '12345678900012' })); });
        await act(async () => { fireEvent.click(screen.getByText(/Créer ma procuration/)); });

        const dateInputs = Array.from(document.querySelectorAll('input[type="date"]'));
        const birth = dateInputs.find((i) => i.value === '1999-11-11');
        expect(birth).toBeTruthy();
        expect(screen.getByPlaceholderText('Ex: Toulouse').value).toBe('Toulouse');
        expect(screen.getByPlaceholderText('Ex: 12345678900012').value).toBe('12345678900012');
        expect(screen.getByTestId('proc-distribution-address').textContent).toContain('150 rue Nicolas Louis Vauquelin, Bâtiment B, Lot 308, 31100 Toulouse');
        expect(screen.getByTestId('proc-distribution-address').textContent).toContain('EXEMPLE SASU');
        expect(screen.queryByPlaceholderText('Ex: 10 Rue de la Paix')).toBeNull(); // plus d'adresse libre
        expect(screen.queryByPlaceholderText('Ex: 123456789')).toBeNull(); // plus de champ SIREN séparé

        // Pièce non renseignée : on ne passe pas à la signature
        fireEvent.click(screen.getByText('Suivant : Signer'));
        expect(screen.queryByText('Signature modal')).toBeNull();
        expect(screen.getAllByText('Champ requis').length).toBe(3); // numéro, délivrée le, autorité

        const issued = dateInputs.find((i) => i !== birth);
        expect(issued.getAttribute('max')).toMatch(/^\d{4}-\d{2}-\d{2}$/); // le sélecteur du navigateur s'arrête à aujourd'hui
        fireEvent.change(screen.getByPlaceholderText('Ex: Préfecture'), { target: { value: 'Préfecture' } });
        const numero = Array.from(document.querySelectorAll('input[type="text"]')).find((i) => i.value === '' && !i.placeholder);
        fireEvent.change(numero, { target: { value: 'X1234567' } });
        // Saisie clavier d'une date future (happy-dom efface une valeur > max ; un vrai navigateur la laisse taper)
        issued.removeAttribute('max');
        fireEvent.change(issued, { target: { value: '2031-08-02' } });
        expect(issued.value).toBe('2031-08-02');
        fireEvent.click(screen.getByText('Suivant : Signer'));
        expect(screen.queryByText('Signature modal')).toBeNull();
        expect(screen.getByText(/ne peut pas être dans le futur/)).toBeTruthy();

        fireEvent.change(issued, { target: { value: '2020-01-01' } });
        fireEvent.click(screen.getByText('Suivant : Signer'));
        expect(await screen.findByText('Signature modal')).toBeTruthy();
    });

    test('sans SIRET connu : le champ est vide et obligatoire', async () => {
        await act(async () => { renderDocs(client({ dateNaissance: '1999-11-11', lieuNaissance: 'Toulouse', siren: '123456789' })); });
        await act(async () => { fireEvent.click(screen.getByText(/Créer ma procuration/)); });
        expect(screen.getByPlaceholderText('Ex: 12345678900012').value).toBe('');
        fireEvent.change(screen.getByPlaceholderText('Ex: 12345678900012'), { target: { value: '123456789' } });
        fireEvent.click(screen.getByText('Suivant : Signer'));
        expect(screen.getByText(/SIRET invalide/)).toBeTruthy();
    });
});
