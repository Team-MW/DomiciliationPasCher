// Nom d'expéditeur « ne pas répondre » sur les emails automatiques, nom normal quand on invite à répondre.
import { describe, it, expect, vi } from 'vitest';
import { isNoReplyType, EMAIL_TYPE_INFO } from '../shared/emailTypes.js';
import { sendBrandedMail } from '../api/_email-kit.js';

describe('isNoReplyType', () => {
    it('automatiques → ne pas répondre ; internes et « répondez à cet email » → nom normal', () => {
        expect(isNoReplyType('welcome')).toBe(true);
        expect(isNoReplyType('new_mail')).toBe(true);
        expect(isNoReplyType('payment_failed')).toBe(true);
        expect(isNoReplyType('review_request')).toBe(false);
        expect(isNoReplyType('souscription_reminder')).toBe(false);
        expect(isNoReplyType('domicile_terminated')).toBe(false);
        expect(isNoReplyType('admin_new_client')).toBe(false);
        expect(isNoReplyType('type_inconnu')).toBe(true);
        for (const [type, info] of Object.entries(EMAIL_TYPE_INFO)) if (info.replyable) expect(info.source).not.toBe('interne', type);
    });
});

describe('sendBrandedMail', () => {
    const send = async (type) => {
        const transporter = { sendMail: vi.fn(async (m) => ({ messageId: 'm', ...m })) };
        await sendBrandedMail(transporter, { from: 'exp@test.fr', to: 'c@test.fr', subject: 'S', html: '<p>x</p>', type });
        return transporter.sendMail.mock.calls[0][0];
    };
    it('welcome : « ne pas répondre » mais Reply-To = boîte contact (une réponse arrive quand même)', async () => {
        const m = await send('welcome');
        expect(m.from).toBe('"Domiciliation Pas Cher (ne pas répondre)" <exp@test.fr>');
        expect(m.replyTo).toBe('contact@domiciliation-pas-cher.com');
    });
    it('review_request : nom normal, l’email demande une réponse', async () => {
        expect((await send('review_request')).from).toBe('"domiciliation-pas-cher.com" <exp@test.fr>');
    });
});
