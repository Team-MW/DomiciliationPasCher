// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';

const state = vi.hoisted(() => ({ conn: null }));
vi.mock('../api/_db.js', () => ({ getDbConn: () => state.conn }));

const { __setAuthVerifierForTests } = await import('../api/_auth.js');
const updateExtra = (await import('../api/update-client-extra.js')).default;
const { sanitizeClientExtra } = await import('../api/_client-extra.js');
const { buildContractSnapshot, applyContractSnapshot, CONTRACT_SNAPSHOT_KEY } = await import('../shared/contract.js');
const { buildContractContent } = await import('../src/utils/contractBuilder.js');
const { describeCurrentPlan, contractSignatureDate } = await import('../src/utils/contractBuilderCurrent.js');

/** Faux jsPDF : enregistre tous les textes écrits. */
function fakeDoc() {
    const texts = [];
    return new Proxy({ texts }, {
        get(t, prop) {
            if (prop === 'texts') return t.texts;
            if (prop === 'text') return (v) => { t.texts.push(Array.isArray(v) ? v.join(' ') : String(v)); };
            if (prop === 'splitTextToSize') return (v) => [String(v)];
            if (prop === 'getTextWidth') return () => 10;
            if (prop === 'getNumberOfPages') return () => 1;
            if (prop === 'internal') return { pageSize: { getWidth: () => 210, getHeight: () => 297 } };
            return () => undefined;
        },
    });
}
const flat = (s) => s.replace(/[  ]/g, ' ').replace(/[’‘]/g, "'").replace(/\s+/g, ' ');
const BASE_EXTRA = { prenom: 'Ada', nom: 'Lovelace', siren: '123456789', dateNaissance: '1990-01-01', lieuNaissance: 'Paris', nationalite: 'Française', qualite: 'Présidente', frequence: 'mensuel', grille_tarifaire: '2026-11', ville: 'Toulouse (31)' };
function render({ client = {}, extra = {}, signed = false, signedAtDate = '16 décembre 2026' } = {}) {
    const doc = fakeDoc();
    const c = { id: 'c1', name: 'Ada Lovelace', company: 'ACME SAS', plan: 'essentiel', since: '2026-11-06', extra_info: '{}', ...client };
    const e = { ...BASE_EXTRA, ...extra };
    buildContractContent(doc, c, e, { name: c.plan, ht: 12.8 }, signed, null, '6 novembre 2026', signedAtDate, null);
    return flat(doc.texts.join(' '));
}

describe('Contrat : ville du greffe jamais inventée (texte révisé)', () => {
    it('SIREN connu, ville du greffe inconnue : pas de « Toulouse (31) » (ville de domiciliation), numéro SIREN seul', () => {
        const text = render();
        expect(text).toContain('immatriculée au Registre du Commerce et des Sociétés sous le numéro SIREN 123456789');
        expect(text).not.toMatch(/Sociétés de Toulouse \(31\)/);
    });
    it('ville du greffe renseignée : elle est écrite', () => {
        expect(render({ extra: { villeRcs: 'Paris' } })).toContain('immatriculée au Registre du Commerce et des Sociétés de Paris sous le numéro 123456789');
    });
    it('contrat signé AVANT la révision : texte d’origine conservé (ville de domiciliation comme à l’époque)', () => {
        const text = render({ signed: true, extra: { contractSigned: true, contractSignedAt: '2026-11-20T10:00:00Z', contract_version: '2026-11' } });
        expect(text).toContain('Sociétés de Toulouse (31) sous le numéro 123456789');
    });
    it('sans SIREN : « en cours d’immatriculation »', () => {
        expect(render({ extra: { siren: '', typeProjet: 'creation' } })).toContain("en cours d'immatriculation");
    });
});

describe('Contrat : date de naissance sans décalage de fuseau', () => {
    it('AAAA-MM-JJ → JJ/MM/AAAA, une date déjà française reste telle quelle', () => {
        expect(render()).toContain('né(e) le 01/01/1990 à Paris');
        expect(render({ extra: { dateNaissance: '06/12/2002' } })).toContain('né(e) le 06/12/2002');
    });
});

