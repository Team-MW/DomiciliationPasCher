/**
 * Procuration postale (formulaire officiel La Poste « 776 PM ») : règles partagées client / serveur / admin.
 *
 * Audit du 10/12/2026 (point 1.5) : la signature sur le site NE SUFFIT PAS. Les conditions de La Poste (page 2
 * du formulaire) exigent que la procuration soit signée en présence d'un agent, avec une pièce d'identité
 * originale. Le parcours est donc : signer sur le site → imprimer → déposer au bureau de poste → cocher
 * « Déposée à La Poste » (`extra_info.procurationDepositedAt`, date posée par le serveur). Tant que ce n'est pas
 * fait, le client est relancé par email (cron quotidien).
 */
import { DOMICILIATION_ADDRESS } from './company.js';

/** Première relance : 7 jours après la signature ; puis toutes les 2 semaines ; 3 relances au maximum. */
export const PROCURATION_DEPOSIT_REMINDER_FIRST_DAYS = 7;
export const PROCURATION_DEPOSIT_REMINDER_GAP_DAYS = 14;
export const PROCURATION_DEPOSIT_REMINDER_MAX = 3;

/**
 * Marqueur posé dans procurationData à la signature depuis la mise en place de l'étape « dépôt à La Poste ».
 * Les clients qui ont signé AVANT n'ont jamais vu cette consigne (l'email de l'époque parlait d'une démarche en ligne) :
 * ils ne sont ni relancés ni remis « à faire » ; ils peuvent quand même cocher « déposée » s'ils le souhaitent.
 */
export const PROCURATION_DEPOSIT_FLOW = 'depot-la-poste';

/** Vrai si le client a signé avec le nouveau parcours et n'a pas encore déclaré le dépôt au guichet. */
export function procurationNeedsDeposit(extra = {}) {
    return procurationStatus(extra) === 'signed' && extra?.procurationData?.flow === PROCURATION_DEPOSIT_FLOW;
}

/** 'none' (pas signée) · 'signed' (signée, à déposer à La Poste) · 'deposited' (déposée, démarche terminée). */
export function procurationStatus(extra = {}) {
    if (!extra || !extra.procurationSigned) return 'none';
    return extra.procurationDepositedAt ? 'deposited' : 'signed';
}

export const onlyDigits = (value) => String(value ?? '').replace(/\D/g, '');

/** SIRET : 14 chiffres, SIREN : 9 chiffres. Les espaces de présentation sont tolérés. */
export function isValidSiret(value) {
    return /^\d{14}$/.test(onlyDigits(value));
}
export function sirenFromSiret(value) {
    const digits = onlyDigits(value);
    return digits.length >= 9 ? digits.slice(0, 9) : '';
}

/** Date au format ISO (AAAA-MM-JJ) → JJ/MM/AAAA ; une valeur déjà en JJ/MM/AAAA est rendue telle quelle. */
export function formatDateFr(value) {
    const s = String(value ?? '').trim();
    const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (iso) return `${iso[3]}/${iso[2]}/${iso[1]}`;
    return s;
}

/** AAAA-MM-JJ du jour (fuseau du navigateur / serveur), pour l'attribut `max` des champs date. */
export function todayIso(now = new Date()) {
    const d = new Date(now.getTime() - now.getTimezoneOffset() * 60000);
    return d.toISOString().slice(0, 10);
}

