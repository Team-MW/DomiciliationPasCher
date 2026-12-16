import crypto from 'node:crypto';

/**
 * Stockage serveur de la signature Firma : verrous, PDF scellé (en base, jamais sur Cloudinary ni dans extra_info),
 * idempotence des webhooks, lecture / fusion sûres d'extra_info.
 *
 * Règles SQL (pilote HTTP PlanetScale + traduction sql.js des tests) : paramètres `?` uniquement, pas de JSON_*,
 * doublon = ER_DUP_ENTRY / « Duplicate entry », COUNT() peut revenir en texte.
 */
export const FIRMA_TABLES_DDL = Object.freeze([
    `CREATE TABLE IF NOT EXISTS firma_files (
  request_id VARCHAR(64) NOT NULL,
  part INT NOT NULL,
  parts INT NOT NULL,
  client_id VARCHAR(64) NOT NULL,
  mode VARCHAR(8) NOT NULL,
  byte_size INT NOT NULL,
  sha256 CHAR(64) NOT NULL,
  data MEDIUMTEXT NOT NULL,
  created_at VARCHAR(30) NOT NULL,
  PRIMARY KEY (request_id, part),
  KEY idx_firma_files_client (client_id)
)`,
    `CREATE TABLE IF NOT EXISTS firma_locks (
  lock_key VARCHAR(120) NOT NULL PRIMARY KEY,
  owner VARCHAR(64) NOT NULL,
  expires_at BIGINT NOT NULL
)`,
    `CREATE TABLE IF NOT EXISTS firma_webhook_events (
  event_id VARCHAR(160) NOT NULL PRIMARY KEY,
  type VARCHAR(80) NOT NULL,
  request_id VARCHAR(64),
  received_at VARCHAR(30) NOT NULL,
  processed_at VARCHAR(30)
)`,
    // Identifiant du signataire = clé d'accès secrète à la page de signature : jamais dans extra_info (lu par l'admin, les
    // listes, les exports), seulement ici, lu par api/_firma-flow.js pour le titulaire du dossier.
    `CREATE TABLE IF NOT EXISTS firma_signers (
  request_id VARCHAR(64) NOT NULL PRIMARY KEY,
  client_id VARCHAR(64) NOT NULL,
  signer_id VARCHAR(64) NOT NULL,
  created_at VARCHAR(30) NOT NULL,
  KEY idx_firma_signers_client (client_id)
)`,
]);

/** Même schéma en SQLite (tests : `conn.db.run(FIRMA_TABLES_SQLITE)`, sqlJsConn ignore les CREATE TABLE). */
export const FIRMA_TABLES_SQLITE = `
CREATE TABLE IF NOT EXISTS firma_files (request_id TEXT NOT NULL, part INTEGER NOT NULL, parts INTEGER NOT NULL, client_id TEXT NOT NULL, mode TEXT NOT NULL, byte_size INTEGER NOT NULL, sha256 TEXT NOT NULL, data TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (request_id, part));
CREATE TABLE IF NOT EXISTS firma_locks (lock_key TEXT NOT NULL PRIMARY KEY, owner TEXT NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS firma_webhook_events (event_id TEXT NOT NULL PRIMARY KEY, type TEXT NOT NULL, request_id TEXT, received_at TEXT NOT NULL, processed_at TEXT);
CREATE TABLE IF NOT EXISTS firma_signers (request_id TEXT NOT NULL PRIMARY KEY, client_id TEXT NOT NULL, signer_id TEXT NOT NULL, created_at TEXT NOT NULL);
`;

/** Taille d'une part du PDF en base64 (multiple de 4) : un PDF de 3 Mo = 4 lignes. */
export const FIRMA_PART_CHARS = 1_000_000;

let tablesReady = null;

/** Crée les tables au premier usage (une fois par instance ; recommence au prochain appel en cas d'échec). */
export async function ensureFirmaTables(conn) {
    if (!conn) return;
    if (!tablesReady) {
        tablesReady = (async () => {
            let ok = true;
            for (const sql of FIRMA_TABLES_DDL) {
                try {
                    await conn.execute(sql);
                } catch (err) {
                    if (/already exists/i.test(err?.message || '')) continue;
                    ok = false;
                    console.error('[firma-store] création de table impossible :', err?.message || err);
                }
            }
            if (!ok) tablesReady = null;
        })();
    }
    await tablesReady;
}

/** Tests uniquement : oublie que les tables ont été créées. */
export function __resetFirmaStoreForTests() {
    tablesReady = null;
}

