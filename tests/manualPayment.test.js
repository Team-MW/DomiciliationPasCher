// Règlement reçu hors Stripe (virement annuel…) : marqueur « à jour jusqu'au », statut, cron impayés, affichage.
import { describe, it, expect, vi } from 'vitest';
import { MANUAL_PAYMENT_METHODS, isStripePayment, isManualPayment, coveredUntilFor, isCoveredOutsideStripe } from '../shared/manualPayment.js';
import { resolveClientStatusFromStripe } from '../src/utils/stripeClientStatus.js';
import { createDataService } from '../api/_data-service.js';

vi.mock('../api/_smtp.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getTransporter: () => ({ sendMail: vi.fn().mockResolvedValue({}) }),
    getSmtpConfig: () => ({ from: 'contact@domiciliation-pas-cher.com' }),
}));
const { applyPaymentGracePolicy } = await import('../api/_payment-dunning.js');

const NOW = new Date('2026-11-23T10:00:00Z');

describe('shared/manualPayment', () => {
    it('période couverte : 12 mois en annuel, 1 mois en mensuel', () => {
        expect(coveredUntilFor('2026-11-20', 'annuel')).toBe('2027-11-20');
        expect(coveredUntilFor('2026-11-20', 'mensuel')).toBe('2026-12-20');
        expect(coveredUntilFor('2026-01-31', 'mensuel')).toBe('2026-02-28');
    });
    it('couvert tant que la date n’est pas passée', () => {
        expect(isCoveredOutsideStripe({ manual_paid_until: '2027-11-20' }, NOW)).toBe(true);
        expect(isCoveredOutsideStripe({ manual_paid_until: '2026-11-23' }, NOW)).toBe(true);
        expect(isCoveredOutsideStripe({ manual_paid_until: '2026-11-22' }, NOW)).toBe(false);
        expect(isCoveredOutsideStripe({}, NOW)).toBe(false);
        expect(isCoveredOutsideStripe(null, NOW)).toBe(false);
    });
    it('distingue Stripe, saisie manuelle explicite et vieilles lignes locales', () => {
        expect(isStripePayment({ id: 'in_123' })).toBe(true);
        expect(isStripePayment({ id: 'pay_123', method: 'Virement bancaire' })).toBe(false);
        expect(isManualPayment({ id: 'pay_123', method: 'Virement bancaire' })).toBe(true);
        expect(isManualPayment({ id: 'pay_old', method: 'Ajout Manuel' })).toBe(false); // jamais montré au client
        expect(MANUAL_PAYMENT_METHODS).toContain('Virement bancaire');
    });
});

describe('statut client avec règlement hors Stripe', () => {
    const covered = JSON.stringify({ manual_paid_until: '2999-01-01' });
    it('un échec Stripe ne bloque pas un client couvert, et un bloqué couvert repasse actif', () => {
        expect(resolveClientStatusFromStripe('actif', 'past_due', covered)).toBe('actif');
        expect(resolveClientStatusFromStripe('echec_paiement', 'past_due', covered)).toBe('actif');
        expect(resolveClientStatusFromStripe('impayé', 'canceled', { manual_paid_until: '2999-01-01' })).toBe('actif');
        expect(resolveClientStatusFromStripe('résilié', 'past_due', covered)).toBe('résilié');
    });
    it('règlement expiré : comportement Stripe habituel', () => {
        expect(resolveClientStatusFromStripe('actif', 'past_due', JSON.stringify({ manual_paid_until: '2020-01-01' }))).toBe('echec_paiement');
    });
});

