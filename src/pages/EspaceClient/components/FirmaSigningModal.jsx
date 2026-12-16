import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from '../../../i18n/LanguageContext';
import { FIRMA_SIGNING_ORIGIN, firmaSigningUrl } from '../../../../shared/firmaContract.js';

/** Sans « signing.loaded » 30 s après le chargement de l'iframe (Firma réessaie ~30 s), la page est considérée en échec. */
export const FIRMA_LOAD_TIMEOUT_MS = 30_000;
/** Filet de sécurité si l'iframe ne déclenche jamais « load » (réseau bloqué). */
export const FIRMA_MOUNT_TIMEOUT_MS = 45_000;
const HEADER_PX = 56;

const LINK_INVALID_CODES = new Set(['LINK_INVALID', 'NOT_SENT']);
const LOAD_FAILED_CODES = new Set(['LOAD_FAILED', 'NETWORK_ERROR']);

const frameHeight = () => {
    try {
        if (typeof CSS !== 'undefined' && CSS.supports?.('height', '100dvh')) return `calc(100dvh - ${HEADER_PX}px)`;
    } catch { /* navigateur ancien */ }
    return `calc(100vh - ${HEADER_PX}px)`;
};

const spinner = (
    <div aria-hidden="true" style={{
        width: '36px', height: '36px', border: '3px solid #bfdbfe', borderTopColor: '#1A56DB',
        borderRadius: '50%', animation: 'firmaSpin 0.8s linear infinite', margin: '0 auto 16px',
    }} />
);

const buttonBase = {
    minHeight: '44px', padding: '0 20px', borderRadius: '12px', fontWeight: 700, fontSize: '14px',
    cursor: 'pointer', maxWidth: '100%', boxSizing: 'border-box',
};
const primaryButton = { ...buttonBase, border: 'none', background: '#1A56DB', color: 'white' };
const secondaryButton = { ...buttonBase, border: '1px solid #CBD5E1', background: 'white', color: '#0F172A' };

/**
 * Page de signature Firma en plein écran (iframe). Le lien contient l'identifiant du signataire : c'est une clé
 * d'accès secrète, jamais journalisée ni affichée. L'événement « signing.completed » de l'iframe ne prouve rien :
 * l'espace client n'affiche « signé » qu'après la finalisation par le serveur.
 */
