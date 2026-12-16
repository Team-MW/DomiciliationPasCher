import { getDbConn } from './_db.js';
import { requireUser, getOwnership, sendServerError } from './_auth.js';
import { sanitizeClientExtra, dropPlaceholders, stripServerSecrets } from './_client-extra.js';
import { CONTRACT_VERSION, CONTRACT_REVISION, CONTRACT_SNAPSHOT_KEY, hasSignedContract, buildContractSnapshot } from '../shared/contract.js';
import { firstPaymentPending, FIRST_PAYMENT_PENDING_MESSAGE } from '../shared/dossierGate.js';
import { sqlUtcToIso } from '../shared/sqlDates.js';
import { getFirmaConfig } from './_firma.js';

/** Marqueur « procuration déposée à La Poste » (voir shared/procuration.js). */
const DEPOSIT_KEY = 'procurationDepositedAt';

/** Les deux documents signables : clé de preuve (signature_logs.contract_ref) et clés d'extra_info concernées. */
const SIGNED_KINDS = {
    contract: { ref: 'contrat_domiciliation', keys: /^contract(Signed|SignedAt|SignedUrl|SignatureUrl)$/, flag: 'contractSigned', signedAt: 'contractSignedAt', proofKey: 'contractSignProof' },
    procuration: { ref: 'procuration_postale', keys: /^procuration(Signed|SignedAt|SignedUrl|SignatureUrl|Data)$/, flag: 'procurationSigned', signedAt: 'procurationSignedAt', proofKey: 'procurationSignProof' },
};

/**
 * Enregistrement des preuves de signature (contrat, procuration) dans extra_info.
 * Réservé au titulaire de la fiche (ou à l'admin) ; les clés sensibles sont filtrées.
 */
