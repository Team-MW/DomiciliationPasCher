/**
 * Rattrapage horaire de la signature Firma (appelé par api/cron/reminders.js, toutes les heures, APRÈS les autres tâches).
 *
 * Firma ne réessaie un webhook que 3 fois, et le client peut fermer l'onglet juste après avoir signé :
 * ce passage finalise les contrats signés chez Firma mais pas encore archivés chez nous, met à jour les
 * demandes expirées/refusées, et retente l'email « contrat signé » (5 essais au plus).
 * La finalisation (api/_firma-flow.js) est idempotente : webhook, client et cron peuvent se croiser sans doublon.
 *
 * Temps borné (Firma n'a pas de garantie de disponibilité) : heure limite `deadline` transmise au client Firma (appels de 8 s
 * au plus, sans nouvel essai), aucun dossier commencé sans 8 s devant lui, et arrêt des appels à Firma au premier signe de
 * panne (les emails à renvoyer, qui n'appellent pas Firma, partent quand même).
 * Ordre : les signatures retrouvées chez Firma (liste des demandes terminées, un seul appel) d'abord, puis les emails, puis
 * les demandes en attente, celles vérifiées le moins récemment en premier (`firma_checked_at`) : aucune n'est oubliée.
 */
import { getFirmaConfig, getFirmaClient } from './_firma.js';
import { mergeClientExtra } from './_firma-store.js';
import { parseExtraInfo } from '../src/utils/contractLegalFields.js';
import { hasSignedContract } from '../shared/contract.js';
import { isFirmaSignedContract } from '../shared/firmaContract.js';

/** Au-delà, l'email « contrat signé » n'est plus retenté automatiquement (l'admin voit « e-mail non envoyé »). */
export const FIRMA_EMAIL_MAX_ATTEMPTS = 5;

/** Seules les demandes ENVOYÉES peuvent être signées : un brouillon (envoi échoué) n'est jamais interrogé. */
const PENDING_STATUSES = new Set(['sent']);
/** Signé chez Firma d'abord (le client attend son contrat), puis l'email, puis les demandes en attente. */
const PRIORITY = { archive: 0, email: 1, pending: 2 };
/** Délai de chaque appel à Firma pendant le cron (sans nouvel essai). */
const CRON_CALL_TIMEOUT_MS = 8_000;
/** Temps minimal restant pour commencer un dossier. */
const MIN_TIME_PER_CANDIDATE_MS = 8_000;
const DISCOVERY_PAGE_SIZE = 50;

const isFirmaOutage = (err) => err?.name === 'FirmaError' && (err.status === 0 || err.status >= 500 || err.status === 429);

/**
 * Pourquoi ce dossier doit être repris par le cron (null = rien à faire).
 * - `pending` : demande envoyée et contrat pas encore signé ;
 * - `archive` : signé chez Firma mais copie scellée pas encore stockée chez nous ;
 * - `email` : contrat Firma archivé, email avec la pièce jointe pas encore parti (moins de 5 essais).
 * Une demande de l'autre mode (test/live) et un contrat signé par l'ancien système ne sont jamais repris.
 */
export function firmaCatchUpReason(extra, mode) {
    if (!extra?.firma_request_id || !mode || extra.firma_mode !== mode) return null;
    if (isFirmaSignedContract(extra)) {
        const attempts = Number(extra.firma_email_attempts) || 0;
        return !extra.firma_email_sent_at && attempts < FIRMA_EMAIL_MAX_ATTEMPTS ? 'email' : null;
    }
    if (hasSignedContract(extra)) return null;
    if (extra.firma_status === 'completed' && !extra.firma_archived_at) return 'archive';
    if (PENDING_STATUSES.has(extra.firma_status)) return 'pending';
    return null;
}

/**
 * @param {{ conn, baseUrl, now?: () => Date, limit?: number, budgetMs?: number, deadline?: number, finalize?: Function, client?: object }} options
 *   `deadline` : heure limite (ms, horloge réelle) ; à défaut `budgetMs` à partir de maintenant.
 * @returns {Promise<{} | { firma: { checked: number, completed: number, emailsRetried: number, errors: number } }>}
 *   `{}` sans Firma configuré (aucune requête : la réponse du cron reste celle d'avant).
 */
