import { describe, it, expect, vi } from 'vitest';
import { describeCurrentPlan } from '../src/utils/contractBuilderCurrent.js';
import { buildLeadReminderEmail } from '../api/_email-templates.js';
import { promoSummary, isPromoEligible, normalizePromoCode } from '../api/checkout.js';

const { fulfillCheckoutSession } = await import('../api/_checkout-fulfillment.js');

describe('BIENVENUE : règles et libellés', () => {
    it('éligible sur toutes les formules, mensuel et annuel (demande client du 03/12/2026)', () => {
        expect(isPromoEligible('essentiel', 'month')).toBe(true);
        expect(isPromoEligible('essentiel', 'year')).toBe(true);
        expect(isPromoEligible('scan-plus', 'month')).toBe(true);
        expect(isPromoEligible('physique', 'year')).toBe(true);
        expect(isPromoEligible('inconnu', 'month')).toBe(false);
        expect(isPromoEligible('essentiel', 'week')).toBe(false);
    });
    it('code normalisé, saisie farfelue rejetée', () => {
        expect(normalizePromoCode(' bienvenue ')).toBe('BIENVENUE');
        expect(normalizePromoCode('<script>')).toBe('');
        expect(normalizePromoCode('')).toBe('');
    });
    it('récapitulatif « 1er mois : 0 € » pour un coupon 100 % une fois', () => {
        expect(promoSummary({ coupon: { percent_off: 100, duration: 'once' } }).label).toBe('1er mois : 0 €');
        expect(promoSummary({ promotion: { coupon: { percent_off: 100, duration: 'once' } } }).label).toBe('1er mois : 0 €');
        expect(promoSummary({ coupon: { percent_off: 10, duration: 'forever' } }).label).toBe('-10 %');
        // Annuel et durées Stripe : libellés adaptés.
        expect(promoSummary({ coupon: { percent_off: 100, duration: 'once' } }, 'year').label).toBe('1re année : 0 €');
        expect(promoSummary({ coupon: { percent_off: 15, duration: 'once' } }, 'year').label).toBe('-15 % sur la 1re année');
        expect(promoSummary({ coupon: { percent_off: 10, duration: 'repeating', duration_in_months: 3 } }).label).toBe('-10 % pendant 3 mois');
        expect(promoSummary({ coupon: { amount_off: 500, duration: 'once' } }).label).toBe('-5,00 € sur le 1er mois');
    });

    it('checkPromo : Confort annuel accepté ; « première souscription » seulement si Stripe le restreint', async () => {
        const { checkPromo } = await import('../api/checkout.js');
        const promo = (restrictions) => ({ id: 'promo_1', coupon: { percent_off: 20, duration: 'once' }, restrictions });
        const stripe = (p, hadSub) => ({
            promotionCodes: { list: vi.fn(async () => ({ data: [p] })) },
            customers: { list: vi.fn(async () => ({ data: [{ id: 'cus_1' }] })) },
            subscriptions: { list: vi.fn(async () => ({ data: hadSub ? [{ id: 'sub_1' }] : [] })) },
        });
        const ok = await checkPromo(stripe(promo({ first_time_transaction: false }), true), { code: 'TESTADMIN1', planId: 'scan-plus', interval: 'year', email: 'a@b.fr' });
        expect(ok).toMatchObject({ valid: true, code: 'TESTADMIN1', promotionCodeId: 'promo_1', label: '-20 % sur la 1re année' });
        const refused = await checkPromo(stripe(promo({ first_time_transaction: true }), true), { code: 'TESTADMIN1', planId: 'physique', interval: 'month', email: 'a@b.fr' });
        expect(refused.valid).toBe(false);
        expect(refused.message).toMatch(/première souscription/);
        const unknown = await checkPromo({ ...stripe(null, false), promotionCodes: { list: vi.fn(async () => ({ data: [] })) } }, { code: 'NOPE', planId: 'essentiel', interval: 'month', email: 'a@b.fr' });
        expect(unknown.valid).toBe(false);
    });
});

