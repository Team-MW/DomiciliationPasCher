// @vitest-environment happy-dom
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, act, cleanup } from '@testing-library/react';
import Souscription from '../src/pages/Souscription/Souscription.jsx';

// Mock react-router-dom
const mockNavigate = vi.fn();
vi.mock('react-router-dom', () => ({
    useNavigate: () => mockNavigate,
    useSearchParams: () => [new URLSearchParams('?plan=essentiel'), vi.fn()],
    Link: ({ children, to }) => <a href={to}>{children}</a>
}));

// Mock utils
const mockHandleCheckout = vi.fn();
vi.mock('../src/utils/stripe', () => ({
    handleCheckout: (...args) => mockHandleCheckout(...args)
}));

const mockUploadFile = vi.fn().mockResolvedValue({ secure_url: 'https://cloudinary.com/test-file.png' });
vi.mock('../src/utils/cloudinary', () => ({
    uploadFile: (...args) => mockUploadFile(...args)
}));

const mockConvertPdfToPng = vi.fn().mockResolvedValue(new File([''], 'converted.png', { type: 'image/png' }));
vi.mock('../src/utils/pdfConverter', () => ({
    convertPdfToPng: (...args) => mockConvertPdfToPng(...args)
}));

const mockAddDemande = vi.fn().mockResolvedValue({ id: 'demande_abc' });
vi.mock('../src/services/adminDataService', () => ({
    adminDataService: {
        addDemande: (...args) => mockAddDemande(...args)
    }
}));

describe('Tunnel : type de projet, qualité, nationalité (audit T17/T18)', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        window.localStorage.clear();
        window.sessionStorage.clear();
        global.fetch = vi.fn().mockResolvedValue({ json: async () => ({ features: [] }) });
    });

    afterEach(() => {
        cleanup();
    });

    const dismissCoach = () => {
        const btn = screen.queryByRole('button', { name: /c'est compris/i });
        if (btn) fireEvent.click(btn);
    };
    const fillCoordonnees = () => {
        fireEvent.change(screen.getByPlaceholderText('Votre nom'), { target: { value: 'Doe' } });
        fireEvent.change(screen.getByPlaceholderText('Votre prénom'), { target: { value: 'John' } });
        fireEvent.change(screen.getByPlaceholderText('exemple@gmail.com'), { target: { value: 'john@example.com' } });
        fireEvent.change(screen.getByPlaceholderText('06 XX XX XX XX'), { target: { value: '0612345678' } });
        fireEvent.change(document.querySelector('input[type="date"]'), { target: { value: '1990-01-01' } });
        fireEvent.change(screen.getByPlaceholderText('Ville, Pays'), { target: { value: 'Paris, France' } });
        fireEvent.change(screen.getByPlaceholderText('Entrez votre adresse (ex: 10 Rue de la Paix)'), { target: { value: '1 Main St' } });
        fireEvent.change(screen.getByPlaceholderText('31000'), { target: { value: '31000' } });
        fireEvent.change(screen.getByPlaceholderText('Toulouse'), { target: { value: 'Toulouse' } });
    };
    const qualiteSelect = () => screen.getByText('Qualité *').parentElement.querySelector('select');

    test('« Je crée ma société » proposé ; SASU → qualité « Président » préchoisie ; pas de champ SIREN pour une création', async () => {
        await act(async () => { render(<Souscription />); });
        dismissCoach();
        expect(screen.getByText('Je crée ma société')).toBeInTheDocument();
        fireEvent.click(screen.getByText('Je crée ma société'));
        fireEvent.click(screen.getByText('SASU'));
        fireEvent.click(screen.getByText('Suivant'));
        expect(qualiteSelect().value).toBe('Président');
        fillCoordonnees();
        fireEvent.click(screen.getByText('Suivant'));
        expect(screen.queryByPlaceholderText('123 456 789')).toBeNull();
        expect(screen.getByText('Nom envisagé pour la société *')).toBeInTheDocument();
    });

    test('SARL → « Gérant » ; un choix manuel n’est plus écrasé quand la forme juridique change', async () => {
        await act(async () => { render(<Souscription />); });
        dismissCoach();
        fireEvent.click(screen.getByText('Transfert de siège'));
        fireEvent.click(screen.getByText('SARL'));
        fireEvent.click(screen.getByText('Suivant'));
        expect(qualiteSelect().value).toBe('Gérant');
        fireEvent.change(qualiteSelect(), { target: { value: 'Directeur Général' } });
        fireEvent.click(screen.getByText('Précédent'));
        fireEvent.click(screen.getByText('SAS'));
        fireEvent.click(screen.getByText('Suivant'));
        expect(qualiteSelect().value).toBe('Directeur Général');
    });

    test('nationalité « Hors UE » : la nationalité précise est demandée avant de continuer', async () => {
        await act(async () => { render(<Souscription />); });
        dismissCoach();
        fireEvent.click(screen.getByText('Domiciliation seule'));
        fireEvent.click(screen.getByText('SASU'));
        fireEvent.click(screen.getByText('Suivant'));
        fillCoordonnees();
        const nat = screen.getByText('Nationalité *').parentElement.querySelector('select');
        fireEvent.change(nat, { target: { value: 'Hors UE' } });
        fireEvent.click(screen.getByText('Suivant'));
        expect(screen.getByText(/Précisez votre nationalité \(ex/)).toBeInTheDocument();
        fireEvent.change(screen.getByPlaceholderText('Ex. : Italienne, Marocaine…'), { target: { value: 'Marocaine' } });
        fireEvent.click(screen.getByText('Suivant'));
        expect(screen.getByPlaceholderText('123 456 789')).toBeInTheDocument(); // étape Entreprise atteinte
    });

    test('brouillon ancien restauré à l’étape paiement (« Hors UE » non précisé, SIREN vide) : renvoyé à l’étape fautive, rien n’est envoyé', async () => {
        const draft = {
            typeProjet: 'transfert', formeJuridique: 'SARL', nom: 'Doe', prenom: 'John', email: 'john@example.com', telephone: '0612345678',
            dateNaissance: '1990-01-01', lieuNaissance: 'Paris, France', nationalite: 'Hors UE', qualite: 'Gérant',
            adresse: '1 Main St', complement: '', codePostal: '31000', villePerso: 'Toulouse', pays: 'France',
            nomSociete: 'SARL TEST', siren: '', activite: 'Conseil', ville: 'Toulouse (31)', offre: 'notification', frequence: 'mensuel', cgv: true,
            docsComptablesLieu: 'domicile', lieuxActivite: ['en_ligne'],
        };
        window.localStorage.setItem('dpc_souscription_draft', JSON.stringify(draft));
        window.localStorage.setItem('dpc_souscription_step', '7');
        await act(async () => { render(<Souscription />); });
        dismissCoach();
        // CGV à recocher après une restauration (règle existante), puis « Enregistrer ma carte ».
        fireEvent.click(document.querySelector('.cgv-field input[type="checkbox"]'));
        const pay = document.querySelector('.sous-pay-btn');
        expect(pay).not.toBeNull();
        expect(pay).not.toBeDisabled();
        await act(async () => { fireEvent.click(pay); });
        // Étape Coordonnées rouverte avec l'erreur de nationalité ; aucune demande créée.
        expect(screen.getByText(/Précisez votre nationalité \(ex/)).toBeInTheDocument();
        expect(mockAddDemande).not.toHaveBeenCalled();
        expect(mockHandleCheckout).not.toHaveBeenCalled();
    });
});