describe('cron impayés : client couvert ignoré', () => {
    it('ni relance, ni blocage, ni résiliation, même après 2 mois', async () => {
        const stripe = { invoices: { update: vi.fn() }, subscriptions: { update: vi.fn(), cancel: vi.fn() } };
        const transporter = { sendMail: vi.fn().mockResolvedValue({}) };
        const conn = { execute: vi.fn().mockResolvedValue({ rows: [{ id: 'cli_1', email: 'ceb@test.fr', status: 'actif', extra_info: JSON.stringify({ manual_paid_until: '2027-06-01' }) }] }) };
        const failure = { customerId: 'cus_1', email: 'ceb@test.fr', name: 'CEB', invoiceId: 'in_1', subscriptionId: 'sub_1', amountDue: 24, currency: 'eur', attemptCount: 3, invoiceUrl: 'https://i', failedAt: '2026-08-01', lastDunningAttempt: null, alreadyTerminated: false, hasHealthySubscription: false };
        const r = await applyPaymentGracePolicy({ stripe, failures: [failure], transporter, conn, now: NOW });
        expect(r).toMatchObject({ failedPayments: 1, dunningEmailsSent: 0, terminated: 0, coveredOutsideStripe: 1 });
        expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
        // Le récapitulatif admin peut partir ; le client, lui, ne reçoit aucune relance.
        expect(transporter.sendMail.mock.calls.every(([m]) => String(m.to) !== 'ceb@test.fr')).toBe(true);
        expect(conn.execute.mock.calls.some(([sql]) => /UPDATE clients/.test(sql))).toBe(false);
    });
});

describe('addPayment : règlement manuel = marqueur + régularisation', () => {
    const makeConn = (status, extra = {}) => {
        const calls = [];
        const execute = vi.fn(async (sql, params = []) => {
            calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
            if (/SELECT status, extra_info FROM clients/.test(sql)) return { rows: [{ status, extra_info: JSON.stringify(extra) }] };
            return { rows: [] };
        });
        return { conn: { execute }, calls };
    };
    it('virement annuel sur une fiche en échec : statut actif, à jour jusqu’à la date donnée', async () => {
        const { conn, calls } = makeConn('echec_paiement', { payment_issue_since: '2026-10-01', frequence: 'annuel' });
        const r = await createDataService({ conn }).addPayment('cl_ceb', { amount: 276.48, date: '2026-11-20', method: 'Virement bancaire', coveredUntil: '2027-11-20' });
        expect(r.regularized).toBe(true);
        const upd = calls.find((c) => c.sql.startsWith('UPDATE clients SET status'));
        expect(upd.params[0]).toBe('actif');
        const extra = JSON.parse(upd.params[1]);
        expect(extra).toMatchObject({ manual_paid_until: '2027-11-20', manual_paid_method: 'Virement bancaire', manual_paid_at: '2026-11-20', frequence: 'annuel' });
        expect(extra.payment_issue_since).toBeUndefined();
        expect(calls[0].sql).toMatch(/INSERT INTO payments/);
    });
    it('client déjà actif : statut inchangé, la date la plus lointaine est conservée', async () => {
        const { conn, calls } = makeConn('actif', { manual_paid_until: '2028-01-01' });
        const r = await createDataService({ conn }).addPayment('cl_x', { amount: 19.2, date: '2026-11-20', method: 'Chèque', coveredUntil: '2026-12-20' });
        expect(r.regularized).toBe(false);
        const upd = calls.find((c) => c.sql.startsWith('UPDATE clients SET status'));
        expect(upd.params[0]).toBe('actif');
        expect(JSON.parse(upd.params[1]).manual_paid_until).toBe('2028-01-01');
    });
    it('sans période ou avec un mode inconnu : simple ligne de paiement, aucune modification de la fiche', async () => {
        const { conn, calls } = makeConn('echec_paiement');
        await createDataService({ conn }).addPayment('cl_y', { amount: 19.2, date: '2026-11-20' });
        await createDataService({ conn }).addPayment('cl_y', { amount: 19.2, date: '2026-11-20', method: 'Carte (Stripe)', coveredUntil: '2026-12-20' });
        expect(calls.some((c) => c.sql.startsWith('UPDATE clients'))).toBe(false);
    });
});