describe('Annexe 1 : remise annuelle ET code promo, ancien texte pour les contrats signés avant', () => {
    const current = { grille_tarifaire: '2026-11' };
    it('annuel + code promo : les deux remises figurent (avant : le code disparaissait)', () => {
        const promo = describeCurrentPlan({ plan: 'essentiel' }, { ...current, frequence: 'annuel', code_promo: 'X', code_promo_label: '1re année : 0 €' }).promo;
        expect(promo).toBe('Remise annuelle de 20 % + 1re année offerte');
        expect(describeCurrentPlan({ plan: 'essentiel' }, { ...current, frequence: 'annuel', code_promo: 'X', code_promo_label: '-15 % sur la 1re année' }).promo)
            .toBe('Remise annuelle de 20 % + Remise de 15 % sur la 1re année');
    });
    it('contrat signé avant la révision : regénéré avec le libellé qu’il portait', () => {
        const legacy = { ...current, code_promo: 'BIENVENUE', contractSigned: true, contract_version: '2026-11' };
        expect(describeCurrentPlan({ plan: 'essentiel' }, legacy).promo).toBe('Code promo BIENVENUE appliqué à la souscription (remise selon les conditions du code)');
        expect(describeCurrentPlan({ plan: 'essentiel' }, { ...legacy, frequence: 'annuel' }).promo).toBe('Remise annuelle de 20 %');
    });
});

describe('Contrat signé regénéré : données figées et date de signature d’origine', () => {
    it('buildContractSnapshot ne garde que les champs du contrat ; applyContractSnapshot les remet', () => {
        const snap = buildContractSnapshot({ name: 'Ada', company: 'ACME', plan: 'essentiel', address: '', email: 'a@b.fr' },
            { ...BASE_EXTRA, frequence: 'annuel', kbisUrl: 'https://res.cloudinary.com/x.pdf', contractSignatureUrl: 'data:...' }, new Date('2026-12-16T10:00:00Z'));
        expect(snap.client).toEqual({ name: 'Ada', company: 'ACME', plan: 'essentiel' });
        expect(snap.extra.frequence).toBe('annuel');
        expect(snap.extra.kbisUrl).toBeUndefined();
        expect(snap.extra.contractSignatureUrl).toBeUndefined();
        const { clientData, extra } = applyContractSnapshot({ plan: 'physique', company: 'NEW', id: 'c1' }, { frequence: 'mensuel', code_promo: 'LATER', kbisUrl: 'k', [CONTRACT_SNAPSHOT_KEY]: snap });
        expect(clientData).toMatchObject({ plan: 'essentiel', company: 'ACME', id: 'c1' });
        expect(extra.frequence).toBe('annuel');
        expect(extra.code_promo).toBeUndefined(); // code ajouté après la signature : absent du contrat signé
        expect(extra.kbisUrl).toBe('k');
    });
    it('changement de formule après signature : le contrat signé regénéré garde la formule et la date signées', () => {
        const signedExtra = { contractSigned: true, contractSignedAt: '2026-12-01T23:30:00Z', contract_version: '2026-11', contract_revision: '2026-12' };
        const snap = buildContractSnapshot({ name: 'Ada Lovelace', company: 'ACME SAS', plan: 'essentiel' }, BASE_EXTRA);
        const text = render({ signed: true, client: { plan: 'physique', company: 'AUTRE SAS' }, extra: { ...signedExtra, frequence: 'annuel', [CONTRACT_SNAPSHOT_KEY]: snap } });
        expect(text).toContain('Formule : Essentiel – Mensuelle');
        expect(text).toContain('La société ACME SAS');
        expect(text).not.toContain('AUTRE SAS');
        // 01/12 23h30 UTC = 2 décembre à Paris ; jamais la date du jour de la regénération.
        expect(text).toContain('Fait à Toulouse, le 2 décembre 2026');
        expect(text).not.toContain('16 décembre 2026');
    });
    it('contractSignatureDate : date illisible → date fournie', () => {
        expect(contractSignatureDate({ contractSignedAt: 'n/a' }, 'X')).toBe('X');
        expect(contractSignatureDate({}, 'Y')).toBe('Y');
    });
});