/** Vrai si la date (AAAA-MM-JJ) est postérieure à aujourd'hui ou illisible. */
export function isFutureOrInvalidDate(value, now = new Date()) {
    const s = String(value ?? '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return true;
    const t = Date.parse(`${s}T00:00:00Z`);
    if (!Number.isFinite(t)) return true;
    if (s < '1900-01-01') return true;
    return s > todayIso(now);
}

/**
 * Adresse de distribution du client = l'adresse de domiciliation (c'est là que La Poste distribue son courrier).
 * Clés = cases du formulaire officiel (point de remise, complément, voie, lieu-dit, code postal + ville).
 */
export function domiciliationDistributionAddress() {
    return {
        pointRemise: '',
        complementAdresse: DOMICILIATION_ADDRESS.building,
        adresseVoie: DOMICILIATION_ADDRESS.street,
        lieuDit: '',
        codePostalVille: `${DOMICILIATION_ADDRESS.postalCode} ${DOMICILIATION_ADDRESS.city}`,
    };
}

/**
 * Formulaire prérempli avec ce qu'on sait déjà du client (date et lieu de naissance saisis à l'inscription,
 * SIREN/SIRET de l'inscription) ; l'adresse de distribution est toujours celle de la domiciliation.
 */
export function defaultProcurationForm(extra = {}, clientData = {}) {
    // Premier numéro exploitable (un « en cours » saisi à la main ne doit pas masquer un vrai SIRET connu ailleurs).
    const known = [extra.siret, clientData.siret, extra.siren].map(onlyDigits).find((d) => d.length === 14 || d.length === 9) || '';
    return {
        dateNaissance: extra.dateNaissance || '',
        lieuNaissance: extra.lieuNaissance || '',
        typePiece: "Carte d'Identité",
        numeroPiece: '',
        dateDelivrance: '',
        autoriteDelivrance: '',
        siret: known.length === 14 ? known : '',
        siren: known.length >= 9 ? known.slice(0, 9) : '',
        ...domiciliationDistributionAddress(),
    };
}

/**
 * Erreurs du formulaire, par champ, sous forme de codes ('required' | 'future' | 'siret' | 'adult') à traduire.
 * Le Kbis étant exigé avant la procuration, la société existe toujours : le SIRET (14 chiffres) est obligatoire.
 */
export function validateProcurationForm(form = {}, now = new Date()) {
    const errors = {};
    const text = (k) => String(form[k] ?? '').trim();
    if (!text('numeroPiece')) errors.numeroPiece = 'required';
    if (!text('dateDelivrance')) errors.dateDelivrance = 'required';
    else if (isFutureOrInvalidDate(text('dateDelivrance'), now)) errors.dateDelivrance = 'future';
    if (!text('autoriteDelivrance')) errors.autoriteDelivrance = 'required';
    if (!text('siret')) errors.siret = 'required';
    else if (!isValidSiret(text('siret'))) errors.siret = 'siret';
    if (!text('dateNaissance')) errors.dateNaissance = 'required';
    else if (isFutureOrInvalidDate(text('dateNaissance'), now)) errors.dateNaissance = 'future';
    if (!text('lieuNaissance')) errors.lieuNaissance = 'required';
    return errors;
}

/** Données normalisées enregistrées avec la signature (SIRET sans espaces, SIREN déduit, adresse de domiciliation). */
export function normalizeProcurationData(form = {}) {
    const siret = onlyDigits(form.siret);
    return {
        ...form,
        siret,
        siren: sirenFromSiret(siret) || onlyDigits(form.siren),
        numeroPiece: String(form.numeroPiece ?? '').trim(),
        autoriteDelivrance: String(form.autoriteDelivrance ?? '').trim(),
        lieuNaissance: String(form.lieuNaissance ?? '').trim(),
        ...domiciliationDistributionAddress(),
        flow: PROCURATION_DEPOSIT_FLOW,
    };
}

/**
 * Relance « déposez votre procuration à La Poste » due aujourd'hui ?
 * @param {object} extra extra_info du client
 * @param {(from: string|Date, to?: Date) => number} daysBetween jours calendaires (Paris) entre deux dates
 */
export function procurationDepositReminderDue(extra = {}, now = new Date(), daysBetween) {
    if (!procurationNeedsDeposit(extra) || !extra.procurationSignedAt) return false;
    const sent = Array.isArray(extra.dpc_procuration_reminders) ? extra.dpc_procuration_reminders : [];
    if (sent.length >= PROCURATION_DEPOSIT_REMINDER_MAX) return false;
    const sinceSigned = daysBetween(extra.procurationSignedAt, now);
    if (!Number.isFinite(sinceSigned) || sinceSigned < PROCURATION_DEPOSIT_REMINDER_FIRST_DAYS) return false;
    const last = sent[sent.length - 1];
    if (last) {
        const sinceLast = daysBetween(last, now);
        if (!Number.isFinite(sinceLast) || sinceLast < PROCURATION_DEPOSIT_REMINDER_GAP_DAYS) return false;
    }
    return true;
}
