// Règle de stockage des fichiers déposés : un PDF ne part JAMAIS sur Cloudinary (gardé en base),
// seules les images y vont, tout autre format est refusé avant l'envoi.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'node:fs';

const uploadFile = vi.fn();
vi.mock('../src/utils/cloudinary', () => ({ uploadFile: (...args) => uploadFile(...args) }));

import { storeDocumentFile, isAcceptedDocument, UnsupportedDocumentError, ACCEPTED_DOCUMENT_TYPES } from '../src/utils/documentFiles.js';

const pdf = new File(['%PDF-1.4 test'], 'Justificatif.PDF', { type: 'application/pdf' });
const pdfSansType = new File(['%PDF-1.4 test'], 'scan.pdf', { type: '' });
const png = new File(['png'], 'photo.png', { type: 'image/png' });
const heicSansType = new File(['heic'], 'IMG_0001.HEIC', { type: '' });

describe('storeDocumentFile', () => {
    beforeEach(() => {
        uploadFile.mockReset();
        uploadFile.mockResolvedValue({ secure_url: 'https://res.cloudinary.com/demo/image/upload/photo.png' });
    });

    it('PDF → data URL gardée en base, Cloudinary jamais appelé (même sans type déclaré)', async () => {
        await expect(storeDocumentFile(pdf, 'clients/1/Documents')).resolves.toMatch(/^data:application\/pdf;base64,/);
        await expect(storeDocumentFile(pdfSansType, 'kbis')).resolves.toMatch(/^data:/);
        expect(uploadFile).not.toHaveBeenCalled();
    });

    it('image → Cloudinary, dans le dossier demandé', async () => {
        await expect(storeDocumentFile(png, 'clients/1/Courriers')).resolves.toBe('https://res.cloudinary.com/demo/image/upload/photo.png');
        expect(uploadFile).toHaveBeenCalledWith(png, { folder: 'clients/1/Courriers' });
        await storeDocumentFile(heicSansType, 'kbis');
        expect(uploadFile).toHaveBeenCalledTimes(2);
    });

    it('Word, ZIP, SVG → refusés sans rien envoyer', async () => {
        for (const file of [
            new File(['x'], 'contrat.docx', { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }),
            new File(['x'], 'archive.zip', { type: 'application/zip' }),
            new File(['<svg/>'], 'logo.svg', { type: 'image/svg+xml' }),
        ]) {
            expect(isAcceptedDocument(file)).toBe(false);
            await expect(storeDocumentFile(file, 'x')).rejects.toBeInstanceOf(UnsupportedDocumentError);
        }
        expect(uploadFile).not.toHaveBeenCalled();
    });

    it('réponse Cloudinary sans adresse → erreur (jamais un document enregistré sans lien)', async () => {
        uploadFile.mockResolvedValueOnce({});
        await expect(storeDocumentFile(png, 'x')).rejects.toThrow(/sans adresse/);
    });

    it('les champs de dépôt n’acceptent que PDF et images', () => {
        expect(ACCEPTED_DOCUMENT_TYPES).toBe('application/pdf,.pdf,image/*');
    });
});

describe('aucun PDF envoyé sur Cloudinary dans le code des écrans', () => {
    const files = ['src/pages/EspaceClient/components/Docs.jsx', 'src/pages/Admin/components/DossierClient.jsx'];
    it.each(files)('%s n’appelle plus Cloudinary directement (tout passe par storeDocumentFile)', (file) => {
        const src = fs.readFileSync(file, 'utf8');
        expect(src).not.toMatch(/utils\/cloudinary/);
        expect(src).not.toMatch(/uploadFile\(/);
    });
    it('contrat et procuration signés : adresse locale, regénérée à chaque téléchargement', () => {
        const src = fs.readFileSync('src/pages/EspaceClient/components/Docs.jsx', 'utf8');
        expect(src).toMatch(/const finalUrl = '#local-signature';/);
        expect(src).toMatch(/const finalUrl = '#local-procuration';/);
    });
});
