import { useCallback, useEffect, useRef, useState } from 'react';
import { adminDataService } from '../../../services/adminDataService';
import { getFirmaState, startFirmaSignature, finalizeFirmaSignature } from '../../../utils/firmaApi';
import { parseExtraInfo } from '../../../utils/contractLegalFields';
import { appAlert } from '../../../components/AppDialog/dialogApi';
import { hasSignedContract } from '../../../../shared/contract.js';
import { FIRMA_DOC_URL, FIRMA_PROVIDER, isFirmaSignedContract, isFirmaSignerId } from '../../../../shared/firmaContract.js';

/** « Préparation déjà en cours » côté serveur : nouvel essai après ce délai (3 fois au plus). */
export const FIRMA_START_RETRY_DELAY_MS = 2000;
const START_IN_PROGRESS_RETRIES = 3;
/** Archivage pas encore prêt (202) : nouvel essai toutes les 5 s, 3 fois au plus, tant que l'onglet est visible. */
export const FIRMA_FINALIZE_RETRY_DELAY_MS = 5000;
const FINALIZE_EXTRA_TRIES = 3;

/** Codes serveur pour lesquels la signature électronique est momentanément impossible. */
const UNAVAILABLE_CODES = new Set(['SEAL_MISSING', 'FIRMA_DOWN', 'FIRMA_NO_CREDITS', 'FIRMA_UNAVAILABLE', 'FIRMA_REJECTED', 'FIRMA_SETTINGS_MISMATCH', 'OTHER_MODE_REQUEST']);
/** Clés du contrat signé retirées par le serveur quand une signature de TEST n'est pas honorée (api/_firma-flow.js). */
const TEST_SIGNATURE_KEYS = ['contractSigned', 'contractSignedAt', 'contractSignedUrl', 'contract_signature_provider', 'contractAcceptedAt', 'contract_snapshot'];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * L'état Firma n'est demandé que pour un vrai dossier (pas une demande en attente) dont le contrat n'est pas encore
 * signé, ou l'a été via Firma : un contrat signé avec l'ancien système ne déclenche jamais d'appel Firma.
 */
export function shouldLoadFirmaState(clientData, extra) {
    return Boolean(clientData?.id) && !clientData?.isTemporary && (!hasSignedContract(extra) || isFirmaSignedContract(extra));
}

/**
 * Signature du contrat via Firma (fenêtre sécurisée). Tant que l'état n'est pas connu, ou si le serveur répond que Firma
 * n'est pas configuré (`available: false` SANS `error`), l'espace client garde la signature actuelle.
 * État illisible (réseau, délai, erreur serveur : `error` présent) : jamais la signature actuelle, que le serveur refuserait
 * peut-être (FIRMA_REQUIRED) ; « momentanément indisponible » avec un bouton pour réessayer.
 * Le PDF scellé et l'email post-signature sont produits par le serveur : jamais d'appel à /api/email ici.
 */
