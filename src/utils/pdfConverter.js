
import * as pdfjsLib from 'pdfjs-dist/build/pdf';
// Le worker est chargé à part (new Worker ci-dessous) : pas d'import statique, il doublait ~1,1 Mo dans le bundle.

// Configuration du moteur avec le worker importé directement
if (!pdfjsLib.GlobalWorkerOptions.workerSrc) {
    pdfjsLib.GlobalWorkerOptions.workerPort = new Worker(
        new URL('pdfjs-dist/build/pdf.worker.mjs', import.meta.url),
        { type: 'module' }
    );
}

/** Limites sûres des navigateurs : surface (Safari iOS ≈ 16,7 Mpx) et hauteur (Chrome/Firefox 32 767 px). */
export const MAX_CANVAS_PIXELS = 15_000_000;
export const MAX_CANVAS_HEIGHT = 15_000;

/**
 * Échelle de rendu adaptée au document : nette pour 1 ou 2 pages (jusqu'à 3×), réduite pour un long document afin que
 * l'image finale reste sous les limites des navigateurs (avant : échelle fixe 3 → au-delà de 3-4 pages, échec sur iPhone,
 * et le client lisait « Vérifiez votre connexion »).
 * @param {number} maxWidth1 largeur maximale des pages à l'échelle 1 (points PDF)
 * @param {number} sumHeight1 somme des hauteurs des pages à l'échelle 1
 */
export function adaptiveScale(maxWidth1, sumHeight1) {
    if (!(maxWidth1 > 0) || !(sumHeight1 > 0)) return 1;
    return Math.max(0.6, Math.min(3, MAX_CANVAS_HEIGHT / sumHeight1, Math.sqrt(MAX_CANVAS_PIXELS / (maxWidth1 * sumHeight1))));
}

/** Erreur de conversion d'un PDF (document trop long ou illisible) : à distinguer d'une coupure réseau. */
export class PdfConversionError extends Error {
    constructor(message) {
        super(message);
        this.name = 'PdfConversionError';
    }
}

export const convertPdfToPng = async (file) => {
    try {
        const arrayBuffer = await file.arrayBuffer();
        
        const loadingTask = pdfjsLib.getDocument({
            data: arrayBuffer,
            isEvalSupported: false
        });
        
        const pdf = await loadingTask.promise;
        const numPages = pdf.numPages;
        
        const pages = [];
        let totalHeight = 0;
        let maxWidth = 0;
        const gap = 60; // Espace entre les pages
        
        const loaded = [];
        let maxWidth1 = 0;
        let sumHeight1 = 0;
        for (let i = 1; i <= numPages; i++) {
            const page = await pdf.getPage(i);
            const v1 = page.getViewport({ scale: 1 });
            loaded.push(page);
            sumHeight1 += v1.height;
            if (v1.width > maxWidth1) maxWidth1 = v1.width;
        }
        const scale = adaptiveScale(maxWidth1 + 40, sumHeight1 + 20 * (numPages + 1));
        for (const page of loaded) {
            const viewport = page.getViewport({ scale });
            pages.push({ page, viewport });
            totalHeight += viewport.height;
            if (viewport.width > maxWidth) maxWidth = viewport.width;
        }

        // Ajouter de l'espace pour les marges/gaps
        totalHeight += gap * (numPages + 1);
        maxWidth += gap * 2;
        if (maxWidth * totalHeight > MAX_CANVAS_PIXELS * 1.1 || totalHeight > MAX_CANVAS_HEIGHT * 1.1) {
            throw new PdfConversionError('Document trop long pour être converti');
        }

        const canvas = document.createElement('canvas');
        canvas.width = Math.ceil(maxWidth);
        canvas.height = Math.ceil(totalHeight);
        const context = canvas.getContext('2d');
        if (!context) throw new PdfConversionError('Image trop grande pour ce navigateur');

        // Fond gris comme un vrai visualiseur PDF
        context.fillStyle = '#f1f5f9';
        context.fillRect(0, 0, canvas.width, canvas.height);

        let currentY = gap;
        for (const p of pages) {
            const tempCanvas = document.createElement('canvas');
            tempCanvas.width = p.viewport.width;
            tempCanvas.height = p.viewport.height;
            const tempCtx = tempCanvas.getContext('2d');
            
            // Lissage haute qualité pour le texte
            tempCtx.imageSmoothingEnabled = true;
            tempCtx.imageSmoothingQuality = 'high';

            await p.page.render({
                canvasContext: tempCtx,
                viewport: p.viewport
            }).promise;
            
            // Dessiner une ombre portée pour faire "feuille de papier"
            context.shadowColor = 'rgba(0, 0, 0, 0.1)';
            context.shadowBlur = 15;
            context.shadowOffsetX = 0;
            context.shadowOffsetY = 4;
            
            // Centrer horizontalement
            const x = (maxWidth - p.viewport.width) / 2;
            
            // Dessiner la page blanche (fond)
            context.fillStyle = '#ffffff';
            context.fillRect(x, currentY, p.viewport.width, p.viewport.height);
            
            // Enlever l'ombre pour le contenu
            context.shadowColor = 'transparent';
            
            // Dessiner le contenu de la page
            context.drawImage(tempCanvas, x, currentY);
            
            currentY += p.viewport.height + gap;
        }

        // JPEG de bonne qualité : bien plus léger qu'un PNG (un scan en PNG dépassait la taille d'envoi autorisée).
        return new Promise((resolve, reject) => {
            canvas.toBlob((blob) => {
                if (!blob) {
                    reject(new PdfConversionError("Erreur de rendu"));
                    return;
                }
                const imageFile = new File([blob], file.name.replace(/\.pdf$/i, '.jpg'), {
                    type: 'image/jpeg'
                });
                resolve(imageFile);
            }, 'image/jpeg', 0.85);
        });
    } catch (error) {
        console.error("PDF Converter Error:", error);
        if (error instanceof PdfConversionError) throw error;
        throw new PdfConversionError("Erreur conversion : " + error.message);
    }
};
