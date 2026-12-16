import { readServerEnv } from './_env.js';
import { FIRMA_ANCHOR_CLIENT_SIGNATURE, FIRMA_ANCHOR_CLIENT_INITIALS, FIRMA_ANCHOR_CLIENT_DATE, FIRMA_FIELD_SIZE } from '../shared/firmaContract.js';
import { getContractLegalFields } from '../src/utils/contractLegalFields.js';

/**
 * Client de l'API Firma.dev (signature électronique du CONTRAT de domiciliation). Serveur uniquement.
 *
 * - La clé (`FIRMA_API_KEY`, lue par readServerEnv) n'apparaît jamais dans un message, un journal ou une réponse ;
 *   ni le document en base64, ni l'identifiant du signataire (clé d'accès secrète à la page de signature).
 * - Firma n'a pas de clé d'idempotence : un POST (création, envoi, annulation) n'est JAMAIS rejoué automatiquement
 *   (une enveloppe en double est facturée). Seuls les GET sont retentés une fois (jamais avec `noRetry`, ex. le cron).
 * - `deadline` (horodatage ms) : aucun appel ne dépasse cette heure (délai de chaque appel raccourci, aucun nouvel essai
 *   qui n'aurait pas le temps d'aboutir) ; le cron horaire s'en sert pour ne jamais dépasser sa durée maximale.
 * - La forme du statut diffère selon l'appel (« draft » à la création, objet de booléens dans GET /{id}, chaîne ailleurs) :
 *   tout est normalisé ici.
 */
export const FIRMA_API_BASE = 'https://api.firma.dev/functions/v1/signing-request-api';

const TIMEOUT_MS = 15_000;
const PDF_TIMEOUT_MS = 30_000;
const PDF_MIN_BYTES = 10 * 1024;
const PDF_MAX_BYTES = 15 * 1024 * 1024;
const RETRY_AFTER_MAX_MS = 5_000;
/** En dessous, un appel n'est même pas tenté (il n'aurait pas le temps d'aboutir avant `deadline`). */
const MIN_CALL_MS = 1_000;
const EXPIRATION_HOURS = 720;
// Types de champs Firma. En constantes : tests/emailHistory.test.jsx lit les littéraux `type: '…'` de api/
// comme des types d'email.
const FIELD_SIGNATURE = 'signature';
const FIELD_INITIAL = 'initial';
const FIELD_STAMP = 'stamp';
const FIELD_DATE = 'date';
/** Taille maximale du texte de la date (Firma : 8 à 48). */
const FIRMA_DATE_FONT_SIZE = 10;

const reported = new Set();
const reportOnce = (key, message) => {
    if (reported.has(key)) return;
    reported.add(key);
    console.error(message);
};

/**
 * Firma est-il utilisable par ce serveur ? Sans `FIRMA_API_KEY`, tout fonctionne comme avant (signature dans le navigateur).
 * Une clé de TEST en production est refusée : elle produirait des contrats « TESTING » sans valeur juridique.
 */
export function getFirmaConfig() {
    const key = readServerEnv('FIRMA_API_KEY');
    const workspaceId = readServerEnv('FIRMA_WORKSPACE_ID') || null;
    if (!key) return { available: false, mode: null, reason: 'NOT_CONFIGURED', workspaceId };
    const mode = key.startsWith('firma_test_') ? 'test' : key.startsWith('firma_live_') ? 'live' : null;
    if (!mode) {
        reportOnce('invalid', '[firma] FIRMA_API_KEY ne commence ni par firma_test_ ni par firma_live_ : signature Firma désactivée.');
        return { available: false, mode: null, reason: 'INVALID_KEY', workspaceId };
    }
    if (process.env.VERCEL_ENV === 'production' && mode === 'test') {
        reportOnce('test-in-prod', '[firma] Clé Firma de TEST en production : signature Firma désactivée (contrats sans valeur juridique).');
        return { available: false, mode, reason: 'TEST_KEY_IN_PRODUCTION', workspaceId };
    }
    return { available: true, mode, reason: null, workspaceId };
}

export class FirmaError extends Error {
    constructor(message, { status, code, retryAfter, detail } = {}) {
        super(message);
        this.name = 'FirmaError';
        this.status = status ?? 0;
        this.code = code || null;
        this.retryAfter = retryAfter ?? null;
        // Texte d'erreur de Firma (tronqué, identifiants masqués) : utile au diagnostic, jamais montré au client.
        this.detail = detail || null;
    }
}

