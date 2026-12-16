// @vitest-environment happy-dom
import { describe, it, expect, vi } from 'vitest';
import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';

vi.mock('../src/i18n/detectLanguage', () => ({ detectLanguageFromIP: vi.fn().mockResolvedValue(null) }));
import { LanguageProvider } from '../src/i18n/LanguageContext';
import BottomNav from '../src/pages/EspaceClient/components/BottomNav.jsx';

describe('Barre mobile en bas de l’espace client (audit 3.5)', () => {
    it('4 accès : Tableau de bord, Courrier (badge non lus), Documents (pastille), Menu', () => {
        try { localStorage.setItem('dpc_lang', 'fr'); } catch { /* */ }
        const onSelect = vi.fn(); const onOpenMenu = vi.fn();
        render(<LanguageProvider><BottomNav activeTab="mail" onSelect={onSelect} onOpenMenu={onOpenMenu} unreadMail={3} docsAlert /></LanguageProvider>);
        const nav = screen.getByRole('navigation');
        const buttons = nav.querySelectorAll('button');
        expect(buttons).toHaveLength(4);
        expect(nav.querySelector('.ec-bottom-nav-badge').textContent).toBe('3');
        expect(nav.querySelector('.ec-bottom-nav-dot')).not.toBeNull();
        expect(buttons[1].getAttribute('aria-current')).toBe('page');
        fireEvent.click(buttons[2]);
        expect(onSelect).toHaveBeenCalledWith('docs');
        fireEvent.click(buttons[3]);
        expect(onOpenMenu).toHaveBeenCalled();
    });
});
