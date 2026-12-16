import crypto from 'crypto';
import { readServerEnv } from './_env.js';
import { getDbConn } from './_db.js';
import { publicSiteUrl } from './_email-kit.js';
import { getFirmaConfig } from './_firma.js';
import { finalizeFirmaSignature, markFirmaRequestStatus } from './_firma-flow.js';
import { ensureFirmaTables, recordWebhookEvent, markWebhookEventProcessed } from './_firma-store.js';

/**
 * Webhook Firma (signature électronique du contrat) : https://www.domiciliation-pas-cher.com/api/firma-webhook
 *
 * - `signing_request.completed` : le contrat est signé (client + sceau du Domiciliataire) → finalisation idempotente
 *   (PDF scellé stocké en base, contrat marqué signé, email avec le PDF). Budget de 4 s : Firma coupe à 5 s ;
 *   au-delà, le rattrapage horaire du cron (api/_firma-catchup.js) termine le travail.
 * - expirée / annulée / refusée / sceau en pause : statut mis à jour pour l'admin.
 *
 * Signature : en-tête `X-Firma-Signature: t=<s>,v1=<hex>` = HMAC-SHA256(secret tel quel, `${t}.` + corps BRUT),
 * puis `X-Firma-Signature-Old` (ancien secret, 7 jours après une rotation). Mise en service : FIRMA_WEBHOOK_SECRET
 * dans Vercel (scripts/firma-setup-webhook.mjs crée le webhook et enregistre le secret).
 * Ne jamais journaliser le contenu des événements (noms, emails) : type + identifiant de la demande seulement.
 */
export const config = { api: { bodyParser: false }, maxDuration: 30 };

/** Temps laissé à la finalisation avant de répondre (Firma considère l'envoi en échec après 5 s). */
const FINALIZE_BUDGET_MS = 4000;
const TIMED_OUT = Symbol('timeout');
const STATUS_EVENTS = {
    'signing_request.expired': 'expired',
    'signing_request.cancelled': 'cancelled',
    'signing_request.recipient.declined': 'declined',
};
/** Résultats de finalisation définitifs : l'événement est marqué traité (une nouvelle livraison sera ignorée). */
const FINAL_STATES = new Set(['completed', 'ignored', 'none']);

/**
 * Corps brut exigé par la vérification de signature (copie de api/stripe-webhook.js). On lit le flux AVANT de
 * toucher à `req.body`. (Serveur de dev : le flux est déjà lu, `req.body` est un Buffer.)
 * @returns {Promise<Buffer|null>} null si le corps a déjà été converti en objet : la signature est alors invérifiable.
 */
async function readRawBody(req) {
    if (typeof req[Symbol.asyncIterator] === 'function' && !req.readableEnded) {
        const chunks = [];
        for await (const chunk of req) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
        if (chunks.length > 0) return Buffer.concat(chunks);
    }
    if (Buffer.isBuffer(req.body)) return req.body;
    if (typeof req.body === 'string') return Buffer.from(req.body);
    if (req.body && typeof req.body === 'object') return null;
    return Buffer.alloc(0);
}

/**
 * Vérifie un en-tête `t=<secondes unix>,v1=<hex>[,v1=<hex>…]`.
 * Clé HMAC = le secret tel quel (chaîne de 64 caractères, PAS décodée en hexadécimal) ;
 * message = `${t}.` suivi des octets bruts du corps (jamais un JSON re-sérialisé).
 */
export function verifyFirmaSignature(raw, header, secret, { nowSec = Date.now() / 1000, toleranceSec = 300 } = {}) {
    if (typeof header !== 'string' || !header || typeof secret !== 'string' || !secret) return false;
    let t = null;
    const signatures = [];
    for (const part of header.split(',')) {
        const index = part.indexOf('=');
        if (index < 0) continue;
        const key = part.slice(0, index).trim();
        const value = part.slice(index + 1).trim();
        if (key === 't' && t === null) t = value;
        else if (key === 'v1') signatures.push(value);
    }
    if (!t || !/^\d{1,12}$/.test(t)) return false;
    if (!(Math.abs(Number(nowSec) - Number(t)) <= toleranceSec)) return false;
    const body = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw ?? ''));
    const expected = crypto.createHmac('sha256', secret).update(Buffer.concat([Buffer.from(`${t}.`), body])).digest();
    return signatures.some((v1) => {
        if (!/^[0-9a-f]+$/i.test(v1) || v1.length !== expected.length * 2) return false;
        return crypto.timingSafeEqual(expected, Buffer.from(v1, 'hex'));
    });
}

const header = (req, name) => {
    const value = req.headers?.[name];
    return Array.isArray(value) ? value[0] : value;
};

/** Identifiant de demande Firma plausible (le LIKE de recherche ne doit jamais recevoir « % » ou une chaîne vide). */
const isRequestId = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(value);

async function markProcessed(conn, eventKey) {
    try {
        await markWebhookEventProcessed(conn, eventKey);
    } catch (err) {
        console.error('[firma-webhook] marquage « traité » impossible :', err?.message || err);
    }
}