describe('Serveur : copie figée posée à la première signature, jamais envoyée par le navigateur', () => {
    const png = 'data:image/png;base64,iVBORw0KGgo=';
    const res = () => { const r = { code: 200, body: null }; r.status = (c) => { r.code = c; return r; }; r.json = (b) => { r.body = b; return r; }; return r; };
    const makeConn = (extra = {}) => {
        const stored = { extra: JSON.stringify(extra) };
        const conn = { stored, execute: vi.fn(async (sql, params = []) => {
            if (/^SELECT id, email, extra_info FROM clients/i.test(sql)) return { rows: [{ id: 'c1', email: 'ada@x.fr', extra_info: stored.extra }] };
            if (/^SELECT id, email, extra_info FROM demandes/i.test(sql)) return { rows: [] };
            if (/^SELECT extra_info, name, company, plan, address, since FROM clients WHERE id/i.test(sql)) return { rows: [{ extra_info: stored.extra, name: 'Ada Lovelace', company: 'ACME SAS', plan: 'essentiel', address: null, since: '2026-12-10' }] };
            if (/FROM signature_logs/i.test(sql)) return { rows: [{ id: 7, signee_name: 'Ada Lovelace', ip_address: '1.2.3.4', signed_at: '2026-12-16 09:00:00' }] };
            if (/^UPDATE clients SET extra_info/i.test(sql)) { stored.extra = params[0]; return { rows: [] }; }
            return { rows: [] };
        }) };
        return conn;
    };
    const call = async (conn, extraInfo) => {
        state.conn = conn;
        __setAuthVerifierForTests(async () => ({ userId: 'u1', email: 'ada@x.fr' }));
        const r = res();
        await updateExtra({ method: 'POST', headers: { authorization: 'Bearer t' }, body: { clientId: 'c1', extraInfo } }, r);
        return r;
    };
    it('première signature : contract_snapshot = formule, société et champs du contrat à cet instant', async () => {
        const conn = makeConn({ ...BASE_EXTRA, frequence: 'annuel' });
        const r = await call(conn, { contractSigned: true, contractSignatureUrl: png, contractSignedUrl: '#local-signature' });
        expect(r.code).toBe(200);
        const saved = JSON.parse(conn.stored.extra);
        expect(saved.contract_snapshot.client).toEqual({ name: 'Ada Lovelace', company: 'ACME SAS', plan: 'essentiel', since: '2026-12-10' });
        expect(saved.contract_snapshot.extra).toMatchObject({ frequence: 'annuel', siren: '123456789', nationalite: 'Française' });
        expect(saved.contract_snapshot.extra.contractSignatureUrl).toBeUndefined();
    });
    it('le navigateur ne peut ni poser ni remplacer la copie figée', async () => {
        expect(sanitizeClientExtra({ contract_snapshot: { client: { plan: 'physique' } }, nom: 'Ada' })).toEqual({ nom: 'Ada' });
        const conn = makeConn({ contractSigned: true, contract_snapshot: { client: { plan: 'essentiel' }, extra: {} } });
        await call(conn, { contract_snapshot: { client: { plan: 'physique' } } });
        expect(JSON.parse(conn.stored.extra).contract_snapshot.client.plan).toBe('essentiel');
    });
});

