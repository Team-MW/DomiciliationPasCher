import { getDbConn } from './_db.js';
import { requireUser, getOwnership, sendServerError } from './_auth.js';
import { getBaseUrl } from './_email-kit.js';
import { FIRMA_LANGS } from '../shared/firmaContract.js';
import {
    FirmaFlowError, getFirmaSignatureState, startFirmaSignature, finalizeFirmaSignature, restartFirmaSignature, getSealedPdfForDownload,
} from './_firma-flow.js';

/** La finalisation attend jusqu'à 20 s que Firma ait généré le certificat. */
export const config = { maxDuration: 60 };

const ACTIONS = ['start', 'finalize', 'restart'];

/**
 * Signature électronique du contrat via Firma.
 *  GET  ?clientId=…             → état (titulaire ou admin ; le lien de signature n'est donné qu'au titulaire)
 *  GET  ?clientId=…&download=1  → PDF scellé (notre copie) ou { fallbackUrl } (lien Firma valable 1 h)
 *  POST { action: 'start' }     → prépare / réutilise la demande (titulaire uniquement)
 *  POST { action: 'finalize' }  → archive le contrat signé (titulaire ou admin)
 *  POST { action: 'restart' }   → nouvelle demande (admin uniquement)
 */
export default async function handler(req, res) {
    if (req.method !== 'GET' && req.method !== 'POST') {
        return res.status(405).json({ error: 'Method not allowed' });
    }
    const isGet = req.method === 'GET';
    const params = (isGet ? req.query : req.body) || {};
    const clientId = typeof params.clientId === 'string' || typeof params.clientId === 'number' ? String(params.clientId).trim() : '';
    const action = isGet ? (params.download ? 'download' : 'state') : String(params.action || '');
    if (!isGet && !ACTIONS.includes(action)) return res.status(400).json({ error: 'Action inconnue' });
    if (!clientId || clientId.length > 100) return res.status(400).json({ error: 'clientId manquant' });

    const conn = getDbConn();
    if (!conn) {
        console.error('[firma-signature] Configuration DB manquante');
        return res.status(500).json({ error: 'Configuration DB manquante' });
    }

    try {
        const user = await requireUser(req, res);
        if (!user) return;
        const ownership = await getOwnership(conn, user);
        const isOwner = ownership.ids.has(clientId);
        const deny = () => res.status(403).json({ error: 'Accès refusé' });

        if (action === 'state') {
            if (!isOwner && !user.isAdmin) return deny();
            return res.status(200).json(await getFirmaSignatureState({ conn, clientId, user, ownership }));
        }

        if (action === 'download') {
            if (!isOwner && !user.isAdmin) return deny();
            const file = await getSealedPdfForDownload({ conn, clientId });
            if (!file) return res.status(404).json({ error: 'Aucun contrat signé électroniquement à télécharger.', code: 'NO_SIGNED_PDF' });
            res.setHeader('Cache-Control', 'private, no-store');
            if (file.kind === 'url') return res.status(200).json({ fallbackUrl: file.url, filename: file.filename });
            res.setHeader('Content-Type', 'application/pdf');
            res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
            res.setHeader('Content-Length', String(file.bytes.length));
            return res.status(200).send(file.bytes);
        }

        if (action === 'start') {
            // Le lien de signature est une clé d'accès secrète : seul le titulaire du dossier le reçoit.
            if (!isOwner) return res.status(403).json({ error: 'La signature se fait depuis l’espace du client.' });
            const lang = FIRMA_LANGS.includes(params.lang) ? params.lang : 'fr';
            const result = await startFirmaSignature({ conn, clientId, user, lang, baseUrl: getBaseUrl(req) });
            return res.status(200).json(result);
        }

        if (action === 'finalize') {
            if (!isOwner && !user.isAdmin) return deny();
            const result = await finalizeFirmaSignature({
                conn, clientId, source: user.isAdmin && !isOwner ? 'admin' : 'client', waitMs: 20_000, baseUrl: getBaseUrl(req),
            });
            switch (result.state) {
                case 'completed':
                    return res.status(200).json({ state: 'completed', signedAt: result.signedAt, patch: result.patch });
                case 'pending':
                case 'finalizing':
                    return res.status(202).json({ state: result.state });
                case 'expired':
                case 'declined':
                case 'cancelled':
                    return res.status(200).json({ state: result.state });
                case 'none':
                    return res.status(409).json({ error: 'Aucune demande de signature en cours.', code: 'NO_REQUEST' });
                case 'ignored':
                    return res.status(409).json({ error: 'Cette demande de signature n’est pas traitée par ce serveur.', code: 'MODE_MISMATCH' });
                default:
                    return res.status(503).json({ error: 'Finalisation impossible pour le moment. Réessayez dans quelques minutes.', code: 'FINALIZE_FAILED' });
            }
        }

        // restart
        if (!user.isAdmin) return res.status(403).json({ error: 'Accès réservé à l’administration' });
        return res.status(200).json(await restartFirmaSignature({ conn, clientId, user }));
    } catch (err) {
        if (err instanceof FirmaFlowError) {
            const body = { error: err.message, code: err.code };
            if (Array.isArray(err.details?.missing)) body.missing = err.details.missing;
            return res.status(err.status).json(body);
        }
        if (err?.upstream) return res.status(503).json({ error: 'Service de connexion momentanément indisponible. Réessayez.' });
        return sendServerError(res, err, 'firma-signature');
    }
}
