// Bugs confirmés par la chasse du 16/12/2026 : un test par correction.
import { describe, it, expect, vi } from 'vitest';
import { createSqlJsConn } from './helpers/sqlJsConn.js';
import { createDataService } from '../api/_data-service.js';
import { refuseConfirmText, refusalSummary, REFUSE_CONFIRM_TEXT, REFUSE_CONFIRM_TEXT_PAID } from '../src/pages/Admin/components/demandeMessages.js';

async function serviceWith(opts = {}) {
    const conn = await createSqlJsConn();
    const deleteClerkUser = vi.fn(async () => {});
    const service = createDataService({ conn, deleteClerkUser, isProtectedEmail: (e) => e === 'admin@test.fr', ...opts });
    await service.init();
    return { conn, service, deleteClerkUser, all: (sql, p) => conn.all(sql, p) };
}

describe('refus d’une demande : le compte de connexion n’est supprimé que s’il n’appartient qu’à elle', () => {
    it('admin qui teste le parcours avec son adresse : compte conservé', async () => {
        const ctx = await serviceWith();
        const d = await ctx.service.addDemande({ clientName: 'Admin', email: 'admin@test.fr', company: 'X', plan: 'Essentiel', amount: '19.20', extra_info: {} });
        await ctx.conn.execute("UPDATE demandes SET clerkId = 'user_admin' WHERE id = ?", [d.id]);
        await ctx.service.deleteDemande(d.id);
        expect(ctx.deleteClerkUser).not.toHaveBeenCalled();
    });
    it('ancien client qui se réinscrit avec le même compte : compte conservé (il garde l’accès à sa fiche)', async () => {
        const ctx = await serviceWith();
        await ctx.conn.execute("INSERT INTO clients (id, name, email, company, city, plan, status, since, renewal, clerkId, clerkStatus, extra_info) VALUES ('c_old', 'Old', 'old@x.fr', 'X', 'T', 'Essentiel', 'résilié', '2026-01-01', '2026-01-01', 'user_old', 'linked', '{}')");
        const d = await ctx.service.addDemande({ clientName: 'Old', email: 'old@x.fr', company: 'X', plan: 'Essentiel', amount: '19.20', extra_info: {} });
        await ctx.conn.execute("UPDATE demandes SET clerkId = 'user_old' WHERE id = ?", [d.id]);
        await ctx.service.deleteDemande(d.id);
        expect(ctx.deleteClerkUser).not.toHaveBeenCalled();
    });
    it('compte créé uniquement pour cette demande : supprimé', async () => {
        const ctx = await serviceWith();
        const d = await ctx.service.addDemande({ clientName: 'New', email: 'new@x.fr', company: 'X', plan: 'Essentiel', amount: '19.20', extra_info: {} });
        await ctx.conn.execute("UPDATE demandes SET clerkId = 'user_new' WHERE id = ?", [d.id]);
        await ctx.service.deleteDemande(d.id);
        expect(ctx.deleteClerkUser).toHaveBeenCalledWith('user_new');
    });
});

describe('suppression d’un paiement manuel : la couverture « à jour jusqu’au » qu’il avait posée disparaît', () => {
    it('virement saisi par erreur puis supprimé : relances d’impayé de nouveau possibles', async () => {
        const ctx = await serviceWith();
        await ctx.conn.execute("INSERT INTO clients (id, name, email, company, city, plan, status, since, renewal, clerkId, clerkStatus, extra_info) VALUES ('c1', 'C', 'c@x.fr', 'X', 'T', 'Essentiel', 'echec_paiement', '2026-01-01', '2026-01-01', '', '', '{}')");
        const pay = await ctx.service.addPayment('c1', { amount: 19.2, method: 'Virement bancaire', date: '2026-12-16', coveredUntil: '2027-01-16' });
        let extra = JSON.parse(ctx.all("SELECT extra_info FROM clients WHERE id = 'c1'")[0].extra_info);
        expect(extra.manual_paid_until).toBe('2027-01-16');
        const res = await ctx.service.deletePayment(pay.id);
        expect(res).toEqual({ coverageRemoved: true });
        extra = JSON.parse(ctx.all("SELECT extra_info FROM clients WHERE id = 'c1'")[0].extra_info);
        expect(extra.manual_paid_until).toBeUndefined();
        expect(extra.manual_paid_method).toBeUndefined();
    });
    it('paiement Stripe ou autre paiement que celui qui a posé la couverture : couverture conservée', async () => {
        const ctx = await serviceWith();
        await ctx.conn.execute("INSERT INTO clients (id, name, email, company, city, plan, status, since, renewal, clerkId, clerkStatus, extra_info) VALUES ('c2', 'C', 'c2@x.fr', 'X', 'T', 'Essentiel', 'actif', '2026-01-01', '2026-01-01', '', '', '{}')");
        const old = await ctx.service.addPayment('c2', { amount: 19.2, method: 'Virement bancaire', date: '2026-11-01', coveredUntil: '2026-12-01' });
        await ctx.service.addPayment('c2', { amount: 230.4, method: 'Virement bancaire', date: '2026-12-01', coveredUntil: '2027-12-01' });
        expect(await ctx.service.deletePayment(old.id)).toEqual({ coverageRemoved: false });
        expect(JSON.parse(ctx.all("SELECT extra_info FROM clients WHERE id = 'c2'")[0].extra_info).manual_paid_until).toBe('2027-12-01');
    });
});