describe('Page Stripe (enregistrement de la carte) : même 1er paiement que le récapitulatif du tunnel', () => {
    it('sans code : tarif plein ; -15 % : montant remisé puis tarif normal ; 100 % : mois offert', async () => {
        const { signupSetupSessionParams, discountedFirstPaymentTtc } = await import('../api/checkout.js');
        const msg = (promo, interval = 'month', amountTtc = 19.2) => signupSetupSessionParams({ amountTtc, interval, planName: 'Essentiel', metadata: {}, promo }).custom_text.submit.message;
        expect(msg(null)).toContain('Le 1er paiement de 19,20 € TTC (forfait Essentiel, par mois)');
        expect(msg({ percentOff: 15 }, 'year', 184.32)).toContain('Le 1er paiement de 156,67 € TTC (code promo appliqué), puis 184,32 € TTC par an');
        expect(msg({ percentOff: 100 })).toContain('le 1er mois est offert');
        expect(msg({ percentOff: 100 })).not.toContain('19,20 € TTC (forfait');
        expect(msg({ percentOff: 100 }, 'year', 184.32)).toContain('la 1re année est offerte');
        expect(discountedFirstPaymentTtc(19.2, { amountOffCents: 500 })).toBe(14.2);
        expect(discountedFirstPaymentTtc(19.2, { label: 'Code promo appliqué' })).toBeNull();
    });
});

describe('Contrat sans SIREN : création ≠ société existante (même règle que l’attestation)', () => {
    it('création : « en cours d’immatriculation » ; société existante sans numéro : « déjà immatriculée (numéro SIREN à communiquer) »', () => {
        expect(render({ extra: { siren: '', typeProjet: 'creation' } })).toContain("La société ACME SAS, en cours d'immatriculation");
        const existing = render({ extra: { siren: '', typeProjet: 'transfert' } });
        expect(existing).toContain('La société ACME SAS, déjà immatriculée (numéro SIREN à communiquer)');
        expect(existing).not.toContain("en cours d'immatriculation");
    });
});

describe('Emails : 1er mois offert, dernier rappel avant validation, salutation sans téléphone', () => {
    it('validation avec 1er mois / 1re année offerts : jamais « 0,00 € prélevé »', async () => {
        const { buildApprovalEmail } = await import('../api/_email-templates.js');
        const monthly = buildApprovalEmail({ nom: 'Ada', baseUrl: 'https://s', email: 'a@b.fr', amountCharged: 0, frequence: 'mensuel' });
        expect(monthly.text).toMatch(/votre premier mois est offert : rien n'a été prélevé aujourd'hui/);
        expect(monthly.text).not.toMatch(/0,00 €/);
        expect(buildApprovalEmail({ nom: 'Ada', baseUrl: 'https://s', email: 'a@b.fr', amountCharged: 0, frequence: 'annuel' }).text).toMatch(/votre première année est offerte/);
        expect(buildApprovalEmail({ nom: 'Ada', baseUrl: 'https://s', email: 'a@b.fr', amountCharged: 28.8, frequence: 'mensuel' }).text).toMatch(/Le premier paiement de 28,80 € TTC pour le premier mois a été prélevé/);
    });
    it('dernier rappel AVANT validation : « valider votre dossier », pas « maintenir votre domiciliation »', async () => {
        const { buildDocumentRequestEmail } = await import('../api/_email-templates.js');
        const pre = buildDocumentRequestEmail({ nom: 'Ada', missing: ['identite'], baseUrl: 'https://s', reminderDay: 14, isLast: true, preValidation: true });
        expect(pre.subject).toBe('Dernier rappel : il manque un document pour valider votre dossier');
        expect(pre.text).toMatch(/nous ne pourrons pas valider votre dossier ni démarrer votre domiciliation/);
        expect(pre.text).not.toMatch(/maintenir votre domiciliation/);
        const after = buildDocumentRequestEmail({ nom: 'Ada', missing: ['identite'], baseUrl: 'https://s', reminderDay: 14, isLast: true });
        expect(after.text).toMatch(/nous ne pourrons pas maintenir votre domiciliation/);
    });
    it('lien « Activer mon accès » envoyé automatiquement : « Bonjour Jean Dupont », sans le téléphone', async () => {
        const { sendActivationLinks } = await import('../api/_health-check.js');
        const sent = [];
        const conn = { execute: vi.fn(async (sql) => {
            if (/FROM demandes WHERE id/i.test(sql)) return { rows: [{ name: 'Jean Dupont - 📞 0612345678', extra_info: '{}' }] };
            return { rows: [], rowsAffected: 1 };
        }) };
        const transporter = { sendMail: vi.fn(async (m) => { sent.push(m); return { messageId: 'm' }; }) };
        await sendActivationLinks({ conn, transporter, from: 's@x.fr', baseUrl: 'https://s', issues: [{ kind: 'unverified', table: 'demandes', clientId: 'req_1', email: 'jean@x.fr' }] });
        expect(sent).toHaveLength(1);
        expect(sent[0].text).toMatch(/Bonjour Jean Dupont,/);
        expect(sent[0].text).not.toMatch(/📞|0612345678/);
    });
});

