/**
 * Appels navigateur → /api/firma-signature (le jeton Clerk est ajouté par apiAuth). Ne journalise jamais signerId.
 *
 * `fetch` simple, jamais `fetchWithRetry` : démarrer ou finaliser une signature ne doit jamais être rejoué
 * automatiquement par la couche réseau (une demande Firma en double est facturée).
 */

const ENDPOINT = '/api/firma-signature';
const JSON_HEADERS = Object.freeze({ 'Content-Type': 'application/json' });
/** Au-delà, l'état est considéré comme indisponible : l'espace client garde la signature actuelle. */
const STATE_TIMEOUT_MS = 10_000;

async function readJson(response) {
    try {
        const data = await response.json();
        return data && typeof data === 'object' ? data : null;
    } catch {
        return null;
    }
}

/** Erreur portant le statut HTTP et le code du serveur (traduits côté interface par `code`). */
function apiError(status, data, fallbackMessage) {
    const message = (data && typeof data.error === 'string' && data.error.trim()) || fallbackMessage || `Erreur ${status}`;
    const err = new Error(message);
    err.status = status;
    err.code = (data && typeof data.code === 'string' && data.code) || null;
    if (Array.isArray(data?.missing)) err.missing = data.missing;
    return err;
}

function networkError(cause) {
    const err = new Error('Connexion au serveur impossible.');
    err.status = 0;
    err.code = 'NETWORK_ERROR';
    err.cause = cause;
    return err;
}

async function send(url, { method = 'GET', body, signal } = {}) {
    try {
        return await fetch(url, {
            method,
            headers: { ...JSON_HEADERS },
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
            ...(signal ? { signal } : {}),
        });
    } catch (cause) {
        throw networkError(cause);
    }
}

const stateUrl = (clientId, extra = '') => `${ENDPOINT}?clientId=${encodeURIComponent(clientId)}${extra}`;

/**
 * État de la signature Firma du dossier. Ne lève jamais : en cas d'échec (réseau, session, route absente,
 * délai dépassé) → `{ available: false, ready: false, error }`, et l'espace client garde la signature actuelle.
 */
export async function getFirmaState(clientId) {
    if (!clientId) return { available: false, ready: false, error: 'NO_CLIENT' };
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), STATE_TIMEOUT_MS) : null;
    try {
        const response = await send(stateUrl(clientId), { signal: controller?.signal });
        const data = await readJson(response);
        if (!response.ok || !data) {
            return { available: false, ready: false, error: data?.code || `HTTP_${response.status}` };
        }
        return data;
    } catch (err) {
        return { available: false, ready: false, error: err?.cause?.name === 'AbortError' ? 'TIMEOUT' : (err?.code || 'NETWORK_ERROR') };
    } finally {
        if (timer) clearTimeout(timer);
    }
}

/** Crée (ou réutilise) la demande de signature du titulaire du dossier → `{ state: 'pending', signerId, expiresAt }` ou `{ state: 'completed', signedAt, patch }`. */
export async function startFirmaSignature(clientId, lang) {
    const response = await send(ENDPOINT, { method: 'POST', body: { action: 'start', clientId, lang } });
    const data = await readJson(response);
    if (!response.ok || !data) throw apiError(response.status, data, 'Impossible de préparer le contrat pour la signature.');
    return data;
}

/**
 * Archive le contrat scellé une fois signé chez Firma. 200 (terminé, expiré, refusé, annulé) et 202 (en cours) résolvent,
 * avec `httpStatus` ; tout autre statut lève une erreur (`.status`, `.code`).
 */
export async function finalizeFirmaSignature(clientId) {
    const response = await send(ENDPOINT, { method: 'POST', body: { action: 'finalize', clientId } });
    const data = await readJson(response);
    if ((response.status === 200 || response.status === 202) && data) return { ...data, httpStatus: response.status };
    throw apiError(response.status, data, 'Finalisation de la signature impossible.');
}

/** Admin : annule la demande en cours et en crée une nouvelle. */
export async function restartFirmaSignature(clientId) {
    const response = await send(ENDPOINT, { method: 'POST', body: { action: 'restart', clientId } });
    const data = await readJson(response);
    if (!response.ok || !data) throw apiError(response.status, data, 'Impossible de relancer la demande de signature.');
    return data;
}

function saveBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    // Révocation différée : Safari annule le téléchargement si le lien disparaît aussitôt.
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/**
 * Télécharge le contrat scellé (copie stockée chez nous, jamais regénérée). Si notre copie manque, le serveur
 * renvoie un lien Firma temporaire (`fallbackUrl`) ouvert dans un nouvel onglet. Lève une erreur sinon.
 */
export async function downloadFirmaSignedContract(clientId, filename = 'Contrat_signe.pdf') {
    const response = await send(stateUrl(clientId, '&download=1'));
    const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase();
    if (response.ok && contentType.includes('application/pdf')) {
        const blob = await response.blob();
        saveBlob(blob, filename || 'Contrat_signe.pdf');
        return;
    }
    const data = await readJson(response);
    const fallbackUrl = typeof data?.fallbackUrl === 'string' ? data.fallbackUrl : '';
    // Jamais de javascript: ou d'autre schéma : uniquement un lien https.
    if (response.ok && /^https:\/\//i.test(fallbackUrl)) {
        window.open(fallbackUrl, '_blank', 'noopener,noreferrer');
        return;
    }
    throw apiError(response.status, data, 'Contrat signé introuvable.');
}
