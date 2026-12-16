// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';

vi.mock('../src/i18n/detectLanguage', () => ({ detectLanguageFromIP: vi.fn().mockResolvedValue(null) }));

import { render, screen, fireEvent, act, cleanup } from '@testing-library/react';
import { LanguageProvider } from '../src/i18n/LanguageContext';
import FirmaSigningModal, { FIRMA_LOAD_TIMEOUT_MS, FIRMA_MOUNT_TIMEOUT_MS } from '../src/pages/EspaceClient/components/FirmaSigningModal.jsx';
import docs from '../src/i18n/espaceClient/docs.js';

const fr = docs.fr;
const SIGNER = '3f1c2a4b-1234-4abc-9def-0123456789ab';
const OTHER_SIGNER = '9a8b7c6d-1234-4abc-9def-0123456789ab';
const ORIGIN = 'https://app.firma.dev';

function post(data, origin = ORIGIN) {
    act(() => {
        window.dispatchEvent(new MessageEvent('message', { origin, data }));
    });
}

const firmaEvent = (type, extra = {}) => ({ source: 'firma-signing', type, signingUserId: SIGNER, timestamp: '2026-12-16T10:00:00Z', ...extra });

function renderModal(props = {}) {
    const handlers = { onCompleted: vi.fn(), onClose: vi.fn(), onRetryStart: vi.fn() };
    const utils = render(
        <LanguageProvider>
            <FirmaSigningModal signerId={SIGNER} lang="fr" {...handlers} {...props} />
        </LanguageProvider>
    );
    return { ...utils, ...handlers };
}

const iframe = () => document.querySelector('iframe');