let fetchOverride = null;
/** Tests uniquement : remplace fetch pour TOUS les appels Firma (y compris le téléchargement du PDF). */
export function __setFirmaFetchForTests(fn) {
    fetchOverride = typeof fn === 'function' ? fn : null;
}

/**
 * Client prêt à l'emploi, ou null si Firma n'est pas utilisable (voir getFirmaConfig).
 * @param {{ timeoutMs?: number, noRetry?: boolean, deadline?: number }} [options]
 */
export function getFirmaClient(options = {}) {
    if (!getFirmaConfig().available) return null;
    return createFirmaClient({ ...options, apiKey: readServerEnv('FIRMA_API_KEY') });
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const maskIds = (text) => String(text || '').replace(UUID_RE, '{id}');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Retry-After : secondes, ou date HTTP. → millisecondes (null si absent/illisible). */
function parseRetryAfter(value) {
    if (value === null || value === undefined || value === '') return null;
    const seconds = Number(value);
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
    const at = Date.parse(value);
    return Number.isFinite(at) ? Math.max(0, at - Date.now()) : null;
}

const toIso = (value) => {
    if (!value) return null;
    const t = Date.parse(value);
    return Number.isFinite(t) ? new Date(t).toISOString() : null;
};

/** État normalisé d'une demande (GET /signing-requests/{id}) : statut OBJET de booléens, ou chaîne (défensif). */
export function normalizeFirmaRequest(raw, now = Date.now()) {
    const st = raw?.status;
    let sent = false;
    let finished = false;
    let cancelled = false;
    let declined = false;
    let expired = false;
    if (st && typeof st === 'object') {
        sent = st.sent === true;
        finished = st.finished === true;
        cancelled = st.cancelled === true;
        declined = st.declined === true;
        expired = st.expired === true;
    } else if (typeof st === 'string') {
        const s = st.toLowerCase();
        finished = s === 'finished' || s === 'completed';
        cancelled = s === 'cancelled' || s === 'canceled';
        declined = s === 'declined';
        expired = s === 'expired';
        sent = finished || declined || expired || s === 'in_progress' || s === 'sent';
    }
    const ts = raw?.timestamps || {};
    const sentOn = toIso(ts.sent_on || raw?.sent_on);
    const finishedOn = toIso(ts.finished_on || raw?.finished_on);
    const expiresAt = toIso(raw?.expires_at);
    const nowMs = now instanceof Date ? now.getTime() : Number(now);
    const state = finished ? 'completed'
        : declined ? 'declined'
            : cancelled ? 'cancelled'
                : (expired || (expiresAt && Date.parse(expiresAt) < nowMs)) ? 'expired'
                    : sent ? 'sent' : 'draft';
    return {
        id: raw?.id || null,
        sent, finished, cancelled, declined, expired,
        state,
        sentOn, finishedOn, expiresAt,
        certificateGenerated: raw?.certificate?.generated === true,
        certificateError: raw?.certificate?.has_error === true,
    };
}

/**
 * @param {{ apiKey: string, fetchImpl?: Function, timeoutMs?: number, noRetry?: boolean, deadline?: number }} options
 *   `timeoutMs` : délai maximal de chaque appel JSON (15 s par défaut) ; `noRetry` : aucun nouvel essai, même pour un GET ;
 *   `deadline` : heure limite (ms) de tous les appels de ce client.
 */
export function createFirmaClient({ apiKey, fetchImpl, timeoutMs: callTimeoutMs, noRetry = false, deadline = null } = {}) {
    if (!apiKey) throw new FirmaError('Firma : clé absente', { code: 'NOT_CONFIGURED' });
    const doFetch = (...args) => (fetchImpl || fetchOverride || globalThis.fetch)(...args);
    // Texte d'erreur venu de l'extérieur : identifiants masqués et clé retirée, quoi qu'il contienne.
    const scrub = (text, max) => maskIds(text).split(apiKey).join('***').slice(0, max);
    const remainingMs = () => (Number.isFinite(deadline) ? deadline - Date.now() : Infinity);
    /** Délai de l'appel, borné par `deadline` ; plus assez de temps → TIMEOUT sans appel. */
    const budgetFor = (timeoutMs) => {
        const ms = Math.min(timeoutMs, remainingMs());
        if (ms < MIN_CALL_MS) throw new FirmaError('Firma : temps imparti épuisé', { status: 0, code: 'TIMEOUT' });
        return ms;
    };
    /** Nouvel essai possible : jamais avec `noRetry`, et seulement s'il reste le temps d'attendre puis d'appeler. */
    const canRetryAfter = (waitMs) => !noRetry && remainingMs() - waitMs >= MIN_CALL_MS;

    async function timedFetch(url, init, timeoutMs, readAs) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), budgetFor(timeoutMs));
        try {
            const res = await doFetch(url, { ...init, signal: controller.signal });
            const payload = readAs === 'buffer' ? Buffer.from(await res.arrayBuffer()) : await res.text();
            return { res, payload };
        } catch (err) {
            const timedOut = controller.signal.aborted;
            throw new FirmaError(timedOut ? 'Firma : délai dépassé' : 'Firma injoignable', {
                status: 0, code: timedOut ? 'TIMEOUT' : 'NETWORK_ERROR', detail: timedOut ? null : scrub(err?.message, 200),
            });
        } finally {
            clearTimeout(timer);
        }
    }

    /** Appel JSON de l'API. GET : 1 nouvel essai après 1 s (réseau / 5xx) et 1 après Retry-After (429). POST : jamais. */
    async function call(method, path, { body, timeoutMs = callTimeoutMs || TIMEOUT_MS, query } = {}) {
        const canRetry = method === 'GET';
        let retriedFailure = false;
        let retriedRateLimit = false;
        const url = `${FIRMA_API_BASE}${path}${query ? `?${new URLSearchParams(query)}` : ''}`;
        const label = `${method} ${maskIds(path)}`;
        for (;;) {
            let res;
            let text;
            try {
                ({ res, payload: text } = await timedFetch(url, {
                    method,
                    headers: { Authorization: apiKey, 'Content-Type': 'application/json', Accept: 'application/json' },
                    body: body === undefined ? undefined : JSON.stringify(body),
                }, timeoutMs));
            } catch (err) {
                if (canRetry && !retriedFailure && canRetryAfter(1000)) {
                    retriedFailure = true;
                    await sleep(1000);
                    continue;
                }
                throw err;
            }
            let data = null;
            try {
                data = text ? JSON.parse(text) : null;
            } catch {
                data = null;
            }
            if (res.ok) return { status: res.status, data };
            const retryAfter = parseRetryAfter(res.headers?.get?.('retry-after'));
            if (canRetry && res.status === 429 && !retriedRateLimit && (retryAfter === null || retryAfter <= RETRY_AFTER_MAX_MS) && canRetryAfter(retryAfter ?? 1000)) {
                retriedRateLimit = true;
                await sleep(retryAfter ?? 1000);
                continue;
            }
            const failureWait = retryAfter !== null && retryAfter <= RETRY_AFTER_MAX_MS ? retryAfter : 1000;
            if (canRetry && res.status >= 500 && !retriedFailure && canRetryAfter(failureWait)) {
                retriedFailure = true;
                await sleep(failureWait);
                continue;
            }
            const code = typeof data?.code === 'string' ? data.code : null;
            const detail = scrub(typeof data?.error === 'string' ? data.error : typeof data?.message === 'string' ? data.message : '', 300);
            throw new FirmaError(`Firma ${label} → ${res.status}${code ? ` ${code}` : ''}`, { status: res.status, code, retryAfter, detail });
        }
    }

    const pathId = (id) => {
        if (typeof id !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(id)) throw new FirmaError('Firma : identifiant de demande invalide', { code: 'INVALID_ID' });
        return encodeURIComponent(id);
    };

    return {
        /** POST /signing-requests (brouillon : aucun email, aucun crédit). */
        async createDraft(body) {
            const { data } = await call('POST', '/signing-requests', { body, timeoutMs: PDF_TIMEOUT_MS });
            const temps = Array.isArray(body?.recipients) ? body.recipients : [];
            const recipients = (Array.isArray(data?.recipients) ? data.recipients : []).map((r) => {
                const temp = temps.find((t) => (t.order ?? 1) === (r.order ?? 1) && String(t.email || '').toLowerCase() === String(r.email || '').toLowerCase());
                return { id: r.id, email: r.email, order: r.order ?? 1, ...(temp ? { tempId: temp.id } : {}) };
            });
            return {
                id: data?.id || null,
                state: 'draft',
                recipients,
                settings: data?.settings && typeof data.settings === 'object' ? data.settings : null,
                fields: Array.isArray(data?.fields) ? data.fields : [],
                sealParticipants: Array.isArray(data?.seal_participants) ? data.seal_participants : [],
            };
        },
        /** POST /signing-requests/{id}/send (sans corps). Déjà envoyée (409) = succès. */
        async send(id) {
            try {
                await call('POST', `/signing-requests/${pathId(id)}/send`);
                return { alreadySent: false };
            } catch (err) {
                if (err instanceof FirmaError && err.status === 409 && (err.code === 'ALREADY_SENT' || err.code === 'SEND_IN_PROGRESS')) return { alreadySent: true };
                throw err;
            }
        },
        async getRequest(id) {
            const { data } = await call('GET', `/signing-requests/${pathId(id)}`);
            return normalizeFirmaRequest(data, Date.now());
        },
        async getUsers(id) {
            const { data } = await call('GET', `/signing-requests/${pathId(id)}/users`);
            const list = Array.isArray(data?.results) ? data.results : Array.isArray(data) ? data : [];
            return list.map((u) => ({ id: u.id, email: u.email, order: u.order ?? null, finishedOn: toIso(u.finished_on), declinedOn: toIso(u.declined_on) }));
        },
        /** Champs placés (positions en % de page). Sert au script de contrôle du brouillon. */
        async getFields(id) {
            const { data } = await call('GET', `/signing-requests/${pathId(id)}/fields`);
            return Array.isArray(data?.results) ? data.results : Array.isArray(data) ? data : [];
        },
        /** GET /{id}/download : 200 aussi AVANT la fin (status in_progress, is_partial true). 409 = certificat en cours. */
        async download(id) {
            try {
                const { data } = await call('GET', `/signing-requests/${pathId(id)}/download`);
                return {
                    status: typeof data?.status === 'string' ? data.status : null,
                    isPartial: data?.is_partial !== false,
                    downloadUrl: typeof data?.download_url === 'string' ? data.download_url : null,
                    expiresAt: toIso(data?.expires_at),
                };
            } catch (err) {
                if (err instanceof FirmaError && err.status === 409) {
                    throw new FirmaError('Firma : certificat en cours de génération', { status: 409, code: 'CERTIFICATE_PENDING', retryAfter: err.retryAfter });
                }
                throw err;
            }
        },
        /** Téléchargement du lien pré-signé (valable 1 h) : jamais la clé, jamais l'URL dans un message. */
        async fetchPdf(url) {
            let parsed;
            try {
                parsed = new URL(String(url));
            } catch {
                throw new FirmaError('Firma : lien de téléchargement invalide', { code: 'BAD_DOWNLOAD_URL' });
            }
            if (parsed.protocol !== 'https:') throw new FirmaError('Firma : lien de téléchargement non sécurisé', { code: 'BAD_DOWNLOAD_URL' });
            let attempt = 0;
            for (;;) {
                attempt += 1;
                let res;
                let bytes;
                try {
                    ({ res, payload: bytes } = await timedFetch(parsed.href, { method: 'GET' }, PDF_TIMEOUT_MS, 'buffer'));
                } catch (err) {
                    if (attempt === 1 && canRetryAfter(1000)) {
                        await sleep(1000);
                        continue;
                    }
                    throw err;
                }
                if (!res.ok) {
                    if (res.status >= 500 && attempt === 1 && canRetryAfter(1000)) {
                        await sleep(1000);
                        continue;
                    }
                    throw new FirmaError(`Firma : téléchargement du PDF refusé (${res.status})`, { status: res.status, code: 'PDF_DOWNLOAD_FAILED' });
                }
                if (bytes.subarray(0, 4).toString('latin1') !== '%PDF') throw new FirmaError('Firma : le fichier téléchargé n’est pas un PDF', { code: 'NOT_A_PDF' });
                if (bytes.length < PDF_MIN_BYTES || bytes.length > PDF_MAX_BYTES) throw new FirmaError(`Firma : taille de PDF inattendue (${bytes.length} octets)`, { code: 'PDF_SIZE' });
                return bytes;
            }
        },
        /** POST /{id}/cancel, sans prévenir le signataire. Déjà annulée (409) = succès. */
        async cancel(id, reason) {
            try {
                await call('POST', `/signing-requests/${pathId(id)}/cancel`, { body: { reason: String(reason || 'Annulée').slice(0, 500), notify_signers: false } });
                return { alreadyCancelled: false };
            } catch (err) {
                if (err instanceof FirmaError && err.status === 409 && err.code === 'ALREADY_CANCELLED') return { alreadyCancelled: true };
                throw err;
            }
        },
        /** DELETE /signing-requests/{id} : brouillons uniquement. */
        async deleteDraft(id) {
            await call('DELETE', `/signing-requests/${pathId(id)}`);
        },
        async listSeals({ workspaceId } = {}) {
            const { data } = await call('GET', '/seals', { query: workspaceId ? { workspace_id: workspaceId } : undefined });
            return Array.isArray(data?.seals) ? data.seals : [];
        },
        /**
         * Demandes TERMINÉES, les plus récentes d'abord (filtre `status=finished` et tri `finished_on` vérifiés le 16/12/2026).
         * Sert au cron : retrouver une signature dont le webhook a été perdu sans interroger chaque demande une à une.
         * @returns {Promise<Array<{ id: string, finishedOn: string|null }>>}
         */
        async listFinishedRequests({ pageSize = 50 } = {}) {
            const { data } = await call('GET', '/signing-requests', {
                query: { status: 'finished', sort_by: 'finished_on', sort_order: 'desc', page_size: String(Math.min(200, Math.max(1, pageSize))) },
            });
            const list = Array.isArray(data?.results) ? data.results : [];
            return list
                .filter((r) => r && typeof r.id === 'string' && String(r.status || '').toLowerCase() === 'finished')
                .map((r) => ({ id: r.id, finishedOn: toIso(r.finished_on || r.finished_date) }));
        },
    };
}