export default function FirmaSigningModal({ signerId, lang = 'fr', onCompleted, onClose, onRetryStart, finalizing = false }) {
    const { t } = useTranslation();
    const titleId = useId();
    const url = firmaSigningUrl(signerId, lang);
    const [frameKey, setFrameKey] = useState(0);
    // loading | loaded | completed | declined | linkInvalid | loadFailed | error
    const [status, setStatus] = useState('loading');
    const [errorCode, setErrorCode] = useState('');
    const statusRef = useRef('loading');
    const completedRef = useRef(false);
    const loadTimerRef = useRef(null);
    const mountTimerRef = useRef(null);
    const frameRef = useRef(null);
    const srcAssignedRef = useRef(false);
    const closeButtonRef = useRef(null);
    // Dernières fonctions reçues, sans relancer l'écoute (et donc l'iframe) à chaque rendu du parent.
    const callbacksRef = useRef({ onCompleted, onClose, onRetryStart });
    useEffect(() => {
        callbacksRef.current = { onCompleted, onClose, onRetryStart };
    }, [onCompleted, onClose, onRetryStart]);

    const changeStatus = useCallback((next) => {
        statusRef.current = next;
        setStatus(next);
    }, []);

    const clearTimers = useCallback(() => {
        clearTimeout(loadTimerRef.current);
        clearTimeout(mountTimerRef.current);
        loadTimerRef.current = null;
        mountTimerRef.current = null;
    }, []);

    const failLoading = useCallback(() => {
        if (statusRef.current === 'loading') changeStatus('loadFailed');
    }, [changeStatus]);

    // Un nouveau signataire (nouvelle demande) : la signature n'est pas encore faite.
    useEffect(() => {
        completedRef.current = false;
    }, [signerId]);

    // Écoute des messages AVANT de donner son adresse à l'iframe : aucun événement ne peut être manqué.
    useEffect(() => {
        if (!url) return undefined;
        const onMessage = (event) => {
            if (event.origin !== FIRMA_SIGNING_ORIGIN) return;
            const data = event.data;
            if (!data || typeof data !== 'object' || data.source !== 'firma-signing') return;
            if (data.signingUserId && data.signingUserId !== signerId) return;
            switch (data.type) {
                case 'signing.loaded':
                case 'signing.started':
                    clearTimers();
                    if (statusRef.current === 'loading' || statusRef.current === 'loadFailed') changeStatus('loaded');
                    break;
                case 'signing.completed':
                    clearTimers();
                    if (completedRef.current) return;
                    completedRef.current = true;
                    changeStatus('completed');
                    callbacksRef.current.onCompleted?.();
                    break;
                case 'signing.declined':
                    clearTimers();
                    if (!completedRef.current) changeStatus('declined');
                    break;
                case 'signing.error': {
                    clearTimers();
                    if (completedRef.current) return;
                    const code = String(data.code || '').toUpperCase();
                    if (LINK_INVALID_CODES.has(code)) {
                        changeStatus('linkInvalid');
                    } else if (LOAD_FAILED_CODES.has(code)) {
                        changeStatus('loadFailed');
                    } else {
                        setErrorCode(/^[A-Z0-9_]{1,40}$/.test(code) ? code : 'UNKNOWN');
                        changeStatus('error');
                    }
                    break;
                }
                default:
                    break;
            }
        };
        window.addEventListener('message', onMessage);
        // L'iframe est rendue sans adresse : elle ne la reçoit qu'ici, une fois l'écoute en place.
        if (frameRef.current) {
            srcAssignedRef.current = true;
            frameRef.current.src = url;
        }
        mountTimerRef.current = setTimeout(failLoading, FIRMA_MOUNT_TIMEOUT_MS);
        return () => {
            window.removeEventListener('message', onMessage);
            srcAssignedRef.current = false;
            clearTimers();
        };
    }, [url, signerId, frameKey, changeStatus, clearTimers, failLoading]);

    // Plein écran : la page derrière ne défile plus ; Échap ferme.
    useEffect(() => {
        const previousOverflow = document.body.style.overflow;
        document.body.style.overflow = 'hidden';
        const onKeyDown = (event) => {
            if (event.key === 'Escape') callbacksRef.current.onClose?.();
        };
        document.addEventListener('keydown', onKeyDown);
        closeButtonRef.current?.focus?.();
        return () => {
            document.body.style.overflow = previousOverflow;
            document.removeEventListener('keydown', onKeyDown);
        };
    }, []);

    const handleFrameLoad = () => {
        // « load » d'une iframe encore vide (about:blank) : sans intérêt.
        if (!srcAssignedRef.current || statusRef.current !== 'loading') return;
        clearTimeout(mountTimerRef.current);
        mountTimerRef.current = null;
        clearTimeout(loadTimerRef.current);
        loadTimerRef.current = setTimeout(failLoading, FIRMA_LOAD_TIMEOUT_MS);
    };

    /** Recharge l'iframe : nouvelle iframe vide, qui reçoit son adresse après la nouvelle écoute. */
    const reloadFrame = () => {
        clearTimers();
        setErrorCode('');
        changeStatus('loading');
        setFrameKey((k) => k + 1);
    };

    const shownStatus = url ? status : 'linkInvalid';
    const showFinalizing = finalizing || shownStatus === 'completed';
    let panel = null;
    if (showFinalizing) {
        panel = (
            <div role="status" aria-live="polite">
                {spinner}
                <p style={{ margin: 0, fontWeight: 700, color: '#0F172A', fontSize: '15px', lineHeight: 1.5 }}>{t('espaceClient.docs.firmaFinalizing')}</p>
            </div>
        );
    } else if (shownStatus === 'loading') {
        panel = (
            <div role="status" aria-live="polite">
                {spinner}
                <p style={{ margin: 0, fontWeight: 600, color: '#1E3A8A', fontSize: '14px', lineHeight: 1.5 }}>{t('espaceClient.docs.firmaLoading')}</p>
            </div>
        );
    } else if (shownStatus !== 'loaded') {
        const message = shownStatus === 'declined'
            ? t('espaceClient.docs.firmaDeclined')
            : shownStatus === 'linkInvalid'
                ? t('espaceClient.docs.firmaLinkInvalid')
                : shownStatus === 'loadFailed'
                    ? t('espaceClient.docs.firmaLoadFailed')
                    : t('espaceClient.docs.firmaSignError').replace('{code}', errorCode || 'UNKNOWN');
        const onRetry = shownStatus === 'linkInvalid' ? () => callbacksRef.current.onRetryStart?.() : reloadFrame;
        panel = (
            <div role="alert">
                <p style={{ margin: '0 0 20px', fontWeight: 600, color: shownStatus === 'declined' ? '#0F172A' : '#B91C1C', fontSize: '15px', lineHeight: 1.55 }}>{message}</p>
                <div style={{ display: 'flex', gap: '10px', justifyContent: 'center', flexWrap: 'wrap' }}>
                    {shownStatus !== 'declined' && (
                        <button type="button" onClick={onRetry} style={primaryButton}>{t('espaceClient.docs.firmaRetry')}</button>
                    )}
                    <button type="button" onClick={() => callbacksRef.current.onClose?.()} style={secondaryButton}>{t('espaceClient.docs.firmaClose')}</button>
                </div>
            </div>
        );
    }

    return createPortal(
        <div
            role="dialog"
            aria-modal="true"
            aria-labelledby={titleId}
            data-testid="firma-signing-modal"
            style={{
                position: 'fixed', top: 0, right: 0, bottom: 0, left: 0, zIndex: 99999, background: '#FFFFFF',
                display: 'flex', flexDirection: 'column', width: '100%', maxWidth: '100vw', overflow: 'hidden',
            }}
        >
            <div style={{
                height: `${HEADER_PX}px`, flex: `0 0 ${HEADER_PX}px`, display: 'flex', alignItems: 'center',
                justifyContent: 'space-between', gap: '12px', padding: '0 8px 0 16px', boxSizing: 'border-box',
                borderBottom: '1px solid #E2E8F0', background: '#F8FAFC', minWidth: 0,
            }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0, color: '#1A56DB' }}>
                    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ width: 20, height: 20, flex: '0 0 20px' }}>
                        <rect x="4" y="11" width="16" height="10" rx="2" />
                        <path d="M8 11V7a4 4 0 0 1 8 0v4" />
                    </svg>
                    <h2 id={titleId} style={{ margin: 0, fontSize: '16px', fontWeight: 800, color: '#0F172A', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {t('espaceClient.docs.firmaModalTitle')}
                    </h2>
                </div>
                <button
                    ref={closeButtonRef}
                    type="button"
                    onClick={() => callbacksRef.current.onClose?.()}
                    aria-label={t('espaceClient.docs.firmaClose')}
                    style={{
                        width: '44px', height: '44px', flex: '0 0 44px', display: 'flex', alignItems: 'center', justifyContent: 'center',
                        border: 'none', borderRadius: '12px', background: 'transparent', color: '#475569', cursor: 'pointer', padding: 0,
                    }}
                >
                    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" style={{ width: 22, height: 22 }}>
                        <line x1="6" y1="6" x2="18" y2="18" />
                        <line x1="18" y1="6" x2="6" y2="18" />
                    </svg>
                </button>
            </div>
            <div style={{ position: 'relative', flex: '1 1 auto', minHeight: 0, width: '100%', overflow: 'hidden' }}>
                {url && (
                    <iframe
                        key={frameKey}
                        ref={frameRef}
                        title={t('espaceClient.docs.firmaIframeTitle')}
                        allow="clipboard-write"
                        onLoad={handleFrameLoad}
                        style={{ width: '100%', height: frameHeight(), border: 0, display: 'block' }}
                    />
                )}
                {panel && (
                    <div style={{
                        position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, background: '#FFFFFF',
                        display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '24px 16px',
                        boxSizing: 'border-box', textAlign: 'center', overflowY: 'auto',
                    }}>
                        <div style={{ maxWidth: '420px', width: '100%' }}>{panel}</div>
                    </div>
                )}
            </div>
            <style>{'@keyframes firmaSpin { to { transform: rotate(360deg); } }'}</style>
        </div>,
        document.body
    );
}
