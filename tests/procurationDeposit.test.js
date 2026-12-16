// Audit du 10/12/2026 (1.5) : la procuration signée sur le site doit ensuite être DÉPOSÉE à La Poste.
// Statut « déposée » (date serveur), relances automatiques, emails, règles du formulaire.
import { describe, it, expect, vi } from 'vitest';
const state = vi.hoisted(() => ({ conn: null }));
vi.mock('../api/_db.js', () => ({ getDbConn: () => state.conn }));

const { __setAuthVerifierForTests } = await import('../api/_auth.js');
const updateExtra = (await import('../api/update-client-extra.js')).default;
const {
    procurationStatus, validateProcurationForm, defaultProcurationForm, normalizeProcurationData, formatDateFr,
    isValidSiret, sirenFromSiret, procurationDepositReminderDue, PROCURATION_DEPOSIT_REMINDER_MAX,
} = await import('../shared/procuration.js');
const { processProcurationDeposits } = await import('../api/_notifications.js');
const { buildProcurationEmail, buildProcurationDepositReminderEmail } = await import('../api/_email-templates.js');
const { buildTransactionalEmail } = await import('../api/_email-core.js');
const { EMAIL_TYPE_INFO, isNoReplyType } = await import('../shared/emailTypes.js');
const { parisDaysBetween } = await import('../shared/parisDate.js');
const { createDataService } = await import('../api/_data-service.js');
const { createSqlJsConn } = await import('./helpers/sqlJsConn.js');

const NOW = new Date('2026-12-13T08:00:00.000Z');
const daysAgo = (n) => new Date(NOW.getTime() - n * 86400000).toISOString();
/** Signée avec le parcours « dépôt à La Poste » (marqueur posé par normalizeProcurationData). */
const NEW = { procurationData: { flow: 'depot-la-poste' } };