// --- Sceau d'organisation (décision D2) ---
const SEAL_READY_TTL_MS = 5 * 60 * 1000;
const SEAL_NOT_READY_TTL_MS = 60 * 1000;
/** Lecture des sceaux en échec (Firma lent, 429…) : réessayée vite, et jamais présentée comme « sceau absent ». */
const SEAL_ERROR_TTL_MS = 15 * 1000;
/** Sceau vu actif il y a moins d'une heure : une panne passagère de la lecture ne bloque pas les signatures. */
const SEAL_STALE_OK_MS = 60 * 60 * 1000;
const sealCache = new Map();
const sealLastReady = new Map();

/** Tests uniquement : vide les caches du module (sceau) et les avertissements « une fois ». */
export function __resetFirmaCachesForTests() {
    sealCache.clear();
    sealLastReady.clear();
    reported.clear();
}

/**
 * Le sceau par défaut de l'espace de travail est-il actif ? Seul un sceau d'ESPACE compte : un sceau de société porterait
 * le nom de la société Firma (« MICRODIDACT »), pas celui du domiciliataire.
 * `ERROR` = lecture impossible (Firma lent ou en panne, limite de débit) : ce n'est PAS un sceau manquant. Si le sceau était
 * actif il y a moins d'une heure, il est considéré comme toujours actif (Firma refuse de toute façon une demande sans sceau).
 * @returns {Promise<{ ready: boolean, reason: null|'NO_WORKSPACE_SEAL'|'NO_DEFAULT_SEAL'|'ERROR', stale?: boolean }>}
 */