export default async function handler(req, res) {
    if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method not allowed' });
    }

    const { clientId, extraInfo } = req.body || {};
    if (!clientId || !extraInfo || typeof extraInfo !== 'object') {
        return res.status(400).json({ error: 'Missing parameters: clientId and extraInfo are required' });
    }

    const conn = getDbConn();
    if (!conn) {
        console.error('[update-client-extra] Configuration DB manquante');
        return res.status(500).json({ error: 'Configuration DB manquante' });
    }

    const user = await requireUser(req, res);
    if (!user) return;

    try {
        if (!user.isAdmin) {
            const ownership = await getOwnership(conn, user);
            if (!ownership.ids.has(String(clientId))) return res.status(403).json({ error: 'Accès refusé' });
            // Signature Firma active : le contrat se signe dans la fenêtre sécurisée (PDF scellé), plus jamais par une image
            // envoyée par le navigateur. La procuration et la case « déposée » ne changent pas. Sans FIRMA_API_KEY : rien ne change.
            const wantsContract = Object.keys(extraInfo).some((key) => SIGNED_KINDS.contract.keys.test(key));
            if (wantsContract && getFirmaConfig().available) {
                return res.status(409).json({ error: 'La signature du contrat se fait désormais dans la fenêtre de signature sécurisée. Rechargez la page.', code: 'FIRMA_REQUIRED' });
            }
        }

        const selectRes = await conn.execute('SELECT extra_info, name, company, plan, address, since FROM clients WHERE id = ?', [clientId]);
        const row = selectRes.rows[0];
        if (!row) return res.status(404).json({ error: 'Client introuvable' });
        let existing = {};
        try {
            existing = typeof row.extra_info === 'string' ? JSON.parse(row.extra_info || '{}') : (row.extra_info || {});
            if (typeof existing === 'string') existing = JSON.parse(existing);
            if (!existing || typeof existing !== 'object') existing = {};
        } catch {
            // Fiche illisible : écrire maintenant effacerait stripe_customer_id, signatures, grille tarifaire…
            console.error('[update-client-extra] extra_info illisible pour le client', clientId);
            return res.status(500).json({ error: 'Fiche client illisible : modification refusée pour ne rien perdre. Contactez l’administrateur.' });
        }

        // Question 1 de l'audit : pas de signature (contrat ou procuration) tant que le premier paiement n'est pas encaissé,
        // y compris pour un dossier créé à la main par l'admin. Contrôle serveur, pas seulement dans l'affichage.
        if (!user.isAdmin && firstPaymentPending(existing)) {
            const wantsSignature = Object.keys(extraInfo || {}).some((key) => Object.values(SIGNED_KINDS).some((def) => def.keys.test(key)));
            if (wantsSignature) return res.status(409).json({ error: FIRST_PAYMENT_PENDING_MESSAGE, code: 'FIRST_PAYMENT_PENDING' });
        }

        // Les URLs de signature (base64) et de document signé DOIVENT être conservées.
        // Un client ne peut se déclarer signataire qu'après une preuve récente dans signature_logs.
        // Une signature n'est acceptée QUE si une preuve récente existe pour CE document (contrat ≠ procuration),
        // jamais pour écraser une signature déjà enregistrée ; et sa date est posée ici, pas par le navigateur.
        const allowedKinds = [];
        const proofs = {};
        if (!user.isAdmin) {
            for (const kind of Object.keys(SIGNED_KINDS)) {
                const wanted = Object.keys(extraInfo || {}).some((key) => SIGNED_KINDS[kind].keys.test(key));
                if (!wanted || existing[SIGNED_KINDS[kind].flag]) continue;
                const proof = await conn.execute(
                    'SELECT id, signee_name, ip_address, signed_at FROM signature_logs WHERE client_id = ? AND contract_ref = ? AND signed_at >= (NOW() - INTERVAL 1 HOUR) ORDER BY id DESC LIMIT 1',
                    [clientId, SIGNED_KINDS[kind].ref]
                ).catch(() => ({ rows: [] }));
                if (proof.rows?.length) {
                    allowedKinds.push(kind);
                    proofs[kind] = proof.rows[0];
                }
            }
        }
        if (!user.isAdmin) {
            // Le client voulait signer mais aucune preuve récente n'existe : on le dit (avant : 200 et signature retirée en silence).
            const refused = Object.keys(SIGNED_KINDS).filter((kind) =>
                Object.keys(extraInfo || {}).some((key) => SIGNED_KINDS[kind].keys.test(key))
                && !existing[SIGNED_KINDS[kind].flag] && !allowedKinds.includes(kind));
            if (refused.length) {
                return res.status(409).json({ error: 'Preuve de signature introuvable : recommencez la signature (elle n’a pas été enregistrée).' });
            }
        }
        let cleanExtra;
        if (user.isAdmin) {
            cleanExtra = dropPlaceholders(extraInfo);
        } else {
            cleanExtra = sanitizeClientExtra(extraInfo, { allowSignature: allowedKinds.length > 0 });
            for (const [kind, def] of Object.entries(SIGNED_KINDS)) {
                if (!allowedKinds.includes(kind)) {
                    for (const key of Object.keys(cleanExtra)) if (def.keys.test(key)) delete cleanExtra[key];
                } else {
                    cleanExtra[def.signedAt] = new Date().toISOString();
                    // Preuve de signature conservée dans la fiche : chaque PDF regénéré plus tard (client ou admin) la réimprime.
                    const p = proofs[kind];
                    if (p) cleanExtra[def.proofKey] = { logId: p.id ?? null, signeeName: String(p.signee_name || '').slice(0, 200), ipAddress: String(p.ip_address || '').slice(0, 100), signedAt: sqlUtcToIso(p.signed_at) };
                }
            }
        }
        // « Déposée à La Poste » : case cochée par le client (ou l'admin) une fois le formulaire remis au guichet.
        // Seulement après la signature ; la date est celle du serveur, jamais celle envoyée par le navigateur.
        if (Object.prototype.hasOwnProperty.call(extraInfo, DEPOSIT_KEY)) {
            const signed = existing.procurationSigned || cleanExtra.procurationSigned;
            if (!signed) return res.status(409).json({ error: 'Signez d’abord la procuration avant de la déclarer déposée à La Poste.' });
            cleanExtra[DEPOSIT_KEY] = extraInfo[DEPOSIT_KEY] ? new Date().toISOString() : null;
        }
        const merged = { ...existing, ...cleanExtra };
        delete merged.contractAccepted; // simple drapeau de requête : seule la date serveur (contractAcceptedAt) est conservée
        if (merged[DEPOSIT_KEY] === null) delete merged[DEPOSIT_KEY];
        // Première signature du contrat : on note la version du texte signé (sert à le regénérer à l'identique).
        if (!hasSignedContract(existing) && hasSignedContract(merged) && !existing.contract_version) {
            merged.contract_version = CONTRACT_VERSION;
            merged.contract_revision = CONTRACT_REVISION; // texte révisé de décembre 2026 (4.2 sans SEPA, Annexe 2)
            // Case « J'ai lu et j'accepte le contrat et ses annexes » cochée dans la fenêtre de signature : horodatage serveur.
            if (extraInfo.contractAccepted === true) merged.contractAcceptedAt = new Date().toISOString();
        }
        // Première signature : copie figée des données du contrat (formule, fréquence, société, adresses…). Un contrat signé
        // regénéré plus tard reprend ces valeurs, même si la fiche change ensuite.
        if (!hasSignedContract(existing) && hasSignedContract(merged)) {
            merged[CONTRACT_SNAPSHOT_KEY] = buildContractSnapshot(row, merged);
        }
        await conn.execute('UPDATE clients SET extra_info = ? WHERE id = ?', [JSON.stringify(merged), clientId]);
        return res.status(200).json({ success: true, merged: stripServerSecrets(merged) });
    } catch (error) {
        return sendServerError(res, error, 'update-client-extra');
    }
}