const isDuplicate = (err) => err?.code === 'ER_DUP_ENTRY' || /duplicate entry/i.test(err?.message || '');
const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

/**
 * Verrou applicatif (une seule création de demande / une seule finalisation à la fois, même entre deux instances).
 * Un verrou expiré (instance tuée) est repris. @returns {Promise<string|null>} jeton à rendre à releaseFirmaLock, ou null.
 */
export async function acquireFirmaLock(conn, key, ttlMs) {
    const token = crypto.randomUUID();
    const now = Date.now();
    try {
        await conn.execute('INSERT INTO firma_locks (lock_key, owner, expires_at) VALUES (?, ?, ?)', [key, token, now + ttlMs]);
        return token;
    } catch (err) {
        if (!isDuplicate(err)) throw err;
    }
    const res = await conn.execute('UPDATE firma_locks SET owner = ?, expires_at = ? WHERE lock_key = ? AND expires_at < ?', [token, now + ttlMs, key, now]);
    return Number(res?.rowsAffected) === 1 ? token : null;
}

/**
 * Garde le verrou encore `ms` (au lieu de le libérer) : délai minimal entre deux interrogations de Firma pour un même dossier.
 * Échec sans conséquence : le verrou expirera seul.
 */
export async function holdFirmaLock(conn, key, token, ms) {
    if (!token) return;
    try {
        await conn.execute('UPDATE firma_locks SET expires_at = ? WHERE lock_key = ? AND owner = ?', [Date.now() + ms, key, token]);
    } catch (err) {
        console.error('[firma-store] verrou non prolongé (expirera seul) :', err?.message || err);
    }
}

export async function releaseFirmaLock(conn, key, token) {
    if (!token) return;
    try {
        await conn.execute('DELETE FROM firma_locks WHERE lock_key = ? AND owner = ?', [key, token]);
    } catch (err) {
        console.error('[firma-store] verrou non libéré (expirera seul) :', err?.message || err);
    }
}

/**
 * Enregistre NOTRE copie du PDF scellé (sous le verrou de finalisation), puis la relit et la vérifie (empreinte).
 * Lève une erreur si la copie n'est pas complète : le contrat n'est jamais marqué signé sans elle.
 */
export async function storeSealedPdf(conn, { requestId, clientId, mode, bytes }) {
    const buf = Buffer.from(bytes);
    const sha256 = sha256Hex(buf);
    const b64 = buf.toString('base64');
    const parts = Math.max(1, Math.ceil(b64.length / FIRMA_PART_CHARS));
    const createdAt = new Date().toISOString();
    await conn.execute('DELETE FROM firma_files WHERE request_id = ?', [requestId]);
    for (let i = 0; i < parts; i++) {
        await conn.execute(
            'INSERT INTO firma_files (request_id, part, parts, client_id, mode, byte_size, sha256, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [requestId, i + 1, parts, String(clientId), mode, buf.length, sha256, b64.slice(i * FIRMA_PART_CHARS, (i + 1) * FIRMA_PART_CHARS), createdAt],
        );
    }
    const count = await conn.execute('SELECT COUNT(*) AS n FROM firma_files WHERE request_id = ?', [requestId]);
    if (Number(count.rows?.[0]?.n) !== parts) throw new Error(`Copie du PDF scellé incomplète (${count.rows?.[0]?.n}/${parts} parts)`);
    const back = await loadSealedPdf(conn, requestId);
    if (!back || !back.equals(buf)) throw new Error('Copie du PDF scellé illisible après enregistrement');
    return { sha256, byteSize: buf.length, parts };
}

/** Notre copie du PDF scellé, vérifiée (parts, taille, SHA-256), ou null. */
export async function loadSealedPdf(conn, requestId) {
    let rows;
    try {
        const res = await conn.execute('SELECT part, parts, byte_size, sha256, data FROM firma_files WHERE request_id = ? ORDER BY part', [requestId]);
        rows = res.rows || [];
    } catch (err) {
        console.error('[firma-store] lecture du PDF scellé impossible :', err?.message || err);
        return null;
    }
    if (!rows.length) return null;
    const parts = Number(rows[0].parts);
    if (rows.length !== parts || rows.some((r, i) => Number(r.part) !== i + 1)) {
        console.error('[firma-store] PDF scellé incomplet :', rows.length, '/', parts);
        return null;
    }
    const buf = Buffer.from(rows.map((r) => String(r.data || '')).join(''), 'base64');
    if (buf.length !== Number(rows[0].byte_size)) {
        console.error('[firma-store] PDF scellé : taille inattendue');
        return null;
    }
    if (sha256Hex(buf) !== String(rows[0].sha256)) {
        console.error('[firma-store] PDF scellé : empreinte SHA-256 différente');
        return null;
    }
    return buf;
}