export async function processFirmaCatchUp({ conn, baseUrl, now = () => new Date(), limit = 8, budgetMs = 35000, deadline, finalize, client } = {}) {
    if (!conn) return {};
    const cfg = getFirmaConfig();
    if (!cfg?.available) return {};
    const startedAt = now().getTime();
    const budget = Number.isFinite(deadline) ? deadline - Date.now() : budgetMs;
    const endAt = startedAt + budget;
    const remaining = () => endAt - now().getTime();

    // Sans guillemets : extra_info peut être double-encodé (\"firma_request_id\"). Les dossiers terminés (email
    // « contrat signé » parti) sont exclus dès la requête : sinon chaque passage relirait la fiche complète
    // (justificatifs en base64 compris) de tous les clients signés depuis le début.
    const { rows = [] } = await conn.execute("SELECT id, extra_info FROM clients WHERE extra_info LIKE '%firma_request_id%' AND extra_info NOT LIKE '%firma_email_sent_at%'");
    const candidates = [];
    for (const row of rows) {
        const extra = parseExtraInfo(row.extra_info);
        const reason = firmaCatchUpReason(extra, cfg.mode);
        if (!reason) continue;
        candidates.push({
            clientId: row.id,
            requestId: extra.firma_request_id,
            reason,
            checkedAt: Date.parse(extra.firma_checked_at || '') || 0,
            at: Date.parse(extra.firma_sent_at || extra.firma_created_at || '') || 0,
        });
    }

    const stats = { checked: 0, completed: 0, emailsRetried: 0, errors: 0 };
    if (candidates.length === 0) return { firma: stats };

    // Client Firma du passage : délai court, aucun nouvel essai, jamais au-delà de l'heure limite (horloge réelle).
    const firma = client || getFirmaClient({ timeoutMs: CRON_CALL_TIMEOUT_MS, noRetry: true, deadline: Date.now() + Math.max(0, budget) });
    let firmaDown = false;

    // Webhook perdu : une demande signée reste « sent » chez nous. Une seule lecture de la liste des demandes terminées
    // la fait passer en tête, quel que soit le nombre de demandes en attente.
    if (candidates.some((c) => c.reason === 'pending') && firma?.listFinishedRequests && remaining() >= MIN_TIME_PER_CANDIDATE_MS) {
        try {
            const finished = new Set((await firma.listFinishedRequests({ pageSize: DISCOVERY_PAGE_SIZE })).map((r) => r.id));
            for (const c of candidates) if (c.reason === 'pending' && finished.has(c.requestId)) c.reason = 'archive';
        } catch (err) {
            console.error('[firma-catchup] liste des demandes terminées indisponible :', err?.status ?? '', err?.code || err?.message || err);
            if (isFirmaOutage(err)) firmaDown = true;
        }
    }
    candidates.sort((a, b) => PRIORITY[a.reason] - PRIORITY[b.reason] || a.checkedAt - b.checkedAt || a.at - b.at);
    const selected = candidates.slice(0, Math.max(0, limit));

    // Chargé seulement s'il y a du travail : le cron horaire n'embarque pas jsPDF pour rien.
    const run = finalize || (await import('./_firma-flow.js')).finalizeFirmaSignature;
    for (const candidate of selected) {
        // Budget : le reste attend le passage suivant (le cron a une durée maximale de 60 s).
        if (remaining() < MIN_TIME_PER_CANDIDATE_MS) break;
        // Firma en panne pendant ce passage : plus aucun appel à Firma ; l'email (sans Firma) part quand même.
        if (firmaDown && candidate.reason !== 'email') continue;
        stats.checked += 1;
        let result = null;
        try {
            result = await run({ conn, clientId: candidate.clientId, source: 'cron', waitMs: 0, baseUrl, ...(firma ? { client: firma } : {}) });
            if (result?.state === 'error') {
                stats.errors += 1;
                if (result.firmaDown) firmaDown = true;
            } else if (candidate.reason === 'email') stats.emailsRetried += 1;
            else if (result?.state === 'completed') stats.completed += 1;
        } catch (err) {
            // Un dossier en échec n'empêche jamais les suivants.
            stats.errors += 1;
            if (isFirmaOutage(err)) firmaDown = true;
            console.error('[firma-catchup] dossier', candidate.clientId, ':', err?.message || err);
        }
        // Vérifié à cette heure : passe derrière les autres au prochain passage (rotation des demandes en attente).
        if (candidate.reason !== 'email' && result?.state !== 'completed') {
            try {
                await mergeClientExtra(conn, candidate.clientId, { firma_checked_at: now().toISOString() });
            } catch (err) {
                console.error('[firma-catchup] date de vérification non enregistrée :', err?.message || err);
            }
        }
    }
    return { firma: stats };
}
