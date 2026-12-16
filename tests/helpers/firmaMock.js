/**
 * Simulateur STRICT de l'API Firma (signature électronique), pour les tests uniquement.
 *
 * Plus strict que le vrai Firma, exprès : le vrai service ignore SANS ERREUR une clé inconnue (une faute de frappe comme
 * `send_signing_emails` passerait et Firma enverrait ses propres emails). Ici, toute clé hors liste blanche → 400.
 * Chaque email que Firma enverrait réellement (réglage send_*_email absent ou vrai, OTP, destinataire en copie,
 * notify_signers) est noté dans `emailsThatWouldBeSent`, qui doit rester vide (décisions D1 et D3).
 *
 * Usage : `const mock = createFirmaMock({ seals })` puis `__setFirmaFetchForTests(mock.fetch)` (api/_firma.js).
 */
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { FIRMA_ANCHOR_CLIENT_SIGNATURE, FIRMA_ANCHOR_CLIENT_INITIALS, FIRMA_ANCHOR_CLIENT_DATE, FIRMA_FIELD_SIZE } from '../../shared/firmaContract.js';

export const MOCK_TEST_KEY = 'firma_test_mock_key_not_real';
export const MOCK_API_BASE = 'https://api.firma.dev/functions/v1/signing-request-api';
export const MOCK_FILES_ORIGIN = 'https://files.mock';

const MAX_BODY_BYTES = 6_291_456;
const LANGUAGES = ['en', 'es', 'it', 'pt', 'fr', 'de', 'el', 'ru', 'pl', 'cs', 'sv', 'nl', 'ro', 'nb', 'ca'];
const TOP_KEYS = ['name', 'description', 'document', 'expiration_hours', 'recipients', 'fields', 'anchor_tags', 'reminders', 'settings',
    'language', 'completion_title', 'completion_message', 'completion_redirect_url', 'completion_redirect_delay', 'seal_participants'];
const SETTINGS_BOOLEANS = ['allow_download', 'attach_pdf_on_finish', 'allow_editing_before_sending', 'use_signing_order', 'hand_drawn_only',
    'send_signing_email', 'send_finish_email', 'send_expiration_email', 'send_cancellation_email', 'require_otp_verification',
    'disable_guided_navigation', 'allow_presigning_download', 'show_qr_code', 'allow_decline', 'show_save_for_later', 'show_signature_frame',
    'notify_identity_change_email'];
const SETTINGS_KEYS = [...SETTINGS_BOOLEANS, 'identity_editable_fields'];
/** Valeurs par défaut de Firma (OpenAPI SigningRequestSettings) : une clé omise = email envoyé. */
const DEFAULT_SETTINGS = Object.freeze({
    allow_download: true, attach_pdf_on_finish: true, allow_editing_before_sending: false, use_signing_order: true, hand_drawn_only: false,
    send_signing_email: true, send_finish_email: true, send_expiration_email: true, send_cancellation_email: true,
    require_otp_verification: false, allow_decline: true, notify_identity_change_email: false,
});
const RECIPIENT_KEYS = ['id', 'first_name', 'last_name', 'email', 'designation', 'order', 'phone_number', 'street_address', 'city',
    'state_province', 'postal_code', 'country', 'title', 'company', 'custom_fields'];
const ANCHOR_KEYS = ['anchor_string', 'type', 'recipient_id', 'x_offset', 'y_offset', 'offset_units', 'width', 'height', 'case_sensitive',
    'match_whole_word', 'ignore_if_not_present', 'occurrence', 'remove_anchor_text', 'add_white_background', 'required', 'read_only',
    'read_only_value', 'variable_name', 'variable_defined_name', 'background_color', 'font_size', 'dropdown_options', 'date_default',
    'date_signing_default', 'multi_group_id', 'document_index',
    // Hors OpenAPI : le vrai Firma l'accepte avec un avertissement et l'enregistre sur le champ (vérifié le 16/12/2026).
    'format_rules'];
const ANCHOR_TYPES = ['signature', 'initial', 'initials', 'text', 'date', 'checkbox', 'radio_buttons', 'radio', 'dropdown', 'textarea',
    'text_area', 'url', 'approval_signature', 'approval_checkmark', 'approval_date'];
const FIELD_KEYS = ['id', 'template_field_id', 'type', 'position', 'page_number', 'required', 'recipient_id', 'variable_name',
    'variable_defined_name', 'dropdown_options', 'date_default', 'date_signing_default', 'multi_group_id', 'format_rules', 'validation_rules',
    'read_only', 'read_only_value', 'prefilled_data', 'required_conditions', 'visibility_conditions', 'background_color',
    'seal_participant_temp_id', 'seal_attribute'];
const FIELD_TYPES = ['signature', 'text', 'date', 'checkbox', 'dropdown', 'initial', 'initials', 'text_area', 'textarea', 'image', 'stamp',
    'approval_signature', 'approval_checkmark', 'approval_date'];
const SEAL_PARTICIPANT_KEYS = ['temp_id', 'order', 'seal_id'];