export async function getSealStatus(client, { workspaceId } = {}) {
    const key = workspaceId || '';
    const cached = sealCache.get(key);
    if (cached && cached.until > Date.now()) return cached.value;
    let value;
    try {
        if (!client) throw new FirmaError('Firma : client indisponible', { code: 'NOT_CONFIGURED' });
        const seals = await client.listSeals({ workspaceId });
        const active = seals.filter((s) => s && !s.revoked_on && !(s.deleted === 1 || s.deleted === true)
            && s.companies_workspaces_id !== null && s.companies_workspaces_id !== undefined && s.companies_workspaces_id !== ''
            && (!workspaceId || s.companies_workspaces_id === workspaceId));
        if (!active.length) value = { ready: false, reason: 'NO_WORKSPACE_SEAL' };
        else if (!active.some((s) => s.is_default === 1 || s.is_default === true)) value = { ready: false, reason: 'NO_DEFAULT_SEAL' };
        else value = { ready: true, reason: null };
        if (value.ready) sealLastReady.set(key, Date.now());
        else sealLastReady.delete(key);
    } catch (err) {
        console.error('[firma] lecture des sceaux impossible :', err?.status ?? '', err?.code || err?.message || err);
        const lastReady = sealLastReady.get(key);
        value = lastReady && Date.now() - lastReady < SEAL_STALE_OK_MS ? { ready: true, reason: null, stale: true } : { ready: false, reason: 'ERROR' };
    }
    const ttl = value.reason === 'ERROR' || value.stale ? SEAL_ERROR_TTL_MS : value.ready ? SEAL_READY_TTL_MS : SEAL_NOT_READY_TTL_MS;
    sealCache.set(key, { value, until: Date.now() + ttl });
    return value;
}

