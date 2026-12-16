/**
 * Dates lues en base. PlanetScale renvoie une colonne DATETIME sous forme de texte « AAAA-MM-JJ HH:MM:SS » en UTC, sans
 * fuseau : `new Date()` la lisait comme une heure LOCALE (preuve de signature affichée 1 à 2 h trop tôt, ou « Invalid Date »
 * sur certains navigateurs). On la convertit en ISO UTC explicite.
 */
export function sqlUtcToIso(value, fallback = new Date()) {
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? fallback.toISOString() : value.toISOString();
    const s = String(value ?? '').trim();
    if (!s) return fallback.toISOString();
    const iso = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s) ? `${s.replace(' ', 'T')}Z` : s;
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? fallback.toISOString() : d.toISOString();
}