describe('admin : textes du refus selon le dossier', () => {
    it('carte seule → « aucun prélèvement » ; déjà payé → annulation de l’abonnement, pas de remboursement automatique', () => {
        expect(refuseConfirmText({ extra_info: JSON.stringify({ payment_status: 'card_saved' }) })).toBe(REFUSE_CONFIRM_TEXT);
        expect(refuseConfirmText({ extra_info: JSON.stringify({ paid_at: '2026-11-01', stripe_session_id: 'cs_1' }) })).toBe(REFUSE_CONFIRM_TEXT_PAID);
        expect(REFUSE_CONFIRM_TEXT_PAID).toMatch(/abonnement Stripe de ce dossier est annulé/);
        expect(refusalSummary({ alreadyCharged: true, stripe: 'subscription_canceled', emailSent: true })).toMatch(/abonnement Stripe a été annulé/);
        expect(refusalSummary({ alreadyCharged: true, stripe: 'already_charged', emailSent: true })).toMatch(/Aucun abonnement Stripe actif/);
    });
});

describe('Relecture du 16/12 : 1er paiement réglé par virement ou chèque', () => {
    it('saisi par l’admin → dossier payé (lien /api/pay inactif, accès contrat), même après la fin de la couverture ; supprimé → retour en arrière', async () => {
        const { firstPaymentPending } = await import('../shared/dossierGate.js');
        const ctx = await serviceWith();
        await ctx.conn.execute("INSERT INTO clients (id, name, email, company, city, plan, status, since, renewal, clerkId, clerkStatus, extra_info) VALUES ('c3', 'C', 'c3@x.fr', 'X', 'T', 'Essentiel', 'actif', '2026-12-01', '2026-12-01', '', '', ?)", [JSON.stringify({ payment_status: 'pending', payment_token: 'tok' })]);
        const pay = await ctx.service.addPayment('c3', { amount: 19.2, method: 'Virement bancaire', date: '2026-12-02', coveredUntil: '2027-01-02' });
        let extra = JSON.parse(ctx.all("SELECT extra_info FROM clients WHERE id = 'c3'")[0].extra_info);
        expect(extra).toMatchObject({ payment_status: 'paid', first_payment_manual_from: 'pending', manual_paid_at: '2026-12-02' });
        expect(extra.paid_at).toMatch(/^2026-12-02/);
        // Couverture terminée depuis longtemps : le 1er paiement reste encaissé (avant : client rebloqué au bout d'un mois).
        expect(firstPaymentPending({ payment_status: 'pending', manual_paid_at: '2026-12-02', manual_paid_until: '2027-01-02' }, new Date('2027-06-01'))).toBe(false);
        expect(firstPaymentPending({ ...extra }, new Date('2027-06-01'))).toBe(false);
        await ctx.service.deletePayment(pay.id);
        extra = JSON.parse(ctx.all("SELECT extra_info FROM clients WHERE id = 'c3'")[0].extra_info);
        expect(extra.payment_status).toBe('pending');
        expect(extra.paid_at).toBeUndefined();
        expect(extra.first_payment_manual_from).toBeUndefined();
        expect(firstPaymentPending(extra)).toBe(true);
    });
    it('un client ne peut pas écrire lui-même « payé jusqu’au », paid_at ni les marqueurs du 1er paiement', async () => {
        const { sanitizeClientExtra } = await import('../api/_client-extra.js');
        expect(sanitizeClientExtra({ manual_paid_until: '2099-01-01', manual_paid_at: '2026-01-01', manual_paid_method: 'Virement bancaire', paid_at: 'x', first_payment_manual_from: 'pending', first_payment: {}, welcome_pending: true, nom: 'Ada' })).toEqual({ nom: 'Ada' });
    });
});
