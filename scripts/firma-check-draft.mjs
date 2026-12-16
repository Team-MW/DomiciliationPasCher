#!/usr/bin/env node
/**
 * Contrôle à coût nul de la signature Firma avec le VRAI service (clé de TEST uniquement) :
 * le PDF du contrat généré par le serveur + le corps de la demande sont-ils acceptés, et les champs bien placés ?
 *
 *   node scripts/firma-check-draft.mjs
 *
 * - Crée un BROUILLON (jamais envoyé : aucun email, aucun crédit), lit les champs placés, puis le SUPPRIME (toujours).
 * - Client fictif, aucune base de données. N'affiche ni clé, ni identifiant, ni nom : seulement des nombres et positions.
 * - Refuse de tourner si FIRMA_API_KEY (.env.local) n'est pas une clé de test (firma_test_…). FIRMA_API_KEY_LIVE n'est jamais lue.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(ROOT); // readServerEnv lit .env.local dans le dossier courant

const { readServerEnv } = await import('../api/_env.js');
const { createFirmaClient, buildSigningRequestBody } = await import('../api/_firma.js');
const { generateFirmaContractPdf } = await import('../api/_contract-pdf.js');
const { FIRMA_FIELD_SIZE, mmToPctX, mmToPctY } = await import('../shared/firmaContract.js');
const { getContractLegalFields } = await import('../src/utils/contractLegalFields.js');
const { analysePdf } = await import('../tests/helpers/firmaMock.js');

const key = readServerEnv('FIRMA_API_KEY');
if (!key || !key.startsWith('firma_test_')) {
    console.error('Refus : FIRMA_API_KEY (.env.local) doit être une clé de TEST Firma (firma_test_…). Rien n’a été envoyé.');
    process.exit(1);
}
const client = createFirmaClient({ apiKey: key });

const today = new Date().toISOString().slice(0, 10);
const BASE_EXTRA = {
    prenom: 'Ada', nom: 'Test', nomSociete: 'ADA TEST SAS', siren: '123456789', villeRcs: 'Toulouse', formeJuridique: 'SAS', qualite: 'Présidente',
    dateNaissance: '1990-05-12', lieuNaissance: 'Toulouse', nationalite: 'Française', adressePerso: '12 rue de l’Essai, 31000 Toulouse',
    offre: 'confort', frequence: 'mensuel', grille_tarifaire: '2026-11', payment_status: 'paid',
};
const QUESTIONS = { docsComptablesLieu: 'expert_comptable', docsComptablesCabinet: 'Cabinet Dupont', docsComptablesAdresse: '4 place du Capitole, 31000 Toulouse', lieuxActivite: ['en_ligne'] };
const SCENARIOS = [
    { name: 'sans Annexe 2', extra: BASE_EXTRA, signatures: 2 },
    { name: 'avec Annexe 2 (questions de la société)', extra: { ...BASE_EXTRA, ...QUESTIONS }, signatures: 3 },
];

const round = (n) => Math.round(Number(n) * 100) / 100;
const pctToMm = (pct) => round((pct / 100) * 297);

/** Lignes de base (en % depuis le haut de la page) du nom du client écrit à x = 110 mm, page par page. */
function nameBaselines(pdf, name) {
    const targetX = 110 * (72 / 25.4);
    return pdf.pages.map((page) => {
        const found = [];
        for (const m of page.text.matchAll(/([-\d.]+)\s+([-\d.]+)\s+Td\s*\(((?:\\.|[^\\)])*)\)\s*Tj/g)) {
            if (m[3] === name && Math.abs(Number(m[1]) - targetX) < 1) found.push(round(((page.height - Number(m[2])) / page.height) * 100));
        }
        return found;
    });
}

let failures = 0;
const check = (ok, label) => {
    if (!ok) failures += 1;
    console.log(`  ${ok ? 'OK    ' : 'ÉCHEC '} ${label}`);
};

