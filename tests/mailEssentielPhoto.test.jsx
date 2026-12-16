// @vitest-environment happy-dom
import { describe, it, expect, vi } from 'vitest';
import React from 'react';
import { render, screen, cleanup } from '@testing-library/react';

vi.mock('../src/i18n/detectLanguage', () => ({ detectLanguageFromIP: vi.fn().mockResolvedValue(null) }));
vi.mock('../src/services/adminDataService', () => ({ adminDataService: { getClientReexpeditions: vi.fn().mockResolvedValue([]), addReexpeditionRequest: vi.fn(), addMessage: vi.fn() } }));
import { LanguageProvider } from '../src/i18n/LanguageContext';
import { DialogProvider } from '../src/components/AppDialog/DialogProvider';
import Mail from '../src/pages/EspaceClient/components/Mail.jsx';

const mail = [{ id: 'm1', date: '2026-12-15', from: 'URSSAF', type: 'Lettre', status: 'non lu', preview: 'https://res.cloudinary.com/demo/enveloppe.jpg' }];
const renderFor = (plan, extra) => { try { localStorage.setItem('dpc_lang', 'fr'); } catch { /* */ } return render(
    <LanguageProvider><DialogProvider>
        <Mail clientData={{ id: 'c1', email: 'a@b.fr', plan, since: '2026-11-06', extra_info: JSON.stringify(extra) }} mail={mail} onMailRead={() => {}} setActiveTab={() => {}} />
    </DialogProvider></LanguageProvider>,
); };

describe('Boîte aux lettres : Essentiel = photo de l’enveloppe, pas « scan PDF » (audit 3.3)', () => {
    it('Essentiel : « Voir la photo de l’enveloppe » ; Confort : « Consulter le scan PDF »', () => {
        renderFor('Essentiel', { grille_tarifaire: '2026-11' });
        expect(screen.getByText("Voir la photo de l'enveloppe")).toBeTruthy();
        expect(screen.queryByText('Consulter le scan PDF')).toBeNull();
        cleanup();
        renderFor('Confort', { grille_tarifaire: '2026-11' });
        expect(screen.getByText('Consulter le scan PDF')).toBeTruthy();
    });
});

describe('Aide & Support : numéro cliquable (audit 3.4)', () => {
    it('le 09 60 39 69 07 est un lien tel:', async () => {
        const { default: Aide } = await import('../src/pages/EspaceClient/components/Aide.jsx');
        render(<LanguageProvider><DialogProvider><Aide setActiveTab={() => {}} /></DialogProvider></LanguageProvider>);
        const link = screen.getByTestId('help-phone');
        expect(link.textContent).toBe('09 60 39 69 07');
        expect(link.getAttribute('href')).toBe('tel:+33960396907');
    });
});

describe('Pastilles du menu (audit 3.1)', () => {
    it('document à déposer et paiement échoué', async () => {
        const { navAlerts } = await import('../src/pages/EspaceClient/navAlerts.js');
        const pendingNoDocs = { status: 'en_attente_validation', extra_info: JSON.stringify({ payment_status: 'card_saved' }) };
        expect(navAlerts(pendingNoDocs, [])).toEqual({ docs: true, payment: false });
        expect(navAlerts(pendingNoDocs, [{ name: "Pièce d'identité.png" }, { name: 'Justificatif de domicile.pdf' }]).docs).toBe(false);
        const active = { status: 'actif', extra_info: JSON.stringify({ statutsUrl: 'https://res.cloudinary.com/s.pdf', kbisUrl: 'https://res.cloudinary.com/k.pdf' }) };
        expect(navAlerts(active, [])).toEqual({ docs: false, payment: false });
        expect(navAlerts({ ...active, status: 'impayé' }, []).payment).toBe(true);
        expect(navAlerts({ status: 'en_attente_validation', extra_info: JSON.stringify({ payment_status: 'card_saved', card_declined_at: '2026-12-15T10:00:00Z' }) }, []).payment).toBe(true);
        const toDeposit = { status: 'actif', extra_info: JSON.stringify({ statutsUrl: 'https://res.cloudinary.com/s.pdf', kbisUrl: 'https://res.cloudinary.com/k.pdf', procurationSigned: true, procurationData: { flow: 'depot-la-poste' } }) };
        expect(navAlerts(toDeposit, []).docs).toBe(true);
        expect(navAlerts(null)).toEqual({ docs: false, payment: false });
    });
});