describe('PDF : noms avec lettres hors Latin-1 translittérés, jamais effacés', () => {
    it('polonais, roumain, tchèque, turc, cyrillique', async () => {
        const { cleanForPdf } = await import('../src/utils/pdfGenerator.js');
        expect(cleanForPdf('Stanisław Wójcik')).toBe('Stanislaw Wójcik');
        expect(cleanForPdf('Ștefan Popescu')).toBe('Stefan Popescu');
        expect(cleanForPdf('Dvořák Łukasz ğüş')).toBe('Dvorák Lukasz güs');
        expect(cleanForPdf('Иван Петров')).toBe('Ivan Petrov');
        expect(cleanForPdf('Щукина Юлия')).toBe('Shchukina Iuliia');
        // Inchangé : Latin-1, €, Œ ; emojis toujours retirés.
        expect(cleanForPdf('Œuvre Société 12,80 € 😀')).toBe('Œuvre Société 12,80 € ');
    });
});

describe('Page Stripe : code promo valable plusieurs mois ou à vie', () => {
    it('on ne chiffre pas « 1er paiement X, puis Y » : le libellé du code est repris', async () => {
        const { signupSetupSessionParams } = await import('../api/checkout.js');
        const msg = signupSetupSessionParams({ amountTtc: 19.2, interval: 'month', planName: 'Essentiel', metadata: {}, promo: { percentOff: 20, firstMonthOnly: false, label: '-20 % pendant 3 mois' } }).custom_text.submit.message;
        expect(msg).toContain('Forfait Essentiel : 19,20 € TTC par mois, avec votre code promo « -20 % pendant 3 mois »');
        expect(msg).not.toMatch(/puis/);
        const free3 = signupSetupSessionParams({ amountTtc: 19.2, interval: 'month', planName: 'Essentiel', metadata: {}, promo: { percentOff: 100, firstMonthOnly: false, label: '-100 % pendant 3 mois' } }).custom_text.submit.message;
        expect(free3).not.toMatch(/1er mois est offert/);
    });
});