const clip = (value, max) => String(value ?? '').trim().slice(0, max);

/**
 * Corps de création de la demande (POST /signing-requests). Fonction pure : utilisée par le parcours et par le script
 * de contrôle du brouillon. Toutes les valeurs de repères et de tailles viennent de shared/firmaContract.js.
 */
export function buildSigningRequestBody({ pdfBase64, clientRow, extra, layout, withSeal }) {
    const legal = getContractLegalFields({ ...clientRow, extra_info: extra ?? clientRow?.extra_info });
    const companyName = legal.compName;
    const body = {
        name: `Contrat de domiciliation — ${companyName} — dossier ${clientRow?.id}`.slice(0, 255),
        document: pdfBase64,
        language: 'fr',
        expiration_hours: EXPIRATION_HOURS,
        recipients: [{
            id: 'temp_1',
            first_name: clip(legal.prenom || legal.cName, 100),
            last_name: clip(legal.nom || legal.prenom || legal.cName, 100),
            email: String(clientRow?.email || '').trim().toLowerCase(),
            designation: 'Signer',
            order: 1,
            company: clip(companyName, 255),
            title: clip(legal.qualite, 100),
        }],
        anchor_tags: [
            { anchor_string: FIRMA_ANCHOR_CLIENT_SIGNATURE, type: FIELD_SIGNATURE, recipient_id: 'temp_1', occurrence: 0, width: FIRMA_FIELD_SIZE.signature.width, height: FIRMA_FIELD_SIZE.signature.height, required: true },
            { anchor_string: FIRMA_ANCHOR_CLIENT_INITIALS, type: FIELD_INITIAL, recipient_id: 'temp_1', occurrence: 0, width: FIRMA_FIELD_SIZE.initials.width, height: FIRMA_FIELD_SIZE.initials.height, required: true },
            // « Fait à Toulouse, le … » : date du jour de la signature, remplie par Firma (non modifiable par le client).
            // `required: false` obligatoire : un champ obligatoire ET non modifiable est vide à l'envoi → 400 « One or more
            // signers are missing required information » (essai réel du 16/12/2026) ; Firma le remplit quand le client signe.
            // `format_rules` : absent de l'OpenAPI des repères (avertissement « unknown property ») mais enregistré sur le champ
            // (essai réel du 16/12/2026) ; sans lui, la date sort au format AAAA-MM-JJ.
            {
                anchor_string: FIRMA_ANCHOR_CLIENT_DATE, type: FIELD_DATE, recipient_id: 'temp_1', occurrence: 0, width: FIRMA_FIELD_SIZE.date.width, height: FIRMA_FIELD_SIZE.date.height,
                required: false, read_only: true, date_signing_default: true, format_rules: { dateFormat: 'dd/MM/yyyy' },
                font_size: FIRMA_DATE_FONT_SIZE, // même taille que « Fait à Toulouse, le » (sinon la date remplit la hauteur du champ)
            },
        ],
        settings: {
            use_signing_order: true,
            send_signing_email: false,
            send_finish_email: false,
            send_expiration_email: false,
            send_cancellation_email: false,
            require_otp_verification: false,
            allow_decline: false,
            allow_download: true,
            attach_pdf_on_finish: false,
        },
    };
    if (withSeal === true) {
        const position = layout?.sealField?.position || {};
        body.seal_participants = [{ temp_id: 'seal-1', order: 2 }];
        body.fields = [{
            type: FIELD_STAMP,
            seal_participant_temp_id: 'seal-1',
            page_number: layout?.sealField?.page_number,
            position: { x: position.x, y: position.y, width: position.width, height: position.height },
        }];
    }
    return body;
}
