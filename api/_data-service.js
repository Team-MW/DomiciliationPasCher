import { parisDateIso } from '../shared/parisDate.js';
import { PLAN_CATALOG, resolvePlanId, canRequestPhysicalForward, PRICING_GRID } from '../shared/plans.js';
import { computeMissingDocuments } from '../shared/documentRequest.js';
import { SOUSCRIPTION_LEADS_DDL } from '../shared/emailTables.js';
import { ensureEmailLogTable } from './_email-kit.js';
import { lightenExtraInfo, isTrustedDocumentUrl, dropPlaceholders, stripServerSecrets } from './_client-extra.js';
import { cancelStripeSubscriptionsFor } from './_stripe-billing.js';
import { MANUAL_PAYMENT_METHODS } from '../shared/manualPayment.js';
import { isCardSavedOnly, isSetupSession, cardSavedPatch, PRE_VALIDATION_DOCUMENTS } from '../shared/signupPayment.js';
import { chargeSignupSubscription, releaseSavedCard, SignupPaymentDeclined, SignupPromoInvalid } from './_signup-charge.js';

/** Pièces déposées dans le formulaire d'inscription : clé de l'URL, clé du nom d'origine, libellé affiché dans « Mes documents ». */
const SIGNUP_DOCUMENTS = [
    ['pieceIdentiteUrl', "Pièce d'identité (recto)"],
    ['pieceIdentiteVersoUrl', "Pièce d'identité (verso)"],
    ['justificatifDomicileUrl', 'Justificatif de domicile'],
    ['statutsUrl', 'Statuts'],
];

/** Pièces de l'inscription : liste (clé, libellé, url) — justificatifs de domicile multiples compris. */
export function signupDocumentEntries(extra = {}) {
    const entries = [];
    for (const [urlKey, label] of SIGNUP_DOCUMENTS) entries.push([urlKey, label, extra?.[urlKey]]);
    const more = Array.isArray(extra?.justificatifDomicileUrls) ? extra.justificatifDomicileUrls : [];
    more.forEach((url, i) => {
        if (url && url !== extra?.justificatifDomicileUrl) entries.push([`justificatifDomicileUrls[${i}]`, `Justificatif de domicile (${i + 1})`, url]);
    });
    return entries;
}

/** Type MIME d'une pièce : préfixe data:… sinon extension du lien (jamais « image/png » par défaut pour un PDF). */
export function mimeOfDocumentUrl(url) {
    const data = /^data:([a-z]+\/[a-z0-9.+-]+)[;,]/i.exec(url);
    if (data) return data[1].toLowerCase();
    if (/\.pdf(\?|$)/i.test(url)) return 'application/pdf';
    if (/\.jpe?g(\?|$)/i.test(url)) return 'image/jpeg';
    if (/\.webp(\?|$)/i.test(url)) return 'image/webp';
    return 'image/png';
}

const BOOKING_STATUSES = new Set(['en_attente', 'confirmée', 'refusée', 'annulée']);
const REEXPEDITION_STATUSES = new Set(['en_attente', 'expediee', 'refusee']);
import { parseExtraInfo, normalizeSubscriptionExtra, resolvePersonalAddress } from '../src/utils/contractLegalFields.js';

/**
 * COUCHE DONNÉES — SERVEUR UNIQUEMENT.
 *
 * Auparavant ce code tournait dans le navigateur avec les identifiants PlanetScale inclus
 * dans le bundle : n'importe quel visiteur pouvait lire ou modifier toute la base.
 * Il est maintenant exécuté par api/data.js, après authentification et contrôle d'accès.
 *
 * @param {object} deps
 * @param {{ execute: Function }} deps.conn - connexion PlanetScale
 * @param {(body: object) => Promise<any>} [deps.sendEmail] - envoi d'email (deliverEmail)
 * @param {(clerkId: string) => Promise<any>} [deps.deleteClerkUser]
 * @param {(email: string) => Promise<string[]>} [deps.findClerkUserIdsByEmail] - comptes de connexion d'un email
 * @param {(email: string) => boolean} [deps.isProtectedEmail] - emails dont le compte ne doit jamais être supprimé (admins)
 */