export default async function handler(req, res) {
    if (req.method !== 'POST') {
        return res.status(405).json({ message: 'Method Not Allowed' });
    }

    const secret = readServerEnv('FIRMA_WEBHOOK_SECRET');
    if (!secret) {
        console.error('[firma-webhook] FIRMA_WEBHOOK_SECRET manquant');
        return res.status(503).json({ error: 'Webhook non configuré' });
    }

    const raw = await readRawBody(req);
    if (!raw) {
        console.error('[firma-webhook] corps déjà converti en objet : signature invérifiable');
        return res.status(400).json({ error: 'Corps brut requis' });
    }

    if (!verifyFirmaSignature(raw, header(req, 'x-firma-signature'), secret)
        && !verifyFirmaSignature(raw, header(req, 'x-firma-signature-old'), secret)) {
        console.warn('[firma-webhook] signature invalide');
        return res.status(401).json({ error: 'Signature invalide' });
    }

    let evt;
    try {
        evt = JSON.parse(raw.toString('utf8'));
    } catch {
        return res.status(400).json({ error: 'JSON invalide' });
    }
    if (!evt || typeof evt !== 'object' || Array.isArray(evt)) {
        return res.status(400).json({ error: 'Événement invalide' });
    }

    const type = typeof evt.type === 'string' ? evt.type : '';
    if (type === 'webhook.test') return res.status(200).json({ received: true, test: true });

    const cfg = getFirmaConfig();
    if (!cfg.available) return res.status(200).json({ received: true, ignored: 'not_configured' });

    // Une demande de test (clé firma_test_) ne doit jamais agir sur un serveur en clé live, et inversement.
    const signingRequest = evt.data?.signing_request || {};
    if (typeof signingRequest.test === 'boolean' && signingRequest.test !== (cfg.mode === 'test')) {
        return res.status(200).json({ received: true, ignored: 'mode' });
    }

    const delivery = header(req, 'x-firma-delivery');
    const eventKey = (typeof evt.id === 'string' && evt.id) ? evt.id.slice(0, 160)
        : (typeof delivery === 'string' && delivery ? `delivery:${delivery}`.slice(0, 160) : null);
    if (!eventKey) return res.status(400).json({ error: 'Identifiant d’événement manquant' });

    const conn = getDbConn();
    if (!conn) {
        console.error('[firma-webhook] base de données indisponible');
        return res.status(500).json({ error: 'Configuration DB manquante' });
    }

    const requestId = isRequestId(signingRequest.id) ? signingRequest.id : null;
    try {
        try {
            await ensureFirmaTables(conn);
        } catch (err) {
            // recordWebhookEvent sait fonctionner sans table (la finalisation est idempotente de toute façon).
            console.error('[firma-webhook] tables Firma :', err?.message || err);
        }
        const { alreadyProcessed } = await recordWebhookEvent(conn, { eventId: eventKey, type: type.slice(0, 80) || 'unknown', requestId });
        if (alreadyProcessed) return res.status(200).json({ received: true, duplicate: true });

        if (type === 'signing_request.completed') {
            if (!requestId) {
                await markProcessed(conn, eventKey);
                return res.status(200).json({ received: true });
            }
            // La promesse ne rejette jamais (sinon rejet non géré si le délai gagne la course).
            const work = finalizeFirmaSignature({ conn, requestId, source: 'webhook', waitMs: 0, baseUrl: publicSiteUrl() })
                .then((result) => ({ result }), (error) => ({ error }));
            let timer;
            const outcome = await Promise.race([
                work,
                new Promise((resolve) => { timer = setTimeout(() => resolve(TIMED_OUT), FINALIZE_BUDGET_MS); }),
            ]);
            clearTimeout(timer);
            if (outcome === TIMED_OUT) {
                console.warn('[firma-webhook] finalisation poursuivie par le rattrapage', requestId);
                return res.status(200).json({ received: true });
            }
            if (outcome.error) throw outcome.error;
            const state = outcome.result?.state;
            console.log('[firma-webhook]', type, requestId, state);
            if (FINAL_STATES.has(state)) await markProcessed(conn, eventKey);
            return res.status(200).json({ received: true, state });
        }

        if (STATUS_EVENTS[type]) {
            if (requestId) await markFirmaRequestStatus({ conn, requestId, status: STATUS_EVENTS[type], at: typeof evt.created_at === 'string' ? evt.created_at : undefined });
            console.log('[firma-webhook]', type, requestId);
            await markProcessed(conn, eventKey);
            return res.status(200).json({ received: true });
        }

        if (type === 'signing_request.seal.paused') {
            if (requestId) await markFirmaRequestStatus({ conn, requestId, error: 'SEAL_PAUSED' });
            console.warn('[firma-webhook]', type, requestId);
            await markProcessed(conn, eventKey);
            return res.status(200).json({ received: true });
        }

        await markProcessed(conn, eventKey);
        return res.status(200).json({ received: true });
    } catch (err) {
        // 500 → Firma réessaie (3 tentatives au total) ; le cron horaire rattrape de toute façon.
        console.error('[firma-webhook] traitement impossible', type, requestId, ':', err?.message || err);
        return res.status(500).json({ error: 'Traitement impossible' });
    }
}
