// @vitest-environment happy-dom
/** Relecture du 16/12 : une seule règle « 1er paiement encaissé » sur tous les écrans du client. */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup } from '@testing-library/react';

vi.mock('../src/i18n/detectLanguage', () => ({ detectLanguageFromIP: vi.fn().mockResolvedValue(null) }));
vi.mock('../src/services/adminDataService', () => ({ adminDataService: { updateClientExtraInfo: vi.fn(), createStripePortalSession: vi.fn() } }));
import { LanguageProvider } from '../src/i18n/LanguageContext';
import { DialogProvider } from '../src/components/AppDialog/DialogProvider';
import MoyenPaiement from '../src/pages/EspaceClient/components/MoyenPaiement.jsx';
import Abonnement from '../src/pages/EspaceClient/components/Abonnement.jsx';

const wrap = (node) => render(<LanguageProvider><DialogProvider>{node}</DialogProvider></LanguageProvider>);
const client = (extra, more = {}) => ({ id: 'c1', email: 'a@b.fr', plan: 'Essentiel', status: 'actif', since: '2026-12-01', extra_info: JSON.stringify({ grille_tarifaire: '2026-11', ...extra }), ...more });

beforeEach(() => {
    cleanup();
    try { localStorage.setItem('dpc_lang', 'fr'); } catch { /* */ }
    global.fetch = vi.fn(async () => ({ ok: true, json: async () => ({}) }));
});

describe('Moyen de paiement', () => {
    it('dossier admin non payé : bandeau + lien « Régler mon premier paiement »', () => {
        wrap(<MoyenPaiement clientData={client({ payment_status: 'pending', payment_token: 'tok_1' })} setClientData={() => {}} />);
        expect(screen.getByTestId('first-payment-banner')).toBeTruthy();
        expect(screen.getByTestId('first-payment-link').getAttribute('href')).toBe('/api/pay?token=tok_1');
    });
    it('même dossier réglé par virement (saisi par l’admin) : plus aucun appel à payer', () => {
        wrap(<MoyenPaiement clientData={client({ payment_status: 'pending', payment_token: 'tok_1', manual_paid_at: '2026-12-02', manual_paid_until: '2027-01-02' })} setClientData={() => {}} />);
        expect(screen.queryByTestId('first-payment-banner')).toBeNull();
        expect(screen.queryByTestId('first-payment-link')).toBeNull();
    });
    it('dossier validé dont la banque demande une confirmation : bandeau + lien de confirmation', () => {
        wrap(<MoyenPaiement clientData={client({ payment_status: 'card_saved', stripe_subscription_id: 'sub_1', payment_action_url: 'https://invoice.stripe.com/i/x' })} setClientData={() => {}} />);
        expect(screen.getByTestId('confirm-payment-banner')).toBeTruthy();
        expect(screen.getByTestId('confirm-payment-link').getAttribute('href')).toBe('https://invoice.stripe.com/i/x');
    });
});

describe('Mon abonnement', () => {
    it('dossier admin non payé : pas « en cours de validation », échéance « après votre premier paiement »', () => {
        wrap(<Abonnement clientData={client({ payment_status: 'pending' })} setClientData={() => {}} />);
        expect(screen.queryByText('Dossier en cours de validation')).toBeNull();
        expect(screen.getByText('Après votre premier paiement')).toBeTruthy();
    });
    it('ancienne inscription déjà payée en attente de validation : dates normales (pas « 1er prélèvement à la validation »)', () => {
        wrap(<Abonnement clientData={client({ paid_at: '2026-12-01T10:00:00Z', stripe_session_id: 'cs_1' }, { status: 'en_attente_validation', isTemporary: true })} setClientData={() => {}} />);
        expect(screen.queryByText('1er prélèvement à la validation de votre dossier')).toBeNull();
    });
});
