/**
 * Règle unique de stockage des fichiers déposés (espace client et admin) :
 * - PDF   → gardé chez nous (data URL enregistrée en base), JAMAIS envoyé sur Cloudinary ;
 * - image → Cloudinary (PNG, JPG, HEIC…) ;
 * - tout autre format (Word, ZIP, SVG…) → refusé avant l'envoi.
 * Les PDF signés (contrat, procuration) ne passent pas par ici : ils sont regénérés à chaque
 * téléchargement depuis la signature enregistrée (#local-signature / #local-procuration).
 */
import { uploadFile } from './cloudinary';

/** Valeur de l'attribut `accept` des champs de dépôt. */
export const ACCEPTED_DOCUMENT_TYPES = 'application/pdf,.pdf,image/*';

const IMAGE_EXTENSION = /\.(png|jpe?g|gif|webp|heic|heif|bmp|tiff?)$/i;

export const isPdfFile = (file) => file?.type === 'application/pdf' || /\.pdf$/i.test(file?.name || '');

export const isImageFile = (file) => {
    const type = String(file?.type || '').toLowerCase();
    if (type === 'image/svg+xml') return false;
    return type.startsWith('image/') || (!type && IMAGE_EXTENSION.test(file?.name || ''));
};

export const isAcceptedDocument = (file) => isPdfFile(file) || isImageFile(file);

export class UnsupportedDocumentError extends Error {
    constructor() {
        super('Format non accepté : PDF ou image uniquement');
        this.name = 'UnsupportedDocumentError';
    }
}

export const readAsDataUrl = (blob) => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
});

/**
 * Stocke un fichier déposé et renvoie son adresse :
 * `data:application/pdf;base64,…` pour un PDF, `https://res.cloudinary.com/…` pour une image.
 */
export async function storeDocumentFile(file, folder) {
    if (isPdfFile(file)) return readAsDataUrl(file);
    if (!isImageFile(file)) throw new UnsupportedDocumentError();
    const info = await uploadFile(file, { folder });
    if (!info?.secure_url) throw new Error('Cloudinary : réponse sans adresse de fichier');
    return info.secure_url;
}
