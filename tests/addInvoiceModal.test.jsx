import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import AddInvoiceModal from '../src/pages/Admin/components/AddInvoiceModal';

describe('Admin : fenêtre « Ajouter une facture » (remplace les prompt() du navigateur)', () => {
    it('préremplit le montant au format français et envoie montant + date', async () => {
        const onSubmit = vi.fn(async () => {});
        render(<AddInvoiceModal defaultAmount="28.80" clientLabel="ACME" onCancel={vi.fn()} onSubmit={onSubmit} />);

        const amount = screen.getByLabelText('Montant TTC (€)');
        expect(amount.value).toBe('28,80');
        fireEvent.change(screen.getByLabelText('Date du règlement'), { target: { value: '2026-11-06' } });
        // Mensuel par défaut : à jour un mois après le règlement ; mode de règlement = virement.
        expect(screen.getByLabelText("Client à jour jusqu'au").value).toBe('2026-12-06');
        fireEvent.click(screen.getByRole('button', { name: 'Enregistrer le règlement' }));

        await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ amount: 28.8, date: '2026-11-06', method: 'Virement bancaire', coveredUntil: '2026-12-06' }));
    });

    it('refuse un montant nul ou illisible, avec un message, sans rien envoyer', async () => {
        const onSubmit = vi.fn();
        render(<AddInvoiceModal defaultAmount="28.80" onCancel={vi.fn()} onSubmit={onSubmit} />);

        for (const bad of ['0', 'abc', '-5']) {
            fireEvent.change(screen.getByLabelText('Montant TTC (€)'), { target: { value: bad } });
            fireEvent.click(screen.getByRole('button', { name: 'Enregistrer le règlement' }));
            expect(await screen.findByRole('alert')).toHaveTextContent('montant TTC supérieur à 0');
        }
        expect(onSubmit).not.toHaveBeenCalled();
    });

    it('signale un montant inhabituel (faute de frappe probable)', async () => {
        const onSubmit = vi.fn();
        render(<AddInvoiceModal defaultAmount="28.80" onCancel={vi.fn()} onSubmit={onSubmit} />);
        fireEvent.change(screen.getByLabelText('Montant TTC (€)'), { target: { value: '28800' } });
        fireEvent.click(screen.getByRole('button', { name: 'Enregistrer le règlement' }));
        expect(await screen.findByRole('alert')).toHaveTextContent('Montant inhabituel');
        expect(onSubmit).not.toHaveBeenCalled();
    });

    it('abonnement annuel : couvert 12 mois, modifiable ; période antérieure au règlement refusée', async () => {
        const onSubmit = vi.fn(async () => {});
        render(<AddInvoiceModal defaultAmount="276.48" frequence="annuel" onCancel={vi.fn()} onSubmit={onSubmit} />);
        fireEvent.change(screen.getByLabelText('Date du règlement'), { target: { value: '2026-11-20' } });
        expect(screen.getByLabelText("Client à jour jusqu'au").value).toBe('2027-11-20');
        fireEvent.change(screen.getByLabelText('Mode de règlement'), { target: { value: 'Chèque' } });
        fireEvent.change(screen.getByLabelText("Client à jour jusqu'au"), { target: { value: '2026-01-01' } });
        fireEvent.click(screen.getByRole('button', { name: 'Enregistrer le règlement' }));
        // Bloqué par la validation native du champ date (min = date du règlement) ; rien n'est envoyé.
        await new Promise((r) => setTimeout(r, 20));
        expect(onSubmit).not.toHaveBeenCalled();
        fireEvent.change(screen.getByLabelText("Client à jour jusqu'au"), { target: { value: '2027-12-31' } });
        fireEvent.click(screen.getByRole('button', { name: 'Enregistrer le règlement' }));
        await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ amount: 276.48, date: '2026-11-20', method: 'Chèque', coveredUntil: '2027-12-31' }));
    });

    it('Annuler ferme sans rien envoyer', () => {
        const onCancel = vi.fn();
        const onSubmit = vi.fn();
        render(<AddInvoiceModal defaultAmount="16" onCancel={onCancel} onSubmit={onSubmit} />);
        fireEvent.click(screen.getByRole('button', { name: 'Annuler' }));
        expect(onCancel).toHaveBeenCalled();
        expect(onSubmit).not.toHaveBeenCalled();
    });
});