describe('règles partagées (shared/procuration.js)', () => {
    it('statut : none → signed → deposited', () => {
        expect(procurationStatus({})).toBe('none');
        expect(procurationStatus({ procurationSigned: true })).toBe('signed');
        expect(procurationStatus({ procurationSigned: true, procurationDepositedAt: null })).toBe('signed');
        expect(procurationStatus({ procurationSigned: true, procurationDepositedAt: '2026-12-13T10:00:00.000Z' })).toBe('deposited');
    });

    it('formulaire : pièce, date de délivrance (pas dans le futur), autorité et SIRET à 14 chiffres obligatoires', () => {
        const ok = { numeroPiece: 'X1', dateDelivrance: '2020-01-01', autoriteDelivrance: 'Préfecture', siret: '123 456 789 00012', dateNaissance: '1999-11-11', lieuNaissance: 'Toulouse' };
        expect(validateProcurationForm(ok, NOW)).toEqual({});
        expect(validateProcurationForm({ ...ok, dateDelivrance: '2031-08-02' }, NOW)).toEqual({ dateDelivrance: 'future' });
        expect(validateProcurationForm({ ...ok, dateDelivrance: '2026-12-13' }, NOW)).toEqual({}); // aujourd'hui : accepté
        expect(validateProcurationForm({ ...ok, dateDelivrance: '2026-12-14' }, NOW)).toEqual({ dateDelivrance: 'future' });
        expect(validateProcurationForm({ ...ok, siret: '123456789' }, NOW)).toEqual({ siret: 'siret' });
        expect(validateProcurationForm({}, NOW)).toEqual({
            numeroPiece: 'required', dateDelivrance: 'required', autoriteDelivrance: 'required', siret: 'required', dateNaissance: 'required', lieuNaissance: 'required',
        });
        expect(isValidSiret('12345678900012')).toBe(true);
        expect(sirenFromSiret('123 456 789 00012')).toBe('123456789');
        expect(formatDateFr('2031-08-02')).toBe('02/08/2031');
    });

    it('préremplissage : date et lieu de naissance connus, SIRET de l’inscription, adresse de distribution = domiciliation', () => {
        const form = defaultProcurationForm({ dateNaissance: '1999-11-11', lieuNaissance: 'Toulouse', siren: '12345678900012' }, {});
        expect(form).toMatchObject({ dateNaissance: '1999-11-11', lieuNaissance: 'Toulouse', siret: '12345678900012', siren: '123456789', adresseVoie: '150 rue Nicolas Louis Vauquelin', codePostalVille: '31100 Toulouse', complementAdresse: 'Bâtiment B, Lot 308' });
        // SIREN seul (9 chiffres) à l'inscription : on ne devine pas le SIRET
        expect(defaultProcurationForm({ siren: '123456789' }, {}).siret).toBe('');
        const saved = normalizeProcurationData({ ...form, siret: '123 456 789 00012', adresseVoie: 'chez moi', numeroPiece: ' X1 ' });
        expect(saved).toMatchObject({ siret: '12345678900012', siren: '123456789', numeroPiece: 'X1', adresseVoie: '150 rue Nicolas Louis Vauquelin', flow: 'depot-la-poste' });
        // Un « en cours » saisi à la main ne masque pas un vrai SIRET connu sur la fiche
        expect(defaultProcurationForm({ siret: 'en cours' }, { siret: '98765432100011' }).siret).toBe('98765432100011');
    });

    it('relance due : J+7 après la signature, puis toutes les 2 semaines, 3 au maximum, jamais une fois déposée', () => {
        const due = (extra) => procurationDepositReminderDue(extra, NOW, parisDaysBetween);
        expect(due({ ...NEW, procurationSigned: true, procurationSignedAt: daysAgo(3) })).toBe(false);
        expect(due({ ...NEW, procurationSigned: true, procurationSignedAt: daysAgo(7) })).toBe(true);
        expect(due({ ...NEW, procurationSigned: true, procurationSignedAt: daysAgo(20), dpc_procuration_reminders: [daysAgo(10)] })).toBe(false);
        expect(due({ ...NEW, procurationSigned: true, procurationSignedAt: daysAgo(30), dpc_procuration_reminders: [daysAgo(14)] })).toBe(true);
        expect(due({ ...NEW, procurationSigned: true, procurationSignedAt: daysAgo(90), dpc_procuration_reminders: [daysAgo(60), daysAgo(40), daysAgo(20)] })).toBe(false);
        // Signée AVANT la mise en place du dépôt (pas de marqueur) : jamais relancée, quel que soit le délai
        expect(due({ procurationSigned: true, procurationSignedAt: daysAgo(60) })).toBe(false);
        expect(due({ procurationSigned: true, procurationSignedAt: daysAgo(60), procurationData: { adresseVoie: '12 rue X' } })).toBe(false);
        expect(PROCURATION_DEPOSIT_REMINDER_MAX).toBe(3);
        expect(due({ ...NEW, procurationSigned: true, procurationSignedAt: daysAgo(20), procurationDepositedAt: daysAgo(1) })).toBe(false);
        expect(due({ procurationSignedAt: daysAgo(20) })).toBe(false);
    });
});