describe('FirmaSigningModal (page de signature Firma en plein écran)', () => {
    beforeEach(() => {
        window.localStorage.setItem('dpc_lang', 'fr');
        document.body.style.overflow = '';
        // happy-dom ne charge pas l'iframe (aucun appel réseau vers Firma pendant les tests) et le signale : bruit attendu.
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

    it('iframe pointée sur la page Firma du signataire, adresse donnée APRÈS l’écoute des messages', () => {
        const srcWhenListening = [];
        const realAdd = window.addEventListener.bind(window);
        vi.spyOn(window, 'addEventListener').mockImplementation((type, listener, options) => {
            if (type === 'message') srcWhenListening.push(document.querySelector('iframe')?.getAttribute('src') ?? null);
            return realAdd(type, listener, options);
        });
        renderModal();
        expect(srcWhenListening).toEqual([null]);
        expect(iframe().getAttribute('src')).toBe(`https://app.firma.dev/signing/${SIGNER}?lang=fr`);
        expect(iframe().getAttribute('title')).toBe(fr.firmaIframeTitle);
        expect(iframe().getAttribute('allow')).toBe('clipboard-write');
        const dialog = screen.getByRole('dialog');
        expect(dialog.getAttribute('aria-modal')).toBe('true');
        expect(screen.getByText(fr.firmaModalTitle)).toBeInTheDocument();
        expect(screen.getByText(fr.firmaLoading)).toBeInTheDocument();
    });

    it('langue de la page : en / ru transmis, langue inconnue → fr', () => {
        renderModal({ lang: 'en' });
        expect(iframe().getAttribute('src')).toBe(`https://app.firma.dev/signing/${SIGNER}?lang=en`);
        cleanup();
        renderModal({ lang: 'de' });
        expect(iframe().getAttribute('src')).toBe(`https://app.firma.dev/signing/${SIGNER}?lang=fr`);
    });

    it('identifiant de signataire invalide : pas d’iframe, lien invalide + Réessayer', () => {
        const { onRetryStart } = renderModal({ signerId: 'pas-un-uuid' });
        expect(iframe()).toBeNull();
        expect(screen.getByText(fr.firmaLinkInvalid)).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: fr.firmaRetry }));
        expect(onRetryStart).toHaveBeenCalledTimes(1);
    });

    it('messages ignorés : mauvaise origine, mauvaise source, autre signataire, données vides', () => {
        const { onCompleted } = renderModal();
        post(firmaEvent('signing.completed'), 'https://evil.example');
        post(firmaEvent('signing.completed'), 'https://app.firma.dev.evil.example');
        post({ ...firmaEvent('signing.completed'), source: 'autre' });
        post(firmaEvent('signing.completed', { signingUserId: OTHER_SIGNER }));
        post(null);
        post('signing.completed');
        expect(onCompleted).not.toHaveBeenCalled();
        expect(screen.getByText(fr.firmaLoading)).toBeInTheDocument();
    });

    it('signing.completed → onCompleted une seule fois (même posté deux fois) + « Finalisation… »', () => {
        const { onCompleted } = renderModal();
        post(firmaEvent('signing.loaded', { totalFields: 5 }));
        expect(screen.queryByText(fr.firmaLoading)).toBeNull();
        post(firmaEvent('signing.completed'));
        post(firmaEvent('signing.completed'));
        expect(onCompleted).toHaveBeenCalledTimes(1);
        expect(screen.getByText(fr.firmaFinalizing)).toBeInTheDocument();
    });

    it('signing.completed sans signingUserId accepté (champ facultatif)', () => {
        const { onCompleted } = renderModal();
        post({ source: 'firma-signing', type: 'signing.completed' });
        expect(onCompleted).toHaveBeenCalledTimes(1);
    });

    it('signing.loaded annule le délai : aucun échec affiché après 30 s', () => {
        vi.useFakeTimers();
        renderModal();
        fireEvent.load(iframe());
        post(firmaEvent('signing.loaded'));
        act(() => { vi.advanceTimersByTime(FIRMA_MOUNT_TIMEOUT_MS + FIRMA_LOAD_TIMEOUT_MS); });
        expect(screen.queryByText(fr.firmaLoadFailed)).toBeNull();
        expect(screen.queryByText(fr.firmaLoading)).toBeNull();
    });

    it('pas de signing.loaded 30 s après le chargement de l’iframe → échec + Réessayer recharge l’iframe', () => {
        vi.useFakeTimers();
        renderModal();
        fireEvent.load(iframe());
        act(() => { vi.advanceTimersByTime(FIRMA_LOAD_TIMEOUT_MS - 1000); });
        expect(screen.queryByText(fr.firmaLoadFailed)).toBeNull();
        act(() => { vi.advanceTimersByTime(1000); });
        expect(screen.getByText(fr.firmaLoadFailed)).toBeInTheDocument();
        expect(screen.getAllByRole('button', { name: fr.firmaClose }).length).toBeGreaterThan(0);
        const before = iframe();
        fireEvent.click(screen.getByRole('button', { name: fr.firmaRetry }));
        expect(iframe()).not.toBe(before);
        expect(iframe().getAttribute('src')).toBe(`https://app.firma.dev/signing/${SIGNER}?lang=fr`);
        expect(screen.getByText(fr.firmaLoading)).toBeInTheDocument();
    });

    it('iframe qui ne se charge jamais → échec 45 s après l’ouverture', () => {
        vi.useFakeTimers();
        renderModal();
        act(() => { vi.advanceTimersByTime(FIRMA_MOUNT_TIMEOUT_MS - 1000); });
        expect(screen.queryByText(fr.firmaLoadFailed)).toBeNull();
        act(() => { vi.advanceTimersByTime(1000); });
        expect(screen.getByText(fr.firmaLoadFailed)).toBeInTheDocument();
    });

    it('LINK_INVALID / NOT_SENT → lien invalide, Réessayer demande un nouveau lien (onRetryStart)', () => {
        const { onRetryStart } = renderModal();
        post(firmaEvent('signing.error', { code: 'LINK_INVALID', error: 'Lien invalide' }));
        expect(screen.getByText(fr.firmaLinkInvalid)).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: fr.firmaRetry }));
        expect(onRetryStart).toHaveBeenCalledTimes(1);
        cleanup();
        const second = renderModal();
        post(firmaEvent('signing.error', { code: 'NOT_SENT' }));
        fireEvent.click(screen.getByRole('button', { name: fr.firmaRetry }));
        expect(second.onRetryStart).toHaveBeenCalledTimes(1);
    });

    it('LOAD_FAILED / NETWORK_ERROR → page muette + Réessayer (rechargement, pas de nouvelle demande)', () => {
        const { onRetryStart } = renderModal();
        post(firmaEvent('signing.error', { code: 'NETWORK_ERROR' }));
        expect(screen.getByText(fr.firmaLoadFailed)).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: fr.firmaRetry }));
        expect(onRetryStart).not.toHaveBeenCalled();
        expect(screen.getByText(fr.firmaLoading)).toBeInTheDocument();
    });

    it('autre erreur → message avec le code ; code non conforme remplacé', () => {
        renderModal();
        post(firmaEvent('signing.error', { code: 'SAVE_FAILED' }));
        expect(screen.getByText(fr.firmaSignError.replace('{code}', 'SAVE_FAILED'))).toBeInTheDocument();
        expect(screen.getByRole('button', { name: fr.firmaRetry })).toBeInTheDocument();
        post(firmaEvent('signing.error', { code: '<img src=x onerror=alert(1)>' }));
        expect(screen.getByText(fr.firmaSignError.replace('{code}', 'UNKNOWN'))).toBeInTheDocument();
    });

    it('refus de signer → message, sans Réessayer', () => {
        renderModal();
        post(firmaEvent('signing.declined', { reason: 'non' }));
        expect(screen.getByText(fr.firmaDeclined)).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: fr.firmaRetry })).toBeNull();
    });

    it('Échap et bouton Fermer (≥ 40 px) → onClose ; défilement de la page bloqué puis rétabli', () => {
        document.body.style.overflow = 'auto';
        const { onClose, unmount } = renderModal();
        expect(document.body.style.overflow).toBe('hidden');
        fireEvent.keyDown(document, { key: 'Escape' });
        expect(onClose).toHaveBeenCalledTimes(1);
        const close = screen.getByRole('button', { name: fr.firmaClose });
        expect(parseInt(close.style.width, 10)).toBeGreaterThanOrEqual(40);
        expect(parseInt(close.style.height, 10)).toBeGreaterThanOrEqual(40);
        fireEvent.click(close);
        expect(onClose).toHaveBeenCalledTimes(2);
        unmount();
        expect(document.body.style.overflow).toBe('auto');
    });

    it('écoute retirée à la fermeture : plus aucun message traité', () => {
        const { onCompleted, unmount } = renderModal();
        unmount();
        post(firmaEvent('signing.completed'));
        expect(onCompleted).not.toHaveBeenCalled();
    });

    it('finalisation en cours (prop) → message de finalisation', () => {
        renderModal({ finalizing: true });
        expect(screen.getByText(fr.firmaFinalizing)).toBeInTheDocument();
    });

    it('le lien du signataire n’apparaît dans aucun texte visible', () => {
        renderModal();
        expect(document.body.textContent).not.toContain(SIGNER);
    });
});
