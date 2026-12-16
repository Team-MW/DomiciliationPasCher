import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Icons } from './Icons';
import { getFirmaState, restartFirmaSignature, finalizeFirmaSignature, downloadFirmaSignedContract } from '../../../utils/firmaApi';
import { parseExtraInfo } from '../../../utils/contractLegalFields';
import { hasSignedContract } from '../../../../shared/contract.js';
import { isFirmaSignedContract } from '../../../../shared/firmaContract.js';

/**
 * Fiche admin : état de la signature Firma du contrat (cadre « STATUT SIGNATURE ÉLECTRONIQUE »).
 * L'état vient de GET /api/firma-signature (base uniquement). Actions : nouvelle demande (1 crédit Firma),
 * relance de l'archivage du PDF scellé, téléchargement du PDF scellé. Pas de file « à contresigner » :
 * le sceau d'organisation est appliqué automatiquement par Firma.
 * Contrat signé avec l'ancien système : aucun appel, aucun affichage (l'écran reste celui d'avant).
 */

const PARIS = 'Europe/Paris';
const toDate = (iso) => {
    if (!iso) return null;
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? null : d;
};
const formatDay = (iso) => {
    const d = toDate(iso);
    return d ? d.toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric', timeZone: PARIS }) : '—';
};
const formatTime = (iso) => {
    const d = toDate(iso);
    return d ? d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', timeZone: PARIS }) : '—';
};

const SEAL_MISSING_TEXT = 'Signature Firma indisponible : aucun sceau d’organisation par défaut dans l’espace Firma « CASSIN LUDOVIC ». Créez-le (Settings > Organization Seals), puis rechargez.';
const TEST_KEY_IN_PRODUCTION_TEXT = 'Clé Firma de test installée en production : signature désactivée.';
const FIRMA_DOWN_TEXT = 'Firma ne répond pas pour le moment (lecture du sceau impossible) : la signature reprendra d’elle-même. Rechargez dans quelques minutes.';
const VOIDED_TEXT = 'Signature faite avec la clé de TEST (sans valeur juridique) : retirée du dossier, le client doit signer à nouveau.';
const INVALID_KEY_TEXT = 'Clé Firma invalide (variable FIRMA_API_KEY) : signature Firma désactivée.';
const RESTART_CONFIRM_TEXT = 'Annuler la demande en cours et en créer une nouvelle ? Cela consomme 1 crédit Firma.';
const FINALIZE_TERMINAL = { expired: 'expirée', declined: 'refusée par le client', cancelled: 'annulée' };

/** État Firma du dossier, sans jamais lever (getFirmaState ne lève pas, mais on reste prudent). */
async function readFirmaState(clientId) {
    try {
        return (await getFirmaState(clientId)) || { available: false, ready: false, error: 'EMPTY_RESPONSE' };
    } catch (err) {
        return { available: false, ready: false, error: err?.code || err?.message || 'NETWORK_ERROR' };
    }
}

