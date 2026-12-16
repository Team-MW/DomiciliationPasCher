import crypto from 'node:crypto';
import { getFirmaConfig, getFirmaClient, getSealStatus, buildSigningRequestBody, FirmaError } from './_firma.js';
import {
    ensureFirmaTables, acquireFirmaLock, releaseFirmaLock, holdFirmaLock, storeSealedPdf, loadSealedPdf, readClientRow, mergeClientExtra,
    saveFirmaSigner, loadFirmaSigner,
} from './_firma-store.js';
import { generateFirmaContractPdf } from './_contract-pdf.js';
import { deliverEmail } from './_email-core.js';
import { publicSiteUrl } from './_email-kit.js';
import { createDataService } from './_data-service.js';
import { CONTRACT_VERSION, CONTRACT_REVISION, CONTRACT_SNAPSHOT_KEY, hasSignedContract, buildContractSnapshot } from '../shared/contract.js';
import { firstPaymentPending, FIRST_PAYMENT_PENDING_MESSAGE } from '../shared/dossierGate.js';
import { getContractLegalFields, parseExtraInfo } from '../src/utils/contractLegalFields.js';
import { FIRMA_DOC_URL, FIRMA_SIGNED_DOC_NAME, FIRMA_PROVIDER, isFirmaSignedContract, isFirmaSignerId, isFirmaTestSignature } from '../shared/firmaContract.js';

/**
 * Parcours de signature Firma du CONTRAT (la procuration ne change pas).
 *
 * - Démarrage : mêmes règles qu'aujourd'hui (dossier validé, 1er paiement encaissé, champs légaux complets, pas déjà signé),
 *   PDF généré côté serveur, UNE seule demande active par client (réutilisée tant qu'elle est valable), verrou en base.
 * - Finalisation idempotente (client, admin, webhook, cron) : le contrat n'est marqué signé qu'une fois NOTRE copie du PDF
 *   scellé enregistrée et vérifiée ; une seule copie, une seule ligne de document, un seul email.
 * - Jamais dans un journal : la clé, l'identifiant du signataire (secret, table firma_signers), le lien de téléchargement.
 * - Clé de TEST et base partagée (dev local, Preview) : un serveur en test ne touche jamais une demande réelle (live) en cours,
 *   et une signature de test n'est honorée que par un serveur en test (un serveur live ou sans Firma la retire du dossier).
 */
export class FirmaFlowError extends Error {
    constructor(status, code, message, details = {}) {
        super(message);
        this.name = 'FirmaFlowError';
        this.status = status;
        this.code = code;
        this.details = details || {};
    }
}

const START_LOCK_TTL_MS = 60_000;
const FINALIZE_LOCK_TTL_MS = 90_000;
/** Interrogation de Firma par le navigateur (attente du certificat) : une à la fois par dossier, puis 3 s de pause. */
const POLL_LOCK_TTL_MS = 30_000;
const POLL_COOLDOWN_MS = 3_000;
const POLL_STEP_MS = 2_500;
/** Lecture des sceaux pour l'écran (GET état) : courte, sans nouvel essai ; jamais 31 s d'attente quand Firma est lent. */
const STATE_SEAL_TIMEOUT_MS = 3_000;
/** Demandes créées depuis l'espace client (1 crédit chacune en live) : au plus 3 par 24 h ; au-delà, « Relancer » de l'admin. */
export const FIRMA_MAX_CLIENT_CREATIONS_PER_DAY = 3;
const DAY_MS = 86_400_000;
const EXPIRATION_MS = 720 * 3_600_000;
const MAX_PDF_BASE64 = 5_000_000;
export const FIRMA_DOWNLOAD_MAX_BYTES = 4_400_000;
const SIGNED_PDF_EMAIL_NAME = 'Contrat_de_domiciliation_signe.pdf';
const TERMINAL_STATES = ['expired', 'declined', 'cancelled'];
/** Statut local d'une demande de TEST dont la signature a été retirée par un serveur live (jamais reprise ni finalisée). */
const VOIDED = 'voided';
/** Clés du contrat signé retirées quand une signature de test n'est pas honorée. */
const TEST_SIGNATURE_KEYS = ['contractSigned', 'contractSignedAt', 'contractSignedUrl', 'contract_signature_provider', 'contractAcceptedAt', CONTRACT_SNAPSHOT_KEY];

