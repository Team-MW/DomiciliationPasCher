/**
 * cleanForPdf déplacé dans shared/pdfText.js (contrat généré aussi côté serveur pour Firma) : pdfGenerator.js (verrouillé) le
 * ré-exporte. Les deux chemins d'import doivent donner exactement le même nettoyage qu'avant.
 */
import { describe, it, expect } from 'vitest';
import { cleanForPdf as sharedClean } from '../shared/pdfText.js';
import { cleanForPdf as generatorClean } from '../src/utils/pdfGenerator.js';

const CORPUS = [
    'Ada Lovelace 🚀 société', '😀', 'l’adresse « Toulouse » “guillemets” ‘simples’', '28,80 € HT', 'Œuvre et cœur',
    'Привет Мир', 'Щука Ёлка Юлия Ія', 'Stanisław Łódź', 'Ștefan Țară', 'Erdős Győr', 'đ Đ ı ħ ŀ ſ ŋ Ŋ',
    'tab\there\nnewline\r\n', 'tiret – long — moyen', 'point · médian', '', '   ', 0, 42, 3.14, null, undefined, false, true,
    'àâäéèêëîïôöùûüç ÀÂÉÈÊËÎÏÔÙÛÜÇ ñ ß ø å æ', '中文 العربية עברית', 'Ǆ ǅ ǆ ǈ',
];

describe('cleanForPdf partagé (shared/pdfText.js)', () => {
    it('pdfGenerator.js ré-exporte la fonction partagée (même fonction, pas une copie)', () => {
        expect(generatorClean).toBe(sharedClean);
    });

    it('résultats identiques par les deux chemins sur tout le corpus', () => {
        for (const value of CORPUS) expect(generatorClean(value), String(value)).toBe(sharedClean(value));
    });

    it('comportement d’origine conservé (translittération, typographie, émojis, valeurs vides)', () => {
        expect(sharedClean('Stanisław Łódź')).toBe('Stanislaw Lódz'); // ó est en Latin-1 : conservé
        expect(sharedClean('Ștefan Țară')).toBe('Stefan Tara');
        expect(sharedClean('Erdős Győr')).toBe('Erdos Gyor');
        expect(sharedClean('Привет Мир')).toBe('Privet Mir');
        expect(sharedClean('Щука Ёлка Юлия')).toBe('Shchuka Elka Iuliia');
        expect(sharedClean('Ada 🚀 Lovelace')).toBe('Ada  Lovelace');
        expect(sharedClean('l’adresse “ici”')).toBe('l\'adresse "ici"');
        expect(sharedClean('28,80 € Œœ')).toBe('28,80 € Œœ');
        expect(sharedClean('tab\there\nnewline')).toBe('tabherenewline');
        expect(sharedClean('tiret – long')).toBe('tiret  long');
        expect(sharedClean('中文')).toBe('');
        expect(sharedClean(null)).toBe('');
        expect(sharedClean(undefined)).toBe('');
        expect(sharedClean(0)).toBe('');
        expect(sharedClean(42)).toBe('42');
    });
});
