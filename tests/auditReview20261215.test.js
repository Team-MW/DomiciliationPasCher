// Défauts trouvés par la revue indépendante du 15/12/2026 (avant toute mise en ligne) : un test par correction.
import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import { sanitizeClientExtra } from '../api/_client-extra.js';
import { processPendingPayments } from '../api/_notifications.js';
import { procurationNeedsDeposit, normalizeProcurationData, PROCURATION_DEPOSIT_FLOW } from '../shared/procuration.js';
import { createDataService } from '../api/_data-service.js';
import { createSqlJsConn } from './helpers/sqlJsConn.js';

describe('marqueurs serveur : un client ne peut pas les écrire par la mise à jour libre de sa fiche', () => {
    it('dépôt de procuration, carte refusée, relances, 1er paiement, données de procuration : tous retirés', () => {
        const clean = sanitizeClientExtra({
            telephone: '0612345678', procurationDepositedAt: '2020-01-01', procurationData: { siret: 'x' }, card_declined_at: null, card_saved_at: 'x',
            card_decline_count: 0, doc_reminders_sent: [1, 3, 7, 14], first_payment: { kind: 'charged' }, promo_removed_at_validation: 'X',
        });
        expect(clean).toEqual({ telephone: '0612345678' });
        // Avec une preuve de signature (api/update-client-extra), les données de la procuration passent ; le dépôt jamais par ici
        const signed = sanitizeClientExtra({ procurationData: { siret: '1' }, procurationDepositedAt: 'x' }, { allowSignature: true });
        expect(signed).toEqual({ procurationData: { siret: '1' } });
    });
});

describe('procuration : seuls les signataires du nouveau parcours sont relancés ou remis « à faire »', () => {
    it('marqueur posé à la signature ; ancien signataire non concerné ; déposée = terminé', () => {
        expect(normalizeProcurationData({ siret: '12345678900012' }).flow).toBe(PROCURATION_DEPOSIT_FLOW);
        expect(procurationNeedsDeposit({ procurationSigned: true, procurationData: { flow: PROCURATION_DEPOSIT_FLOW } })).toBe(true);
        expect(procurationNeedsDeposit({ procurationSigned: true, procurationData: { adresseVoie: 'x' } })).toBe(false);
        expect(procurationNeedsDeposit({ procurationSigned: true })).toBe(false);
        expect(procurationNeedsDeposit({ procurationSigned: true, procurationDepositedAt: '2026-12-15', procurationData: { flow: PROCURATION_DEPOSIT_FLOW } })).toBe(false);
        expect(procurationNeedsDeposit({})).toBe(false);
    });
});

describe('lien de paiement admin : pas de relance « enregistrez votre carte » à un client inscrit entre-temps par le tunnel', () => {
    it('une demande « carte enregistrée » en attente pour le même email coupe la relance', async () => {
        const conn = await createSqlJsConn();
        await createDataService({ conn }).init();
        const requested = '2026-12-01T10:00:00.000Z';
        const extra = { payment_status: 'pending', payment_token: 'tok_1234567890abcdef', payment_requested_at: requested, frequence: 'mensuel' };
        for (const [id, email] of [['c_tunnel', 'tunnel@x.fr'], ['c_seul', 'seul@x.fr']]) {
            await conn.execute("INSERT INTO clients (id, name, email, company, city, plan, status, since, renewal, clerkId, clerkStatus, extra_info) VALUES (?, 'Jean Test', ?, 'X', 'T', 'Essentiel', 'actif', '2026-12-01', '2026-12-01', '', '', ?)", [id, email, JSON.stringify(extra)]);
        }
        await conn.execute("INSERT INTO demandes (id, clientName, email, company, city, plan, amount, date, status, extra_info) VALUES ('req_t1', 'Jean', 'tunnel@x.fr', 'X', 'T', 'Essentiel', '19.20', '2026-12-02', 'en_attente', ?)", [JSON.stringify({ payment_status: 'card_saved', card_saved_at: '2026-12-02T10:00:00.000Z' })]);
        const transporter = { sendMail: vi.fn(async () => ({ messageId: 'm' })) };
        const r = await processPendingPayments({ conn, transporter, from: 's@x.fr', baseUrl: 'https://s', now: new Date('2026-12-04T08:00:00.000Z') });
        expect(r.paymentRemindersSent).toBe(1);
        expect(transporter.sendMail.mock.calls.map((c) => c[0].to)).toEqual(['seul@x.fr']);
    });
});

describe('textes : cohérence avec le parcours réel', () => {
    const tunnel = fs.readFileSync('src/pages/Souscription/Souscription.jsx', 'utf8');
    const home = fs.readFileSync('src/pages/Home/Home.jsx', 'utf8');
    it('les cartes de l’accueil (prix annuel) ouvrent le tunnel en annuel', () => {
        expect(home).toMatch(/souscription\?plan=\$\{[^}]+\}&frequence=annuel/);
    });
    it('la note « aucun prélèvement » annonce le montant avec code promo, et plus « après le paiement » pour l’attestation', () => {
        expect(tunnel).toMatch(/Premier paiement de \$\{money\(discountedFirstPayment\(\)\)\} \(code promo appliqué\)/);
        expect(tunnel).not.toMatch(/juste après le paiement/);
    });
    it('consigne d’attente identique dans les 3 langues (plus de version anglaise ou russe en retard)', async () => {
        const mod = await import('../src/i18n/espaceClient/overview.js');
        const langs = Object.values(mod).find((v) => v && v.fr && v.en && v.ru) || mod.default;
        for (const lang of ['fr', 'en', 'ru']) {
            for (const key of ['coachWaitBody', 'coachWaitBodyPaid', 'coachWaitNext', 'stepPay', 'stepPaid', 'stepPaidHint']) expect(langs[lang][key], `${lang}.${key}`).toBeTruthy();
        }
        expect(langs.en.coachWaitBody).toMatch(/nothing is charged before approval/);
        expect(langs.ru.coachWaitBody).toMatch(/ничего не списывается/);
    });
});
