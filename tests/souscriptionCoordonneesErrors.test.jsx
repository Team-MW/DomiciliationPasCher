// @vitest-environment happy-dom
// Audit du 10/12/2026 (1.1) : à l'écran « Vos informations personnelles », un « Requis » ne doit plus rester
// affiché sous un champ que le client vient de remplir ; email vide → « Requis », email faux → « invalide ».
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, act, cleanup } from '@testing-library/react';
import Souscription from '../src/pages/Souscription/Souscription.jsx';

vi.mock('react-router-dom', () => ({
    useNavigate: () => vi.fn(),
    useSearchParams: () => [new URLSearchParams('?plan=essentiel'), vi.fn()],
    Link: ({ children, to }) => <a href={to}>{children}</a>,
}));
vi.mock('../src/utils/stripe', () => ({ handleCheckout: vi.fn() }));
vi.mock('../src/utils/cloudinary', () => ({ uploadFile: vi.fn() }));
vi.mock('../src/utils/pdfConverter', () => ({ convertPdfToPng: vi.fn() }));
vi.mock('../src/services/adminDataService', () => ({ adminDataService: { addDemande: vi.fn() } }));

const errorsShown = () => Array.from(document.querySelectorAll('.sous-step .field-error')).map((el) => el.textContent);

describe('tunnel : erreurs de l’écran coordonnées', () => {
    beforeEach(() => {
        window.localStorage.clear();
        window.sessionStorage.clear();
        global.fetch = vi.fn().mockResolvedValue({ json: async () => ({ features: [] }) });
    });
    afterEach(() => cleanup());

    async function goToCoordonnees() {
        await act(async () => { render(<Souscription />); });
        const coach = screen.queryByRole('button', { name: /c'est compris/i });
        if (coach) fireEvent.click(coach);
        fireEvent.click(screen.getByText('Domiciliation seule'));
        fireEvent.click(screen.getByText('SASU'));
        fireEvent.click(screen.getByText('Suivant'));
        expect(screen.getByPlaceholderText('Votre nom')).toBeTruthy();
    }

    test('un « Requis » disparaît dès que le champ est rempli (nom, prénom, téléphone formaté, date, lieu)', async () => {
        await goToCoordonnees();
        fireEvent.click(screen.getByText('Suivant'));
        expect(errorsShown().filter((t) => t === 'Requis').length).toBeGreaterThanOrEqual(7);
        expect(screen.getByPlaceholderText('Votre nom').className).toContain('error');

        fireEvent.change(screen.getByPlaceholderText('Votre nom'), { target: { value: 'Duran' } });
        expect(screen.getByPlaceholderText('Votre nom').className).not.toContain('error');
        fireEvent.change(screen.getByPlaceholderText('Votre prénom'), { target: { value: 'Camille' } });
        // Téléphone saisi avec espaces : normalisé en 0612345678 ET plus d'erreur
        const tel = screen.getByPlaceholderText('06 XX XX XX XX');
        fireEvent.change(tel, { target: { value: '06 12 34 56 78' } });
        expect(tel.value).toBe('0612345678');
        expect(tel.className).not.toContain('error');
        fireEvent.change(document.querySelector('input[type="date"]'), { target: { value: '1999-11-11' } });
        fireEvent.change(screen.getByPlaceholderText('Ville, Pays'), { target: { value: 'Toulouse, France' } });

        const remaining = errorsShown();
        expect(remaining).not.toContain('Le dirigeant doit être majeur');
        // Il ne reste que les champs non remplis : email, adresse, code postal, ville (pays est prérempli « France »)
        expect(remaining.length).toBe(4);
        for (const ph of ['exemple@gmail.com', 'Entrez votre adresse (ex: 10 Rue de la Paix)', '31000', 'Toulouse']) {
            expect(screen.getByPlaceholderText(ph).className, ph).toContain('error');
        }
        expect(document.querySelector('input[type="date"]').className).not.toContain('error');
    });

    test('email : vide → « Requis », mal formé → « invalide », correct → aucune erreur', async () => {
        await goToCoordonnees();
        const email = screen.getByPlaceholderText('exemple@gmail.com');
        fireEvent.click(screen.getByText('Suivant'));
        expect(email.parentElement.querySelector('.field-error').textContent).toBe('Requis');

        // Vérification en direct : tant que la valeur est invalide le message reste (et se précise)…
        fireEvent.change(email, { target: { value: 'camille@' } });
        expect(email.parentElement.querySelector('.field-error').textContent).toMatch(/invalide/);
        // …et il disparaît dès que la valeur devient valide, sans cliquer sur « Suivant »
        fireEvent.change(email, { target: { value: 'camille.duran@gmail.com' } });
        expect(email.parentElement.querySelector('.field-error')).toBeNull();
        expect(email.className).not.toContain('error');
        fireEvent.click(screen.getByText('Suivant'));
        expect(email.parentElement.querySelector('.field-error')).toBeNull();
    });

    test('téléphone : 0612345678, 06 12 34 56 78, 06.12.34.56.78 et +33 6 12 34 56 78 sont acceptés', async () => {
        await goToCoordonnees();
        const tel = screen.getByPlaceholderText('06 XX XX XX XX');
        fireEvent.click(screen.getByText('Suivant'));
        expect(tel.parentElement.parentElement.querySelector('.field-error').textContent).toBe('Requis');
        // Incomplet : le message se précise au lieu de disparaître
        fireEvent.change(tel, { target: { value: '06 12' } });
        expect(tel.parentElement.parentElement.querySelector('.field-error').textContent).toMatch(/10 chiffres/);
        for (const typed of ['0612345678', '06 12 34 56 78', '06.12.34.56.78', '+33 6 12 34 56 78']) {
            fireEvent.change(tel, { target: { value: '' } });
            fireEvent.change(tel, { target: { value: typed } });
            expect(tel.value, typed).toBe('0612345678');
            expect(tel.parentElement.parentElement.querySelector('.field-error'), typed).toBeNull();
        }
    });

    test('les exemples grisés ne ressemblent plus à des valeurs saisies', async () => {
        await goToCoordonnees();
        expect(screen.queryByPlaceholderText('Duran')).toBeNull();
        expect(screen.queryByPlaceholderText('Camille')).toBeNull();
    });
});