for (const scenario of SCENARIOS) {
    const row = { id: 'check_firma', name: 'Ada Test', email: 'ada.test@example.com', company: 'ADA TEST SAS', plan: 'scan-plus', since: today, status: 'actif', extra_info: JSON.stringify(scenario.extra) };
    const pdf = generateFirmaContractPdf(row, scenario.extra);
    console.log(`\n[${scenario.name}] PDF serveur : ${pdf.layout.pageCount} pages, ${Math.round(pdf.bytes.length / 1024)} Ko, base64 ${pdf.base64.length} caractères`);
    const body = buildSigningRequestBody({ pdfBase64: pdf.base64, clientRow: row, extra: scenario.extra, layout: pdf.layout, withSeal: false });
    let draftId = null;
    try {
        let draft;
        try {
            draft = await client.createDraft(body);
        } catch (err) {
            const detail = String(err?.detail || '');
            check(false, `brouillon refusé par Firma : ${err?.status ?? ''} ${err?.code || ''} ${detail}`.trim());
            if (/anchor tag not found/i.test(detail)) console.log('  → Firma ne trouve pas un repère : cause probable, la police de 2 pt des repères invisibles (paquet A, à signaler).');
            continue;
        }
        draftId = draft.id;
        check(Boolean(draftId) && draft.recipients.length === 1, `brouillon accepté (1 signataire, statut « draft », jamais envoyé)`);
        const echoed = draft.settings || {};
        check(['send_signing_email', 'send_finish_email', 'send_expiration_email', 'send_cancellation_email'].every((k) => echoed[k] === false) && echoed.require_otp_verification !== true,
            'réglages renvoyés : 4 emails Firma coupés, pas d’OTP');

        const fields = await client.getFields(draftId);
        const typeOf = (f) => f.type || f.field_type;
        const initials = fields.filter((f) => typeOf(f) === 'initial' || typeOf(f) === 'initials');
        const signatures = fields.filter((f) => typeOf(f) === 'signature').sort((a, b) => a.page_number - b.page_number);
        const pages = [...new Set(initials.map((f) => f.page_number))].sort((a, b) => a - b);
        check(initials.length === pdf.layout.pageCount && pages.length === pdf.layout.pageCount, `paraphes : ${initials.length} champs sur ${pages.length} pages (attendu : 1 par page, ${pdf.layout.pageCount} pages)`);
        const ini = initials[0]?.position;
        if (ini) {
            console.log(`         paraphe (p${initials[0].page_number}) : x=${round(ini.x)} % y=${round(ini.y)} % l=${round(ini.width)} h=${round(ini.height)} ; prévu x=${mmToPctX(158)} % y=${mmToPctY(272)} %`);
            check(Math.abs(ini.x - mmToPctX(158)) < 0.5 && Math.abs(ini.y - mmToPctY(272)) < 0.5 && ini.y + ini.height <= 100, 'paraphe à la position prévue (158 mm ; 272 mm), dans la page');
        }
        check(signatures.length === scenario.signatures, `signatures : ${signatures.length} placées (attendu ${scenario.signatures})`);

        const analysed = analysePdf(pdf.bytes);
        const legal = getContractLegalFields(row);
        const baselines = nameBaselines(analysed, legal.cName);
        for (const sig of signatures) {
            const p = sig.position || {};
            const above = (baselines[sig.page_number - 1] || []).filter((b) => b <= p.y + 0.01).sort((a, b) => b - a)[0];
            const gapMm = above === undefined ? null : round(pctToMm(p.y - above));
            console.log(`         signature p${sig.page_number} : x=${round(p.x)} % y=${round(p.y)} % l=${round(p.width)} h=${round(p.height)} ; nom du client au-dessus à ${above ?? '?'} % (écart ${gapMm ?? '?'} mm) ; bas du cadre ${pctToMm(p.y + p.height)} mm`);
            check(Math.abs(p.x - mmToPctX(110)) < 0.5, `signature p${sig.page_number} : x ≈ ${mmToPctX(110)} %`);
            check(gapMm !== null && gapMm >= 5 - 0.1, `signature p${sig.page_number} : cadre ≥ 5 mm sous la ligne du nom (pas de chevauchement)`);
            check(p.width === FIRMA_FIELD_SIZE.signature.width && p.height === FIRMA_FIELD_SIZE.signature.height && pctToMm(p.y + p.height) <= 270.5, `signature p${sig.page_number} : taille ${FIRMA_FIELD_SIZE.signature.width} × ${FIRMA_FIELD_SIZE.signature.height} %, au-dessus de la zone des paraphes`);
        }
        const seal = pdf.layout.sealField;
        const main = signatures.find((s) => s.page_number === seal.page_number);
        console.log(`         sceau prévu (non envoyé : brouillon sans sceau) : p${seal.page_number} x=${seal.position.x} % y=${seal.position.y} % l=${seal.position.width} h=${seal.position.height}`);
        check(Boolean(main) && Math.abs(main.position.y - seal.position.y) < 0.5, 'sceau prévu à la hauteur de la signature principale du client (même page)');
    } catch (err) {
        check(false, `erreur inattendue : ${err?.status ?? ''} ${err?.code || err?.message || err}`);
    } finally {
        if (draftId) {
            try {
                await client.deleteDraft(draftId);
                console.log('  OK     brouillon supprimé');
            } catch (err) {
                failures += 1;
                console.log(`  ÉCHEC  brouillon NON supprimé (${err?.status ?? ''} ${err?.code || ''}) : le supprimer dans le tableau de bord Firma`);
            }
        }
    }
}

console.log(failures ? `\n${failures} contrôle(s) en échec.` : '\nTous les contrôles sont bons.');
process.exit(failures ? 1 : 0);