export function createDataService({
    conn,
    sendEmail = async () => {},
    deleteClerkUser = async () => {},
    findClerkUserIdsByEmail = async () => [],
    isProtectedEmail = () => false,
    getStripe = null, // () => client Stripe ; absent = pas d'annulation d'abonnement (tests, scripts)
}) {
    if (!conn) throw new Error('Connexion base de données indisponible');

    /** Identifiant unique : un Date.now() seul se répète quand deux écritures tombent dans la même milliseconde. */
    const newId = (prefix = '') => `${prefix}${Date.now()}${Math.random().toString(36).slice(2, 7)}`;
    const withoutSecrets = (row) => (row && row.extra_info !== undefined ? { ...row, extra_info: stripServerSecrets(row.extra_info) } : row);

    const service = {
        // --- CLIENTS ---
        async getClients() {
            const res = await conn.execute(`
                SELECT c.*,
                (SELECT COUNT(*) FROM messages m WHERE m.clientId = c.id AND m.status = 'sent' AND m.sender = 'client') as unreadCount
                FROM clients c
                ORDER BY since DESC
            `);
            // Liste légère : les gros fichiers (Kbis en base64) se chargent à l'ouverture de la fiche (getClientById).
            // Jamais de clé secrète (identifiant du signataire Firma des anciennes fiches) dans ce qui part vers le navigateur.
            return res.rows.map((row) => ({ ...row, extra_info: stripServerSecrets(lightenExtraInfo(row.extra_info)) }));
        },

        async getClientById(id) {
            const res = await conn.execute('SELECT * FROM clients WHERE id = ?', [id]);
            return withoutSecrets(res.rows[0]);
        },

        async getClientByEmail(email) {
            if (!email) return null;
            const cleanEmail = email.trim().toLowerCase();
            const res = await conn.execute('SELECT * FROM clients WHERE email = ?', [cleanEmail]);
            return withoutSecrets(res.rows[0]);
        },

        async getClientBySessionId(sessionId) {
            if (!sessionId) return null;
            const res = await conn.execute(
                "SELECT * FROM clients WHERE JSON_UNQUOTE(JSON_EXTRACT(extra_info, '$.stripe_session_id')) = ?",
                [sessionId]
            );
            return res.rows[0];
        },

        async addClient(clientData) {
            const finalExtraInfo = parseExtraInfo(clientData.extra_info);
            const cleanEmail = clientData.email ? clientData.email.trim().toLowerCase() : '';

            // Les clients historiques ont un id numérique (horodatage) : on garde ce format.
            const id = `${Date.now()}${Math.floor(Math.random() * 1000).toString().padStart(3, '0')}`;
            const since = clientData.since || parisDateIso();
            const displayName = (clientData.name || '').trim()
                || [finalExtraInfo.prenom, finalExtraInfo.nom].filter(Boolean).join(' ').trim();
            const company = clientData.company || finalExtraInfo.nomSociete || '';
            const address = String(clientData.address || resolvePersonalAddress({}, finalExtraInfo)).slice(0, 255);
            const phone = String(clientData.phone || finalExtraInfo.telephone || '').slice(0, 50);

            if (!finalExtraInfo.offre && clientData.plan) {
                const catalog = PLAN_CATALOG[resolvePlanId(clientData.plan)];
                if (catalog) finalExtraInfo.offre = catalog.offre;
            }
            if (!finalExtraInfo.grille_tarifaire) finalExtraInfo.grille_tarifaire = PRICING_GRID;
            if (!finalExtraInfo.email) finalExtraInfo.email = cleanEmail;
            if (!finalExtraInfo.adressePerso && address) finalExtraInfo.adressePerso = address;
            if (!finalExtraInfo.telephone && phone) finalExtraInfo.telephone = phone;

            const extraInfoStr = JSON.stringify(finalExtraInfo);

            await conn.execute(
                `INSERT INTO clients (id, name, email, company, city, plan, status, since, renewal, clerkId, clerkStatus, extra_info, address, phone)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    id, displayName, cleanEmail, company,
                    clientData.city || 'À définir', clientData.plan, 'actif',
                    since, clientData.renewal || since, '', 'manual', extraInfoStr,
                    address, phone
                ]
            );
            return {
                id,
                ...clientData,
                name: displayName,
                company,
                email: cleanEmail,
                status: 'actif',
                since,
                address,
                phone,
                extra_info: extraInfoStr,
                clerkStatus: 'manual',
            };
        },

        async updateClientClerkId(clientId, clerkId) {
            await conn.execute(
                'UPDATE clients SET clerkId = ?, clerkStatus = ? WHERE id = ?',
                [clerkId, 'linked', clientId]
            );
        },

        async updateDemandeClerkId(demandeId, clerkId) {
            await conn.execute('UPDATE demandes SET clerkId = ? WHERE id = ?', [clerkId, demandeId]);
        },

        async updateClientProfile(id, data) {
            const cleanEmail = data.email ? data.email.trim().toLowerCase() : '';
            await conn.execute(
                'UPDATE clients SET name = ?, email = ?, address = ?, phone = ?, company = ?, city = ? WHERE id = ?',
                [data.name || '', cleanEmail, data.address || '', data.phone || '', data.company || '', data.city || '', id]
            );
            return { id, ...data, email: cleanEmail };
        },

        /** Adresse personnelle uniquement (voir updateClientProfile pour le profil complet, admin). */
        async updateClientAddress(id, address) {
            const value = String(address || '').slice(0, 255);
            const clientRes = await conn.execute('SELECT id FROM clients WHERE id = ?', [id]);
            if (clientRes.rows[0]) {
                await conn.execute('UPDATE clients SET address = ? WHERE id = ?', [value, id]);
                return { id, address: value };
            }
            const demRes = await conn.execute('SELECT extra_info FROM demandes WHERE id = ?', [id]);
            if (demRes.rows[0]) {
                const existing = parseExtraInfo(demRes.rows[0].extra_info);
                const merged = { ...existing, adressePerso: value };
                await conn.execute('UPDATE demandes SET extra_info = ? WHERE id = ?', [JSON.stringify(merged), id]);
            }
            return { id, address: value };
        },

        async updateClientStatus(id, newStatus) {
            await conn.execute('UPDATE clients SET status = ? WHERE id = ?', [newStatus, id]);
            return { id, status: newStatus };
        },

        /** Fusionne des champs dans extra_info (clients, sinon demandes). */
        async updateClientExtraInfo(clientId, rawExtraData) {
            const extraData = dropPlaceholders(rawExtraData); // le marqueur de la liste allégée n'est jamais un vrai fichier
            // Fiche illisible (JSON cassé) : écrire maintenant remplacerait tout (Stripe, signature, grille) par 2 champs.
            const assertReadable = (raw) => {
                if (raw === null || raw === undefined || raw === '') return;
                try {
                    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
                    if (typeof parsed === 'string') JSON.parse(parsed);
                } catch {
                    throw Object.assign(new Error('Fiche client illisible : modification refusée pour ne rien perdre. Contactez-nous.'), { expose: true });
                }
            };
            const res = await conn.execute('SELECT extra_info FROM clients WHERE id = ?', [clientId]);
            if (res.rows[0]) {
                assertReadable(res.rows[0].extra_info);
                const existing = parseExtraInfo(res.rows[0].extra_info);
                const merged = { ...existing, ...extraData };
                await conn.execute('UPDATE clients SET extra_info = ? WHERE id = ?', [JSON.stringify(merged), clientId]);
                return stripServerSecrets(merged);
            }
            const dem = await conn.execute('SELECT extra_info FROM demandes WHERE id = ?', [clientId]);
            if (dem.rows[0]) {
                assertReadable(dem.rows[0].extra_info);
                const existing = parseExtraInfo(dem.rows[0].extra_info);
                const merged = { ...existing, ...extraData };
                await conn.execute('UPDATE demandes SET extra_info = ? WHERE id = ?', [JSON.stringify(merged), clientId]);
                return merged;
            }
            return extraData;
        },

        /**
         * Suppression DÉFINITIVE d'un client : fiche, données rattachées à son id, et toutes les
         * traces de son email (demande d'inscription, prospect et relances, journal des emails,
         * preuves de signature) + ses comptes de connexion Clerk.
         * Les comptes des administrateurs ne sont jamais supprimés (dossier de test à leur email).
         * Les fichiers déjà envoyés sur Cloudinary ne sont pas concernés.
         */
        async deleteClient(id) {
            const client = await service.getClientById(id);
            const email = String(client?.email || '').trim().toLowerCase();
            const protectedAccount = Boolean(email) && isProtectedEmail(email);
            const report = { clientId: id, email: email || null, clerkAccountsDeleted: 0, clerkSkipped: protectedAccount, stripeSubscriptionsCanceled: [], errors: [] };

            // 0. Abonnement Stripe : annulé AVANT d'effacer quoi que ce soit. Si Stripe ne répond pas, on s'arrête :
            // une fiche effacée mais encore prélevée est pire qu'une fiche qui reste un jour de plus.
            const stripe = typeof getStripe === 'function' ? getStripe() : null;
            if (stripe && client) {
                const customerId = parseExtraInfo(client.extra_info).stripe_customer_id || null;
                try {
                    const { canceled } = await cancelStripeSubscriptionsFor(stripe, { email, customerId });
                    report.stripeSubscriptionsCanceled = canceled;
                } catch (err) {
                    console.error('Suppression client : annulation Stripe impossible', err?.message || err);
                    throw Object.assign(new Error('Abonnement Stripe non annulé (Stripe injoignable) : suppression interrompue, rien n’a été effacé. Réessayez dans un instant.'), { expose: true });
                }
            }
            // Suppression « au mieux » : une table absente est normale, tout autre échec est signalé à l'admin.
            const soft = async (label, sql, params) => {
                try {
                    await conn.execute(sql, params);
                } catch (err) {
                    if (/doesn't exist|unknown table|unknown column|not found|no such table|errno 1146|errno 1054/i.test(err?.message || '')) return;
                    console.error(`Suppression client : ${label} non effectuée`, err?.message || err);
                    report.errors.push(label);
                }
            };

            // 1. Comptes de connexion à supprimer (ceux de la fiche et ceux créés avec le même email) :
            // listés maintenant, supprimés APRÈS la base (si la base échoue, le client garde son accès).
            const clerkIds = new Set();
            if (!protectedAccount) {
                if (client?.clerkId && client.clerkId !== 'user_unknown') clerkIds.add(client.clerkId);
                if (email) {
                    try {
                        for (const clerkId of await findClerkUserIdsByEmail(email)) clerkIds.add(clerkId);
                    } catch (err) {
                        console.warn('Recherche des comptes Clerk impossible:', err?.message || err);
                        report.errors.push('recherche des comptes de connexion');
                    }
                }
            }

            // 2. Données rattachées à l'identifiant du client.
            await conn.execute('DELETE FROM clients WHERE id = ?', [id]);
            await conn.execute('DELETE FROM messages WHERE clientId = ?', [id]);
            await conn.execute('DELETE FROM documents WHERE clientId = ?', [id]);
            await conn.execute('DELETE FROM bookings WHERE clientId = ?', [id]);
            await conn.execute('DELETE FROM payments WHERE clientId = ?', [id]);
            await soft('courrier', 'DELETE FROM mail WHERE clientId = ?', [id]);
            await soft('réexpéditions', 'DELETE FROM reexpeditions WHERE clientId = ?', [id]);
            await soft('preuves de signature', 'DELETE FROM signature_logs WHERE client_id = ?', [id]);
            // Copie du contrat scellé Firma (table créée au premier usage : absente = rien à effacer).
            await soft('contrat scellé Firma', 'DELETE FROM firma_files WHERE client_id = ?', [id]);
            await soft('signataire Firma', 'DELETE FROM firma_signers WHERE client_id = ?', [id]);

            // 3. Traces de son email dans les autres tables (tables optionnelles : erreurs ignorées).
            if (email) {
                // Demandes rattachées par email OU par compte de connexion (email différent à la souscription).
                const clerkRef = client?.clerkId && client.clerkId !== 'user_unknown' ? client.clerkId : '';
                let demandes = { rows: [] };
                try {
                    demandes = await conn.execute("SELECT id FROM demandes WHERE LOWER(email) = ? OR (clerkId = ? AND clerkId <> '')", [email, clerkRef]);
                } catch {
                    demandes = await conn.execute('SELECT id FROM demandes WHERE LOWER(email) = ?', [email]).catch(() => ({ rows: [] }));
                }
                for (const row of demandes.rows || []) {
                    await soft('messages de la demande', 'DELETE FROM messages WHERE clientId = ?', [row.id]);
                }
                try {
                    await conn.execute("DELETE FROM demandes WHERE LOWER(email) = ? OR (clerkId = ? AND clerkId <> '')", [email, clerkRef]);
                    if (clerkRef) await soft('codes de vérification', 'DELETE FROM email_verifications WHERE user_id = ?', [clerkRef]);
                } catch (err) {
                    if (/unknown column/i.test(err?.message || '')) {
                        await soft('demande', 'DELETE FROM demandes WHERE LOWER(email) = ?', [email]); // base ancienne sans clerkId
                    } else if (!/doesn't exist|unknown table/i.test(err?.message || '')) {
                        console.error('Suppression client : demande non effectuée', err?.message || err);
                        report.errors.push('demande');
                    }
                }
                await soft('prospect', 'DELETE FROM souscription_leads WHERE LOWER(email) = ?', [email]);
                await soft('journal des emails', 'DELETE FROM email_logs WHERE LOWER(client_email) = ? OR LOWER(to_email) = ?', [email, email]);
                await soft('preuves de signature (email)', 'DELETE FROM signature_logs WHERE LOWER(signee_email) = ?', [email]);
            }

            // 4. Comptes de connexion, en dernier.
            for (const clerkId of clerkIds) {
                try {
                    await deleteClerkUser(clerkId);
                    report.clerkAccountsDeleted += 1;
                } catch (err) {
                    console.warn('Suppression du compte Clerk impossible:', err?.message || err);
                    report.errors.push('compte de connexion');
                }
            }
            return report;
        },

        // --- DEMANDES ---
        async getDemandes() {
            const res = await conn.execute("SELECT * FROM demandes WHERE status = 'en_attente' ORDER BY date DESC");
            const rowsOut = res.rows || [];
            // Justificatifs déposés depuis l'espace client (documents rattachés à l'identifiant de la demande) :
            // l'admin voit d'un coup d'œil quels dossiers sont complets et prêts à valider.
            const byDemande = new Map();
            if (rowsOut.length > 0) {
                try {
                    const marks = rowsOut.map(() => '?').join(',');
                    const docs = await conn.execute(`SELECT clientId, name FROM documents WHERE clientId IN (${marks})`, rowsOut.map((d) => d.id));
                    for (const doc of docs.rows || []) {
                        if (!byDemande.has(doc.clientId)) byDemande.set(doc.clientId, []);
                        byDemande.get(doc.clientId).push(doc);
                    }
                } catch (err) {
                    console.warn('Pièces des demandes illisibles:', err?.message || err);
                }
            }
            // Messages non lus envoyés par le client pendant l'attente (pastille sur la carte de la demande).
            const unreadByDemande = new Map();
            if (rowsOut.length > 0) {
                try {
                    const marks = rowsOut.map(() => '?').join(',');
                    const unread = await conn.execute(`SELECT clientId, COUNT(*) AS n FROM messages WHERE sender = 'client' AND status = 'sent' AND clientId IN (${marks}) GROUP BY clientId`, rowsOut.map((d) => d.id));
                    for (const row of unread.rows || []) unreadByDemande.set(row.clientId, Number(row.n) || 0);
                } catch (err) {
                    console.warn('Messages des demandes illisibles:', err?.message || err);
                }
            }
            return rowsOut.map((d) => {
                const documents = byDemande.get(d.id) || [];
                const extra = parseExtraInfo(d.extra_info);
                return {
                    ...d,
                    documentsCount: documents.length,
                    missingDocuments: computeMissingDocuments(PRE_VALIDATION_DOCUMENTS, { extra, documents }),
                    cardSaved: isCardSavedOnly(extra),
                    unreadCount: unreadByDemande.get(d.id) || 0,
                };
            });
        },

        async getInscriptionsNonFinalisees() {
            const unpaid = await conn.execute(
                "SELECT id, clientName, email, company, plan, amount, date FROM demandes WHERE status = 'en_attente_paiement' ORDER BY date DESC"
            );
            const items = unpaid.rows.map(d => ({ ...d, kind: 'paiement' }));
            const known = new Set(items.map(d => (d.email || '').toLowerCase()));
            try {
                await conn.execute(SOUSCRIPTION_LEADS_DDL);
                const leads = await conn.execute(
                    `SELECT l.email, l.first_name, l.plan, l.step, l.updated_at, l.reminders_sent, l.unsubscribed_at
                     FROM souscription_leads l
                     WHERE l.completed_at IS NULL
                       AND NOT EXISTS (SELECT 1 FROM clients c WHERE c.email = l.email)
                     ORDER BY l.updated_at DESC LIMIT 100`
                );
                for (const l of leads.rows) {
                    if (known.has((l.email || '').toLowerCase())) continue;
                    items.push({ ...l, kind: 'formulaire' });
                }
            } catch (err) {
                console.warn('[getInscriptionsNonFinalisees] leads indisponibles:', err.message);
            }
            return items;
        },

        async addDemande(d) {
            const cleanEmail = d.email ? d.email.trim().toLowerCase() : '';
            // On ne réutilise qu'une demande encore impayée : une demande déjà payée
            // ('en_attente') ne doit pas pouvoir être écrasée par un nouveau formulaire.
            const existing = await conn.execute(
                "SELECT id FROM demandes WHERE email = ? AND status = 'en_attente_paiement' LIMIT 1",
                [cleanEmail]
            );

            const date = new Date().toISOString();
            const city = d.city || 'À définir';
            const extraInfoStr = d.extra_info ? (typeof d.extra_info === 'string' ? d.extra_info : JSON.stringify(d.extra_info)) : null;

            if (existing.rows.length > 0) {
                const id = existing.rows[0].id;
                await conn.execute(
                    `UPDATE demandes SET clientName = ?, company = ?, city = ?, plan = ?, amount = ?, date = ?, extra_info = ?, status = 'en_attente_paiement'
                     WHERE id = ?`,
                    [d.clientName, d.company, city, d.plan, d.amount, date, extraInfoStr, id]
                );
                return { id, ...d, email: cleanEmail, city, date, status: 'en_attente_paiement' };
            }
            const id = newId('req_');
            await conn.execute(
                `INSERT INTO demandes (id, clientName, email, company, city, plan, amount, date, status, extra_info)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [id, d.clientName, cleanEmail, d.company, city, d.plan, d.amount, date, 'en_attente_paiement', extraInfoStr]
            );
            return { id, ...d, email: cleanEmail, city, date, status: 'en_attente_paiement' };
        },

        /**
         * Passe la demande en « payée » (en_attente de validation admin).
         * Renvoie true seulement si elle était encore en attente de paiement (premier passage),
         * pour que l'email de bienvenue ne parte qu'une fois.
         */
        async confirmDemandePayment(id, sessionId = null, customerId = null, { session = null } = {}) {
            const res = await conn.execute('SELECT status, extra_info FROM demandes WHERE id = ?', [id]);
            const row = res.rows[0];
            if (!row || row.status !== 'en_attente_paiement') return false;
            const existing = parseExtraInfo(row.extra_info);
            // Depuis le 14/12/2026 : session `setup` = carte enregistrée, 0 € prélevé (paid_at posé à la validation).
            // Session de paiement (anciennes demandes, codes promo à 100 % d'avant) : payée tout de suite, comme avant.
            const paymentPatch = isSetupSession(session)
                ? cardSavedPatch(session)
                : {
                    paid_at: new Date().toISOString(),
                    ...(sessionId ? { stripe_session_id: sessionId } : {}),
                    ...(customerId ? { stripe_customer_id: customerId } : {}),
                };
            const merged = {
                ...existing,
                // Via Checkout = prix de la grille actuelle (même pour une demande ancienne).
                grille_tarifaire: PRICING_GRID,
                ...paymentPatch,
            };
            // Mise à jour conditionnelle : si le webhook et le retour navigateur arrivent en même
            // temps, un seul des deux passe (et un seul email de bienvenue part).
            const upd = await conn.execute(
                "UPDATE demandes SET status = 'en_attente', extra_info = ? WHERE id = ? AND status = 'en_attente_paiement'",
                [JSON.stringify(merged), id]
            );
            return typeof upd?.rowsAffected === 'number' ? upd.rowsAffected > 0 : true;
        },

        async getDemandeById(id) {
            const res = await conn.execute('SELECT * FROM demandes WHERE id = ?', [id]);
            return res.rows[0];
        },

        /** Carte remplacée par le client (après un refus bancaire à la validation) : nouvelle session `setup`. */
        async updateDemandeCard(id, session) {
            const res = await conn.execute('SELECT status, extra_info FROM demandes WHERE id = ?', [id]);
            const row = res.rows[0];
            if (!row || row.status !== 'en_attente' || !isSetupSession(session)) return false;
            const existing = parseExtraInfo(row.extra_info);
            if (existing.stripe_session_id === session.id) return false; // rejeu (webhook + retour navigateur)
            // Rejeu tardif d'une session PLUS ANCIENNE que la carte actuelle (nouvel essai du webhook Stripe, autre appareil) :
            // elle ne doit pas remettre l'ancienne carte à la place de celle que le client vient d'enregistrer.
            const sessionAt = Number(session.created) * 1000;
            const currentAt = Date.parse(existing.card_saved_at || '');
            if (Number.isFinite(sessionAt) && Number.isFinite(currentAt) && sessionAt < currentAt) return false;
            if (existing.stripe_subscription_id) return false; // déjà prélevé : la carte se change via le portail Stripe
            const merged = { ...existing, ...cardSavedPatch(session), card_replaced_at: new Date().toISOString() };
            await conn.execute('UPDATE demandes SET extra_info = ? WHERE id = ?', [JSON.stringify(merged), id]);
            return true;
        },

        async getDemandeBySessionId(sessionId) {
            if (!sessionId) return null;
            const res = await conn.execute(
                "SELECT * FROM demandes WHERE JSON_UNQUOTE(JSON_EXTRACT(extra_info, '$.stripe_session_id')) = ?",
                [sessionId]
            );
            return res.rows[0];
        },

        /** Version publique : indique seulement si une demande payée attend la validation. */
        async hasPendingDemandeForSession(sessionId) {
            const d = await service.getDemandeBySessionId(sessionId);
            return Boolean(d);
        },

        /** Dossier déjà payé pour cet email : demande payée (en attente de validation) ou client non résilié. */
        async hasPaidDossier(email) {
            const cleanEmail = String(email || '').trim().toLowerCase();
            if (!cleanEmail) return false;
            const d = await conn.execute("SELECT id FROM demandes WHERE email = ? AND status = 'en_attente' LIMIT 1", [cleanEmail]);
            if (d.rows.length > 0) return true;
            const c = await conn.execute("SELECT id, extra_info FROM clients WHERE email = ? AND status <> 'résilié' LIMIT 3", [cleanEmail]);
            // Dossier créé par l'admin dont la carte n'est pas encore enregistrée : le client peut payer via le site.
            return c.rows.some((row) => parseExtraInfo(row.extra_info).payment_status !== 'pending');
        },

        async checkPaymentStatus(email) {
            if (!email) return false;
            const cleanEmail = email.trim().toLowerCase();
            const resDemandes = await conn.execute(
                "SELECT id FROM demandes WHERE email = ? AND status = 'en_attente' LIMIT 1",
                [cleanEmail]
            );
            if (resDemandes.rows.length > 0) return true;
            const resClients = await conn.execute('SELECT id FROM clients WHERE email = ? LIMIT 1', [cleanEmail]);
            return resClients.rows.length > 0;
        },

        /** @param {{ withoutPromo?: boolean }} [options] withoutPromo : valider au plein tarif quand le code promo n'est plus utilisable */
        async traiterDemande(id, options = {}) {
            const res = await conn.execute('SELECT * FROM demandes WHERE id = ?', [id]);
            const d = res.rows[0];
            if (!d) return undefined;

            const existingClientRes = await conn.execute('SELECT id, extra_info, clerkId, clerkStatus FROM clients WHERE email = ?', [d.email]);
            let clientId;
            // Réactivation : la date repart d'aujourd'hui. Nouveau client : date du PAIEMENT (anniversaire Stripe),
            // pas du clic « Traiter » de l'admin (sinon échéance et quotas décalés de plusieurs jours).
            const since = parisDateIso();

            const finalExtraInfo = normalizeSubscriptionExtra(parseExtraInfo(d.extra_info));
            const baseDisplayName = [finalExtraInfo.prenom, finalExtraInfo.nom].filter(Boolean).join(' ').trim()
                || String(d.clientName || '').replace(/\s*-?\s*📞.*$/, '').trim();

            // Inscription « carte d'abord » : le 1er paiement est prélevé MAINTENANT, avec la carte enregistrée au tunnel.
            // Carte refusée → aucun abonnement, le dossier reste en attente, le client est prévenu, l'admin voit pourquoi.
            let charge = null;
            if (isCardSavedOnly(finalExtraInfo)) {
                const stripe = typeof getStripe === 'function' ? getStripe() : null;
                if (!stripe) throw Object.assign(new Error('Stripe indisponible : le 1er paiement ne peut pas être prélevé, dossier non validé. Réessayez dans un instant.'), { expose: true });
                try {
                    charge = await chargeSignupSubscription(stripe, {
                        demandeId: id, email: d.email, clientName: baseDisplayName,
                        planId: d.plan || finalExtraInfo.offre, interval: finalExtraInfo.frequence === 'annuel' ? 'year' : 'month',
                        extra: options?.withoutPromo ? { ...finalExtraInfo, stripe_promotion_code_id: null } : finalExtraInfo,
                    });
                } catch (err) {
                    if (err instanceof SignupPromoInvalid) {
                        // Rien n'est créé ni prélevé : l'admin choisit (réactiver le code dans Stripe, ou valider sans).
                        // Compteur serveur : la tentative suivante avec le code utilisera une nouvelle clé d'idempotence.
                        await conn.execute('UPDATE demandes SET extra_info = ? WHERE id = ?', [JSON.stringify({ ...finalExtraInfo, card_promo_error_count: (Number(finalExtraInfo.card_promo_error_count) || 0) + 1 }), id]);
                        throw Object.assign(new Error(`${err.message} Réactivez le code dans Stripe, ou validez le dossier sans le code (plein tarif).`), { code: 'PROMO_INVALID_AT_VALIDATION', expose: true });
                    }
                    if (err instanceof SignupPaymentDeclined) {
                        const declined = { ...finalExtraInfo, card_declined_at: new Date().toISOString(), card_declined_reason: err.message, card_decline_count: (Number(finalExtraInfo.card_decline_count) || 0) + 1 };
                        await conn.execute('UPDATE demandes SET extra_info = ? WHERE id = ?', [JSON.stringify(declined), id]);
                        try {
                            if (d.email) await sendEmail({ email: d.email, nom: baseDisplayName || 'Client', type: 'card_declined', notes: err.message });
                        } catch (mailErr) {
                            console.error('Email « carte refusée » non envoyé :', mailErr);
                        }
                        throw Object.assign(new Error(`Carte refusée par la banque (${err.message}). Rien n'a été prélevé et le dossier reste en attente : le client a reçu un email pour enregistrer une autre carte.`), { expose: true, code: 'CARD_DECLINED' });
                    }
                    // Toute autre erreur Stripe (réseau, paramètre refusé) : rien n'est validé ; l'admin lit la cause.
                    throw Object.assign(new Error(`Le 1er paiement n'a pas pu être prélevé, dossier NON validé : ${String(err?.raw?.message || err?.message || err).slice(0, 300)}`), { expose: true, code: 'STRIPE_ERROR', cause: err });
                }
                // L'abonnement existe : on le note tout de suite sur la demande. Si la suite échoue (base), une nouvelle
                // validation reprendra cet abonnement au lieu d'en créer un second.
                finalExtraInfo.stripe_subscription_id = charge.subscriptionId;
                if (options?.withoutPromo) {
                    finalExtraInfo.promo_removed_at_validation = finalExtraInfo.code_promo || true;
                    delete finalExtraInfo.stripe_promotion_code_id;
                    delete finalExtraInfo.code_promo;
                }
                if (charge.paymentMethodId) finalExtraInfo.stripe_payment_method_id = charge.paymentMethodId;
                finalExtraInfo.first_payment = { kind: charge.kind, invoiceId: charge.invoiceId, amountCents: charge.amountCents, at: new Date().toISOString() };
                if (charge.kind === 'charged') {
                    finalExtraInfo.payment_status = 'paid';
                    finalExtraInfo.paid_at = new Date().toISOString();
                } else {
                    // Abonnement repris mais facture pas encore encaissée : signalé par le contrôle quotidien.
                    finalExtraInfo.payment_action_url = charge.hostedInvoiceUrl || null;
                }
                delete finalExtraInfo.card_declined_at;
                delete finalExtraInfo.card_declined_reason;
                await conn.execute('UPDATE demandes SET extra_info = ? WHERE id = ?', [JSON.stringify(finalExtraInfo), id]);
            }

            const paidAt = Date.parse(finalExtraInfo.paid_at || '');
            const sinceNew = Number.isFinite(paidAt) ? parisDateIso(new Date(paidAt)) : since;
            const displayName = baseDisplayName;
            const address = resolvePersonalAddress({}, finalExtraInfo).slice(0, 255);
            const phone = String(finalExtraInfo.telephone || '').slice(0, 50);
            let extraInfoStr = JSON.stringify(finalExtraInfo);

            if (existingClientRes.rows.length > 0) {
                const existingRow = existingClientRes.rows[0];
                clientId = existingRow.id;
                // Réactivation : on FUSIONNE avec la fiche existante (signatures, identifiants Stripe, grille
                // tarifaire…) au lieu de la remplacer, et on garde le compte de connexion déjà lié.
                const reactivated = { ...parseExtraInfo(existingRow.extra_info), ...finalExtraInfo };
                // Anciennes données d'un abonnement terminé : à ne pas conserver (sinon plus de relance de paiement, et
                // le dossier passe pour « déjà payé via Stripe »). La signature du contrat, elle, est conservée.
                for (const stale of ['stripe_subscription_id', 'domicile_terminated_at', 'payment_issue_since']) {
                    if (!(stale in finalExtraInfo)) delete reactivated[stale];
                }
                // Dossier créé par l'admin (lien de paiement en attente) mais payé via le site : plus de relances
                // « enregistrez votre carte », plus de bannière « paiement en attente ».
                if (finalExtraInfo.stripe_session_id || finalExtraInfo.stripe_customer_id) {
                    for (const key of ['payment_token', 'payment_requested_at', 'payment_reminders_sent']) delete reactivated[key];
                    // 3-D Secure à confirmer (carte enregistrée, 1er paiement pas encore encaissé) : on ne dit pas « payé ».
                    reactivated.payment_status = finalExtraInfo.payment_status === 'card_saved' ? 'card_saved' : 'paid';
                }
                extraInfoStr = JSON.stringify(reactivated);
                const keptClerkId = d.clerkId || existingRow.clerkId || '';
                await conn.execute(
                    // Réactivation = nouvel abonnement : la date de souscription repart d'aujourd'hui (échéance, quotas).
                    `UPDATE clients SET name = ?, company = ?, city = ?, plan = ?, status = 'actif', since = ?, renewal = ?, extra_info = ?, clerkId = ?, clerkStatus = ?, address = ?, phone = ?
                     WHERE id = ?`,
                    [displayName, d.company, d.city || 'À définir', d.plan, since, since, extraInfoStr, keptClerkId, keptClerkId ? 'linked' : (existingRow.clerkStatus || 'invitation_sent'), address, phone, clientId]
                );
            } else {
                clientId = `${Date.now()}${Math.floor(Math.random() * 1000).toString().padStart(3, '0')}`;
                await conn.execute(
                    `INSERT INTO clients (id, name, email, company, city, plan, status, since, renewal, clerkId, clerkStatus, extra_info, address, phone)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [clientId, displayName, d.email, d.company, d.city || 'À définir', d.plan, 'actif', sinceNew, sinceNew, d.clerkId || '', d.clerkId ? 'linked' : 'invitation_sent', extraInfoStr, address, phone]
                );
            }

            const demandeInfoStr = JSON.stringify(finalExtraInfo);
            const isStripePayment = demandeInfoStr.includes('stripe_customer_id') || demandeInfoStr.includes('stripe_session_id');
            // Fiche illisible (JSON cassé) : on ne sait pas si c'est un paiement Stripe → pas de faux paiement « Ajout Manuel ».
            let extraReadable = true;
            try {
                if (d.extra_info) {
                    const parsed = typeof d.extra_info === 'string' ? JSON.parse(d.extra_info) : d.extra_info;
                    if (typeof parsed === 'string') JSON.parse(parsed);
                }
            } catch { extraReadable = false; }
            // Paiement initial local uniquement pour un ajout manuel : pour un client Stripe,
            // la synchronisation remonte le vrai paiement (0 € avec un code promo, par exemple).
            if (!isStripePayment && extraReadable) {
                await service.addPayment(clientId, {
                    amount: d.amount,
                    status: 'payé',
                    date: since,
                    method: 'Ajout Manuel'
                });
            }

            await conn.execute('UPDATE messages SET clientId = ? WHERE clientId = ?', [clientId, id]);
            await conn.execute('UPDATE documents SET clientId = ? WHERE clientId = ?', [clientId, id]);
            try {
                await service.addSignupDocuments(clientId, finalExtraInfo);
            } catch (err) {
                // Ne bloque jamais la validation du dossier : les pièces restent consultables dans la fiche.
                console.error('Pièces d’inscription non ajoutées à « Mes documents » :', err);
            }
            await conn.execute('UPDATE bookings SET clientId = ? WHERE clientId = ?', [clientId, id]);
            await conn.execute('UPDATE reexpeditions SET clientId = ? WHERE clientId = ?', [clientId, id]);
            await conn.execute('DELETE FROM demandes WHERE id = ?', [id]);

            let emailSent = false;
            if (d.email) {
                try {
                    await sendEmail({
                        email: d.email, nom: displayName || 'Client', type: 'approval',
                        ...(charge ? { amountCharged: charge.amountCents / 100, frequence: finalExtraInfo.frequence, promoLabel: finalExtraInfo.code_promo ? (finalExtraInfo.code_promo_label || '') : '', paymentActionUrl: charge.kind === 'requires_action' ? charge.hostedInvoiceUrl : undefined } : {}),
                    });
                    emailSent = true;
                } catch (err) {
                    console.error('Email de validation non envoyé :', err);
                }
                try {
                    const docs = await conn.execute('SELECT name FROM documents WHERE clientId = ?', [clientId]);
                    const missing = computeMissingDocuments(['statuts', 'kbis'], { extra: finalExtraInfo, documents: docs.rows || [] });
                    if (missing.length > 0) {
                        await service.startDocumentRequest(
                            { id: clientId, email: d.email, name: displayName, extra_info: finalExtraInfo },
                            missing,
                            { sendNow: false }
                        );
                    }
                } catch (err) {
                    console.error('Demande de documents non envoyée :', err);
                }
            }

            return { ...d, id: clientId, emailSent, firstPayment: charge ? { kind: charge.kind, amount: charge.amountCents / 100, subscriptionId: charge.subscriptionId } : null };
        },

        /**
         * Refus d'un dossier : aucun prélèvement (la carte enregistrée est détachée), le client est prévenu, puis la
         * demande est supprimée (compte de connexion, documents, messages compris).
         * @returns {{ stripe: string, emailSent: boolean, alreadyCharged: boolean }}
         */
        async refuserDemande(id, { reason = '' } = {}) {
            const d = await service.getDemandeById(id);
            if (!d) return undefined;
            const extra = parseExtraInfo(d.extra_info);
            const report = { id, stripe: 'none', emailSent: false, alreadyCharged: false };
            const stripe = typeof getStripe === 'function' ? getStripe() : null;
            if (isCardSavedOnly(extra) && !extra.stripe_subscription_id) {
                if (stripe && extra.stripe_customer_id) {
                    try {
                        report.stripe = await releaseSavedCard(stripe, { customerId: extra.stripe_customer_id });
                    } catch (err) {
                        // Sans abonnement, une carte laissée sur la fiche Stripe ne peut rien prélever : on ne bloque pas le refus.
                        console.error('Refus : carte Stripe non détachée', err?.message || err);
                        report.stripe = 'error';
                    }
                }
            } else if (extra.stripe_session_id || extra.stripe_subscription_id || extra.paid_at) {
                // Ancienne demande payée au tunnel, ou 1er paiement déjà prélevé : l'abonnement de CETTE demande est annulé
                // (sinon Stripe continuait à prélever un client refusé), le remboursement reste une décision de l'admin.
                report.alreadyCharged = true;
                report.stripe = 'already_charged';
                if (!stripe) throw Object.assign(new Error('Stripe indisponible : impossible d’annuler l’abonnement de ce dossier déjà payé. Refus interrompu, rien n’a été supprimé. Réessayez dans un instant.'), { expose: true });
                try {
                    let subscriptionId = extra.stripe_subscription_id || null;
                    if (!subscriptionId && extra.stripe_session_id) {
                        const session = await stripe.checkout.sessions.retrieve(extra.stripe_session_id);
                        subscriptionId = typeof session?.subscription === 'string' ? session.subscription : session?.subscription?.id || null;
                    }
                    if (subscriptionId) {
                        const sub = await stripe.subscriptions.retrieve(subscriptionId);
                        if (sub && !['canceled', 'incomplete_expired'].includes(sub.status)) await stripe.subscriptions.cancel(subscriptionId);
                        report.stripe = 'subscription_canceled';
                        report.subscriptionId = subscriptionId;
                    }
                } catch (err) {
                    console.error('Refus : abonnement Stripe non annulé', err?.message || err);
                    throw Object.assign(new Error(`L’abonnement Stripe de ce dossier déjà payé n’a pas pu être annulé (${String(err?.message || err).slice(0, 200)}). Refus interrompu, rien n’a été supprimé : annulez l’abonnement dans le Dashboard Stripe ou réessayez.`), { expose: true });
                }
            }
            if (d.email) {
                const nom = [extra.prenom, extra.nom].filter(Boolean).join(' ').trim() || String(d.clientName || '').replace(/\s*-?\s*📞.*$/, '').trim();
                try {
                    await sendEmail({ email: d.email, nom: nom || 'Client', type: 'demande_refusee', notes: String(reason || '').slice(0, 500), alreadyCharged: report.alreadyCharged });
                    report.emailSent = true;
                } catch (err) {
                    console.error('Email de refus non envoyé :', err);
                }
            }
            await service.deleteDemande(id);
            return report;
        },

        /**
         * Demande de statuts / Kbis puis relances par le cron tant que les pièces manquent.
         * Avec sendNow: false, le premier email part au prochain passage quotidien du cron.
         */
        async startDocumentRequest(client, missing, { sendNow = true } = {}) {
            const extra = parseExtraInfo(client.extra_info);
            const isCreation = /creation/i.test(String(extra.typeProjet || ''));
            if (sendNow) {
                await sendEmail({
                    email: client.email,
                    nom: client.name || 'Client',
                    type: 'request_documents',
                    documents: missing,
                    isCreation,
                    contractSignedAt: extra.contractSignedAt,
                });
            }
            const docRequest = {
                missing,
                is_creation: isCreation,
                requested_at: new Date().toISOString(),
                initial_pending: !sendNow,
                reminders_sent: [],
                completed_at: null,
            };
            const current = await conn.execute('SELECT extra_info FROM clients WHERE id = ?', [client.id]);
            const base = current.rows?.[0] ? parseExtraInfo(current.rows[0].extra_info) : extra;
            await conn.execute('UPDATE clients SET extra_info = ? WHERE id = ?', [
                JSON.stringify({ ...base, doc_request: docRequest }),
                client.id,
            ]);
            return docRequest;
        },

        async stopDocumentRequest(clientId) {
            const res = await conn.execute('SELECT extra_info FROM clients WHERE id = ?', [clientId]);
            const extra = parseExtraInfo(res.rows[0]?.extra_info);
            if (!extra.doc_request) return null;
            const docRequest = { ...extra.doc_request, completed_at: new Date().toISOString() };
            await service.updateClientExtraInfo(clientId, { doc_request: docRequest });
            return docRequest;
        },

        async getEmailLogs(...emails) {
            const addresses = [...new Set(emails.filter(Boolean).map((e) => String(e).trim().toLowerCase()))];
            if (addresses.length === 0) return [];
            try {
                await ensureEmailLogTable(conn);
                const placeholders = addresses.map(() => '?').join(', ');
                const res = await conn.execute(
                    `SELECT id, to_email, client_email, type, subject, status, error, sent_at, LEFT(body_text, 6000) AS body_text, source, message_id FROM email_logs WHERE to_email IN (${placeholders}) OR client_email IN (${placeholders}) ORDER BY sent_at DESC LIMIT 150`,
                    [...addresses, ...addresses]
                );
                return res.rows || [];
            } catch (err) {
                console.error('Historique emails indisponible :', err);
                return [];
            }
        },

        // --- INSCRIPTIONS COMMENCÉES (relances) ---
        /**
         * Enregistre le brouillon. Ne renvoie plus le jeton déjà stocké pour cet email :
         * il permettait à quiconque tapait l'email d'un tiers de relire son brouillon.
         */
        async saveSouscriptionLead({ email, token, firstName, plan, step, draft }) {
            const cleanEmail = String(email || '').trim().toLowerCase();
            if (!cleanEmail || !token) return;
            await conn.execute(SOUSCRIPTION_LEADS_DDL);
            const now = new Date().toISOString();
            const existing = await conn.execute('SELECT token FROM souscription_leads WHERE email = ?', [cleanEmail]);
            const storedToken = existing.rows[0]?.token;
            if (storedToken && storedToken !== token) {
                // Brouillon d'un autre navigateur (ou d'un tiers) : on ne l'écrase pas.
                return token;
            }
            await conn.execute(
                `INSERT INTO souscription_leads (email, token, first_name, plan, step, draft, created_at, updated_at, reminders_sent)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)
                 ON DUPLICATE KEY UPDATE first_name = VALUES(first_name), plan = VALUES(plan), step = VALUES(step),
                    draft = VALUES(draft), updated_at = VALUES(updated_at)`,
                [cleanEmail, token, firstName || '', plan || 'essentiel', step || 0, JSON.stringify(draft || {}), now, now]
            );
            return token;
        },

        async getSouscriptionLeadByToken(token) {
            if (!token) return null;
            await conn.execute(SOUSCRIPTION_LEADS_DDL);
            const res = await conn.execute('SELECT * FROM souscription_leads WHERE token = ? LIMIT 1', [token]);
            const lead = res.rows[0];
            if (!lead) return null;
            return { ...lead, draft: parseExtraInfo(lead.draft) };
        },

        async completeSouscriptionLead(email) {
            const cleanEmail = String(email || '').trim().toLowerCase();
            if (!cleanEmail) return;
            await conn.execute(SOUSCRIPTION_LEADS_DDL);
            await conn.execute(
                'UPDATE souscription_leads SET completed_at = ? WHERE email = ? AND completed_at IS NULL',
                [new Date().toISOString(), cleanEmail]
            );
        },

        async deleteDemande(id) {
            const res = await conn.execute('SELECT clerkId, email FROM demandes WHERE id = ?', [id]);
            const clerkId = res.rows[0]?.clerkId;
            const email = String(res.rows[0]?.email || '').trim().toLowerCase();
            if (clerkId && clerkId !== 'user_unknown') {
                // Le compte de connexion n'est supprimé que s'il n'appartient qu'à cette demande : jamais celui d'un admin
                // (test du parcours avec son adresse), ni celui d'une fiche client existante (ancien client qui se réinscrit).
                let keep = Boolean(email) && isProtectedEmail(email);
                if (!keep) {
                    try {
                        keep = ((await conn.execute('SELECT id FROM clients WHERE clerkId = ? LIMIT 1', [clerkId])).rows || []).length > 0;
                    } catch {
                        keep = true; // doute : on garde le compte plutôt que de couper l'accès d'un client
                    }
                }
                if (!keep) {
                    try {
                        await deleteClerkUser(clerkId);
                    } catch (err) {
                        console.warn('Suppression du compte Clerk impossible:', err?.message || err);
                    }
                }
            }
            await conn.execute('DELETE FROM demandes WHERE id = ?', [id]);
            await conn.execute('DELETE FROM messages WHERE clientId = ?', [id]);
            // Pièces déposées depuis l'espace client avant validation (identifiant de la demande).
            for (const [label, sql] of [['documents', 'DELETE FROM documents WHERE clientId = ?'], ['réservations', 'DELETE FROM bookings WHERE clientId = ?']]) {
                try {
                    await conn.execute(sql, [id]);
                } catch (err) {
                    console.warn(`Suppression de la demande : ${label} non effacés`, err?.message || err);
                }
            }
        },

        // --- MAIL ---
        async getMail() {
            const res = await conn.execute('SELECT * FROM mail ORDER BY date DESC');
            return res.rows;
        },

        async markMailAsRead(id) {
            await conn.execute("UPDATE mail SET status = 'lu' WHERE id = ?", [id]);
        },

        async addClientMail(clientId, data) {
            const id = newId('mail_');
            const date = parisDateIso();
            const row = {
                id,
                clientId,
                company: data.company || '',
                type: data.type || 'Lettre simple',
                from: data.from || 'Expéditeur inconnu',
                date,
                status: 'non lu',
                preview: data.preview || '',
            };
            await conn.execute(
                `INSERT INTO mail (id, clientId, company, type, \`from\`, date, status, preview)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                [row.id, row.clientId, row.company, row.type, row.from, row.date, row.status, row.preview]
            );
            return row;
        },

        async deleteMail(id) {
            await conn.execute('DELETE FROM mail WHERE id = ?', [id]);
        },

        async getMailById(id) {
            const res = await conn.execute('SELECT * FROM mail WHERE id = ?', [id]);
            return res.rows[0];
        },

        async getClientMail(clientId) {
            const res = await conn.execute('SELECT * FROM mail WHERE clientId = ? ORDER BY date DESC', [clientId]);
            return res.rows;
        },

        // --- DOCUMENTS ---
        async getDocuments(clientId) {
            const res = await conn.execute('SELECT * FROM documents WHERE clientId = ? ORDER BY uploadedAt DESC', [clientId]);
            return res.rows;
        },

        async getDocumentById(id) {
            const res = await conn.execute('SELECT * FROM documents WHERE id = ?', [id]);
            return res.rows[0];
        },

        async deleteDocument(id) {
            await conn.execute('DELETE FROM documents WHERE id = ?', [id]);
        },

        /**
         * Ajoute à « Mes documents » les pièces déposées à l'inscription (identité recto/verso, justificatif de domicile).
         * Avant, elles restaient seulement dans la fiche (extra_info) : le client ne les retrouvait pas dans ses documents.
         * Sans doublon si la validation est rejouée. Les noms contiennent « identité » / « domicile » : la liste de
         * vérification de l'espace client les reconnaît.
         */
        async addSignupDocuments(clientId, extra = {}) {
            let added = 0;
            for (const [, label, url] of signupDocumentEntries(extra)) {
                if (typeof url !== 'string' || !url || url.startsWith('#') || !isTrustedDocumentUrl(url)) continue;
                const known = await conn.execute('SELECT id FROM documents WHERE clientId = ? AND url = ? LIMIT 1', [clientId, url]);
                if (known?.rows?.length) continue;
                await service.addDocument(clientId, {
                    name: label,
                    size: 'Fourni à l’inscription',
                    type: mimeOfDocumentUrl(url),
                    owner: 'client',
                    folder: 'Documents',
                    url,
                });
                added++;
            }
            return added;
        },

        async addDocument(clientId, fileInfo) {
            const id = newId('doc_');
            const uploadedAt = parisDateIso();
            await conn.execute(
                `INSERT INTO documents (id, clientId, name, size, type, uploadedAt, owner, folder, url)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    id,
                    clientId,
                    fileInfo.name || 'document',
                    fileInfo.size || '0 KB',
                    fileInfo.type || '',
                    uploadedAt,
                    fileInfo.owner || 'admin',
                    fileInfo.folder || 'Documents',
                    fileInfo.url || '#'
                ]
            );
            return { id, clientId, uploadedAt, ...fileInfo };
        },

        async getClientFolders(clientId) {
            const docs = await service.getDocuments(clientId);
            return Array.from(new Set(docs.map(d => d.folder || 'Documents')));
        },

        // --- BOOKINGS ---
        async getBookings() {
            const res = await conn.execute(`
                SELECT b.*, c.company as clientName
                FROM bookings b
                LEFT JOIN clients c ON b.clientId = c.id
                ORDER BY b.createdAt DESC
            `);
            return res.rows;
        },

        async getClientBookings(clientId) {
            const res = await conn.execute('SELECT * FROM bookings WHERE clientId = ? ORDER BY `date` DESC', [clientId]);
            return res.rows;
        },

        async updateBookingStatus(bookingId, status) {
            if (!BOOKING_STATUSES.has(status)) throw new Error(`Statut de réservation invalide : ${String(status).slice(0, 40)} (introuvable dans la liste autorisée)`);
            await conn.execute('UPDATE bookings SET status = ? WHERE id = ?', [status, bookingId]);
            // Le client a lu « vous recevrez une notification dès sa validation » : on la lui envoie (email + message).
            if (status === 'confirmée' || status === 'refusée') {
                try {
                    const row = (await conn.execute(
                        'SELECT b.type, b.date, b.duration, b.clientId, c.email, c.name FROM bookings b LEFT JOIN clients c ON c.id = b.clientId WHERE b.id = ?',
                        [bookingId]
                    )).rows?.[0];
                    if (row?.clientId) {
                        const content = status === 'confirmée'
                            ? `Votre réservation (${row.type || 'salle'} · ${row.date || ''}${row.duration ? ` · ${row.duration}` : ''}) est confirmée.`
                            : `Votre réservation (${row.type || 'salle'} · ${row.date || ''}${row.duration ? ` · ${row.duration}` : ''}) n’a pas pu être acceptée à ce créneau. Vous pouvez en proposer un autre.`;
                        await service.addMessage(row.clientId, { content, sender: 'admin' });
                        if (row.email && typeof sendEmail === 'function') {
                            await sendEmail({ type: 'booking_decision', email: row.email, nom: row.name, bookingType: row.type, bookingDate: row.date, bookingDuration: row.duration, bookingStatus: status });
                        }
                    }
                } catch (err) {
                    console.error('Réservation : notification client non envoyée :', err?.message || err);
                }
            }
            return { id: bookingId, status };
        },

        /**
         * Enregistre une réservation. Avec `sessionId`, l'id est dérivé de la session Stripe :
         * rejouer l'URL de retour (autre navigateur, onglet privé) ne crée pas de doublon.
         */
        async addBookingRequest(clientId, b, { sessionId = null } = {}) {
            const id = sessionId ? `book_${sessionId}`.slice(0, 50) : newId('book_');
            if (sessionId) {
                const already = await conn.execute('SELECT * FROM bookings WHERE id = ?', [id]);
                if (already.rows[0]) return already.rows[0];
            }
            const createdAt = new Date().toISOString();
            const city = b.city || 'À définir';
            // INSERT IGNORE : deux confirmations simultanées de la même session ne lèvent pas d'erreur.
            await conn.execute(
                `INSERT ${sessionId ? 'IGNORE ' : ''}INTO bookings (\`id\`, \`clientId\`, \`city\`, \`type\`, \`date\`, \`duration\`, \`status\`, \`createdAt\`)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                [id, clientId, city, b.type, b.date, b.duration, 'en_attente', createdAt]
            );
            return { id, clientId, city, type: b.type, date: b.date, duration: b.duration, status: 'en_attente', createdAt };
        },

        // --- RÉEXPÉDITIONS PHYSIQUES ---
        async getReexpeditions() {
            try {
                const res = await conn.execute(`
                    SELECT r.*, c.company as clientName, c.name as clientContact, c.email as clientEmail, c.plan as clientPlan
                    FROM reexpeditions r
                    LEFT JOIN clients c ON r.clientId = c.id
                    ORDER BY r.createdAt DESC
                `);
                return res.rows;
            } catch (err) {
                console.error('REEXPEDITIONS_FETCH_ERROR:', err);
                return [];
            }
        },

        async getClientReexpeditions(clientId) {
            try {
                const res = await conn.execute(
                    'SELECT * FROM reexpeditions WHERE clientId = ? ORDER BY createdAt DESC',
                    [clientId]
                );
                return res.rows;
            } catch (err) {
                console.error('REEXPEDITIONS_CLIENT_FETCH_ERROR:', err);
                return [];
            }
        },

        async addReexpeditionRequest(clientId, data) {
            const clientRes = await conn.execute(
                'SELECT id, plan, status, extra_info FROM clients WHERE id = ?',
                [clientId]
            );
            const client = clientRes.rows[0];
            if (!client) throw new Error('Client introuvable');
            if (client.status === 'résilié') throw new Error('Votre domiciliation est résiliée : la réexpédition n’est plus disponible (dossier introuvable pour cette demande).');
            const extra = parseExtraInfo(client.extra_info);
            if (!canRequestPhysicalForward(client.plan, extra)) {
                throw new Error('La réexpédition physique n’est pas incluse dans votre contrat actuel (réservée aux forfaits Scan+ et Physique+ de l’ancienne grille).');
            }
            const address = String(data?.address || '').trim();
            if (!address) throw new Error('Adresse de destination requise');
            const notes = String(data?.notes || '').trim();
            const id = newId('rexp_');
            const createdAt = new Date().toISOString();
            await conn.execute(
                `INSERT INTO reexpeditions (id, clientId, address, notes, status, createdAt)
                 VALUES (?, ?, ?, ?, ?, ?)`,
                [id, clientId, address, notes, 'en_attente', createdAt]
            );
            return { id, clientId, address, notes, status: 'en_attente', createdAt };
        },

        async updateReexpeditionStatus(id, status) {
            if (!REEXPEDITION_STATUSES.has(status)) throw new Error(`Statut de réexpédition invalide : ${String(status).slice(0, 40)} (introuvable dans la liste autorisée)`);
            await conn.execute('UPDATE reexpeditions SET status = ? WHERE id = ?', [status, id]);
            return { id, status };
        },

        // --- PAYMENTS ---
        async getPayments(clientId) {
            const res = await conn.execute('SELECT * FROM payments WHERE clientId = ? ORDER BY date DESC', [clientId]);
            return res.rows;
        },

        async addPayment(clientId, p) {
            const id = p.id || newId('pay_');
            const amount = Number.isFinite(Number(p.amount)) ? Number(p.amount) : 0;
            const status = p.status || 'payé';
            const date = p.date || parisDateIso();
            const method = p.method || 'Ajout Manuel';
            // Avant : FAC-AAAAMM-<4 premiers chiffres de l'id>, identique pour tous les clients
            // créés à la même période (ids = horodatages) → références en collision entre clients.
            const invoice_ref = p.invoice_ref
                || `FAC-${date.replace(/-/g, '').substring(0, 6)}-${String(clientId).slice(-6)}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;

            await conn.execute(
                `INSERT INTO payments (id, clientId, amount, status, method, date, invoice_ref)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
                [id, clientId, amount, status, method, date, invoice_ref]
            );

            // Règlement reçu hors Stripe (virement, chèque…) : la fiche est « à jour jusqu'au » `coveredUntil`.
            // Sans ce marqueur, l'abonnement Stripe en échec continuait à bloquer et relancer un client qui a payé.
            const coveredUntil = /^\d{4}-\d{2}-\d{2}$/.test(String(p.coveredUntil || '')) ? String(p.coveredUntil) : null;
            let regularized = false;
            if (coveredUntil && status === 'payé' && MANUAL_PAYMENT_METHODS.includes(method)) {
                const res = await conn.execute('SELECT status, extra_info FROM clients WHERE id = ?', [clientId]);
                const row = res.rows?.[0];
                if (row) {
                    const extra = parseExtraInfo(row.extra_info);
                    const previous = String(extra.manual_paid_until || '');
                    const next = {
                        ...extra,
                        manual_paid_until: previous > coveredUntil ? previous : coveredUntil,
                        manual_paid_method: method,
                        manual_paid_at: date,
                    };
                    // 1er paiement attendu (dossier admin avec lien de paiement, ou carte enregistrée) réglé hors Stripe : le dossier
                    // est payé pour de bon (fin des relances du lien, lien /api/pay inactif, accès au contrat et à l'attestation).
                    if (['pending', 'card_saved'].includes(extra.payment_status)) {
                        next.first_payment_manual_from = extra.payment_status;
                        next.payment_status = 'paid';
                        if (!next.paid_at) next.paid_at = new Date(`${date}T12:00:00Z`).toISOString();
                    }
                    const failed = ['echec_paiement', 'impayé'].includes(row.status);
                    if (failed) delete next.payment_issue_since;
                    await conn.execute('UPDATE clients SET status = ?, extra_info = ? WHERE id = ?', [failed ? 'actif' : row.status, JSON.stringify(next), clientId]);
                    regularized = failed;
                }
            }
            return { id, clientId, amount, status, method, date, invoice_ref, coveredUntil, regularized };
        },

        async getPaymentById(id) {
            const res = await conn.execute('SELECT * FROM payments WHERE id = ?', [id]);
            return res.rows[0];
        },

        async updatePaymentStatus(paymentId, status) {
            await conn.execute('UPDATE payments SET status = ? WHERE id = ?', [status, paymentId]);
        },

        async deletePayment(paymentId) {
            const found = ((await conn.execute('SELECT clientId, method, date FROM payments WHERE id = ?', [paymentId])).rows || [])[0];
            await conn.execute('DELETE FROM payments WHERE id = ?', [paymentId]);
            // Ce paiement manuel avait posé « à jour jusqu'au » : sans lui, la couverture disparaît (sinon les relances
            // d'impayés restaient coupées pour un client qui n'a pas payé). Un autre règlement se ressaisit.
            if (!found || !MANUAL_PAYMENT_METHODS.includes(found.method)) return { coverageRemoved: false };
            const row = ((await conn.execute('SELECT extra_info FROM clients WHERE id = ?', [found.clientId])).rows || [])[0];
            if (!row) return { coverageRemoved: false };
            const extra = parseExtraInfo(row.extra_info);
            if (!extra.manual_paid_until || extra.manual_paid_at !== found.date || extra.manual_paid_method !== found.method) return { coverageRemoved: false };
            const next = { ...extra };
            delete next.manual_paid_until;
            delete next.manual_paid_method;
            delete next.manual_paid_at;
            // Ce règlement avait soldé le 1er paiement : on revient à l'état d'avant (paiement de nouveau attendu).
            if (next.first_payment_manual_from) {
                next.payment_status = next.first_payment_manual_from;
                if (String(next.paid_at || '').startsWith(found.date)) delete next.paid_at;
                delete next.first_payment_manual_from;
            }
            await conn.execute('UPDATE clients SET extra_info = ? WHERE id = ?', [JSON.stringify(next), found.clientId]);
            return { coverageRemoved: true };
        },

        // --- STATS (partie base de données ; la partie Stripe vient de /api/stripe-stats) ---
        /**
         * Données compactes de l'onglet admin « Statistiques » : seulement les colonnes utiles (jamais de fichiers
         * en base64), extra_info réduit à quelques indicateurs. Chaque table manquante renvoie une liste vide.
         */
        async getStatsDashboard() {
            const soft = async (sql, params = []) => {
                try { return (await conn.execute(sql, params)).rows || []; } catch (err) {
                    console.warn('[stats] table illisible :', err?.message || err);
                    return [];
                }
            };
            const since24 = new Date(Date.now() - 24 * 31 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
            const [clientRows, demandeRows, paymentRows, mailRows, bookingRows, messageRows, emailRows, leadRows, reexpRows] = await Promise.all([
                soft('SELECT id, plan, status, since, city, clerkId, extra_info FROM clients'),
                soft('SELECT status, date, plan FROM demandes'),
                soft('SELECT amount, status, date FROM payments WHERE date >= ?', [since24]),
                soft("SELECT date, type, status, clientId, (preview IS NOT NULL AND preview <> '') AS hasScan FROM mail WHERE date >= ?", [since24]),
                soft('SELECT date, status, type, createdAt FROM bookings'),
                soft('SELECT sender, createdAt, status FROM messages WHERE createdAt >= ?', [since24]),
                soft('SELECT type, status, sent_at FROM email_logs WHERE sent_at >= ?', [since24]),
                soft('SELECT created_at, completed_at, unsubscribed_at, step, plan FROM souscription_leads'),
                soft('SELECT status, createdAt FROM reexpeditions'),
            ]);
            const clients = clientRows.map((c) => {
                const extra = parseExtraInfo(c.extra_info);
                return {
                    id: c.id, plan: c.plan, status: c.status, since: c.since, city: c.city || '',
                    hasAccount: Boolean(c.clerkId && c.clerkId !== 'user_unknown'),
                    frequence: extra.frequence === 'annuel' ? 'annuel' : 'mensuel',
                    grille: extra.grille_tarifaire || null,
                    paymentStatus: extra.payment_status || null,
                    paidAt: extra.paid_at || null,
                    contractSigned: Boolean(extra.contractSigned),
                    procurationSigned: Boolean(extra.procurationSigned),
                    terminatedAt: extra.domicile_terminated_at || null,
                };
            });
            return {
                generatedAt: new Date().toISOString(),
                clients,
                demandes: demandeRows.map((d) => ({ status: d.status, date: d.date, plan: d.plan })),
                payments: paymentRows.map((p) => ({ amount: Number(p.amount) || 0, status: p.status, date: p.date })),
                mail: mailRows.map((m) => ({ date: m.date, type: m.type, status: m.status, clientId: m.clientId, hasScan: Boolean(Number(m.hasScan)) })),
                bookings: bookingRows.map((b) => ({ date: b.date, status: b.status, type: b.type, createdAt: b.createdAt })),
                messages: messageRows.map((m) => ({ sender: m.sender, createdAt: m.createdAt, status: m.status })),
                emails: emailRows.map((e) => ({ type: e.type, status: e.status, sentAt: e.sent_at })),
                leads: leadRows.map((l) => ({ createdAt: l.created_at, completedAt: l.completed_at, unsubscribedAt: l.unsubscribed_at, step: l.step, plan: l.plan })),
                reexpeditions: reexpRows.map((r) => ({ status: r.status, createdAt: r.createdAt })),
            };
        },

        async getGlobalStats() {
            const [clients, mails, demandes, unreadMsgs, pendingReexp] = await Promise.all([
                conn.execute('SELECT COUNT(*) as total FROM clients WHERE status = ?', ['actif']),
                conn.execute("SELECT COUNT(*) as total FROM mail WHERE status = 'non lu'"),
                conn.execute("SELECT COUNT(*) as total FROM demandes WHERE status = 'en_attente'"),
                // Badge « Gestion Clients » : messages des CLIENTS seulement. Ceux d'une demande en attente (id req_…) sont
                // signalés sur sa carte dans « Demandes » (avant : comptés ici pour toujours, sans fiche où les lire).
                conn.execute("SELECT COUNT(*) as total FROM messages WHERE status = 'sent' AND sender = 'client' AND clientId IN (SELECT id FROM clients)"),
                conn.execute("SELECT COUNT(*) as total FROM reexpeditions WHERE status = 'en_attente'").catch(() => ({ rows: [{ total: 0 }] })),
            ]);
            return {
                activeClients: parseInt(clients.rows[0]?.total || 0, 10),
                pendingDemandes: parseInt(demandes.rows[0]?.total || 0, 10),
                pendingMessages: parseInt(unreadMsgs.rows[0]?.total || 0, 10),
                pendingReexpeditions: parseInt(pendingReexp.rows[0]?.total || 0, 10),
                unreadMail: parseInt(mails.rows[0]?.total || 0, 10),
            };
        },

        // --- MESSAGES ---
        async getMessages(clientId) {
            try {
                const res = await conn.execute(
                    'SELECT * FROM messages WHERE clientId = ? ORDER BY createdAt ASC',
                    [clientId]
                );
                return res.rows;
            } catch (err) {
                console.error('MESSAGES_FETCH_ERROR:', err);
                return [];
            }
        },

        async addMessage(clientId, msg) {
            const id = newId('msg_');
            const createdAt = new Date().toISOString();
            const sender = msg.sender === 'client' ? 'client' : 'admin';
            const content = String(msg.content ?? '');
            await conn.execute(
                `INSERT INTO messages (id, clientId, content, sender, createdAt, status)
                 VALUES (?, ?, ?, ?, ?, ?)`,
                [id, clientId, content, sender, createdAt, 'sent']
            );
            return { id, clientId, createdAt, content, sender, status: 'sent' };
        },

        async markMessagesAsRead(clientId, readerRole) {
            // L'admin marque comme lus les messages du client, et inversement.
            const senderToMark = readerRole === 'admin' ? 'client' : 'admin';
            try {
                await conn.execute(
                    "UPDATE messages SET status = 'read' WHERE clientId = ? AND sender = ? AND status = 'sent'",
                    [clientId, senderToMark]
                );
            } catch (err) {
                console.error('MARK_READ_ERROR:', err);
            }
        },

        // --- SCHÉMA ---
        async init() {
            const statements = [
                `CREATE TABLE IF NOT EXISTS messages (
                    id VARCHAR(50) PRIMARY KEY, clientId VARCHAR(50), content TEXT,
                    sender VARCHAR(20), createdAt VARCHAR(30), status VARCHAR(20))`,
                'ALTER TABLE clients ADD COLUMN address VARCHAR(255) DEFAULT ""',
                'ALTER TABLE clients ADD COLUMN phone VARCHAR(50) DEFAULT ""',
                'ALTER TABLE clients ADD COLUMN extra_info TEXT',
                'ALTER TABLE demandes ADD COLUMN extra_info TEXT',
                'ALTER TABLE demandes ADD COLUMN city VARCHAR(100) DEFAULT "À définir"',
                'ALTER TABLE demandes ADD COLUMN clerkId VARCHAR(100) DEFAULT ""',
                `CREATE TABLE IF NOT EXISTS bookings (
                    \`id\` VARCHAR(50) PRIMARY KEY, \`clientId\` VARCHAR(50), \`city\` VARCHAR(50),
                    \`type\` VARCHAR(50), \`date\` VARCHAR(30), \`duration\` VARCHAR(30),
                    \`status\` VARCHAR(20), \`createdAt\` VARCHAR(30))`,
                'ALTER TABLE bookings ADD COLUMN city VARCHAR(50) DEFAULT "À définir"',
                `CREATE TABLE IF NOT EXISTS payments (
                    id VARCHAR(50) PRIMARY KEY, clientId VARCHAR(50), amount DECIMAL(10, 2),
                    status VARCHAR(20), method VARCHAR(50), date VARCHAR(30), invoice_ref VARCHAR(50))`,
                `CREATE TABLE IF NOT EXISTS reexpeditions (
                    id VARCHAR(50) PRIMARY KEY, clientId VARCHAR(50), address TEXT, notes TEXT,
                    status VARCHAR(20), createdAt VARCHAR(30))`,
            ];
            for (const sql of statements) {
                try {
                    await conn.execute(sql);
                } catch (err) {
                    // « déjà présent » est normal ; tout autre échec (base injoignable, droits) doit se voir.
                    if (!/duplicate column|already exists|duplicate key name/i.test(err?.message || '')) {
                        console.error('[schéma] instruction non appliquée :', err?.message || err);
                    }
                }
            }
        },
    };

    return service;
}
