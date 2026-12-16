/** Nettoyage du texte pour les PDF jsPDF (police standard WinAnsi), partagé navigateur + serveur. Déplacé tel quel depuis src/utils/pdfGenerator.js. */
/* eslint-disable no-control-regex -- \u0000 voulu : plage Latin-1 complète (code déplacé tel quel) */
/**
 * Nettoie une chaîne de caractères pour s'assurer qu'elle n'induit pas d'erreur d'encodage WinAnsi dans pdf-lib (comme les Emojis)
 */
/**
 * Lettres hors Latin-1 (police PDF standard) : translittérées au lieu d'être effacées. Avant, « Stanisław » devenait
 * « Stanisaw », « Ștefan » « tefan », et un nom en cyrillique disparaissait du contrat, de l'attestation et de la procuration.
 */
const CYRILLIC = { а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'i', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'kh', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'shch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'iu', я: 'ia', і: 'i', ї: 'i', є: 'ie', ґ: 'g' };
const SPECIAL_LETTERS = { ł: 'l', Ł: 'L', đ: 'd', Đ: 'D', ı: 'i', ħ: 'h', Ħ: 'H', ŀ: 'l', Ŀ: 'L', ſ: 's', ŋ: 'ng', Ŋ: 'Ng' };
const transliterate = (ch) => {
    if (SPECIAL_LETTERS[ch] !== undefined) return SPECIAL_LETTERS[ch];
    const lower = ch.toLowerCase();
    if (CYRILLIC[lower] !== undefined) {
        const latin = CYRILLIC[lower];
        return ch === lower ? latin : latin.charAt(0).toUpperCase() + latin.slice(1);
    }
    const base = ch.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    return base !== ch ? base : ch;
};

export const cleanForPdf = (str) => {
    if (!str) return '';
    return String(str)
        .replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, '') // Supprime les paires de surrogates (emojis)
        .replace(/[^\u0000-\u00FF\u0152\u0153\u20AC]/g, (ch) => (/\p{L}/u.test(ch) ? transliterate(ch) : ch)) // ł, ș, ő, cyrillique…
        .replace(/[’‘]/g, "'") // Remplace les apostrophes typographiques par des apostrophes droites
        .replace(/[“”]/g, '"') // Remplace les guillemets typographiques par des guillemets droits
        .split('')
        .filter(char => {
            const code = char.charCodeAt(0);
            return (code >= 32 && code <= 126) ||
                (code >= 160 && code <= 255) ||
                code === 8364 || // €
                code === 338 ||  // Œ
                code === 339;    // œ
        })
        .join('');
};