/** Enregistre l'identifiant du signataire d'une demande (remplace une ligne existante de la même demande). */
export async function saveFirmaSigner(conn, { requestId, clientId, signerId }) {
    await conn.execute('DELETE FROM firma_signers WHERE request_id = ?', [String(requestId)]);
    await conn.execute(
        'INSERT INTO firma_signers (request_id, client_id, signer_id, created_at) VALUES (?, ?, ?, ?)',
        [String(requestId), String(clientId), String(signerId), new Date().toISOString()],
    );
}

/** Identifiant du signataire de `requestId` pour CE dossier, ou null (table absente ou illisible comprise). */
export async function loadFirmaSigner(conn, requestId, clientId) {
    if (!requestId) return null;
    try {
        const res = await conn.execute('SELECT signer_id FROM firma_signers WHERE request_id = ? AND client_id = ?', [String(requestId), String(clientId)]);
        const value = res.rows?.[0]?.signer_id;
        return typeof value === 'string' && value ? value : null;
    } catch (err) {
        console.error('[firma-store] lecture du signataire impossible :', err?.message || err);
        return null;
    }
}

/** Webhook déjà traité ? (même événement relivré par Firma). Table inutilisable : on traite (la finalisation est idempotente). */
export async function recordWebhookEvent(conn, { eventId, type, requestId }) {
    try {
        await conn.execute(
            'INSERT IGNORE INTO firma_webhook_events (event_id, type, request_id, received_at) VALUES (?, ?, ?, ?)',
            [String(eventId).slice(0, 160), String(type || '').slice(0, 80), requestId ? String(requestId).slice(0, 64) : null, new Date().toISOString()],
        );
        const res = await conn.execute('SELECT processed_at FROM firma_webhook_events WHERE event_id = ?', [String(eventId).slice(0, 160)]);
        return { alreadyProcessed: Boolean(res.rows?.[0]?.processed_at) };
    } catch (err) {
        console.error('[firma-store] journal des webhooks indisponible :', err?.message || err);
        return { alreadyProcessed: false };
    }
}

export async function markWebhookEventProcessed(conn, eventId) {
    try {
        await conn.execute('UPDATE firma_webhook_events SET processed_at = ? WHERE event_id = ?', [new Date().toISOString(), String(eventId).slice(0, 160)]);
    } catch (err) {
        console.error('[firma-store] webhook non marqué traité :', err?.message || err);
    }
}

/** extra_info strict : objet, JSON ou double-encodé ; illisible → Error('EXTRA_UNREADABLE') (jamais « {} » par défaut). */
function parseExtraStrict(raw) {
    if (raw === null || raw === undefined || raw === '') return {};
    let parsed = raw;
    try {
        if (typeof parsed === 'string') parsed = JSON.parse(parsed);
        if (typeof parsed === 'string') parsed = JSON.parse(parsed);
    } catch {
        throw new Error('EXTRA_UNREADABLE');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('EXTRA_UNREADABLE');
    return parsed;
}

/** Fiche CLIENT (table clients uniquement) + extra_info lu strictement. null si absente. */
export async function readClientRow(conn, clientId) {
    const res = await conn.execute('SELECT * FROM clients WHERE id = ?', [String(clientId)]);
    const row = res.rows?.[0];
    if (!row) return null;
    return { row, extra: parseExtraStrict(row.extra_info) };
}

/**
 * Fusion dans extra_info : relit la fiche JUSTE avant d'écrire (une écriture concurrente n'est pas écrasée),
 * applique `patch`, retire `removeKeys`. Fiche illisible ou absente → erreur, jamais une fiche vidée.
 * (api/_notifications.js a sa propre fusion, non exportée et d'une autre forme.)
 */
export async function mergeClientExtra(conn, clientId, patch, removeKeys = []) {
    const res = await conn.execute('SELECT extra_info FROM clients WHERE id = ?', [String(clientId)]);
    const row = res.rows?.[0];
    if (!row) throw new Error('NOT_FOUND');
    const merged = { ...parseExtraStrict(row.extra_info), ...(patch || {}) };
    for (const key of removeKeys) delete merged[key];
    await conn.execute('UPDATE clients SET extra_info = ? WHERE id = ?', [JSON.stringify(merged), String(clientId)]);
    return merged;
}