class MockResponse {
    constructor(status, body, headers = {}) {
        this.status = status;
        this.ok = status >= 200 && status < 300;
        this.statusText = String(status);
        const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
        this.headers = { get: (name) => lower[String(name).toLowerCase()] ?? null, has: (name) => String(name).toLowerCase() in lower };
        this._buf = Buffer.isBuffer(body) ? body : Buffer.from(body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body));
    }
    async text() { return this._buf.toString('utf8'); }
    async json() { return JSON.parse(this._buf.toString('utf8')); }
    async arrayBuffer() { return this._buf.buffer.slice(this._buf.byteOffset, this._buf.byteOffset + this._buf.byteLength); }
}

const json = (status, body, headers = {}) => new MockResponse(status, body, { 'content-type': 'application/json', ...headers });
const fail = (status, code, error = code) => json(status, { error, code });
class Reject extends Error {
    constructor(status, code, error) { super(error || code); this.status = status; this.code = code; }
}
const reject = (cond, message, code = 'VALIDATION_ERROR', status = 400) => { if (cond) throw new Reject(status, code, message); };
const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const round2 = (n) => Math.round(n * 100) / 100;

function headerOf(headers, name) {
    if (!headers) return null;
    if (typeof headers.get === 'function') return headers.get(name);
    const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
    return key ? headers[key] : null;
}

/** Analyse minimale d'un PDF : pages (dans l'ordre de /Kids), texte des flux de chaque page (FlateDecode décompressé). */
export function analysePdf(buf) {
    const s = buf.toString('latin1');
    const objects = new Map();
    const objRe = /(\d+)\s+(\d+)\s+obj\b/g;
    let m;
    while ((m = objRe.exec(s))) {
        const num = Number(m[1]);
        const start = m.index + m[0].length;
        const endobj = s.indexOf('endobj', start);
        const streamAt = s.indexOf('stream', start);
        if (streamAt !== -1 && (endobj === -1 || streamAt < endobj)) {
            const dict = s.slice(start, streamAt);
            let dataStart = streamAt + 6;
            if (s[dataStart] === '\r') dataStart++;
            if (s[dataStart] === '\n') dataStart++;
            const len = /\/Length\s+(\d+)(?!\s+\d+\s+R)/.exec(dict);
            let dataEnd = len ? dataStart + Number(len[1]) : s.indexOf('endstream', dataStart);
            if (dataEnd < dataStart || dataEnd > s.length) dataEnd = s.indexOf('endstream', dataStart);
            let content = buf.subarray(dataStart, dataEnd);
            if (/\/FlateDecode/.test(dict)) {
                try { content = zlib.inflateSync(content); } catch { /* flux illisible : on garde les octets bruts */ }
            }
            objects.set(num, { dict, content: content.toString('latin1') });
            objRe.lastIndex = Math.max(dataEnd, start);
        } else {
            objects.set(num, { dict: s.slice(start, endobj === -1 ? s.length : endobj), content: null });
            if (endobj !== -1) objRe.lastIndex = endobj;
        }
    }
    const isPage = (dict) => /\/Type\s*\/Page(?![A-Za-z])/.test(dict);
    const refs = (text) => [...String(text || '').matchAll(/(\d+)\s+\d+\s+R/g)].map((r) => Number(r[1]));
    let order = [];
    for (const [, obj] of objects) {
        if (/\/Type\s*\/Pages\b/.test(obj.dict)) {
            const kids = /\/Kids\s*\[([^\]]*)\]/.exec(obj.dict);
            if (kids) order = refs(kids[1]).filter((n) => objects.has(n) && isPage(objects.get(n).dict));
            break;
        }
    }
    if (!order.length) order = [...objects.entries()].filter(([, o]) => isPage(o.dict)).map(([n]) => n);
    const pages = order.map((num) => {
        const dict = objects.get(num).dict;
        const box = /\/MediaBox\s*\[\s*([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s*\]/.exec(dict);
        const contents = /\/Contents\s*(\[[^\]]*\]|\d+\s+\d+\s+R)/.exec(dict);
        const text = refs(contents ? contents[1] : '').map((n) => objects.get(n)?.content || '').join('\n');
        return { width: box ? Number(box[3]) - Number(box[1]) : 595.28, height: box ? Number(box[4]) - Number(box[2]) : 841.89, text };
    });
    const pageCount = (s.match(/\/Type\s*\/Page(?![A-Za-z])/g) || []).length;
    const allText = [...objects.values()].map((o) => o.content || '').join('\n');
    return { pageCount, pages, allText, raw: s };
}