const rowStyle = { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' };
const textStyle = { fontSize: '13px', color: '#334155', fontWeight: 600, lineHeight: 1.45 };
const smallGray = { fontSize: '12px', color: '#64748b', lineHeight: 1.4, overflowWrap: 'anywhere' };
const pillStyle = { fontSize: '10.5px', fontWeight: 800, letterSpacing: '0.04em', padding: '2px 8px', borderRadius: '99px' };
const actionButton = {
    display: 'inline-flex', alignItems: 'center', gap: '8px', minHeight: '40px',
    padding: '8px 14px', borderRadius: '8px', border: '1px solid #cbd5e1', background: '#f8fafc',
    color: '#0f172a', fontSize: '12.5px', fontWeight: 700, cursor: 'pointer',
};
const downloadButton = {
    ...actionButton, background: '#f0fdf4', border: '1.5px solid #bbf7d0', color: '#15803d', fontSize: '13px',
};
const Spinner = () => (
    <span aria-hidden="true" style={{ width: '14px', height: '14px', border: '2px solid currentColor', borderTopColor: 'transparent', borderRadius: '50%', animation: 'spin 0.6s linear infinite', display: 'inline-block' }} />
);

export default function FirmaAdminPanel({ client, showConfirm, showAlert, onUpdate }) {
    const clientId = client?.id || null;
    const rawExtra = client?.extra_info;
    const extra = useMemo(() => (rawExtra ? parseExtraInfo(rawExtra) : {}), [rawExtra]);
    // D5 : un contrat signé avec l'ancien système ne passe jamais par Firma.
    const legacySigned = hasSignedContract(extra) && !isFirmaSignedContract(extra);
    const firmaSignedLocal = isFirmaSignedContract(extra);

    // L'état est rangé avec l'id du dossier (une réponse d'une autre fiche n'est jamais affichée) et l'heure de lecture.
    const [entry, setEntry] = useState({ id: null, state: null, at: 0 });
    const [busy, setBusy] = useState(null);
    const seq = useRef(0);

    useEffect(() => {
        if (!clientId || legacySigned) return undefined;
        let active = true;
        const mine = ++seq.current;
        readFirmaState(clientId).then((state) => {
            if (active && mine === seq.current) setEntry({ id: clientId, state, at: Date.now() });
        });
        return () => { active = false; };
    }, [clientId, legacySigned]);

    // Signature de TEST retirée par le serveur : la fiche affichée (statut, documents) est rechargée.
    const voidedNotified = useRef(null);
    useEffect(() => {
        if (entry.id && entry.state?.testSignatureVoided && voidedNotified.current !== entry.id) {
            voidedNotified.current = entry.id;
            if (typeof onUpdate === 'function') onUpdate();
        }
    }, [entry, onUpdate]);

    const reload = useCallback(async () => {
        if (!clientId) return;
        const mine = ++seq.current;
        const state = await readFirmaState(clientId);
        if (mine === seq.current) setEntry({ id: clientId, state, at: Date.now() });
    }, [clientId]);

    if (!clientId || legacySigned) return null;
    const state = entry.id === clientId ? entry.state : null;
    if (state?.provider === 'legacy') return null;

    const loadError = state?.error || null;
    const available = state?.available === true;
    const ready = available && state?.ready === true;
    const request = !loadError ? (state?.request || null) : null;
    // Pendant le chargement (ou si l'état est illisible), un contrat déjà scellé reste téléchargeable.
    const signedFirma = state && !loadError ? state.provider === 'firma' : firmaSignedLocal;
    const configAlert = available && !ready ? (state?.reason === 'FIRMA_DOWN' ? FIRMA_DOWN_TEXT : SEAL_MISSING_TEXT)
        : state?.reason === 'TEST_KEY_IN_PRODUCTION' ? TEST_KEY_IN_PRODUCTION_TEXT
            : state?.reason === 'INVALID_KEY' ? INVALID_KEY_TEXT
                : null;

    if (!state && !signedFirma) return null; // chargement
    if (loadError && !signedFirma && !extra.firma_request_id) return null; // rien de connu : écran d'avant
    if (state && !loadError && !available && !request && !signedFirma && !configAlert) return null; // Firma non configuré

    const companyFile = `Contrat_Signe_${client.company || client.id}.pdf`;

    const handleRestart = async () => {
        if (busy) return;
        const ok = await showConfirm(RESTART_CONFIRM_TEXT, { title: 'Nouvelle demande de signature', confirmText: 'Créer une nouvelle demande', isWarning: true });
        if (!ok) return;
        setBusy('restart');
        try {
            await restartFirmaSignature(clientId);
            await reload();
            await showAlert('Nouvelle demande créée : le client signera depuis son espace (« Signer mon contrat »). Aucun email Firma n’est envoyé.', { title: 'Demande relancée' });
        } catch (err) {
            await reload();
            await showAlert(`Impossible de relancer la demande de signature : ${err?.message || err}`, { isDanger: true });
        } finally {
            setBusy(null);
        }
    };

    const handleFinalize = async () => {
        if (busy) return;
        setBusy('finalize');
        try {
            const result = await finalizeFirmaSignature(clientId);
            await reload();
            if (result?.state === 'completed') {
                if (typeof onUpdate === 'function') onUpdate();
                await showAlert('Contrat archivé : PDF scellé enregistré et contrat marqué signé.', { title: 'Archivage terminé' });
            } else if (result?.state === 'pending' || result?.state === 'finalizing') {
                await showAlert('Firma n’a pas encore fourni le PDF scellé (certificat en préparation). Réessayez dans quelques minutes : le rattrapage automatique (toutes les heures) s’en charge aussi.', { title: 'Archivage en attente', isWarning: true });
            } else if (FINALIZE_TERMINAL[result?.state]) {
                await showAlert(`La demande Firma est ${FINALIZE_TERMINAL[result.state]} : créez une nouvelle demande.`, { isWarning: true });
            } else {
                await showAlert(`Archivage non effectué (état : ${result?.state || 'inconnu'}).`, { isWarning: true });
            }
        } catch (err) {
            await reload();
            await showAlert(`Archivage impossible : ${err?.message || err}`, { isDanger: true });
        } finally {
            setBusy(null);
        }
    };

    const handleDownload = async () => {
        if (busy) return;
        setBusy('download');
        try {
            await downloadFirmaSignedContract(clientId, companyFile);
        } catch (err) {
            await showAlert(`Téléchargement du contrat scellé impossible : ${err?.message || err}`, { isDanger: true });
        } finally {
            setBusy(null);
        }
    };

    const badges = request ? (
        <>
            {request.mode === 'test' && (
                <span style={{ ...pillStyle, background: '#fef3c7', color: '#b45309' }} title="Demande créée avec la clé de test : document filigrané « TESTING », sans valeur juridique.">TEST</span>
            )}
            {request.sealed === false && (
                <span style={{ ...pillStyle, background: '#f1f5f9', color: '#475569' }} title="Demande créée sans le sceau d’organisation du Domiciliataire.">sans sceau</span>
            )}
        </>
    ) : null;

    const restartButton = ready ? (
        <button type="button" onClick={handleRestart} disabled={busy !== null} style={{ ...actionButton, opacity: busy ? 0.7 : 1 }}>
            {busy === 'restart' ? <><Spinner /> Création de la demande…</> : 'Relancer une nouvelle demande'}
        </button>
    ) : null;

    const lastErrorLine = request?.lastError ? (
        <div style={smallGray}>
            Dernière erreur : {request.lastError}
            {request.finalizeAttempts > 0 ? ` · ${request.finalizeAttempts} tentative(s) d’archivage` : ''}
        </div>
    ) : null;

    let body;
    if (signedFirma) {
        const signedAt = (state && !loadError && state.signedAt) || extra.contractSignedAt;
        body = (
            <>
                <div style={rowStyle}>
                    <span style={textStyle}>{`Signé le ${formatDay(signedAt)} à ${formatTime(signedAt)} · PDF scellé Firma`}</span>
                    {badges}
                </div>
                {request && (
                    <div style={smallGray}>{request.emailSentAt ? `e-mail envoyé le ${formatDay(request.emailSentAt)}` : 'e-mail non envoyé'}</div>
                )}
                <div style={rowStyle}>
                    <button type="button" onClick={handleDownload} disabled={busy !== null} style={{ ...downloadButton, opacity: busy ? 0.7 : 1 }}>
                        {busy === 'download'
                            ? <><Spinner /> Téléchargement…</>
                            : <><Icons.Download style={{ width: '16px', height: '16px' }} /> Télécharger le contrat scellé (PDF)</>}
                    </button>
                </div>
            </>
        );
    } else if (request?.otherMode) {
        body = (
            <>
                <div style={rowStyle}>
                    <span style={textStyle}>{request.status === 'voided' ? VOIDED_TEXT : `Demande créée en mode ${request.mode} : ignorée par ce serveur.`}</span>
                    {badges}
                </div>
                {restartButton && <div style={rowStyle}>{restartButton}</div>}
            </>
        );
    } else if (request?.archiving) {
        body = (
            <>
                <div style={rowStyle}>
                    <span style={textStyle}>{`Signé chez Firma le ${formatDay(request.completedAt)} à ${formatTime(request.completedAt)} · archivage du PDF scellé en attente`}</span>
                    {badges}
                </div>
                {lastErrorLine}
                {!request.lastError && request.finalizeAttempts > 0 && (
                    <div style={smallGray}>{`${request.finalizeAttempts} tentative(s) d’archivage`}</div>
                )}
                {available && (
                    <div style={rowStyle}>
                        <button type="button" onClick={handleFinalize} disabled={busy !== null} style={{ ...actionButton, opacity: busy ? 0.7 : 1 }}>
                            {busy === 'finalize' ? <><Spinner /> Archivage en cours…</> : 'Relancer l’archivage'}
                        </button>
                    </div>
                )}
            </>
        );
    } else if (request) {
        const pending = request.status === 'draft' || request.status === 'sent';
        const expiredByDate = pending && toDate(request.expiresAt) && toDate(request.expiresAt).getTime() < entry.at;
        const status = expiredByDate ? 'expired' : request.status;
        let label;
        if (status === 'draft' || status === 'sent') {
            label = `En attente de la signature du client · demande du ${formatDay(request.createdAt)}${request.expiresAt ? ` · expire le ${formatDay(request.expiresAt)}` : ''}`;
        } else if (status === 'expired') {
            label = `Demande expirée le ${formatDay(request.expiresAt)}`;
        } else if (status === 'declined') {
            label = 'Signature refusée par le client';
        } else if (status === 'cancelled') {
            label = 'Demande annulée';
        } else {
            label = `Demande Firma : état « ${request.status || 'inconnu'} »`;
        }
        body = (
            <>
                <div style={rowStyle}>
                    <span style={textStyle}>{label}</span>
                    {badges}
                </div>
                {lastErrorLine}
                {restartButton && <div style={rowStyle}>{restartButton}</div>}
            </>
        );
    } else if (loadError) {
        body = null; // demande connue mais état illisible : message ci-dessous
    } else if (available) {
        body = (
            <div style={textStyle}>Signature Firma : aucune demande en cours (le client n’a pas encore ouvert la fenêtre de signature).</div>
        );
    } else {
        body = null;
    }

    return (
        <div data-testid="firma-admin-panel" style={{ background: 'white', padding: '12px 20px 14px', borderTop: '1px solid #e2e8f0', display: 'flex', flexDirection: 'column', gap: '8px' }}>
            {configAlert && (
                <div role="alert" style={{ display: 'flex', alignItems: 'flex-start', gap: '8px', background: '#fef2f2', border: '1px solid #fecaca', color: '#b91c1c', borderRadius: '10px', padding: '10px 12px', fontSize: '12.5px', fontWeight: 600, lineHeight: 1.45 }}>
                    <Icons.Alert style={{ width: '16px', height: '16px', flexShrink: 0, marginTop: '1px' }} />
                    <span>{configAlert}</span>
                </div>
            )}
            {body}
            {loadError && (
                <div style={{ ...rowStyle, ...smallGray }}>
                    <span>{`État Firma momentanément illisible (${loadError}).`}</span>
                    <button type="button" onClick={reload} disabled={busy !== null} style={{ ...actionButton, minHeight: '32px', padding: '4px 10px', fontSize: '12px' }}>
                        Réessayer
                    </button>
                </div>
            )}
        </div>
    );
}
