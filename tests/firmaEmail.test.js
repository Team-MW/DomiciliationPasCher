// @vitest-environment node
/**
 * Email « contrat signé » avec le PDF scellé Firma en pièce jointe (package C, FIRMA_SPEC §11).
 * - la pièce jointe ne vient QUE de l'option serveur `attachments` (jamais du corps envoyé par le navigateur) ;
 * - sans pièce jointe, le contenu de l'email est exactement celui d'avant ;
 * - l'historique (email_logs) ne contient jamais le contenu de la pièce jointe.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const sendMail = vi.fn();
vi.mock('nodemailer', () => ({ default: { createTransport: vi.fn(() => ({ sendMail })) } }));
vi.mock('../api/_db.js', () => ({ getDbConn: () => null }));
const authUser = { current: null };
vi.mock('../api/_auth.js', () => ({ getAuthUser: vi.fn(async () => authUser.current) }));

const { deliverEmail, buildTransactionalEmail } = await import('../api/_email-core.js');
const { buildPostSignatureEmail } = await import('../api/_email-templates.js');
const { sendBrandedMail } = await import('../api/_email-kit.js');
const emailHandler = (await import('../api/email.js')).default;

const BASE = 'https://www.domiciliation-pas-cher.com';
const PDF = Buffer.from('%PDF-1.7 contenu-scelle-confidentiel');
const ATTACHMENT = { filename: 'Contrat_de_domiciliation_signe.pdf', content: PDF, contentType: 'application/pdf' };

// Texte d'avant la signature Firma (copie figée) : la version sans pièce jointe ne doit pas bouger d'un octet.
const TODAY_TEXT = "Bonjour Ada Lovelace,\n\nNous vous confirmons la signature de votre contrat de domiciliation. Il est disponible dans votre espace client, rubrique « Mes documents ».\n\nSi ce n'est pas déjà fait, déposez-y aussi vos pièces justificatives (pièce d'identité, justificatif de domicile de moins de 3 mois, statuts et extrait Kbis) pour finaliser votre dossier.\n\nAccéder à mes documents : https://www.domiciliation-pas-cher.com/app/espace-client?tab=docs\n\nBien cordialement,\nL'équipe Domiciliation Pas Cher";
const TODAY_LEAD_HTML = '<p>Nous vous confirmons la signature de votre contrat de domiciliation. Il est disponible dans votre espace client, rubrique <strong>« Mes documents »</strong>.</p>';
const ATTACHED_LEAD = 'Nous vous confirmons la signature de votre contrat de domiciliation. Vous le trouverez en pièce jointe (PDF scellé, avec son certificat de signature) ; il reste disponible dans votre espace client, rubrique « Mes documents ».';

const mockRes = () => {
    const res = { statusCode: 200, body: null };
    res.status = (c) => { res.statusCode = c; return res; };
    res.json = (b) => { res.body = b; return res; };
    return res;
};

beforeEach(() => {
    sendMail.mockReset();
    sendMail.mockResolvedValue({ messageId: 'id-1' });
    authUser.current = null;
    vi.stubEnv('SMTP_HOST', 'smtp.gmail.com');
    vi.stubEnv('SMTP_PORT', '465');
    vi.stubEnv('SMTP_USER', 'expediteur@test.fr');
    vi.stubEnv('SMTP_PASS', 'abcdabcdabcdabcd');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
});

describe('buildPostSignatureEmail', () => {
    it('sans pièce jointe : contenu identique à celui d’avant (texte et HTML)', () => {
        const built = buildPostSignatureEmail({ nom: 'Ada Lovelace', baseUrl: BASE });
        expect(built.subject).toBe('Votre contrat de domiciliation est signé');
        expect(built.text).toBe(TODAY_TEXT);
        expect(built.html).toContain(TODAY_LEAD_HTML);
        expect(built.html).not.toContain('pièce jointe');
        expect(buildPostSignatureEmail({ nom: 'Ada Lovelace', baseUrl: BASE, withAttachment: false })).toEqual(built);
    });

    it('avec pièce jointe : le 1er paragraphe annonce le PDF scellé ; objet, bouton et liste des pièces inchangés', () => {
        const plain = buildPostSignatureEmail({ nom: 'Ada Lovelace', baseUrl: BASE });
        const withPdf = buildPostSignatureEmail({ nom: 'Ada Lovelace', baseUrl: BASE, withAttachment: true });
        expect(withPdf.subject).toBe(plain.subject);
        expect(withPdf.text).toContain(ATTACHED_LEAD);
        expect(withPdf.text).toBe(plain.text.replace('Nous vous confirmons la signature de votre contrat de domiciliation. Il est disponible dans votre espace client, rubrique « Mes documents ».', ATTACHED_LEAD));
        expect(withPdf.html).toContain('Vous le trouverez en pièce jointe (PDF scellé, avec son certificat de signature) ; il reste disponible dans votre espace client, rubrique <strong>« Mes documents »</strong>.');
        expect(withPdf.html).not.toContain(TODAY_LEAD_HTML);
        expect(withPdf.html).toContain(`${BASE}/app/espace-client?tab=docs`);
        expect(withPdf.html).toContain('statuts et extrait Kbis');
    });

    it('le nom du client est échappé dans le HTML', () => {
        const built = buildPostSignatureEmail({ nom: '<img src=x onerror=alert(1)>', baseUrl: BASE, withAttachment: true });
        expect(built.html).not.toContain('<img src=x');
        expect(built.html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    });

    it('buildTransactionalEmail : le paragraphe « pièce jointe » seulement quand le serveur joint un fichier', () => {
        expect(buildTransactionalEmail({ type: 'post_signature', email: 'a@b.fr', nom: 'Ada' }, { baseUrl: BASE }).text).not.toContain('pièce jointe');
        expect(buildTransactionalEmail({ type: 'post_signature', email: 'a@b.fr', nom: 'Ada', attachments: [ATTACHMENT] }, { baseUrl: BASE }).text).not.toContain('pièce jointe');
        expect(buildTransactionalEmail({ type: 'post_signature', email: 'a@b.fr', nom: 'Ada' }, { baseUrl: BASE, attachmentCount: 1 }).text).toContain(ATTACHED_LEAD);
    });
});

describe('deliverEmail : pièces jointes', () => {
    it('transmet options.attachments à nodemailer, avec le texte « pièce jointe »', async () => {
        await deliverEmail({ type: 'post_signature', email: 'ada@client.fr', nom: 'Ada' }, { baseUrl: BASE, source: 'auto', attachments: [ATTACHMENT] });
        expect(sendMail).toHaveBeenCalledTimes(1);
        const mail = sendMail.mock.calls[0][0];
        expect(mail.to).toBe('ada@client.fr');
        expect(mail.attachments).toEqual([ATTACHMENT]);
        expect(mail.attachments[0].content).toBe(PDF);
        expect(mail.text).toContain('Vous le trouverez en pièce jointe');
    });

    it('ignore body.attachments (corps venu du navigateur) : aucune pièce jointe, texte d’avant', async () => {
        await deliverEmail({ type: 'post_signature', email: 'ada@client.fr', nom: 'Ada', attachments: [{ filename: 'x.pdf', path: '/etc/passwd' }] }, { baseUrl: BASE });
        const mail = sendMail.mock.calls[0][0];
        expect(mail).not.toHaveProperty('attachments');
        expect(mail.text).not.toContain('pièce jointe');
    });

    it('api/email.js : un client ne peut pas joindre un fichier (ni un chemin du serveur) à son accusé', async () => {
        authUser.current = { email: 'moi@client.fr', isAdmin: false };
        const res = mockRes();
        await emailHandler({ method: 'POST', headers: { host: 'site.test' }, body: { type: 'post_signature', email: 'moi@client.fr', attachments: [{ filename: 'passwd', path: '/etc/passwd' }] } }, res);
        expect(res.statusCode).toBe(200);
        expect(sendMail).toHaveBeenCalledTimes(1);
        expect(sendMail.mock.calls[0][0]).not.toHaveProperty('attachments');
    });

    it('tableau vide ou valeur invalide : pas de clé attachments (appel nodemailer identique à avant)', async () => {
        await deliverEmail({ type: 'post_signature', email: 'ada@client.fr' }, { baseUrl: BASE, attachments: [] });
        await deliverEmail({ type: 'post_signature', email: 'ada@client.fr' }, { baseUrl: BASE, attachments: 'x' });
        for (const [mail] of sendMail.mock.calls) {
            expect(mail).not.toHaveProperty('attachments');
            expect(mail.text).not.toContain('pièce jointe');
        }
    });
});

describe('sendBrandedMail : journal des emails', () => {
    it('la pièce jointe part, mais son contenu n’est jamais écrit dans email_logs', async () => {
        const executed = [];
        const conn = { execute: async (sql, params = []) => { executed.push({ sql, params }); return { rows: [], rowsAffected: 1 }; } };
        const transporter = { sendMail };
        await sendBrandedMail(transporter, {
            conn, from: 'site@test.fr', to: 'ada@client.fr', subject: 'Votre contrat de domiciliation est signé',
            text: 'Bonjour', html: '<p>Bonjour</p>', type: 'post_signature', source: 'auto', attachments: [ATTACHMENT],
        });
        expect(sendMail.mock.calls[0][0].attachments).toEqual([ATTACHMENT]);
        const insert = executed.find((q) => /INSERT INTO email_logs/.test(q.sql));
        expect(insert).toBeTruthy();
        const dump = JSON.stringify(executed);
        expect(dump).not.toContain('contenu-scelle-confidentiel');
        expect(dump).not.toContain(PDF.toString('base64'));
        expect(dump).not.toContain('Contrat_de_domiciliation_signe.pdf');
    });

    it('sans pièce jointe : l’objet transmis à nodemailer n’a pas de clé attachments', async () => {
        await sendBrandedMail({ sendMail }, { conn: null, from: 'site@test.fr', to: 'a@b.fr', subject: 'S', html: '<p>x</p>', type: 'post_signature' });
        expect(Object.keys(sendMail.mock.calls[0][0]).sort()).toEqual(['from', 'headers', 'html', 'replyTo', 'subject', 'text', 'to']);
    });
});