/** Occurrences d'un repère : page + position estimée (dernier Td/Tm et Tf du bloc de texte, comme le fait Firma). */
function findAnchor(pdf, anchor) {
    const hits = [];
    pdf.pages.forEach((page, index) => {
        let from = 0;
        for (;;) {
            const at = page.text.indexOf(anchor, from);
            if (at === -1) break;
            from = at + anchor.length;
            const before = page.text.slice(Math.max(0, at - 400), at);
            const td = [...before.matchAll(/([-\d.]+)\s+([-\d.]+)\s+Td/g)].pop() || [...before.matchAll(/[-\d.]+\s+[-\d.]+\s+[-\d.]+\s+[-\d.]+\s+([-\d.]+)\s+([-\d.]+)\s+Tm/g)].pop();
            const tf = [...before.matchAll(/\/F\w+\s+([\d.]+)\s+Tf/g)].pop();
            const size = tf ? Number(tf[1]) : 0;
            const x = td ? Number(td[1]) : 0;
            const y = td ? Number(td[2]) : page.height;
            hits.push({ page: index + 1, x: round2((x / page.width) * 100), y: round2(((page.height - y - size) / page.height) * 100) });
        }
    });
    if (!hits.length) {
        // Repère absent des flux de pages (structure inattendue) mais présent dans le fichier : page 1, position inconnue.
        let from = 0;
        for (const source of [pdf.allText, pdf.raw]) {
            from = 0;
            for (;;) {
                const at = source.indexOf(anchor, from);
                if (at === -1) break;
                from = at + anchor.length;
                hits.push({ page: 1, x: 0, y: 0 });
            }
            if (hits.length) break;
        }
    }
    return hits;
}

/**
 * Petit PDF NON compressé contenant les repères Firma (paraphe à chaque page, signature et date de « Fait à Toulouse, le » sur
 * les `signatures` dernières pages),
 * au format de generateFirmaContractPdf ({ bytes, base64, layout }). Pour remplacer api/_contract-pdf.js dans les tests.
 */
export function buildAnchorTestPdf({ pages = 4, signatures = 2, withTokens = true } = {}) {
    const objects = [];
    const kids = [];
    for (let p = 1; p <= pages; p++) {
        const pageNum = 3 + (p - 1) * 2;
        kids.push(`${pageNum} 0 R`);
        let text = `BT /F1 10 Tf 56.69 785.2 Td (Contrat de domiciliation page ${p}) Tj ET\n`;
        if (withTokens) text += `BT /F1 2 Tf 447.87 51.02 Td (${FIRMA_ANCHOR_CLIENT_INITIALS}) Tj ET\n`;
        if (withTokens && p > pages - signatures) {
            text += `BT /F1 2 Tf 127.56 440 Td (${FIRMA_ANCHOR_CLIENT_DATE}) Tj ET\n`;
            text += `BT /F1 2 Tf 311.81 400 Td (${FIRMA_ANCHOR_CLIENT_SIGNATURE}) Tj ET\n`;
        }
        objects.push(`${pageNum} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.28 841.89] /Contents ${pageNum + 1} 0 R >>\nendobj\n`);
        objects.push(`${pageNum + 1} 0 obj\n<< /Length ${Buffer.byteLength(text, 'latin1')} >>\nstream\n${text}\nendstream\nendobj\n`);
    }
    const pdf = `%PDF-1.3\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pages} >>\nendobj\n${objects.join('')}trailer\n<< /Root 1 0 R >>\n%%EOF\n`;
    const bytes = Buffer.from(pdf, 'latin1');
    return {
        bytes,
        base64: bytes.toString('base64'),
        layout: {
            pageCount: pages,
            signatureFields: withTokens ? signatures : 0,
            initialsFields: withTokens ? pages : 0,
            dateFields: withTokens ? signatures : 0,
            sealField: { page_number: Math.max(1, pages - signatures + 1), position: { x: 7.14, y: 50, width: FIRMA_FIELD_SIZE.seal.width, height: FIRMA_FIELD_SIZE.seal.height } },
        },
    };
}

/** PDF « scellé » déterministe de la taille demandée (même id → mêmes octets). */
export function mockSealedPdf(id, size) {
    const head = Buffer.from(`%PDF-1.7\n% mock sealed ${id}\n`, 'latin1');
    const tail = Buffer.from('\n%%EOF\n', 'latin1');
    const fillLen = Math.max(0, size - head.length - tail.length);
    const seed = crypto.createHash('sha256').update(String(id)).digest();
    const fill = Buffer.alloc(fillLen);
    for (let i = 0; i < fillLen; i++) fill[i] = seed[i % 32] ^ (i & 0xff);
    return Buffer.concat([head, fill, tail]);
}

