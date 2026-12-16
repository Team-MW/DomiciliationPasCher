// @vitest-environment happy-dom
import { describe, it, expect, vi } from 'vitest';
import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';

vi.mock('../src/i18n/detectLanguage', () => ({ detectLanguageFromIP: vi.fn().mockResolvedValue(null) }));
const sync = vi.hoisted(() => ({ resolve: null }));
vi.mock('../src/services/adminDataService', () => ({
    adminDataService: {
        syncStripePayments: vi.fn(() => new Promise((r) => { sync.resolve = r; })),
        getPayments: vi.fn(async () => []),
        updateClientExtraInfo: vi.fn(),
        updateClientStatus: vi.fn(),
    },
}));
import { LanguageProvider } from '../src/i18n/LanguageContext';
import Factures from '../src/pages/EspaceClient/components/Factures.jsx';

const client = { id: 'c_cache', email: 'a@b.fr', plan: 'Confort', status: 'actif', since: '2026-01-01', extra_info: JSON.stringify({ stripe_customer_id: 'cus_1' }) };
const invoice = (id, amount) => ({ id, invoice_ref: `STRIPE-${id}`, date: '2026-12-01', amount, status: 'payé', invoice_pdf: `https://pay.stripe.com/${id}.pdf` });

describe('Factures : affichées tout de suite depuis le cache de l’onglet, puis mises à jour (audit 3.3)', () => {
    it('cache présent : la facture s’affiche pendant la synchro Stripe, puis la liste à jour la remplace', async () => {
        try { localStorage.setItem('dpc_lang', 'fr'); } catch { /* */ }
        sessionStorage.setItem('dpc_invoices_c_cache', JSON.stringify([invoice('in_old', '28.80')]));
        render(<LanguageProvider><Factures clientData={client} setClientData={() => {}} /></LanguageProvider>);
        expect(screen.getByText('STRIPE-in_old')).toBeTruthy();
        sync.resolve({ payments: [invoice('in_new', '28.80'), invoice('in_old', '28.80')] });
        await waitFor(() => expect(screen.getByText('STRIPE-in_new')).toBeTruthy());
        expect(JSON.parse(sessionStorage.getItem('dpc_invoices_c_cache')).map((p) => p.id)).toEqual(['in_new', 'in_old']);
    });
});