describe('API : le client coche « déposée à La Poste »', () => {
    function harness(extra) {
        const stored = { extra: JSON.stringify(extra) };
        const conn = { execute: vi.fn(async (sql, params = []) => {
            if (/^SELECT id, email, extra_info FROM clients/i.test(sql)) return { rows: [{ id: 'c1', email: 'ada@x.fr', extra_info: stored.extra }] };
            if (/^SELECT id, email, extra_info FROM demandes/i.test(sql)) return { rows: [] };
            if (/^SELECT extra_info(, [a-z, ]+)? FROM clients WHERE id/i.test(sql)) return { rows: [{ extra_info: stored.extra }] };
            if (/FROM signature_logs/i.test(sql)) return { rows: [] };
            if (/^UPDATE clients SET extra_info/i.test(sql)) stored.extra = params[0];
            return { rows: [] };
        }) };
        state.conn = conn;
        __setAuthVerifierForTests(async () => ({ userId: 'u1', email: 'ada@x.fr' }));
        const res = { code: 200, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
        const post = (extraInfo) => updateExtra({ method: 'POST', headers: { authorization: 'Bearer t' }, body: { clientId: 'c1', extraInfo } }, res);
        return { stored, res, post };
    }

    it('procuration signée : la date est celle du serveur (pas celle envoyée), et « annuler » retire le marqueur', async () => {
        const { stored, res, post } = harness({ procurationSigned: true, procurationSignedAt: '2026-12-01T10:00:00.000Z', contractSigned: true });
        await post({ procurationDepositedAt: '1999-01-01T00:00:00.000Z' });
        expect(res.code).toBe(200);
        const saved = JSON.parse(stored.extra);
        expect(saved.procurationDepositedAt).not.toBe('1999-01-01T00:00:00.000Z');
        expect(new Date(saved.procurationDepositedAt).getFullYear()).toBeGreaterThanOrEqual(2026);
        expect(saved).toMatchObject({ procurationSigned: true, contractSigned: true }); // rien d'écrasé
        expect(res.body.merged.procurationDepositedAt).toBe(saved.procurationDepositedAt);

        await post({ procurationDepositedAt: false });
        expect(res.code).toBe(200);
        expect('procurationDepositedAt' in JSON.parse(stored.extra)).toBe(false);
    });

    it('procuration pas encore signée : refus explicite (409), rien d’écrit', async () => {
        const { stored, res, post } = harness({ contractSigned: true });
        await post({ procurationDepositedAt: true });
        expect(res.code).toBe(409);
        expect(res.body.error).toMatch(/Signez d’abord/);
        expect(JSON.parse(stored.extra)).toEqual({ contractSigned: true });
    });
});

describe('cron : relance tant que la procuration n’est pas déposée', () => {
    async function setup(rows) {
        const conn = await createSqlJsConn();
        await createDataService({ conn }).init();
        for (const [id, email, status, extra] of rows) {
            await conn.execute("INSERT INTO clients (id, name, email, company, city, plan, status, since, renewal, clerkId, clerkStatus, extra_info) VALUES (?, ?, ?, 'X', 'Toulouse', 'essentiel', ?, '2026-10-01', '2027-10-01', '', '', ?)",
                [id, `Client ${id}`, email, status, JSON.stringify(extra || {})]);
        }
        return conn;
    }

    it('envoie aux clients actifs signés depuis 7 jours et non déposés, une fois, journalisé ; pas aux autres', async () => {
        const conn = await setup([
            ['due', 'due@x.fr', 'actif', { ...NEW, procurationSigned: true, procurationSignedAt: daysAgo(8) }],
            ['recent', 'recent@x.fr', 'actif', { ...NEW, procurationSigned: true, procurationSignedAt: daysAgo(2) }],
            ['done', 'done@x.fr', 'actif', { ...NEW, procurationSigned: true, procurationSignedAt: daysAgo(30), procurationDepositedAt: daysAgo(20) }],
            ['unsigned', 'unsigned@x.fr', 'actif', { contractSigned: true }],
            ['ancien', 'ancien@x.fr', 'actif', { procurationSigned: true, procurationSignedAt: daysAgo(120) }], // signé avant le nouveau parcours
            ['resilie', 'resilie@x.fr', 'résilié', { ...NEW, procurationSigned: true, procurationSignedAt: daysAgo(30) }],
            ['pending', 'pending@x.fr', 'actif', { ...NEW, procurationSigned: true, procurationSignedAt: daysAgo(30), payment_status: 'pending' }],
            ['second', 'second@x.fr', 'actif', { ...NEW, procurationSigned: true, procurationSignedAt: daysAgo(40), dpc_procuration_reminders: [daysAgo(15)] }],
            ['maxed', 'maxed@x.fr', 'actif', { ...NEW, procurationSigned: true, procurationSignedAt: daysAgo(90), dpc_procuration_reminders: [daysAgo(70), daysAgo(50), daysAgo(30)] }],
        ]);
        const transporter = { sendMail: vi.fn(async () => ({ messageId: 'm' })) };
        const first = await processProcurationDeposits({ conn, transporter, from: 's@x.fr', baseUrl: 'https://s', now: NOW });
        expect(first.procurationRemindersSent).toBe(2);
        const recipients = transporter.sendMail.mock.calls.map((c) => c[0].to).sort();
        expect(recipients).toEqual(['due@x.fr', 'second@x.fr']);
        const secondMail = transporter.sendMail.mock.calls.find((c) => c[0].to === 'second@x.fr')[0];
        expect(secondMail.subject).toMatch(/toujours pas déposée/);
        expect(secondMail.html).toContain('https://s/app/espace-client?tab=docs');

        const extra = JSON.parse((await conn.execute("SELECT extra_info FROM clients WHERE id = 'due'")).rows[0].extra_info);
        expect(extra.dpc_procuration_reminders).toEqual([NOW.toISOString()]);
        expect(extra.procurationSigned).toBe(true);
        const logs = (await conn.execute("SELECT type FROM email_logs WHERE to_email = 'due@x.fr'")).rows;
        expect(logs.map((l) => l.type)).toEqual(['procuration_depot_reminder']);

        const again = await processProcurationDeposits({ conn, transporter, from: 's@x.fr', baseUrl: 'https://s', now: NOW });
        expect(again.procurationRemindersSent).toBe(0);
        expect(transporter.sendMail).toHaveBeenCalledTimes(2);
    });

    it('le type de la relance est catalogué (historique admin) et envoyé en « ne pas répondre »', () => {
        expect(EMAIL_TYPE_INFO.procuration_depot_reminder).toMatchObject({ category: 'Documents', source: 'auto' });
        expect(isNoReplyType('procuration_depot_reminder')).toBe(true);
    });
});

describe('emails : la démarche à faire au guichet est expliquée', () => {
    it('accusé après signature : dépôt au bureau de poste avec pièce originale, bouton vers Documents, lien La Poste', () => {
        const m = buildProcurationEmail({ nom: 'Camille Duran - 📞 06', baseUrl: 'https://s' });
        expect(m.subject).toMatch(/dernière étape/i);
        expect(m.text).toMatch(/bureau de poste/);
        expect(m.text).toMatch(/pièce d’identité ORIGINALE/);
        expect(m.html).toContain('href="https://s/app/espace-client?tab=docs"');
        expect(m.html).toContain('https://www.laposte.fr/donner-procuration/informations-mandant');
        expect(`${m.text}${m.html}`).not.toMatch(/undefined|NaN|\[object/);
        // Via le moteur (type procuration_postale) : même contenu, lien absolu
        const built = buildTransactionalEmail({ type: 'procuration_postale', email: 'c@x.fr', nom: 'Camille' }, { baseUrl: 'https://s' });
        expect(built.html).toContain('https://s/app/espace-client?tab=docs');
    });

    it('relance : rappelle la date de signature, les étapes et comment arrêter les rappels', () => {
        const m = buildProcurationDepositReminderEmail({ nom: 'Camille', baseUrl: 'https://s', signedAt: '2026-12-01T10:00:00.000Z', reminderNumber: 1 });
        expect(m.subject).toMatch(/déposé votre procuration/);
        expect(m.text).toMatch(/1\/12\/2026|01\/12\/2026|1er décembre 2026|1 décembre 2026/);
        expect(m.text).toMatch(/Je l’ai déposée à La Poste/);
        expect(`${m.text}${m.html}`).not.toMatch(/undefined|NaN|\[object/);
        const noDate = buildProcurationDepositReminderEmail({ nom: 'Camille', baseUrl: '' });
        expect(`${noDate.text}${noDate.html}`).not.toMatch(/undefined|NaN| le $/m);
    });
});