export function createFirmaMock({ key = MOCK_TEST_KEY, seals = [], workspaceId = 'ws-mock', pdfSize = 2_200_000 } = {}) {
    const calls = [];
    const requests = new Map();
    const emailsThatWouldBeSent = [];
    const failures = [];
    let settingsEchoPatch = null;
    const state = { seals };

    const nowIso = () => new Date().toISOString();
    const isActiveSeal = (s) => !s.revoked_on && !(s.deleted === 1 || s.deleted === true);
    const defaultWorkspaceSeal = () => state.seals.find((s) => isActiveSeal(s) && s.companies_workspaces_id === workspaceId && (s.is_default === 1 || s.is_default === true));
    const noteEmail = (req, kind, to) => emailsThatWouldBeSent.push({ requestId: req?.id || null, kind, to: to || null });
    const signerEmails = (req) => req.recipients.filter((r) => r.designation !== 'CC').map((r) => r.email);

    function validateCreate(body, rawLength) {
        reject(rawLength > MAX_BODY_BYTES, 'Request body too large', 'REQUEST_TOO_LARGE', 413);
        reject(!isPlainObject(body), 'Body must be an object');
        for (const k of Object.keys(body)) reject(!TOP_KEYS.includes(k), `Unknown property: ${k}`);
        reject(typeof body.document !== 'string' || !body.document, 'document is required');
        const pdfBytes = Buffer.from(body.document, 'base64');
        reject(pdfBytes.subarray(0, 4).toString('latin1') !== '%PDF', 'document must be a base64 PDF', 'MALFORMED_PDF');
        if (body.name !== undefined) reject(typeof body.name !== 'string' || body.name.length > 255, 'name: string ≤ 255');
        if (body.expiration_hours !== undefined) reject(!Number.isInteger(body.expiration_hours) || body.expiration_hours < 0, 'expiration_hours: integer ≥ 0');
        if (body.language !== undefined && body.language !== null) reject(!LANGUAGES.includes(body.language), `language: unsupported value ${body.language}`);
        // Réglages
        const settings = body.settings ?? {};
        reject(!isPlainObject(settings), 'settings must be an object');
        for (const [k, v] of Object.entries(settings)) {
            reject(!SETTINGS_KEYS.includes(k), `Unknown settings property: ${k}`);
            if (SETTINGS_BOOLEANS.includes(k)) reject(typeof v !== 'boolean', `settings.${k} must be a boolean`);
            if (k === 'identity_editable_fields') reject(!Array.isArray(v), 'settings.identity_editable_fields must be an array');
        }
        // Destinataires
        const recipients = body.recipients ?? [];
        reject(!Array.isArray(recipients) || recipients.length === 0, 'recipients is required');
        const tempIds = new Set();
        for (const r of recipients) {
            reject(!isPlainObject(r), 'recipient must be an object');
            for (const k of Object.keys(r)) reject(!RECIPIENT_KEYS.includes(k), `Unknown recipient property: ${k}`);
            reject(typeof r.id !== 'string' || !/^temp_\w+$/.test(r.id), 'recipient.id must be a temp id (temp_x)');
            reject(tempIds.has(r.id), `duplicate recipient id ${r.id}`);
            tempIds.add(r.id);
            for (const k of ['first_name', 'last_name', 'email', 'designation']) reject(typeof r[k] !== 'string' || !r[k].trim(), `recipient.${k} is required`);
            reject(r.first_name.length > 100 || r.last_name.length > 100, 'recipient names ≤ 100');
            reject(r.title !== undefined && (typeof r.title !== 'string' || r.title.length > 100), 'recipient.title ≤ 100');
            reject(r.email.length > 255 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(r.email), 'recipient.email invalid');
            reject(r.company !== undefined && (typeof r.company !== 'string' || r.company.length > 255), 'recipient.company ≤ 255');
            reject(!['Signer', 'Approver', 'CC'].includes(r.designation), 'recipient.designation invalid');
            if (r.order !== undefined) reject(!Number.isInteger(r.order) || r.order < 1, 'recipient.order: integer ≥ 1');
        }
        // Participants « sceau »
        const sealParticipants = body.seal_participants ?? [];
        reject(!Array.isArray(sealParticipants), 'seal_participants must be an array');
        const sealTemps = new Set();
        for (const p of sealParticipants) {
            reject(!isPlainObject(p), 'seal participant must be an object');
            for (const k of Object.keys(p)) reject(!SEAL_PARTICIPANT_KEYS.includes(k), `Unknown seal participant property: ${k}`);
            reject(typeof p.temp_id !== 'string' || !p.temp_id, 'seal_participants[].temp_id is required');
            reject(sealTemps.has(p.temp_id), `duplicate seal temp_id ${p.temp_id}`);
            sealTemps.add(p.temp_id);
            reject(!Number.isInteger(p.order) || p.order < 1, 'seal_participants[].order: integer ≥ 1');
            if (p.seal_id !== undefined) {
                const seal = state.seals.find((s) => s.id === p.seal_id);
                reject(!seal || !isActiveSeal(seal), 'Seal unavailable', 'SEAL_UNAVAILABLE');
            } else {
                reject(!defaultWorkspaceSeal(), 'No default workspace seal', 'SEAL_UNAVAILABLE');
            }
        }
        // Ordre de signature : contigu depuis 1 ; un sceau ne partage jamais son rang.
        const recipientOrders = recipients.filter((r) => r.designation !== 'CC').map((r) => r.order ?? 1);
        const sealOrders = sealParticipants.map((p) => p.order);
        for (const o of sealOrders) {
            reject(recipientOrders.includes(o) || sealOrders.filter((x) => x === o).length > 1, 'Seal order collides with another participant', 'SEAL_ORDER_COLLISION');
        }
        const distinct = [...new Set([...recipientOrders, ...sealOrders])].sort((a, b) => a - b);
        reject(distinct.some((o, i) => o !== i + 1), 'Signing order must be contiguous from 1', 'INVALID_SIGNING_ORDER');

        const pdf = analysePdf(pdfBytes);
        reject(pdf.pageCount < 1, 'document has no page', 'MALFORMED_PDF');
        // Champs placés à la main
        const fields = body.fields ?? [];
        reject(!Array.isArray(fields), 'fields must be an array');
        for (const f of fields) {
            reject(!isPlainObject(f), 'field must be an object');
            for (const k of Object.keys(f)) reject(!FIELD_KEYS.includes(k), `Unknown field property: ${k}`);
            reject(!FIELD_TYPES.includes(f.type), `field.type invalid: ${f.type}`);
            reject(!Number.isInteger(f.page_number) || f.page_number < 1 || f.page_number > pdf.pageCount, `field.page_number out of range (1..${pdf.pageCount})`);
            const p = f.position;
            reject(!isPlainObject(p) || Object.keys(p).some((k) => !['x', 'y', 'width', 'height'].includes(k)), 'field.position {x,y,width,height}');
            for (const k of ['x', 'y', 'width', 'height']) reject(!isNum(p[k]) || p[k] < 0 || p[k] > 100, `field.position.${k} must be in [0,100]`);
            reject(p.x + p.width > 100 || p.y + p.height > 100, 'Field must fit within page bounds');
            const byRecipient = f.recipient_id !== undefined && f.recipient_id !== null;
            const bySeal = f.seal_participant_temp_id !== undefined && f.seal_participant_temp_id !== null;
            reject(byRecipient === bySeal, 'field needs exactly one of recipient_id / seal_participant_temp_id');
            if (byRecipient) reject(!tempIds.has(f.recipient_id), `field.recipient_id not declared: ${f.recipient_id}`);
            if (bySeal) reject(!sealTemps.has(f.seal_participant_temp_id), `field.seal_participant_temp_id not declared: ${f.seal_participant_temp_id}`);
            if (f.seal_attribute !== undefined && f.seal_attribute !== null) reject(!['display_name', 'signatory_title'].includes(f.seal_attribute), 'seal_attribute invalid');
        }
        // Repères de position
        const anchors = body.anchor_tags ?? [];
        reject(!Array.isArray(anchors) || anchors.length > 100, 'anchor_tags: array ≤ 100');
        const anchorFields = [];
        for (const a of anchors) {
            reject(!isPlainObject(a), 'anchor tag must be an object');
            for (const k of Object.keys(a)) reject(!ANCHOR_KEYS.includes(k), `Unknown anchor tag property: ${k}`);
            reject(typeof a.anchor_string !== 'string' || !a.anchor_string || a.anchor_string.length > 200, 'anchor_string is required');
            reject(!ANCHOR_TYPES.includes(a.type), `anchor type invalid: ${a.type}`);
            reject(a.recipient_id === undefined || !tempIds.has(a.recipient_id), `anchor recipient_id not declared: ${a.recipient_id}`);
            for (const k of ['width', 'height']) if (a[k] !== undefined) reject(!isNum(a[k]) || a[k] <= 0 || a[k] > 100, `anchor ${k} invalid`);
            if (a.occurrence !== undefined) reject(!Number.isInteger(a.occurrence) || a.occurrence < 0 || a.occurrence > 1000, 'anchor occurrence invalid');
            const hits = findAnchor(pdf, a.anchor_string);
            if (!hits.length) {
                reject(a.ignore_if_not_present !== true, `Anchor tag not found in document: '${a.anchor_string}'`);
                continue;
            }
            const occurrence = a.occurrence ?? 0;
            const chosen = occurrence === 0 ? hits : hits.slice(occurrence - 1, occurrence);
            for (const hit of chosen) {
                anchorFields.push({
                    type: a.type, recipientTemp: a.recipient_id, page_number: hit.page, required: a.required !== false, anchor_string: a.anchor_string,
                    position: { x: hit.x, y: hit.y, width: a.width ?? 25, height: a.height ?? 5 },
                });
            }
        }
        return { pdf, pdfBytes, settings, recipients, sealParticipants, fields, anchorFields };
    }

    function createRequest(body, rawLength) {
        const v = validateCreate(body, rawLength);
        const id = crypto.randomUUID();
        const recipients = v.recipients.map((r) => ({
            id: crypto.randomUUID(), tempId: r.id, first_name: r.first_name, last_name: r.last_name, name: `${r.first_name} ${r.last_name}`.trim(),
            email: r.email, designation: r.designation, order: r.order ?? 1, finished_on: null, declined_on: null,
        }));
        for (const r of recipients) if (r.designation === 'CC') noteEmail({ id }, 'cc', r.email);
        const realOf = (temp) => recipients.find((r) => r.tempId === temp)?.id || null;
        const sealParticipants = v.sealParticipants.map((p) => ({ id: crypto.randomUUID(), temp_id: p.temp_id, order: p.order, seal_id: p.seal_id || defaultWorkspaceSeal()?.id || null }));
        const sealOf = (temp) => sealParticipants.find((p) => p.temp_id === temp)?.id || null;
        const fields = [
            ...v.fields.map((f) => ({ id: crypto.randomUUID(), type: f.type, recipient_id: f.recipient_id ? realOf(f.recipient_id) : null, seal_participant_id: f.seal_participant_temp_id ? sealOf(f.seal_participant_temp_id) : null, page_number: f.page_number, position: { ...f.position }, required: f.required === true, source: 'manual' })),
            ...v.anchorFields.map((f) => ({ id: crypto.randomUUID(), type: f.type, recipient_id: realOf(f.recipientTemp), seal_participant_id: null, page_number: f.page_number, position: f.position, required: f.required, source: 'anchor', anchor_string: f.anchor_string })),
        ];
        const req = {
            id, name: body.name || 'Signing request', language: body.language ?? null, expiration_hours: body.expiration_hours ?? 168,
            settings: { ...DEFAULT_SETTINGS, ...v.settings }, recipients, sealParticipants, fields, pageCount: v.pdf.pageCount,
            documentBytes: v.pdfBytes.length, status: { sent: false, finished: false, cancelled: false, declined: false, expired: false },
            deleted: false, timestamps: { created_on: nowIso(), sent_on: null, finished_on: null, cancelled_on: null, declined_on: null },
            expires_at: null, certificate: { generated: false, generated_on: null, has_error: false }, certPending: 0, sealApplied: false,
        };
        requests.set(id, req);
        const echo = { ...req.settings, ...(settingsEchoPatch || {}) };
        settingsEchoPatch = null;
        return json(201, {
            id, status: 'draft', page_count: req.pageCount, expiration_hours: req.expiration_hours, settings: echo,
            recipients: recipients.map(({ tempId: _t, finished_on: _f, declined_on: _d, ...r }) => r),
            fields: fields.map((f) => ({ id: f.id, type: f.type, recipient_id: f.recipient_id, page_number: f.page_number, x_position: f.position.x, y_position: f.position.y, width: f.position.width, height: f.position.height, required: f.required })),
            seal_participants: sealParticipants.map((p) => ({ id: p.id, temp_id: p.temp_id, order: p.order, seal_id: p.seal_id })),
        });
    }

    const detail = (req) => ({
        id: req.id, name: req.name, status: { ...req.status }, timestamps: { ...req.timestamps, last_changed_on: nowIso() },
        expires_at: req.expires_at, expiration_hours: req.expiration_hours, settings: { ...req.settings }, credit_cost: 1,
        certificate: { ...req.certificate }, document_page_count: req.pageCount,
        seal_participants: req.sealParticipants.map((p) => ({ id: p.id, order: p.order, seal_id: p.seal_id, applied: req.sealApplied })),
        final_document_download_url: req.status.finished && req.certificate.generated ? `${MOCK_FILES_ORIGIN}/${req.id}.pdf` : null,
    });

    function route(method, path, query, body, rawLength) {
        if (method === 'POST' && path === '/signing-requests') return createRequest(body, rawLength);
        if (method === 'GET' && path === '/signing-requests') {
            // Liste (statut en CHAÎNE, sans indicateur de test), filtre `status` séparé par des virgules, tri vérifié le 16/12/2026.
            const sortBy = query.get('sort_by');
            reject(sortBy && !['name', 'created_on', 'expiration_hours', 'sent_on', 'finished_on'].includes(sortBy), 'Invalid sort field. Allowed: name, created_on, expiration_hours, sent_on, finished_on');
            const statusOf = (req) => (req.deleted ? 'deleted' : req.status.finished ? 'finished' : req.status.cancelled ? 'cancelled'
                : req.status.declined ? 'declined' : req.status.expired ? 'expired' : req.status.sent ? 'in_progress' : 'not_sent');
            let list = [...requests.values()].map((req) => ({ id: req.id, name: req.name, status: statusOf(req), created_date: req.timestamps.created_on, sent_date: req.timestamps.sent_on, finished_date: req.timestamps.finished_on }));
            const wanted = query.get('status');
            if (wanted) list = list.filter((r) => wanted.split(',').includes(r.status));
            if (sortBy === 'finished_on') {
                const desc = query.get('sort_order') === 'desc';
                list.sort((a, b) => ((Date.parse(a.finished_date || '') || 0) - (Date.parse(b.finished_date || '') || 0)) * (desc ? -1 : 1));
            }
            const pageSize = Math.min(200, Math.max(1, Number(query.get('page_size')) || 20));
            return json(200, { results: list.slice(0, pageSize), pagination: { current_page: 1, page_size: pageSize, total_count: list.length, total_pages: Math.max(1, Math.ceil(list.length / pageSize)) } });
        }
        if (method === 'GET' && path === '/seals') {
            const includeRevoked = query.get('include_revoked') === 'true';
            const ws = query.get('workspace_id');
            const list = state.seals.filter((s) => (includeRevoked || !s.revoked_on) && (!ws || s.companies_workspaces_id === ws));
            return json(200, { seals: list });
        }
        const m = /^\/signing-requests\/([0-9a-f-]{36})(\/[a-z-]+)?$/.exec(path);
        if (!m) return fail(404, 'NOT_FOUND', `Unknown route ${method} ${path}`);
        const req = requests.get(m[1]);
        if (!req || req.deleted) return fail(404, 'NOT_FOUND', 'Signing request not found');
        const sub = m[2] || '';

        if (method === 'GET' && sub === '') return json(200, detail(req));
        if (method === 'DELETE' && sub === '') {
            if (req.status.sent) return fail(409, 'ALREADY_SENT');
            req.deleted = true;
            return json(200, { message: 'Signing request deleted', signing_request_id: req.id, deleted_on: nowIso() });
        }
        if (method === 'POST' && sub === '/send') {
            reject(body !== undefined && body !== null && Object.keys(body).length > 0, 'send takes no body');
            if (req.status.cancelled) return fail(409, 'ALREADY_CANCELLED');
            if (req.status.sent) return fail(409, 'ALREADY_SENT');
            if (req.sealParticipants.length && !req.fields.some((f) => f.type === 'stamp' && f.seal_participant_id)) return fail(400, 'SEAL_NO_IMAGE_FIELD');
            req.status.sent = true;
            req.timestamps.sent_on = nowIso();
            req.expires_at = req.expiration_hours > 0 ? new Date(Date.now() + req.expiration_hours * 3_600_000).toISOString() : null;
            if (req.settings.send_signing_email !== false) for (const to of signerEmails(req)) noteEmail(req, 'signing', to);
            if (req.settings.require_otp_verification === true) for (const to of signerEmails(req)) noteEmail(req, 'otp', to);
            return json(200, { success: true, message: 'Signing request sent', sentTo: signerEmails(req)[0] || null, sentAt: req.timestamps.sent_on });
        }
        if (method === 'POST' && sub === '/cancel') {
            reject(!isPlainObject(body ?? {}), 'body must be an object');
            for (const k of Object.keys(body || {})) reject(!['reason', 'notify_signers'].includes(k), `Unknown cancel property: ${k}`);
            reject(body?.reason !== undefined && (typeof body.reason !== 'string' || body.reason.length > 500), 'reason ≤ 500');
            if (req.status.cancelled) return fail(409, 'ALREADY_CANCELLED');
            if (req.status.finished) return fail(409, 'ALREADY_FINISHED');
            if (req.status.declined) return fail(409, 'ALREADY_DECLINED');
            if (!req.status.sent) return fail(409, 'NOT_SENT');
            req.status.cancelled = true;
            req.timestamps.cancelled_on = nowIso();
            if (body?.notify_signers === true || req.settings.send_cancellation_email !== false) for (const to of signerEmails(req)) noteEmail(req, 'cancellation', to);
            return json(200, { message: 'Signing request cancelled', signing_request_id: req.id, cancelled_on: req.timestamps.cancelled_on, notify_signers: body?.notify_signers === true, emails_sent: 0 });
        }
        if (method === 'GET' && sub === '/users') {
            return json(200, { results: req.recipients.map((r) => ({ id: r.id, name: r.name, email: r.email, first_name: r.first_name, last_name: r.last_name, designation: r.designation, order: r.order, finished_on: r.finished_on, declined_on: r.declined_on })) });
        }
        if (method === 'GET' && sub === '/fields') {
            return json(200, { results: req.fields.map((f) => ({ id: f.id, type: f.type, field_type: f.type, recipient_id: f.recipient_id, page_number: f.page_number, position: { ...f.position }, required: f.required, value: null })) });
        }
        if (method === 'GET' && sub === '/download') {
            if (req.certPending > 0) {
                req.certPending -= 1;
                return fail(409, 'CERTIFICATE_GENERATING', 'Certificate is being generated');
            }
            const done = req.status.finished && req.certificate.generated;
            const status = done ? 'finished' : req.status.cancelled ? 'cancelled' : req.status.declined ? 'declined' : req.status.sent ? 'in_progress' : 'not_sent';
            return json(200, {
                status, is_partial: !done, download_url: `${MOCK_FILES_ORIGIN}/${req.id}${done ? '' : '-partial'}.pdf`,
                generated_at: nowIso(), expires_at: new Date(Date.now() + 3_600_000).toISOString(),
            });
        }
        return fail(404, 'NOT_FOUND', `Unknown route ${method} ${path}`);
    }

    async function fetchImpl(url, init = {}) {
        const method = String(init.method || 'GET').toUpperCase();
        const u = new URL(String(url));
        const isApi = String(url).startsWith(MOCK_API_BASE);
        const path = isApi ? u.pathname.replace(new URL(MOCK_API_BASE).pathname, '') || '/' : String(url);
        const rawBody = init.body === undefined || init.body === null ? '' : String(init.body);
        let body;
        let parseError = false;
        if (rawBody) {
            try { body = JSON.parse(rawBody); } catch { parseError = true; }
        }
        const logged = isPlainObject(body) && typeof body.document === 'string' ? { ...body, document: `<base64 ${body.document.length} chars>` } : body;
        calls.push({ method, path, query: Object.fromEntries(u.searchParams), body: logged });

        const failIdx = failures.findIndex((f) => f.re.test(path) || f.re.test(`${method} ${path}`));
        if (failIdx !== -1) {
            const [f] = failures.splice(failIdx, 1);
            if (f.network) throw new TypeError('fetch failed');
            return json(f.status || 500, { error: f.error || f.code || 'Injected failure', code: f.code || 'INTERNAL_ERROR' }, f.headers || {});
        }

        if (!isApi) {
            if (u.origin !== MOCK_FILES_ORIGIN || method !== 'GET') return fail(404, 'NOT_FOUND');
            if (headerOf(init.headers, 'authorization')) return fail(400, 'AUTH_HEADER_ON_PRESIGNED_URL', 'Authorization header sent to a pre-signed URL');
            const fm = /^\/([0-9a-f-]{36})(-partial)?\.pdf$/.exec(u.pathname);
            const req = fm && requests.get(fm[1]);
            if (!req) return fail(404, 'NOT_FOUND');
            if (fm[2]) return new MockResponse(200, mockSealedPdf(`${req.id}-partial`, 20_000), { 'content-type': 'application/pdf' });
            if (!(req.status.finished && req.certificate.generated)) return fail(404, 'NOT_FOUND');
            return new MockResponse(200, mockSealedPdf(req.id, pdfSize), { 'content-type': 'application/pdf' });
        }

        const auth = headerOf(init.headers, 'authorization');
        if (!auth) return fail(401, 'INVALID_AUTH_HEADER', 'Missing authorization header');
        if (auth !== key && auth !== `Bearer ${key}`) return fail(401, 'UNAUTHORIZED');
        if (parseError) return fail(400, 'VALIDATION_ERROR', 'Invalid JSON body');
        try {
            return route(method, path, u.searchParams, body, Buffer.byteLength(rawBody));
        } catch (err) {
            if (err instanceof Reject) return fail(err.status, err.code, err.message);
            throw err;
        }
    }

    const get = (id) => {
        const req = requests.get(id);
        if (!req) throw new Error(`mock Firma : demande inconnue ${id}`);
        return req;
    };

    return {
        fetch: fetchImpl,
        calls,
        requests,
        emailsThatWouldBeSent,
        get seals() { return state.seals; },
        set seals(list) { state.seals = list; },
        /** Octets exacts que renverra le téléchargement du PDF scellé de cette demande. */
        sealedPdf: (id) => mockSealedPdf(id, pdfSize),
        /** Le client signe (+ sceau appliqué s'il y en a un) et le certificat est généré. */
        complete(id, { finishedOn = nowIso(), certificateGenerated = true, certificateError = false } = {}) {
            const req = get(id);
            if (!req.status.sent) throw new Error('mock Firma : demande non envoyée');
            for (const r of req.recipients) if (r.designation !== 'CC') r.finished_on = finishedOn;
            req.status.finished = true;
            req.timestamps.finished_on = finishedOn;
            req.sealApplied = req.sealParticipants.length > 0;
            req.certificate = { generated: certificateGenerated, generated_on: certificateGenerated ? finishedOn : null, has_error: certificateError };
            if (req.settings.send_finish_email !== false) for (const to of signerEmails(req)) noteEmail(req, 'finish', to);
            return req;
        },
        setCertificatePending(id, n = 1) { get(id).certPending = n; },
        expire(id) {
            const req = get(id);
            req.status.expired = true;
            req.expires_at = new Date(Date.now() - 60_000).toISOString();
            if (req.status.sent && req.settings.send_expiration_email !== false) for (const to of signerEmails(req)) noteEmail(req, 'expiration', to);
        },
        decline(id) {
            const req = get(id);
            req.status.declined = true;
            req.timestamps.declined_on = nowIso();
            const signer = req.recipients.find((r) => r.designation !== 'CC');
            if (signer) signer.declined_on = req.timestamps.declined_on;
        },
        /** Échec ponctuel du prochain appel dont le chemin (ou « MÉTHODE chemin ») correspond : { status, code, headers } ou { network: true }. */
        failNext(pathRegex, { status = 500, code = 'INTERNAL_ERROR', error, headers, network = false } = {}) {
            failures.push({ re: pathRegex, status, code, error, headers, network });
        },
        /** Prochaine création : les réglages renvoyés (écho) sont modifiés, comme si Firma ne les avait pas retenus. */
        setSettingsEcho(patch) { settingsEchoPatch = patch; },
        /** Appels d'écriture (création, envoi, annulation, suppression). */
        writeCalls: () => calls.filter((c) => c.method !== 'GET' && String(c.path).startsWith('/')),
    };
}