describe('BIENVENUE : contrat (Annexe 1) et email de relance', () => {
    const current = { grille_tarifaire: '2026-11' };
    it('Annexe 1 : code promo appliqué', () => {
        // Audit du 10/12/2026 : la remise est écrite en clair, jamais le nom interne du code ni « selon les conditions du code ».
        const withLabel = describeCurrentPlan({ plan: 'essentiel' }, { ...current, code_promo: 'TESTADMIN1', code_promo_label: '1er mois : 0 €' }).promo;
        expect(withLabel).toBe('1er mois offert');
        expect(describeCurrentPlan({ plan: 'essentiel' }, { ...current, code_promo: 'X', code_promo_label: '-20 % sur le 1er mois' }).promo).toBe('Remise de 20 % sur le 1er mois');
        const withoutLabel = describeCurrentPlan({ plan: 'essentiel' }, { ...current, code_promo: 'BIENVENUE' }).promo;
        expect(withoutLabel).toBe('Remise promotionnelle appliquée au premier paiement');
        for (const text of [withLabel, withoutLabel]) expect(text).not.toMatch(/BIENVENUE|TESTADMIN1|conditions du code/);
        expect(describeCurrentPlan({ plan: 'essentiel' }, current).promo).toBe('Aucune');
        expect(describeCurrentPlan({ plan: 'physique' }, { ...current, frequence: 'annuel' }).promo).toBe('Remise annuelle de 20 %');
    });
    it('relance inscription : pas de mois offert annoncé, -20 % annuel rappelé', () => {
        const base = { firstName: 'Ada', step: 2, resumeUrl: 'https://s/r', unsubscribeUrl: 'https://s/u', reminderIndex: 1 };
        expect(buildLeadReminderEmail({ ...base, planId: 'essentiel' }).text).not.toMatch(/BIENVENUE|offert/);
        expect(buildLeadReminderEmail({ ...base, planId: 'essentiel' }).text).toMatch(/20 % de remise en paiement annuel/);
    });
});

describe('BIENVENUE : le code utilisé est noté dans le dossier après paiement', () => {
    const makeConn = () => {
        const state = { status: 'en_attente_paiement', extra: JSON.stringify({ frequence: 'mensuel' }) };
        const conn = { execute: vi.fn(async (sql, params) => {
            if (/^SELECT \* FROM demandes WHERE id/i.test(sql)) return { rows: [{ id: 'd1', email: 'a@b.fr', clientName: 'Ada', plan: 'Essentiel', status: state.status, extra_info: state.extra }] };
            if (/^SELECT status, extra_info FROM demandes/i.test(sql)) return { rows: [{ status: state.status, extra_info: state.extra }] };
            if (/^SELECT extra_info FROM demandes WHERE id/i.test(sql)) return { rows: [{ extra_info: state.extra }] };
            if (/^UPDATE demandes SET status = 'en_attente'/i.test(sql)) {
                if (state.status !== 'en_attente_paiement') return { rows: [], rowsAffected: 0 };
                state.status = 'en_attente'; state.extra = params[0];
                return { rows: [], rowsAffected: 1 };
            }
            if (/^UPDATE demandes SET extra_info/i.test(sql)) { state.extra = params[0]; return { rows: [], rowsAffected: 1 }; }
            return { rows: [], rowsAffected: 1 };
        }) };
        return { conn, current: () => JSON.parse(state.extra) };
    };
    const session = (meta = {}, extra = {}) => ({ id: 'cs_1', status: 'complete', payment_status: 'no_payment_required', customer: 'cus_1', metadata: { demande_id: 'd1', planId: 'essentiel', interval: 'month', email: 'a@b.fr', ...meta }, ...extra });

    it('code saisi dans le tunnel → code_promo = BIENVENUE', async () => {
        const { conn, current } = makeConn();
        await fulfillCheckoutSession(session({ promo_code: 'BIENVENUE' }, { total_details: { amount_discount: 1920 } }), { conn, baseUrl: 'https://s', sendEmail: async () => {} });
        expect(current().code_promo).toBe('BIENVENUE');
    });
    it('sans remise → aucun code noté', async () => {
        const { conn, current } = makeConn();
        await fulfillCheckoutSession({ ...session(), payment_status: 'paid' }, { conn, baseUrl: 'https://s', sendEmail: async () => {} });
        expect(current().code_promo).toBeUndefined();
    });
});