export function useFirmaSignature({ clientData, extra, lang = 'fr', t, setClientData, setDocuments, onApprovalNeeded, onLegalFieldsMissing }) {
    const clientId = clientData?.id || null;
    const eligible = shouldLoadFirmaState(clientData, extra);
    const signedWithFirma = isFirmaSignedContract(extra);

    const [state, setState] = useState(null);
    const [starting, setStarting] = useState(false);
    const [finalizing, setFinalizing] = useState(false);
    const [signerId, setSignerId] = useState(null);
    const [modalKey, setModalKey] = useState(0);
    const [banner, setBanner] = useState(null); // null | 'archiving' | 'error'
    const [refreshing, setRefreshing] = useState(false);

    const mountedRef = useRef(true);
    const startingRef = useRef(false);
    const finalizingRef = useRef(false);
    const autoFinalizeRef = useRef(false);
    // Fonctions du parent (recréées à chaque rendu) : lues au moment de l'appel.
    const parentRef = useRef({ t, setClientData, setDocuments, onApprovalNeeded, onLegalFieldsMissing });
    useEffect(() => {
        parentRef.current = { t, setClientData, setDocuments, onApprovalNeeded, onLegalFieldsMissing };
    });

    useEffect(() => {
        mountedRef.current = true;
        return () => { mountedRef.current = false; };
    }, []);

    useEffect(() => {
        if (!eligible || !clientId) return undefined;
        let cancelled = false;
        (async () => {
            try {
                const next = await getFirmaState(clientId);
                if (!cancelled) setState(next);
            } catch {
                if (!cancelled) setState({ available: false, ready: false, error: 'NETWORK_ERROR' });
            }
        })();
        return () => { cancelled = true; };
    }, [eligible, clientId]);

    const refresh = useCallback(async () => {
        if (!clientId) return null;
        setRefreshing(true);
        try {
            const next = await getFirmaState(clientId);
            if (mountedRef.current) setState(next);
            return next;
        } catch {
            return null;
        } finally {
            if (mountedRef.current) setRefreshing(false);
        }
    }, [clientId]);

    const reloadDocuments = useCallback(async () => {
        try {
            const docs = await adminDataService.getDocuments(clientId);
            parentRef.current.setDocuments?.(Array.isArray(docs) ? docs : []);
        } catch (err) {
            console.error('Contrat signé, mais liste des documents non rechargée :', err?.message || err);
        }
    }, [clientId]);

    /** Signature archivée par le serveur : la fiche affichée prend les clés posées par le serveur. */
    // Signature de TEST retirée par le serveur (clé live ou Firma coupé) : la fiche affichée redevient « à signer ».
    useEffect(() => {
        if (!state?.testSignatureVoided) return;
        parentRef.current.setClientData?.((prev) => {
            if (!prev) return prev;
            const current = parseExtraInfo(prev.extra_info);
            if (!isFirmaSignedContract(current)) return prev;
            const next = { ...current };
            for (const key of TEST_SIGNATURE_KEYS) delete next[key];
            return { ...prev, extra_info: JSON.stringify(next) };
        });
        reloadDocuments();
    }, [state, reloadDocuments]);

    const applyCompleted = useCallback(async (result) => {
        const patch = result?.patch && typeof result.patch === 'object'
            ? result.patch
            : { contractSigned: true, contractSignedAt: result?.signedAt || null, contractSignedUrl: FIRMA_DOC_URL, contract_signature_provider: FIRMA_PROVIDER };
        parentRef.current.setClientData?.((prev) => (prev
            ? { ...prev, extra_info: JSON.stringify({ ...parseExtraInfo(prev.extra_info), ...patch }) }
            : prev));
        setBanner(null);
        await reloadDocuments();
        await refresh();
    }, [reloadDocuments, refresh]);

    const handleStartError = useCallback(async (err) => {
        const code = err?.code || null;
        console.error('Signature Firma : préparation impossible', err?.status ?? '', code || '');
        const parent = parentRef.current;
        const tr = (key) => (parent.t ? parent.t(`espaceClient.docs.${key}`) : key);
        if (code === 'FIRST_PAYMENT_PENDING') { parent.onApprovalNeeded?.('payment'); return; }
        if (code === 'DOSSIER_NOT_VALIDATED') { parent.onApprovalNeeded?.('pending'); return; }
        if (code === 'LEGAL_FIELDS_MISSING') { parent.onLegalFieldsMissing?.(); return; }
        if (code === 'ALREADY_SIGNED') {
            const next = await refresh();
            await reloadDocuments();
            if (next?.signed && next?.provider === FIRMA_PROVIDER) {
                await applyCompleted({ signedAt: next.signedAt });
            }
            return;
        }
        if (code && UNAVAILABLE_CODES.has(code)) {
            appAlert(tr('firmaUnavailable'));
            refresh();
            return;
        }
        if (code === 'TOO_MANY_REQUESTS') { appAlert(tr('firmaTooManyRequests')); return; }
        // Aperçu (écritures bloquées) ou dossier d'un autre client : le message du serveur explique.
        if (err?.status === 403 && err?.message) { appAlert(err.message); return; }
        appAlert(tr('firmaStartError'));
    }, [refresh, reloadDocuments, applyCompleted]);

    /** Ouvre la fenêtre de signature (demande créée ou réutilisée par le serveur). */
    const begin = useCallback(async () => {
        if (!clientId || startingRef.current || finalizingRef.current) return;
        startingRef.current = true;
        setStarting(true);
        try {
            let result = null;
            for (let attempt = 0; ; attempt += 1) {
                try {
                    result = await startFirmaSignature(clientId, lang);
                    break;
                } catch (err) {
                    if (err?.code === 'START_IN_PROGRESS' && attempt < START_IN_PROGRESS_RETRIES && mountedRef.current) {
                        await sleep(FIRMA_START_RETRY_DELAY_MS);
                        continue;
                    }
                    throw err;
                }
            }
            if (!mountedRef.current) return;
            if (result?.state === 'completed') {
                await applyCompleted(result);
                return;
            }
            if (result?.state === 'pending' && result?.signerId === null) {
                // Déjà signé chez Firma, archivage du PDF scellé pas encore terminé : pas de fenêtre à rouvrir.
                setBanner('archiving');
                await refresh();
                return;
            }
            if (!isFirmaSignerId(result?.signerId)) {
                const err = new Error('Lien de signature absent.');
                err.code = 'NO_SIGNER';
                throw err;
            }
            setBanner(null);
            setModalKey((k) => k + 1);
            setSignerId(result.signerId);
        } catch (err) {
            if (mountedRef.current) await handleStartError(err);
        } finally {
            startingRef.current = false;
            if (mountedRef.current) setStarting(false);
        }
    }, [clientId, lang, applyCompleted, handleStartError]);

    /** Le client a signé dans l'iframe : seul le serveur confirme (PDF scellé archivé). */
    const completeSigning = useCallback(async () => {
        if (!clientId || finalizingRef.current) return;
        finalizingRef.current = true;
        setFinalizing(true);
        try {
            let result = await finalizeFirmaSignature(clientId);
            for (let i = 0; result?.httpStatus === 202 && i < FINALIZE_EXTRA_TRIES; i += 1) {
                await sleep(FIRMA_FINALIZE_RETRY_DELAY_MS);
                if (!mountedRef.current || (typeof document !== 'undefined' && document.hidden)) break;
                result = await finalizeFirmaSignature(clientId);
            }
            if (!mountedRef.current) return;
            setSignerId(null);
            if (result?.state === 'completed') {
                await applyCompleted(result);
            } else if (result?.httpStatus === 202) {
                setBanner('archiving');
            } else {
                // Demande expirée, refusée ou annulée : le bouton de signature réapparaît.
                setBanner(null);
                await refresh();
            }
        } catch (err) {
            console.error('Signature Firma : finalisation impossible', err?.status ?? '', err?.code || '');
            if (mountedRef.current) {
                setSignerId(null);
                setBanner('error');
            }
        } finally {
            finalizingRef.current = false;
            if (mountedRef.current) setFinalizing(false);
        }
    }, [clientId, applyCompleted, refresh]);

    /** Bouton « Actualiser » (archivage en attente ou erreur) et reprise automatique au chargement. */
    const retryFinalize = useCallback(async () => {
        if (!clientId || finalizingRef.current) return;
        finalizingRef.current = true;
        setFinalizing(true);
        try {
            const result = await finalizeFirmaSignature(clientId);
            if (!mountedRef.current) return;
            if (result?.state === 'completed') await applyCompleted(result);
            else if (result?.httpStatus === 202) setBanner('archiving');
            else { setBanner(null); await refresh(); }
        } catch (err) {
            console.error('Signature Firma : actualisation impossible', err?.status ?? '', err?.code || '');
            if (!mountedRef.current) return;
            // 409 : plus de demande à finaliser pour ce serveur → l'état fait foi.
            if (err?.status === 409) { setBanner(null); await refresh(); } else setBanner('error');
        } finally {
            finalizingRef.current = false;
            if (mountedRef.current) setFinalizing(false);
        }
    }, [clientId, applyCompleted, refresh]);

    const closeModal = useCallback(() => {
        setSignerId(null);
        if (!finalizingRef.current) refresh();
    }, [refresh]);

    const retryStart = useCallback(() => {
        setSignerId(null);
        begin();
    }, [begin]);

    const available = state?.available === true;
    // État illisible (réseau, délai, erreur du serveur) ≠ Firma non configuré (réponse 200 `available: false`, sans `error`).
    const unreadable = Boolean(state) && !available && Boolean(state.error);
    const archiving = available && !signedWithFirma && (banner === 'archiving' || state?.request?.archiving === true);

    // Signé chez Firma mais pas encore archivé chez nous : une finalisation est tentée une fois à l'ouverture.
    useEffect(() => {
        if (autoFinalizeRef.current || !available || signedWithFirma || state?.request?.archiving !== true) return;
        autoFinalizeRef.current = true;
        retryFinalize();
    }, [available, signedWithFirma, state, retryFinalize]);

    /**
     * Le serveur a refusé une signature dans le navigateur (409 FIRMA_REQUIRED : Firma est actif). L'état est relu ;
     * renvoie true si la fenêtre Firma peut s'ouvrir.
     */
    const recheckAfterFirmaRequired = useCallback(async () => {
        const next = await refresh();
        return next?.available === true && next?.ready === true;
    }, [refresh]);

    return {
        state,
        // Actif : Firma disponible, ou état illisible (la signature actuelle n'est alors jamais proposée).
        active: available || unreadable,
        unreadable,
        refreshing,
        ready: available && state?.ready === true,
        sealed: state?.request?.sealed === true,
        archiving,
        finalizeError: available && !signedWithFirma && !archiving && banner === 'error',
        starting,
        finalizing,
        signerId,
        modalKey,
        begin,
        completeSigning,
        retryFinalize,
        retryStart,
        closeModal,
        refresh,
        recheckAfterFirmaRequired,
    };
}

export default useFirmaSignature;