const MSG_UNAVAILABLE = 'La signature électronique est momentanément indisponible. Réessayez un peu plus tard.';
const MSG_SEAL_MISSING = 'Signature indisponible : aucun sceau d’organisation par défaut dans l’espace Firma « CASSIN LUDOVIC ». Créez-le dans le tableau de bord Firma (Settings > Organization Seals).';
const MSG_REJECTED = 'Le service de signature a refusé le contrat. Contactez-nous.';
const MSG_NOT_VALIDATED = 'Votre dossier est en cours de validation : la signature sera disponible après sa validation.';
const MSG_TOO_MANY = 'Trop de nouvelles demandes de signature aujourd’hui pour ce dossier. Réessayez demain ou contactez-nous.';
const MSG_OTHER_MODE = 'Une demande de signature réelle (clé live) est en cours pour ce dossier : ce serveur, en clé de test, n’y touche pas.';

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256Hex = (value) => crypto.createHash('sha256').update(value).digest('hex');
/** Message technique court pour l'admin : jamais d'URL (lien pré-signé), jamais d'identifiant. */
const shortError = (err) => String(err?.code || err?.message || err || 'erreur')
    .replace(/https?:\/\/\S+/g, '<url>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '{id}')
    .slice(0, 200);
const isFirmaDown = (err) => err instanceof FirmaError && (err.status === 0 || err.status >= 500 || err.status === 429);
const isArchived = (extra) => isFirmaSignedContract(extra) && Boolean(extra?.firma_archived_at);
/** Ce serveur honore-t-il une signature faite avec une clé de test ? Seulement s'il est lui-même en mode test. */
const honoursTestSignatures = (cfg) => cfg.available === true && cfg.mode === 'test';
const recentCreations = (extra, nowMs) => (Array.isArray(extra?.firma_creations) ? extra.firma_creations : [])
    .filter((iso) => typeof iso === 'string' && nowMs - Date.parse(iso) < DAY_MS);

/** Fusion qui ne fait jamais échouer le parcours (compteurs, dernière erreur…). */
async function mergeQuiet(conn, clientId, patch, removeKeys = []) {
    try {
        return await mergeClientExtra(conn, clientId, patch, removeKeys);
    } catch (err) {
        console.error('[firma] mise à jour de la fiche impossible :', err?.message || err);
        return null;
    }
}

function completedResult(extra) {
    const signedAt = extra?.contractSignedAt || null;
    return {
        state: 'completed',
        signedAt,
        patch: { contractSigned: true, contractSignedAt: signedAt, contractSignedUrl: FIRMA_DOC_URL, contract_signature_provider: FIRMA_PROVIDER },
    };
}

/** Données du contrat qui, si elles changent, imposent une nouvelle demande (le PDF envoyé ne se modifie plus). */
const dataHashOf = (snapshot) => sha256Hex(JSON.stringify({ client: snapshot.client, extra: snapshot.extra }));

// --------------------------------------------------------------------------------------------------------------------
// Lecture et contrôles
// --------------------------------------------------------------------------------------------------------------------

async function loadClientForSigning(conn, clientId) {
    let found;
    try {
        found = await readClientRow(conn, clientId);
    } catch (err) {
        if (err?.message === 'EXTRA_UNREADABLE') throw new FirmaFlowError(500, 'EXTRA_UNREADABLE', 'Fiche client illisible : contactez l’administrateur.');
        throw err;
    }
    if (found) return found;
    // Une demande d'inscription (table demandes) n'est pas encore un dossier validé.
    const demande = await conn.execute('SELECT id FROM demandes WHERE id = ?', [String(clientId)]).catch(() => ({ rows: [] }));
    if (demande.rows?.length) throw new FirmaFlowError(409, 'DOSSIER_NOT_VALIDATED', MSG_NOT_VALIDATED);
    throw new FirmaFlowError(404, 'NOT_FOUND', 'Dossier introuvable.');
}

/** Mêmes règles que la signature dans le navigateur (Docs.jsx + update-client-extra), vérifiées ici côté serveur. */
function assertCanSign(row, extra, now) {
    if (row.status === 'en_attente_validation') throw new FirmaFlowError(409, 'DOSSIER_NOT_VALIDATED', MSG_NOT_VALIDATED);
    if (firstPaymentPending(extra, now)) throw new FirmaFlowError(409, 'FIRST_PAYMENT_PENDING', FIRST_PAYMENT_PENDING_MESSAGE);
    const { missing } = getContractLegalFields({ ...row, extra_info: extra });
    if (missing.length) throw new FirmaFlowError(409, 'LEGAL_FIELDS_MISSING', 'Informations du contrat incomplètes : complétez-les avant de signer.', { missing });
    if (hasSignedContract(extra)) throw new FirmaFlowError(409, 'ALREADY_SIGNED', 'Votre contrat est déjà signé.');
}

function mapCreateError(err) {
    if (err instanceof FirmaFlowError || !(err instanceof FirmaError)) return err;
    console.error('[firma] création de la demande refusée :', err.status, err.code || '');
    if (err.code === 'SEAL_UNAVAILABLE' || err.code === 'SEALS_DISABLED') return new FirmaFlowError(503, 'SEAL_MISSING', MSG_SEAL_MISSING);
    if (err.status === 413) return new FirmaFlowError(500, 'PDF_TOO_LARGE', 'Contrat trop volumineux pour la signature électronique.');
    if (err.status === 402) return new FirmaFlowError(503, 'FIRMA_NO_CREDITS', MSG_UNAVAILABLE);
    if (isFirmaDown(err) || err.status === 401 || err.status === 403) return new FirmaFlowError(503, 'FIRMA_DOWN', MSG_UNAVAILABLE);
    return new FirmaFlowError(502, 'FIRMA_REJECTED', MSG_REJECTED);
}

function mapCallError(err) {
    if (err instanceof FirmaFlowError || !(err instanceof FirmaError)) return err;
    console.error('[firma] appel refusé :', err.status, err.code || '');
    if (isFirmaDown(err) || err.status === 401 || err.status === 403) return new FirmaFlowError(503, 'FIRMA_DOWN', MSG_UNAVAILABLE);
    return new FirmaFlowError(502, 'FIRMA_REJECTED', MSG_REJECTED);
}

/**
 * Signature de TEST (filigrane « TESTING », sans sceau réel, sans valeur juridique) lue par un serveur qui n'est pas en test
 * (clé live, ou Firma coupé) : jamais honorée. Les clés du contrat signé sont retirées (le dossier redevient « à signer »,
 * D5 ne le bloque plus), la demande passe en `voided`, une trace reste dans `firma_test_signature` ; la copie de test reste
 * dans firma_files. Idempotent. @returns {Promise<object|null>} extra mis à jour, ou null si rien à faire.
 */
async function voidForeignTestSignature(conn, clientId, extra, cfg) {
    if (honoursTestSignatures(cfg) || !isFirmaTestSignature(extra)) return null;
    // Relu juste avant d'écrire : si un autre appel l'a déjà retirée (et a peut-être créé une nouvelle demande), rien n'est écrasé.
    const fresh = await readClientRow(conn, clientId);
    if (!fresh) return null;
    if (!isFirmaTestSignature(fresh.extra) || fresh.extra.firma_request_id !== extra.firma_request_id) return fresh.extra;
    const merged = await mergeClientExtra(conn, clientId, {
        firma_status: VOIDED,
        firma_test_signature: { requestId: extra.firma_request_id || null, signedAt: extra.contractSignedAt || null, voidedAt: new Date().toISOString() },
    }, TEST_SIGNATURE_KEYS);
    try {
        await conn.execute('DELETE FROM documents WHERE clientId = ? AND url = ?', [String(clientId), FIRMA_DOC_URL]);
    } catch (err) {
        console.error('[firma] ligne de document de la signature de test non retirée :', err?.message || err);
    }
    console.warn('[firma] signature de TEST retirée du dossier (serveur %s) : le client signera à nouveau', cfg.mode && cfg.available ? cfg.mode : 'sans Firma');
    return merged;
}

/** Identifiant du signataire de la demande en cours : table firma_signers, sinon ancien emplacement (extra_info). */
async function signerOf(conn, clientId, extra) {
    const stored = await loadFirmaSigner(conn, extra?.firma_request_id, clientId);
    if (isFirmaSignerId(stored)) return stored;
    return isFirmaSignerId(extra?.firma_signer_id) ? extra.firma_signer_id : null;
}

/** Une demande live encore utile (brouillon, envoyée non expirée, signée mais pas encore archivée) : un serveur de test n'y touche pas. */
function assertModeCompatible(extra, cfg, now) {
    if (cfg.mode !== 'test' || !extra?.firma_request_id || extra.firma_mode !== 'live') return;
    const status = extra.firma_status || 'draft';
    const expired = status === 'sent' && extra.firma_expires_at && Date.parse(extra.firma_expires_at) < now.getTime();
    if ((status === 'draft' || status === 'sent' || status === 'completed') && !expired) {
        throw new FirmaFlowError(409, 'OTHER_MODE_REQUEST', MSG_OTHER_MODE);
    }
}

// --------------------------------------------------------------------------------------------------------------------
// 7.1 État (GET) : base uniquement, + contrôle du sceau en cache (clé live)
// --------------------------------------------------------------------------------------------------------------------

export async function getFirmaSignatureState({ conn, clientId, user, ownership, client } = {}) {
    const cfg = getFirmaConfig();
    let ready = false;
    let sealReason = null;
    if (cfg.available) {
        if (cfg.mode === 'test') ready = true;
        else {
            // Jamais bloquant : 3 s au plus, sans nouvel essai (valeur en cache le reste du temps).
            const seal = await getSealStatus(client || getFirmaClient({ timeoutMs: STATE_SEAL_TIMEOUT_MS, noRetry: true }), cfg);
            ready = seal.ready;
            sealReason = seal.reason;
        }
    }
    const state = {
        available: cfg.available,
        ready,
        mode: cfg.mode,
        // Lecture des sceaux impossible (Firma lent ou en panne) ≠ sceau manquant.
        reason: cfg.reason || (cfg.available && !ready ? (sealReason === 'ERROR' ? 'FIRMA_DOWN' : 'SEAL_MISSING') : null),
        signed: false,
        provider: null,
        signedAt: null,
        request: null,
        signerId: null,
        hasStoredPdf: false,
    };
    let found = null;
    try {
        found = await readClientRow(conn, clientId);
    } catch (err) {
        if (err?.message === 'EXTRA_UNREADABLE') throw new FirmaFlowError(500, 'EXTRA_UNREADABLE', 'Fiche client illisible : contactez l’administrateur.');
        throw err;
    }
    if (!found) return state;
    let { extra } = found;
    try {
        const voided = await voidForeignTestSignature(conn, clientId, extra, cfg);
        if (voided) {
            extra = voided;
            state.testSignatureVoided = true;
        }
    } catch (err) {
        console.error('[firma] retrait de la signature de test impossible :', err?.message || err);
        // Jamais présentée comme signée, même si le retrait a échoué.
        const stripped = withoutForeignTestSignature(extra, cfg);
        if (stripped !== extra) {
            extra = stripped;
            state.testSignatureVoided = true;
        }
    }
    state.signed = hasSignedContract(extra);
    state.provider = isFirmaSignedContract(extra) ? FIRMA_PROVIDER : state.signed ? 'legacy' : null;
    state.signedAt = state.signed ? (extra.contractSignedAt || null) : null;
    state.hasStoredPdf = isArchived(extra);

    if (extra.firma_request_id) {
        const expiresAt = extra.firma_expires_at || null;
        let status = extra.firma_status || 'draft';
        if (status === 'sent' && expiresAt && Date.parse(expiresAt) < Date.now()) status = 'expired';
        const otherMode = extra.firma_mode !== cfg.mode;
        state.request = {
            status,
            archiving: extra.firma_status === 'completed' && !extra.contractSigned && !otherMode,
            createdAt: extra.firma_created_at || null,
            sentAt: extra.firma_sent_at || null,
            expiresAt,
            completedAt: extra.firma_completed_at || null,
            mode: extra.firma_mode || null,
            otherMode,
            sealed: Boolean(extra.firma_seal),
        };
        if (user?.isAdmin) {
            Object.assign(state.request, {
                requestId: extra.firma_request_id,
                lastError: extra.firma_last_error || null,
                finalizeAttempts: Number(extra.firma_finalize_attempts) || 0,
                emailSentAt: extra.firma_email_sent_at || null,
            });
        }
        // Lien de signature = clé d'accès secrète : uniquement au titulaire du dossier (même s'il est aussi admin).
        const owns = Boolean(ownership?.ids?.has?.(String(clientId)));
        if (owns && status === 'sent' && !otherMode && !state.signed) state.signerId = await signerOf(conn, clientId, extra);
    }
    return state;
}

// --------------------------------------------------------------------------------------------------------------------
// 7.2 Démarrage / 7.4 Nouvelle demande (admin)
// --------------------------------------------------------------------------------------------------------------------

/** Extra tel qu'un serveur non-test le voit : signature de test retirée (sans rien écrire). */
function withoutForeignTestSignature(extra, cfg) {
    if (honoursTestSignatures(cfg) || !isFirmaTestSignature(extra)) return extra;
    const copy = { ...extra };
    for (const key of TEST_SIGNATURE_KEYS) delete copy[key];
    return copy;
}

/**
 * Fiche relue + mêmes contrôles qu'avant (et jamais une demande live en test). Signature de test d'un autre serveur : retirée
 * en base seulement sous le verrou de démarrage (`write`), sinon seulement ignorée pour le contrôle.
 */
async function loadAndCheck(conn, clientId, cfg, now, { write = false } = {}) {
    const found = await loadClientForSigning(conn, clientId);
    const extra = write
        ? ((await voidForeignTestSignature(conn, clientId, found.extra, cfg)) || found.extra)
        : withoutForeignTestSignature(found.extra, cfg);
    assertCanSign(found.row, extra, now);
    assertModeCompatible(extra, cfg, now);
    return { row: found.row, extra };
}

async function runStart({ conn, clientId, client, cfg, now, onBehalfOfAdmin, forceNew }) {
    await ensureFirmaTables(conn);
    await loadAndCheck(conn, clientId, cfg, now());

    const lockKey = `start:${clientId}`;
    const token = await acquireFirmaLock(conn, lockKey, START_LOCK_TTL_MS);
    if (!token) throw new FirmaFlowError(409, 'START_IN_PROGRESS', 'Préparation du contrat déjà en cours : patientez quelques secondes.');
    try {
        const { row, extra } = await loadAndCheck(conn, clientId, cfg, now(), { write: true });
        const snapshot = buildContractSnapshot(row, extra, now());
        const dataHash = dataHashOf(snapshot);
        const creations = recentCreations(extra, now().getTime());

        // AVANT toute écriture chez Firma (annulation, suppression, création), qui mène toujours à une nouvelle demande :
        // plafond des demandes créées depuis l'espace client, puis sceau (D2).
        let sealDecision = null;
        const decideSeal = async () => {
            if (sealDecision) return sealDecision;
            if (!onBehalfOfAdmin && creations.length >= FIRMA_MAX_CLIENT_CREATIONS_PER_DAY) {
                console.warn('[firma] plafond de demandes atteint pour un dossier (%s en 24 h)', creations.length);
                throw new FirmaFlowError(429, 'TOO_MANY_REQUESTS', MSG_TOO_MANY);
            }
            const seal = await getSealStatus(client, cfg);
            // Lecture impossible (Firma lent, 429) : « indisponible », jamais « sceau manquant ».
            if (!seal.ready && cfg.mode === 'live') {
                throw seal.reason === 'ERROR' ? new FirmaFlowError(503, 'FIRMA_DOWN', MSG_UNAVAILABLE) : new FirmaFlowError(503, 'SEAL_MISSING', MSG_SEAL_MISSING);
            }
            if (!seal.ready) console.warn('[firma] mode test sans sceau : contrat signé par le client seul');
            sealDecision = { withSeal: seal.ready };
            return sealDecision;
        };

        const sendAndRecord = async (requestId, signerId) => {
            try {
                await client.send(requestId);
            } catch (err) {
                if (err instanceof FirmaError && err.status === 402) {
                    await mergeQuiet(conn, clientId, { firma_last_error: 'FIRMA_NO_CREDITS' });
                    throw new FirmaFlowError(503, 'FIRMA_NO_CREDITS', MSG_UNAVAILABLE);
                }
                if (err instanceof FirmaError && err.status === 400) {
                    console.error('[firma] envoi refusé :', err.status, err.code || '');
                    await client.deleteDraft(requestId).catch(() => {});
                    await mergeQuiet(conn, clientId, { firma_status: 'cancelled', firma_last_error: shortError(`FIRMA_REJECTED ${err.code || ''}`) });
                    throw new FirmaFlowError(502, 'FIRMA_REJECTED', MSG_REJECTED);
                }
                console.error('[firma] envoi impossible :', err?.status ?? '', err?.code || err?.message || err);
                await mergeQuiet(conn, clientId, { firma_last_error: 'FIRMA_DOWN' });
                throw new FirmaFlowError(503, 'FIRMA_DOWN', MSG_UNAVAILABLE);
            }
            const sentAt = now();
            const expiresAt = new Date(sentAt.getTime() + EXPIRATION_MS).toISOString();
            await mergeClientExtra(conn, clientId, { firma_status: 'sent', firma_sent_at: sentAt.toISOString(), firma_expires_at: expiresAt }, ['firma_last_error']);
            return { state: 'pending', signerId: onBehalfOfAdmin ? null : signerId, expiresAt };
        };

        // 6. Demande existante du MÊME mode. Une demande de l'autre mode n'est jamais annulée ni réutilisée : en live, une
        //    demande de test est simplement remplacée ; en test, une demande live encore utile a déjà été refusée (loadAndCheck).
        const existingId = extra.firma_request_id || null;
        if (existingId && extra.firma_mode === cfg.mode && !TERMINAL_STATES.includes(extra.firma_status) && extra.firma_status !== VOIDED) {
            const unchanged = !forceNew && extra.firma_data_hash === dataHash;
            const existingSigner = await signerOf(conn, clientId, extra);
            if (extra.firma_status === 'completed') {
                if (forceNew) throw new FirmaFlowError(409, 'ALREADY_COMPLETED', 'Le client a déjà signé chez Firma : relancez l’archivage plutôt qu’une nouvelle demande.');
                return { finalize: true };
            }
            let remote;
            try {
                remote = await client.getRequest(existingId);
            } catch (err) {
                if (!(err instanceof FirmaError && err.status === 404)) throw mapCallError(err);
                remote = { state: 'cancelled' }; // supprimée chez Firma : on repart sur une nouvelle demande
            }
            if (remote.state === 'completed') {
                if (forceNew) throw new FirmaFlowError(409, 'ALREADY_COMPLETED', 'Le client a déjà signé chez Firma : relancez l’archivage plutôt qu’une nouvelle demande.');
                return { finalize: true };
            }
            if (remote.state === 'sent') {
                if (unchanged && (onBehalfOfAdmin || existingSigner)) {
                    if (extra.firma_status !== 'sent') {
                        // Envoi réussi mais non enregistré (coupure) : on le note sans renvoyer.
                        await mergeClientExtra(conn, clientId, {
                            firma_status: 'sent', firma_sent_at: remote.sentOn || now().toISOString(),
                            firma_expires_at: remote.expiresAt || new Date(now().getTime() + EXPIRATION_MS).toISOString(),
                        }, ['firma_last_error']);
                    }
                    return {
                        result: { state: 'pending', signerId: onBehalfOfAdmin ? null : existingSigner, expiresAt: extra.firma_expires_at || remote.expiresAt || null },
                    };
                }
                await decideSeal();
                try {
                    await client.cancel(existingId, forceNew ? 'Nouvelle demande créée par l’administration' : 'Données du contrat modifiées');
                } catch (err) {
                    throw mapCallError(err);
                }
                await mergeClientExtra(conn, clientId, { firma_status: 'cancelled' });
            } else if (remote.state === 'draft') {
                if (unchanged && existingSigner) return { result: await sendAndRecord(existingId, existingSigner) };
                await decideSeal();
                try {
                    await client.deleteDraft(existingId);
                } catch (err) {
                    if (!(err instanceof FirmaError && (err.status === 404 || err.status === 409))) throw mapCallError(err);
                }
                await mergeClientExtra(conn, clientId, { firma_status: 'cancelled' });
            } else {
                await mergeClientExtra(conn, clientId, { firma_status: remote.state });
            }
        }

        // 7. Sceau, 8. PDF serveur, 9. brouillon.
        const { withSeal } = await decideSeal();
        let pdf;
        try {
            pdf = generateFirmaContractPdf(row, extra);
        } catch (err) {
            console.error('[firma] génération du contrat impossible :', err?.message || err);
            throw new FirmaFlowError(500, 'PDF_FAILED', 'Le contrat n’a pas pu être préparé. Contactez-nous.');
        }
        if (!pdf?.base64 || pdf.base64.length > MAX_PDF_BASE64) throw new FirmaFlowError(500, 'PDF_TOO_LARGE', 'Contrat trop volumineux pour la signature électronique.');
        if (withSeal && !pdf.layout?.sealField) throw new FirmaFlowError(500, 'PDF_FAILED', 'Le contrat n’a pas pu être préparé. Contactez-nous.');
        const body = buildSigningRequestBody({ pdfBase64: pdf.base64, clientRow: row, extra, layout: pdf.layout, withSeal });

        let draft;
        try {
            draft = await client.createDraft(body);
        } catch (err) {
            throw mapCreateError(err);
        }
        const signer = draft.recipients.find((r) => r.order === 1) || draft.recipients[0];
        if (!draft.id || !isFirmaSignerId(signer?.id)) {
            if (draft.id) await client.deleteDraft(draft.id).catch(() => {});
            console.error('[firma] réponse de création inattendue (identifiants absents)');
            throw new FirmaFlowError(502, 'FIRMA_REJECTED', MSG_REJECTED);
        }
        const previous = [existingId, ...(Array.isArray(extra.firma_previous_ids) ? extra.firma_previous_ids : [])]
            .filter((id, i, list) => typeof id === 'string' && id && id !== draft.id && list.indexOf(id) === i)
            .slice(0, 10);
        try {
            // Le signataire (secret) va dans firma_signers, jamais dans extra_info (lu par l'admin, les listes, les exports).
            await saveFirmaSigner(conn, { requestId: draft.id, clientId, signerId: signer.id });
            const createdAt = now().toISOString();
            await mergeClientExtra(conn, clientId, {
                firma_request_id: draft.id,
                firma_mode: cfg.mode,
                firma_status: 'draft',
                firma_created_at: createdAt,
                firma_seal: withSeal,
                firma_data_hash: dataHash,
                firma_contract_snapshot: snapshot,
                firma_previous_ids: previous,
                ...(onBehalfOfAdmin ? {} : { firma_creations: [...creations, createdAt].slice(-10) }),
            }, ['firma_signer_id', 'firma_sent_at', 'firma_expires_at', 'firma_completed_at', 'firma_last_error', 'firma_finalize_attempts', 'firma_email_attempts',
                'firma_archived_at', 'firma_pdf_sha256', 'firma_pdf_bytes', 'firma_email_sent_at', 'firma_checked_at']);
        } catch (err) {
            await client.deleteDraft(draft.id).catch(() => {}); // brouillon orphelin : sans frais, mais on nettoie
            throw err;
        }

        // 10. Contrôle de l'écho : Firma ignore sans erreur une clé inconnue. Le moindre email Firma ou OTP actif ⇒ jamais envoyé.
        const echoed = draft.settings || {};
        const unsafe = ['send_signing_email', 'send_finish_email', 'send_expiration_email', 'send_cancellation_email'].some((key) => echoed[key] !== false)
            || echoed.require_otp_verification === true;
        if (unsafe) {
            await client.deleteDraft(draft.id).catch(() => {});
            await mergeQuiet(conn, clientId, { firma_status: 'cancelled', firma_last_error: 'FIRMA_SETTINGS_MISMATCH' });
            console.error('[firma] réglages renvoyés par Firma non conformes (emails ou OTP) : brouillon supprimé');
            throw new FirmaFlowError(502, 'FIRMA_SETTINGS_MISMATCH', MSG_UNAVAILABLE);
        }

        // 11. Envoi (aucun email Firma : le client signe dans la fenêtre du site).
        return { result: await sendAndRecord(draft.id, signer.id) };
    } finally {
        await releaseFirmaLock(conn, lockKey, token);
    }
}

/**
 * Prépare (ou réutilise) la demande de signature du client. Réservé au titulaire du dossier.
 * @returns {Promise<{ state: 'pending', signerId: string|null, expiresAt: string|null } | { state: 'completed', signedAt, patch }>}
 */
// La langue de l'iframe (`lang`) est choisie par le navigateur : rien n'est stocké ici.
export async function startFirmaSignature({ conn, clientId, client, now = () => new Date(), onBehalfOfAdmin = false, sendEmail, baseUrl } = {}) {
    const cfg = getFirmaConfig();
    if (!cfg.available) throw new FirmaFlowError(409, 'FIRMA_UNAVAILABLE', MSG_UNAVAILABLE);
    const firma = client || getFirmaClient();
    const outcome = await runStart({ conn, clientId, client: firma, cfg, now, onBehalfOfAdmin, forceNew: false });
    if (outcome.finalize) {
        const done = await finalizeFirmaSignature({ conn, clientId, source: 'start', waitMs: 0, client: firma, now, sendEmail, baseUrl });
        if (done.state === 'completed') return { state: 'completed', signedAt: done.signedAt, patch: done.patch };
        return { state: 'pending', signerId: null, expiresAt: null };
    }
    return outcome.result;
}

/** Admin : annule la demande en cours et en crée une nouvelle (1 crédit en live). Ne renvoie jamais le lien de signature. */
export async function restartFirmaSignature({ conn, clientId, user, client, now = () => new Date() } = {}) {
    if (!user?.isAdmin) throw new FirmaFlowError(403, 'ADMIN_ONLY', 'Accès réservé à l’administration');
    const cfg = getFirmaConfig();
    if (!cfg.available) throw new FirmaFlowError(409, 'FIRMA_UNAVAILABLE', MSG_UNAVAILABLE);
    await runStart({ conn, clientId, client: client || getFirmaClient(), cfg, now, onBehalfOfAdmin: true, forceNew: true });
    return { state: 'pending' };
}

// --------------------------------------------------------------------------------------------------------------------
// 7.3 Finalisation (idempotente)
// --------------------------------------------------------------------------------------------------------------------

/** Relecture sous verrou ; fiche illisible ou supprimée → null (une panne de base, elle, remonte). */
async function rereadClient(conn, clientId) {
    try {
        return await readClientRow(conn, clientId);
    } catch (err) {
        if (err?.message === 'EXTRA_UNREADABLE') return null;
        throw err;
    }
}

/** Ligne « Contrat signé électroniquement » dans les documents du client (une seule). */
async function ensureDocumentRow(conn, clientId, byteSize) {
    try {
        const existing = await conn.execute('SELECT id FROM documents WHERE clientId = ? AND url = ? LIMIT 1', [String(clientId), FIRMA_DOC_URL]);
        if (existing.rows?.length) return;
        await createDataService({ conn }).addDocument(String(clientId), {
            name: FIRMA_SIGNED_DOC_NAME,
            size: `${Math.max(1, Math.round((Number(byteSize) || 0) / 1024))} KB`,
            type: 'application/pdf',
            owner: 'client',
            folder: 'Contrats',
            url: FIRMA_DOC_URL,
        });
    } catch (err) {
        console.error('[firma] ligne de document non créée :', err?.message || err);
    }
}

/** Après archivage : ligne de document + email post_signature avec le PDF scellé (une seule fois, sous le verrou). */
async function afterArchive({ conn, row, extra, id, bytes, send, baseUrl, now }) {
    await ensureDocumentRow(conn, row.id, extra.firma_pdf_bytes || bytes?.length);
    if (!extra.firma_email_sent_at) {
        const pdf = bytes || await loadSealedPdf(conn, id);
        if (!pdf) {
            await mergeQuiet(conn, row.id, { firma_email_attempts: (Number(extra.firma_email_attempts) || 0) + 1, firma_last_error: 'PDF_ARCHIVE_UNREADABLE' });
        } else {
            try {
                await send(
                    { type: 'post_signature', email: row.email, nom: getContractLegalFields(row).cName },
                    { baseUrl, source: 'auto', attachments: [{ filename: SIGNED_PDF_EMAIL_NAME, content: pdf, contentType: 'application/pdf' }] },
                );
                await mergeQuiet(conn, row.id, { firma_email_sent_at: now().toISOString() });
            } catch (err) {
                console.error('[firma] email post_signature non envoyé :', err?.message || err);
                await mergeQuiet(conn, row.id, { firma_email_attempts: (Number(extra.firma_email_attempts) || 0) + 1 });
            }
        }
    }
    return completedResult(extra);
}

/**
 * Finalise la signature si Firma l'a terminée : copie du PDF scellé en base, contrat marqué signé, document, email.
 * Ne lève pas pour une panne Firma ou de stockage (seulement si la base est injoignable).
 * @returns {Promise<{ state: 'completed'|'pending'|'finalizing'|'expired'|'declined'|'cancelled'|'ignored'|'none'|'error', signedAt?, patch?, error?, reason? }>}
 */
export async function finalizeFirmaSignature({
    conn, clientId = null, requestId = null, source = 'client', waitMs = 0, baseUrl, client, sendEmail, now = () => new Date(), sleep = defaultSleep,
} = {}) {
    await ensureFirmaTables(conn);
    const send = sendEmail || ((body, opts) => deliverEmail(body, opts));
    const base = baseUrl || publicSiteUrl();

    // 1. Fiche du client (par son id, ou par la demande pour le webhook).
    let found;
    try {
        if (clientId) found = await readClientRow(conn, clientId);
        else if (requestId) found = await findClientByFirmaRequest(conn, requestId);
    } catch (err) {
        if (err?.message === 'EXTRA_UNREADABLE') return { state: 'error', error: 'EXTRA_UNREADABLE' };
        throw err;
    }
    if (!found) return { state: 'none' };
    if (clientId && requestId && found.extra.firma_request_id !== requestId) return { state: 'none' };
    const { row } = found;
    let { extra } = found;
    const id = extra.firma_request_id;
    if (!id) return { state: 'none' };

    // 2. Demande d'un autre mode (test ↔ live), signature de test retirée, ou Firma coupé : jamais traitée ici.
    const cfg = getFirmaConfig();
    if (!cfg.available) return { state: 'ignored', reason: 'NOT_CONFIGURED' };
    if (extra.firma_mode !== cfg.mode) return { state: 'ignored', reason: 'MODE_MISMATCH' };
    if (extra.firma_status === VOIDED) return { state: 'ignored', reason: 'VOIDED' };
    const ctx = { conn, id, send, baseUrl: base, now };
    const lockKey = `finalize:${id}`;

    // 3. Déjà archivé : il ne reste au plus que la ligne de document et l'email.
    if (isArchived(extra)) {
        const token = await acquireFirmaLock(conn, lockKey, FINALIZE_LOCK_TTL_MS);
        if (!token) return completedResult(extra);
        try {
            const fresh = await rereadClient(conn, row.id);
            if (!fresh || !isArchived(fresh.extra)) return completedResult(extra);
            return await afterArchive({ ...ctx, row: fresh.row, extra: fresh.extra, bytes: null });
        } finally {
            await releaseFirmaLock(conn, lockKey, token);
        }
    }
    // 4. Signé entre-temps par l'ancien système : jamais écrasé.
    if (hasSignedContract(extra) && !isFirmaSignedContract(extra)) {
        await mergeQuiet(conn, row.id, { firma_last_error: 'ALREADY_SIGNED_OTHER_PROVIDER' });
        return { state: 'ignored', reason: 'ALREADY_SIGNED_OTHER_PROVIDER' };
    }

    // 5. Appel du navigateur ou de l'admin (attente du certificat) : Firma n'est interrogé que pour une demande envoyée ou
    //    signée, et une seule fois à la fois par dossier, avec une courte pause ensuite (limite de débit partagée par la clé).
    if (waitMs > 0) {
        if (TERMINAL_STATES.includes(extra.firma_status)) return { state: extra.firma_status };
        if (extra.firma_status !== 'sent' && extra.firma_status !== 'completed') return { state: 'pending' };
        const pollKey = `poll:${row.id}`;
        const pollToken = await acquireFirmaLock(conn, pollKey, POLL_LOCK_TTL_MS);
        if (!pollToken) return { state: 'finalizing' };
        try {
            return await finalizeFromFirma({ ...ctx, row, extra, cfg, source, waitMs, client, sleep, lockKey });
        } finally {
            await holdFirmaLock(conn, pollKey, pollToken, POLL_COOLDOWN_MS);
        }
    }
    return finalizeFromFirma({ ...ctx, row, extra, cfg, source, waitMs, client, sleep, lockKey });
}

/** Étapes 5 à 9 de la finalisation : état chez Firma, PDF scellé, fiche, document, email. */
async function finalizeFromFirma({ conn, id, send, baseUrl, now, row, extra, cfg, source, waitMs, client, sleep, lockKey }) {
    const ctx = { conn, id, send, baseUrl, now };
    // État chez Firma (attente bornée : terminé ET certificat généré).
    const firma = client || getFirmaClient();
    if (!firma) return { state: 'ignored', reason: 'NOT_CONFIGURED' };
    const readFailure = (err) => {
        console.error('[firma] lecture de la demande impossible :', err?.status ?? '', err?.code || err?.message || err);
        const notFound = err instanceof FirmaError && err.status === 404;
        // firmaDown : Firma injoignable ou lent (le cron s'arrête là pour ce passage).
        return { state: 'error', error: notFound ? 'FIRMA_REQUEST_NOT_FOUND' : 'FIRMA_DOWN', firmaDown: !notFound };
    };
    let remote;
    try {
        remote = await firma.getRequest(id);
    } catch (err) {
        return readFailure(err);
    }
    const startedAt = Date.now();
    const maxPolls = Math.max(0, Math.ceil(Number(waitMs || 0) / POLL_STEP_MS));
    for (let i = 0; i < maxPolls; i++) {
        if ((remote.finished && remote.certificateGenerated) || TERMINAL_STATES.includes(remote.state)) break;
        if (Date.now() - startedAt >= waitMs) break;
        await sleep(POLL_STEP_MS);
        try {
            remote = await firma.getRequest(id);
        } catch (err) {
            return readFailure(err);
        }
    }
    if (!remote.finished) {
        if (TERMINAL_STATES.includes(remote.state)) {
            await markFirmaRequestStatus({ conn, requestId: id, status: remote.state });
            return { state: remote.state };
        }
        return { state: 'pending' };
    }
    if (extra.firma_status !== 'completed') {
        // Signé chez Firma : l'admin voit « archivage en attente » même si la suite échoue.
        extra = (await mergeQuiet(conn, row.id, { firma_status: 'completed', firma_completed_at: remote.finishedOn || now().toISOString() })) || extra;
    }
    if (remote.certificateError) {
        await mergeQuiet(conn, row.id, { firma_last_error: 'CERTIFICATE_ERROR' });
        return { state: 'error', error: 'CERTIFICATE_ERROR' };
    }
    if (!remote.certificateGenerated) return { state: 'pending' };

    // 6. Verrou : une seule finalisation (webhook, client, cron) à la fois.
    const token = await acquireFirmaLock(conn, lockKey, FINALIZE_LOCK_TTL_MS);
    if (!token) return { state: 'finalizing' };
    try {
        const fresh = await rereadClient(conn, row.id);
        if (!fresh) return { state: 'error', error: 'EXTRA_UNREADABLE' };
        if (fresh.extra.firma_request_id !== id) return { state: 'ignored', reason: 'REQUEST_REPLACED' };
        if (fresh.extra.firma_status === VOIDED) return { state: 'ignored', reason: 'VOIDED' };
        if (isArchived(fresh.extra)) return await afterArchive({ ...ctx, row: fresh.row, extra: fresh.extra, bytes: null });
        if (hasSignedContract(fresh.extra) && !isFirmaSignedContract(fresh.extra)) return { state: 'ignored', reason: 'ALREADY_SIGNED_OTHER_PROVIDER' };

        let bytes;
        let merged;
        try {
            // 7. PDF final (document + certificat + audit), seulement s'il est complet.
            let dl;
            try {
                dl = await firma.download(id);
            } catch (err) {
                if (err instanceof FirmaError && err.code === 'CERTIFICATE_PENDING') return { state: 'pending' };
                throw err;
            }
            if (dl.status !== 'finished' || dl.isPartial !== false || !dl.downloadUrl) return { state: 'pending' };
            bytes = await firma.fetchPdf(dl.downloadUrl);
            // 8. Notre copie (vérifiée), puis UNE fusion des clés du contrat signé.
            const stored = await storeSealedPdf(conn, { requestId: id, clientId: row.id, mode: cfg.mode, bytes });
            let acceptedAt = null;
            try {
                const users = await firma.getUsers(id);
                acceptedAt = (users.find((u) => u.order === 1) || users[0])?.finishedOn || null;
            } catch {
                // au mieux : la date de fin de la demande sert de date d'acceptation
            }
            const signedAt = remote.finishedOn || now().toISOString();
            const patch = {
                contractSigned: true,
                contractSignedAt: signedAt,
                contractSignedUrl: FIRMA_DOC_URL,
                contract_revision: CONTRACT_REVISION,
                contractAcceptedAt: acceptedAt || signedAt,
                [CONTRACT_SNAPSHOT_KEY]: fresh.extra.firma_contract_snapshot || buildContractSnapshot(fresh.row, fresh.extra, now()),
                contract_signature_provider: FIRMA_PROVIDER,
                firma_status: 'completed',
                firma_completed_at: signedAt,
                firma_archived_at: now().toISOString(),
                firma_pdf_sha256: stored.sha256,
                firma_pdf_bytes: stored.byteSize,
            };
            if (!fresh.extra.contract_version) patch.contract_version = CONTRACT_VERSION;
            merged = await mergeClientExtra(conn, row.id, patch, ['firma_last_error']);
        } catch (err) {
            console.error('[firma] finalisation impossible :', shortError(err));
            await mergeQuiet(conn, row.id, { firma_last_error: shortError(err), firma_finalize_attempts: (Number(fresh.extra.firma_finalize_attempts) || 0) + 1 });
            return { state: 'error', error: 'FINALIZE_FAILED', firmaDown: isFirmaDown(err) };
        }
        console.log('[firma] contrat signé archivé (%s, %s octets)', source, merged.firma_pdf_bytes);
        // 9. Document + email (avec le PDF scellé en pièce jointe).
        return await afterArchive({ ...ctx, row: fresh.row, extra: merged, bytes });
    } finally {
        await releaseFirmaLock(conn, lockKey, token);
    }
}

// --------------------------------------------------------------------------------------------------------------------
// 7.5 Statut terminal (webhook, cron) / recherche par demande / 7.6 téléchargement
// --------------------------------------------------------------------------------------------------------------------

/** Fiche dont la demande EN COURS est `requestId` (webhook). */
export async function findClientByFirmaRequest(conn, requestId) {
    if (typeof requestId !== 'string' || !/^[A-Za-z0-9-]{8,64}$/.test(requestId)) return null;
    const res = await conn.execute('SELECT id, email, name, extra_info FROM clients WHERE extra_info LIKE ?', [`%${requestId}%`]);
    const matches = (res.rows || []).filter((r) => parseExtraInfo(r.extra_info).firma_request_id === requestId);
    if (!matches.length) return null;
    if (matches.length > 1) console.warn('[firma] plusieurs fiches pour une même demande : la première est utilisée');
    return readClientRow(conn, matches[0].id);
}

/** Expirée / refusée / annulée (ou erreur signalée, ex. sceau en pause) : seulement pour la demande en cours, jamais après signature. */
export async function markFirmaRequestStatus({ conn, requestId, status, error } = {}) {
    await ensureFirmaTables(conn);
    let found;
    try {
        found = await findClientByFirmaRequest(conn, requestId);
    } catch (err) {
        if (err?.message === 'EXTRA_UNREADABLE') return { updated: false };
        throw err;
    }
    if (!found || found.extra.firma_request_id !== requestId) return { updated: false };
    if (found.extra.firma_status === 'completed' || found.extra.firma_status === VOIDED || isFirmaSignedContract(found.extra)) return { updated: false };
    if (error) {
        await mergeClientExtra(conn, found.row.id, { firma_last_error: shortError(error) });
        return { updated: true };
    }
    if (!TERMINAL_STATES.includes(status)) return { updated: false };
    if (found.extra.firma_status === status) return { updated: false };
    await mergeClientExtra(conn, found.row.id, { firma_status: status });
    return { updated: true };
}

/**
 * PDF scellé d'un contrat signé via Firma : notre copie (vérifiée, ≤ 4,4 Mo pour tenir dans une réponse Vercel),
 * sinon un lien Firma frais (valable 1 h, jamais stocké). null si le contrat n'est pas signé via Firma.
 */
export async function getSealedPdfForDownload({ conn, clientId, client } = {}) {
    await ensureFirmaTables(conn);
    let found;
    try {
        found = await readClientRow(conn, clientId);
    } catch (err) {
        if (err?.message === 'EXTRA_UNREADABLE') return null;
        throw err;
    }
    if (!found || !isFirmaSignedContract(found.extra)) return null;
    const { row, extra } = found;
    const cfg = getFirmaConfig();
    // Signature de test : jamais servie comme « contrat signé » par un serveur qui n'est pas en test.
    if (isFirmaTestSignature(extra) && !honoursTestSignatures(cfg)) return null;
    const id = extra.firma_request_id;
    const label = String(row.company || extra.nomSociete || row.id || 'contrat').replace(/[^A-Za-z0-9_-]/g, '_');
    const filename = `Contrat_Signe_${label}.pdf`;
    let bytes = id ? await loadSealedPdf(conn, id) : null;
    if (bytes && extra.firma_pdf_sha256 && sha256Hex(bytes) !== extra.firma_pdf_sha256) {
        console.error('[firma] copie du PDF scellé différente de l’empreinte enregistrée');
        bytes = null;
    }
    if (bytes && bytes.length <= FIRMA_DOWNLOAD_MAX_BYTES) return { kind: 'bytes', bytes, filename };
    if (!id || !cfg.available || extra.firma_mode !== cfg.mode) return null;
    try {
        const dl = await (client || getFirmaClient()).download(id);
        if (dl.status === 'finished' && dl.isPartial === false && dl.downloadUrl) return { kind: 'url', url: dl.downloadUrl, filename };
    } catch (err) {
        console.error('[firma] lien de téléchargement de secours indisponible :', err?.status ?? '', err?.code || err?.message || err);
    }
    return null;
}