describe('Relecture du 16/12 : contrat signé avant la révision, dates en heure de Paris, société imprimée, début figé', () => {
    it('contrat signé AVANT la révision : cadre « contrat signé en ligne » d’origine, aucune signature du Domiciliataire ajoutée', () => {
        const text = render({ signed: true, extra: { contractSigned: true, contractSignedAt: '2026-11-20T10:00:00Z', contract_version: '2026-11' } });
        expect(text).toContain('CONTRAT SIGNÉ EN LIGNE');
        expect(text).not.toContain('Signé électroniquement pour le Domiciliataire');
        expect(text).not.toContain('Ludovic CASSIN, Président de CASSIN LUDOVIC, SAS');
        const revisedText = render({ signed: true, extra: { contractSigned: true, contractSignedAt: '2026-12-16T10:00:00Z', contract_version: '2026-11', contract_revision: '2026-12' } });
        expect(revisedText).toContain('Signé électroniquement pour le Domiciliataire le 16 décembre 2026');
        expect(revisedText).not.toContain('CONTRAT SIGNÉ EN LIGNE');
    });
    it('1re génération signée sans date enregistrée : date de la preuve serveur en heure de Paris (pas celle de l’appareil)', () => {
        const doc = fakeDoc();
        const c = { id: 'c1', name: 'Ada', company: 'ACME SAS', plan: 'essentiel', since: '2026-12-10', extra_info: '{}' };
        // 16/12 23h30 UTC = 17/12 00h30 à Paris ; l'appareil (Antilles) aurait donné « 16 décembre ».
        buildContractContent(doc, c, { ...BASE_EXTRA, contractSigned: true, contract_version: '2026-11', contract_revision: '2026-12' }, { name: 'essentiel', ht: 12.8 }, true, null, '9 décembre 2026', '16 décembre 2026', null, { signedAt: '2026-12-16T23:30:00.000Z', signeeName: 'Ada', ipAddress: '1.2.3.4' });
        const text = flat(doc.texts.join(' '));
        expect(text).toContain('Fait à Toulouse, le 17 décembre 2026');
        expect(text).toContain('10 décembre 2026'); // date de début relue depuis since (AAAA-MM-JJ), pas « 9 décembre »
        expect(text).not.toContain('9 décembre 2026');
    });
    it('raison sociale corrigée par le client (nomSociete) : imprimée et figée, même si la colonne company est restée l’ancienne', () => {
        expect(render({ client: { company: 'ACME' }, extra: { nomSociete: 'ACME SAS' } })).toContain('La société ACME SAS,');
        const snap = buildContractSnapshot({ company: 'ACME', plan: 'essentiel', since: '2026-12-01' }, { ...BASE_EXTRA, nomSociete: 'ACME SAS' });
        const regenerated = render({ signed: true, client: { company: 'ACME', since: '2026-12-16' }, extra: { contractSigned: true, contractSignedAt: '2026-12-01T10:00:00Z', contract_version: '2026-11', contract_revision: '2026-12', nomSociete: 'AUTRE', [CONTRACT_SNAPSHOT_KEY]: snap } });
        expect(regenerated).toContain('La société ACME SAS,');
        // Réactivation (since remis à aujourd'hui) : le contrat signé garde sa date de début d'origine.
        expect(regenerated).toContain('1 décembre 2026');
        expect(regenerated).not.toContain('16 décembre 2026');
    });
});

describe('Email de validation : code promo valable plusieurs mois', () => {
    it('« -100 % pendant 3 mois » : libellé du code repris, pas « premier mois offert … paiements suivants »', async () => {
        const { buildApprovalEmail } = await import('../api/_email-templates.js');
        const multi = buildApprovalEmail({ nom: 'Ada', baseUrl: 'https://s', email: 'a@b.fr', amountCharged: 0, frequence: 'mensuel', promoLabel: '-100 % pendant 3 mois' });
        expect(multi.text).toMatch(/Grâce à votre code promo \(-100 % pendant 3 mois\), rien n'a été prélevé aujourd'hui\./);
        expect(multi.text).not.toMatch(/premier mois est offert|paiements suivants/);
        const once = buildApprovalEmail({ nom: 'Ada', baseUrl: 'https://s', email: 'a@b.fr', amountCharged: 0, frequence: 'mensuel', promoLabel: '1er mois : 0 €' });
        expect(once.text).toMatch(/votre premier mois est offert/);
    });
});

describe('Nationalité « Hors UE » d’une ancienne inscription : à préciser avant la signature', () => {
    it('considérée comme manquante (le formulaire « informations du contrat » s’ouvre)', async () => {
        const { getContractLegalFields } = await import('../src/utils/contractLegalFields.js');
        const base = { prenom: 'Ada', nom: 'L', qualite: 'Gérant', dateNaissance: '1990-01-01', lieuNaissance: 'Paris', adressePerso: '1 rue X, 31000 Toulouse' };
        expect(getContractLegalFields({ company: 'ACME', extra_info: JSON.stringify({ ...base, nationalite: 'Hors UE' }) }).missing).toContain('nationalite');
        expect(getContractLegalFields({ company: 'ACME', extra_info: JSON.stringify({ ...base, nationalite: 'Autre (UE)' }) }).missing).toContain('nationalite');
        expect(getContractLegalFields({ company: 'ACME', extra_info: JSON.stringify({ ...base, nationalite: 'Marocaine' }) }).missing).not.toContain('nationalite');
    });
});
