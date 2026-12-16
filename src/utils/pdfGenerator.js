import logoUrl from '../assets/DomiciliationPasCher-Logo.png';
import { parseExtraInfo, resolvePersonalAddress } from './contractLegalFields';
import { appAlert } from '../components/AppDialog/dialogApi';
import { DOMICILIATION_ADDRESS, COMPANY_SIRET } from '../../shared/company.js';
import { domiciliationDistributionAddress } from '../../shared/procuration.js';
import { cleanForPdf } from '../../shared/pdfText.js';
export { cleanForPdf };

/** Dénomination légale du domiciliataire (identique au contrat) : l'attestation ne nomme plus « la société DOMICILIATION PAS CHER ». */
const COMPANY_LEGAL_NAME = 'CASSIN LUDOVIC, SAS';
const COMPANY_SIREN_SPACED = String(COMPANY_SIRET).slice(0, 9).replace(/(\d{3})(\d{3})(\d{3})/, '$1 $2 $3');

/**
 * Extrait de manière sécurisée les informations supplémentaires du client
 */
export const getClientExtraInfo = (clientData) => {
    return parseExtraInfo(clientData?.extra_info);
};

/**
 * Calcule le tarif de l'abonnement en fonction du forfait du client
 */
export const getPlanTariff = (plan) => {
    const p = (plan || '').toLowerCase();
    // Les prix affichés sont HT. Le TTC = HT × 1.20 (TVA 20%)
    if (p.includes('scan')) return { ht: 24, ttc: (24 * 1.2).toFixed(2), tva: (24 * 0.2).toFixed(2), name: 'Scan+' };
    if (p.includes('physique') || p.includes('reexpedition')) return { ht: 38, ttc: (38 * 1.2).toFixed(2), tva: (38 * 0.2).toFixed(2), name: 'Physique+' };
    return { ht: 20, ttc: (20 * 1.2).toFixed(2), tva: (20 * 0.2).toFixed(2), name: 'Essentiel' };
};

/**
 * Génère l'Attestation de Domiciliation officielle au format PDF
 */
export const generateAttestationPdf = async (clientData) => {
    try {
        const { default: jsPDF } = await import('jspdf');
        const doc = new jsPDF({
            orientation: 'portrait',
            unit: 'mm',
            format: 'a4',
            compress: true
        });

        const extra = getClientExtraInfo(clientData);
        const planDetails = getPlanTariff(clientData.plan);

        // Coordonnées et dates
        const rawDate = clientData.since || new Date().toISOString().split('T')[0];
        const dateSignature = new Date(rawDate).toLocaleDateString('fr-FR', {
            day: 'numeric',
            month: 'long',
            year: 'numeric'
        });
        const dateDuJour = new Date().toLocaleDateString('fr-FR', {
            day: 'numeric',
            month: 'long',
            year: 'numeric'
        });

        const clientName = cleanForPdf(extra.nom ? `${extra.prenom} ${extra.nom}` : (clientData.name || 'Le Dirigeant'));
        const companyName = cleanForPdf(String(clientData.company || extra.nomSociete || 'Société en cours de constitution'));
        const formeJuridique = cleanForPdf(extra.formeJuridique || 'EI / Société');
        // Statut RÉEL de la société (audit du 10/12/2026) : SIREN s'il existe ; « en cours de constitution » seulement pour une
        // création ; sinon immatriculation à communiquer (société existante dont le numéro n'a pas encore été fourni).
        const sirenDigits = String(extra.siren || extra.siret || clientData.siren || clientData.siret || '').replace(/\D/g, '').slice(0, 9);
        const isCreation = /creation|création/i.test(String(extra.typeProjet || ''));
        const sirenText = cleanForPdf(sirenDigits.length === 9
            ? `immatriculée, SIREN ${sirenDigits.replace(/(\d{3})(\d{3})(\d{3})/, '$1 $2 $3')}`
            : (isCreation ? 'société en cours de constitution' : 'société existante, numéro SIREN à communiquer'));
        const representativeRole = cleanForPdf(extra.qualite ? `, ${extra.qualite}` : '');
        const clientAddress = cleanForPdf(resolvePersonalAddress(clientData, extra) || "Adresse personnelle non renseignée");
        const clientActivity = cleanForPdf(extra.activite || "Activités de services et de conseil");

        const buildPdf = (imgData = null) => {
            // -- FOND & BORDURE DÉCORATIVE --
            doc.setDrawColor(226, 232, 240); // slate-200
            doc.setLineWidth(0.5);
            doc.rect(8, 8, 194, 281); // Cadre général premium

            // -- EN-TÊTE --
            if (imgData) {
                try {
                    doc.addImage(imgData, 'PNG', 15, 15, 45, 15);
                } catch (e) {
                    console.error("Erreur addImage logo PNG dans Attestation", e);
                }
            }

            // Émetteur à droite
            doc.setFont("helvetica", "normal");
            doc.setFontSize(8);
            doc.setTextColor(100, 116, 139); // slate-500
            doc.text('DOMICILIATION PAS CHER', 135, 18);
            doc.text(DOMICILIATION_ADDRESS.street, 135, 22);
            doc.text(`${DOMICILIATION_ADDRESS.building} - ${DOMICILIATION_ADDRESS.postalCode} ${DOMICILIATION_ADDRESS.city}`, 135, 26);
            doc.text('Agrément Préfectoral : AG/DOM/2026/06', 135, 30);
            doc.text('contact@domiciliation-pas-cher.com', 135, 34);

            // Ligne séparatrice
            doc.setDrawColor(203, 213, 225); // slate-300
            doc.line(15, 40, 195, 40);

            // -- TITRE PRINCIPAL --
            doc.setFont("helvetica", "bold");
            doc.setFontSize(18);
            doc.setTextColor(15, 23, 42); // slate-900
            doc.text("ATTESTATION DE DOMICILIATION", 105, 55, { align: 'center' });

            doc.setFont("helvetica", "italic");
            doc.setFontSize(9);
            doc.setTextColor(71, 85, 105); // slate-600
            doc.text("Délivrée conformément aux articles L123-11-2 et suivants et R123-166-1 et suivants du Code de commerce", 105, 61, { align: 'center' });

            // -- CORPS DE L'ATTESTATION --
            doc.setFont("helvetica", "normal");
            doc.setFontSize(11);
            doc.setTextColor(30, 41, 59); // slate-800

            let currentY = 75;

            // Paragraphe d'introduction
            const textIntro = `Nous soussignés, ${COMPANY_LEGAL_NAME}, exerçant sous le nom commercial Domiciliation Pas Cher, immatriculée au RCS de Toulouse sous le numéro ${COMPANY_SIREN_SPACED}, titulaire de l'Agrément Préfectoral de Domiciliation Commerciale n° AG/DOM/2026/06 délivré par la Préfecture de la Haute-Garonne, représentée par Ludovic CASSIN, Président, certifions par la présente accorder la domiciliation juridique et administrative à :`;
            const splitIntro = doc.splitTextToSize(textIntro, 175);
            doc.text(splitIntro, 15, currentY);
            currentY += splitIntro.length * 5.5 + 8;

            // Encadré de la société domiciliée
            doc.setFillColor(248, 250, 252); // slate-50
            doc.setDrawColor(226, 232, 240);
            doc.roundedRect(15, currentY, 180, 48, 3, 3, 'FD');

            doc.setFont("helvetica", "bold");
            doc.setFontSize(13);
            doc.setTextColor(15, 23, 42);
            doc.text(companyName, 22, currentY + 8);

            doc.setFont("helvetica", "normal");
            doc.setFontSize(10);
            doc.setTextColor(71, 85, 105);
            doc.text(`Forme juridique : ${formeJuridique}`, 22, currentY + 16);
            doc.text(`Statut d'immatriculation : ${sirenText}`, 22, currentY + 22);
            doc.text(`Représentant légal : ${clientName}${representativeRole}`, 22, currentY + 28);

            const splitAddressPerso = doc.splitTextToSize(`Adresse personnelle du représentant légal : ${clientAddress}`, 165);
            doc.text(splitAddressPerso, 22, currentY + 34);

            currentY += 58;

            // Adresse de domiciliation
            doc.setFont("helvetica", "normal");
            doc.setFontSize(11);
            doc.setTextColor(30, 41, 59);
            doc.text("L'adresse officielle du siège social de l'entreprise est ainsi fixée à :", 15, currentY);
            currentY += 8;

            doc.setFillColor(239, 246, 255); // blue-50
            doc.setDrawColor(191, 219, 254); // blue-200
            doc.roundedRect(15, currentY, 180, 20, 2, 2, 'FD');

            doc.setFont("helvetica", "bold");
            doc.setFontSize(12);
            doc.setTextColor(30, 64, 175); // blue-800
            doc.text(`${DOMICILIATION_ADDRESS.street}, ${DOMICILIATION_ADDRESS.building}`.toUpperCase(), 105, currentY + 8, { align: 'center' });
            doc.text("31100 TOULOUSE, FRANCE", 105, currentY + 14, { align: 'center' });

            currentY += 27;

            // Paragraphe de conclusion
            doc.setFont("helvetica", "normal");
            doc.setFontSize(11);
            doc.setTextColor(30, 41, 59);

            const textConcl = `Cette domiciliation est accordée pour l'exercice de son activité de « ${clientActivity} », dans le cadre du contrat de domiciliation commerciale conclu le ${dateSignature} pour une durée initiale de trois (3) mois, renouvelable par tacite reconduction.`;
            const splitConcl = doc.splitTextToSize(textConcl, 175);
            doc.text(splitConcl, 15, currentY);
            currentY += splitConcl.length * 5.5 + 8;

            // Date de délivrance
            doc.setFont("helvetica", "normal");
            doc.text(`Fait à Toulouse, le ${dateDuJour}`, 15, currentY);
            currentY += 11;

            // -- SIGNATURES et TAMPON --
            // Cadre signature
            doc.setFont("helvetica", "bold");
            doc.setFontSize(11);
            doc.text("Pour le Domiciliataire", 130, currentY);
            doc.setFont("helvetica", "normal");
            doc.setFontSize(9);
            doc.text("Ludovic CASSIN, Président", 130, currentY + 5);

            // Signature du Domiciliataire : nom du représentant, qualité, société (plus de simple tampon anonyme)
            doc.setFont("times", "italic");
            doc.setFontSize(20);
            doc.setTextColor(15, 23, 90);
            doc.text("Ludovic Cassin", 132, currentY + 15);
            doc.setDrawColor(37, 99, 235); // blue-600
            doc.setLineWidth(0.4);
            doc.line(130, currentY + 18, 190, currentY + 18);
            doc.setFont("helvetica", "normal");
            doc.setFontSize(8);
            doc.setTextColor(71, 85, 105);
            doc.text(`${COMPANY_LEGAL_NAME} (Domiciliation Pas Cher)`, 130, currentY + 22.5);
            doc.text("Agrément préfectoral AG/DOM/2026/06", 130, currentY + 26.5);

            // Pied de page
            doc.setFont("helvetica", "normal");
            doc.setFontSize(8);
            doc.setTextColor(148, 163, 184); // slate-400
            doc.text(`${COMPANY_LEGAL_NAME} (Domiciliation Pas Cher) - SIREN ${COMPANY_SIREN_SPACED} - RCS Toulouse - Agrément Préfectoral AG/DOM/2026/06`, 105, 280, { align: 'center' });
            doc.text("Document officiel généré automatiquement. Pour faire valoir ce que de droit.", 105, 284, { align: 'center' });

            doc.save(`Attestation_Domiciliation_${companyName.replace(/[^a-zA-Z0-9]/g, '_')}.pdf`);
        };

        const img = new Image();
        img.src = logoUrl;
        img.onload = () => {
            buildPdf(img);
        };
        img.onerror = () => {
            console.error("Erreur de chargement du logo pour Attestation");
            buildPdf(null);
        };

    } catch (err) {
        console.error("Erreur génération Attestation PDF :", err);
        appAlert("Erreur lors de la génération de l'attestation.");
    }
};

/**
 * Génère le Contrat de Domiciliation Commerciale au format PDF (2 pages)
 */
export const generateContratPdf = async (clientData) => {
    try {
        const { default: jsPDF } = await import('jspdf');
        const doc = new jsPDF({
            orientation: 'portrait',
            unit: 'mm',
            format: 'a4',
            compress: true
        });

        const extra = getClientExtraInfo(clientData);
        const planDetails = getPlanTariff(clientData.plan);

        const rawDate = clientData.since || new Date().toISOString().split('T')[0];
        const dateDebut = new Date(rawDate).toLocaleDateString('fr-FR', {
            day: 'numeric',
            month: 'long',
            year: 'numeric'
        });

        const clientName = cleanForPdf(extra.nom ? `${extra.prenom} ${extra.nom}` : (clientData.name || 'Le Dirigeant'));
        const companyName = cleanForPdf(String(clientData.company || extra.nomSociete || 'Société en cours de constitution'));
        const formeJuridique = cleanForPdf(extra.formeJuridique || 'EI / Société');
        const sirenText = cleanForPdf(extra.siren ? `SIREN ${extra.siren}` : 'en cours de constitution');
        const clientAddress = cleanForPdf(resolvePersonalAddress(clientData, extra) || "Adresse personnelle non renseignée");
        const clientActivity = cleanForPdf(extra.activite || "Activités de services et de conseil");
        const isAnnuel = extra.frequence === 'annuel';

        const buildPdf = async (imgData = null) => {
            const { buildContractContent } = await import('./contractBuilder');
            buildContractContent(doc, clientData, extra, planDetails, false, null, dateDebut, dateDebut, imgData);
            doc.save(`Contrat_Domiciliation_${companyName.replace(/[^a-zA-Z0-9]/g, '_')}.pdf`);
        };

        const img = new Image();
        img.src = logoUrl;
        img.onload = () => {
            buildPdf(img);
        };
        img.onerror = () => {
            console.error("Erreur de chargement du logo pour Contrat");
            buildPdf(null);
        };

    } catch (err) {
        console.error("Erreur génération Contrat PDF :", err);
        appAlert("Erreur lors de la génération du contrat.");
    }
};

/**
 * Génère le Contrat signé sous forme de Blob (pour upload Cloudinary).
 * Intègre la signature du client et un bandeau de certification.
 * @param {Object} clientData  - Données du client
 * @param {string} signatureDataUrl - Data URL base64 de la signature
 * @returns {Promise<Blob>}
 */
export const generateSignedContratBlob = (clientData, signatureDataUrl, signProof = null) => {
    return new Promise(async (resolve, reject) => {
        try {
            const { default: jsPDF } = await import('jspdf');
            const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4', compress: true });

            const extra = getClientExtraInfo(clientData);
            const planDetails = getPlanTariff(clientData.plan);

            const rawDate = clientData.since || new Date().toISOString().split('T')[0];
            const dateDebut = new Date(rawDate).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' });
            const signedNow = new Date();
            const signedAtDate = signedNow.toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' });
            const signedAtTime = signedNow.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });

            const clientName = cleanForPdf(extra.nom ? `${extra.prenom} ${extra.nom}` : (clientData.name || 'Le Dirigeant'));
            const companyName = cleanForPdf(String(clientData.company || extra.nomSociete || 'Société en cours de constitution'));
            const formeJuridique = cleanForPdf(extra.formeJuridique || 'EI / Société');
            const sirenText = cleanForPdf(extra.siren ? `SIREN ${extra.siren}` : 'en cours de constitution');
            const clientAddress = cleanForPdf(resolvePersonalAddress(clientData, extra) || 'Adresse personnelle non renseignée');
            const isAnnuel = extra.frequence === 'annuel';

            const buildPdf = async (logoImg, sigImg) => {
                const { buildContractContent } = await import('./contractBuilder');
                buildContractContent(doc, clientData, extra, planDetails, true, sigImg, dateDebut, signedAtDate, logoImg, signProof);

                const dataUrl = doc.output('datauristring');
                const arr = dataUrl.split(',');
                const mime = arr[0].match(/:(.*?);/)[1];
                const bstr = atob(arr[1]);
                let n = bstr.length;
                const u8arr = new Uint8Array(n);
                while (n--) {
                    u8arr[n] = bstr.charCodeAt(n);
                }
                return new Blob([u8arr], { type: mime });
            };


            // Charger les images en parallèle
            const loadImg = (src) => new Promise((res) => {
                if (!src) return res(null);
                const img = new Image();
                img.onload = () => res(img);
                img.onerror = () => res(null);
                img.src = src;
            });

            const [logoImg, sigImg] = await Promise.all([loadImg(logoUrl), loadImg(signatureDataUrl)]);
            const blob = await buildPdf(logoImg, sigImg);
            resolve(blob);
        } catch (err) {
            console.error('generateSignedContratBlob error:', err);
            reject(err);
        }
    });
};

/**
 * Génère le blob PDF d'une Procuration Postale signée en remplissant le document officiel
 */
/** Zone de la signature manuscrite sur le formulaire La Poste (points PDF, origine en bas à gauche). */
export const PROCURATION_SIGNATURE_BOX = Object.freeze({ x: 545, y: 84, width: 290, height: 72 });
/** Mention « Signé électroniquement … » : sous « Le : », au-dessus du cadre réservé à La Poste. */
export const PROCURATION_PROOF_POS = Object.freeze({ x: 230, y: 88 });

export const generateSignedProcurationBlob = async (clientData, signatureDataUrl, procurationData = {}, signProof) => {
    try {
        const { PDFDocument, rgb, StandardFonts } = await import('pdf-lib');

        let existingPdfBytes;
        if (typeof window === 'undefined' || (typeof process !== 'undefined' && process.env && process.env.NODE_ENV === 'test')) {
            const fs = await import('fs');
            existingPdfBytes = fs.readFileSync('public/Formulaire-procuration-postale.pdf');
        } else {
            existingPdfBytes = await fetch('/Formulaire-procuration-postale.pdf').then(res => res.arrayBuffer());
        }

        const pdfDoc = await PDFDocument.load(existingPdfBytes);
        const pages = pdfDoc.getPages();

        const helveticaFont = await pdfDoc.embedFont(StandardFonts.Helvetica);
        const helveticaBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

        const extra = getClientExtraInfo(clientData);
        const clientName = extra.nom ? `${extra.prenom} ${extra.nom}` : (clientData.name || 'Le Dirigeant');

        // Adresse de distribution du client : celle de la domiciliation (c'est là que La Poste distribue son courrier).
        // Les anciennes procurations où le client avait saisi une adresse gardent le texte signé.
        const distribution = procurationData.adresseVoie ? procurationData : { ...domiciliationDistributionAddress(), pointRemise: procurationData.pointRemise || '', lieuDit: procurationData.lieuDit || '' };
        const pRemise = distribution.pointRemise || '';
        const pComplement = (distribution.complementAdresse || '').replace(/[âÂ]/g, 'A').replace(/,/g, ''); // BATIMENT B LOT 308, comme la ligne prestataire
        const pVoie = distribution.adresseVoie || '';
        const pLieuDit = distribution.lieuDit || '';
        const pCodePostalVille = distribution.codePostalVille || '';

        // Prepare text values
        const mandantNom = clientData.company ? clientData.company.toUpperCase() : (extra.nom || clientData.name || '').toUpperCase();
        const mandantPrenoms = clientData.company ? `(REP. PAR ${clientName.toUpperCase()})` : (extra.prenom || '').toUpperCase();
        const fullName = `${mandantNom} ${mandantPrenoms}`.trim();

        // Date de la procuration = date de SIGNATURE (et non celle du téléchargement) ; lieu = Toulouse, comme le contrat
        // (avant : la ville de NAISSANCE du client, ou « Toulouse » inventé si absente).
        const signedOn = extra.procurationSignedAt ? new Date(extra.procurationSignedAt) : null;
        const dateStr = (signedOn && !Number.isNaN(signedOn.getTime()) ? signedOn : new Date()).toLocaleDateString('fr-FR');
        const placeStr = DOMICILIATION_ADDRESS.city.toUpperCase();

        // Signature image embedding
        let signatureImage = null;
        if (signatureDataUrl) {
            try {
                const base64Data = signatureDataUrl.split(',')[1];
                const binaryString = atob(base64Data);
                const len = binaryString.length;
                const bytes = new Uint8Array(len);
                for (let i = 0; i < len; i++) {
                    bytes[i] = binaryString.charCodeAt(i);
                }
                signatureImage = await pdfDoc.embedPng(bytes);
            } catch (sigErr) {
                console.error("Error embedding signature image in procuration:", sigErr);
            }
        }

        const page1 = pages[0];

        const boxWidth = 12.853;
        function drawInBoxes(text, startX, startY, fontObj, size, maxLen = 38) {
            if (!text) return;
            const cleaned = cleanForPdf(text.toString().toUpperCase());
            for (let i = 0; i < cleaned.length && i < maxLen; i++) {
                page1.drawText(cleaned[i], {
                    x: startX + (i * boxWidth) + 2.5,
                    y: startY + 3.5,
                    size: size,
                    font: fontObj,
                    color: rgb(0, 0, 0)
                });
            }
        }

        // 1. Mandant details (Boxes start at X=360.4488)
        drawInBoxes(fullName, 360.4488, 496.9791, helveticaBold, 9);
        drawInBoxes(pRemise, 360.4488, 476.6271, helveticaFont, 9);
        drawInBoxes(pComplement, 360.4488, 455.9871, helveticaFont, 9);
        drawInBoxes(pVoie, 360.4488, 435.9071, helveticaFont, 9);
        drawInBoxes(pLieuDit, 360.4488, 415.3631, helveticaFont, 9);

        const cp = pCodePostalVille.split(' ')[0] || '';
        const ville = pCodePostalVille.substring(cp.length).trim() || '';
        drawInBoxes(cp, 360.4488, 394.7551, helveticaFont, 9, 5);
        drawInBoxes(ville, 437.3128, 394.7551, helveticaFont, 9, 32);

        // Représenté par & Qualité
        page1.drawText(cleanForPdf(clientName.toUpperCase()), { x: 125, y: 355, size: 8, font: helveticaFont, color: rgb(0, 0, 0) });
        page1.drawText("DIRIGEANT", { x: 410, y: 355, size: 8, font: helveticaFont, color: rgb(0, 0, 0) });
        // Donne pouvoir Checkbox
        page1.drawText('X', { x: 596.5, y: 355, size: 10, font: helveticaBold, color: rgb(0, 0, 0) });

        // 2. Mandataire details
        drawInBoxes('LUDOVIC CASSIN', 360.4488, 287.8911, helveticaBold, 9);
        // Point de remise empty
        drawInBoxes(DOMICILIATION_ADDRESS.building.replace(/[âÂ]/g, 'A').replace(',', ''), 360.4488, 246.8991, helveticaFont, 9); // BATIMENT B LOT 308
        drawInBoxes(DOMICILIATION_ADDRESS.street, 360.4488, 226.8191, helveticaFont, 9);
        drawInBoxes(DOMICILIATION_ADDRESS.postalCode, 360.4488, 185.6671, helveticaFont, 9, 5);
        drawInBoxes(DOMICILIATION_ADDRESS.city, 437.3128, 185.6671, helveticaFont, 9, 32);

        // 3. À / Le
        page1.drawText(cleanForPdf(placeStr), { x: 55, y: 111.7, size: 9, font: helveticaFont, color: rgb(0, 0, 0) });
        page1.drawText(cleanForPdf(dateStr), { x: 235, y: 111.7, size: 9, font: helveticaFont, color: rgb(0, 0, 0) });

        // 5. Signature du Client : la colonne libre à droite de « Signature du Client : », du haut du cadre
        // « Partie à remplir par La Poste » (y ≈ 83) jusqu'à la ligne « Pays » du prestataire (y ≈ 164).
        // Avant : 120 × 35 pt, illisible. Proportions de l'image conservées, bas de la signature sur la case.
        if (signatureImage) {
            const box = { width: PROCURATION_SIGNATURE_BOX.width, height: PROCURATION_SIGNATURE_BOX.height };
            const fitted = typeof signatureImage.scaleToFit === 'function' ? signatureImage.scaleToFit(box.width, box.height) : box;
            page1.drawImage(signatureImage, {
                x: PROCURATION_SIGNATURE_BOX.x,
                y: PROCURATION_SIGNATURE_BOX.y,
                width: fitted.width,
                height: fitted.height
            });

            // Encart preuve de signature : sous « Le : », au-dessus du cadre La Poste, à gauche de la signature.
            if (signProof) {
                const dateObj = new Date(signProof.signedAt);
                const pDate = dateObj.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric' });
                const pTime = dateObj.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
                const proofText = `Signé électroniquement par ${cleanForPdf(signProof.signeeName || fullName)} le ${pDate} à ${pTime} depuis l'IP ${signProof.ipAddress}`;

                page1.drawText(proofText, {
                    x: PROCURATION_PROOF_POS.x,
                    y: PROCURATION_PROOF_POS.y,
                    size: 5.5,
                    font: helveticaFont,
                    color: rgb(0.2, 0.2, 0.2)
                });
            }
        }

        // 6. N° SIRET du client et du prestataire (cases en haut de chaque section)
        const clientSiret = (procurationData.siret || clientData.siret || '').replace(/\D/g, ''); // chiffres seulement
        drawInBoxes(clientSiret, 654.5, 513, helveticaFont, 9, 14); // Client SIRET
        drawInBoxes(COMPANY_SIRET, 654.5, 304, helveticaFont, 9, 14); // Prestataire : SIRET complet (14 chiffres) dans les cases SIRET

        // 7. « Partie à remplir par La Poste » (n° de dossier, pièce d'identité produite, délivrée le / par) :
        // laissée VIDE. C'est l'agent de La Poste qui la complète au guichet, au vu de la pièce originale
        // (audit du 10/12/2026). Les informations de la pièce restent enregistrées dans la fiche du client.

        const pdfBytes = await pdfDoc.save();
        return new Blob([pdfBytes], { type: 'application/pdf' });
    } catch (err) {
        console.error('Erreur generateSignedProcurationBlob:', err);
        throw err;
    }
};

export const generateLocalInvoicePdf = async (clientData, facture) => {
    try {
        const { default: jsPDF } = await import('jspdf');
        const doc = new jsPDF();

        const buildPdfContent = (imgData = null) => {
            if (imgData) {
                try {
                    doc.addImage(imgData, 'PNG', 15, 15, 45, 15);
                } catch (e) {
                    console.error("Erreur addImage logo PNG", e);
                }
            }

            doc.setFontSize(22);
            doc.setTextColor(30, 41, 59);
            doc.text('FACTURE', 140, 25);
            
            doc.setFontSize(10);
            doc.setTextColor(100, 116, 139);
            
            const ref = facture.ref || facture.invoice_ref || `FAC-${facture.id}`;
            const dateStr = facture.dateStr || new Date(facture.date).toLocaleDateString('fr-FR', { day: '2-digit', month: 'long', year: 'numeric' });
            
            doc.text(`Réf : ${ref}`, 140, 32);
            doc.text(`Date : ${dateStr}`, 140, 38);

            doc.setFontSize(12);
            doc.setTextColor(30, 41, 59);
            doc.text('Domiciliation Pas Cher', 15, 48);
            doc.setFontSize(10);
            doc.setTextColor(100, 116, 139);
            doc.text(`${DOMICILIATION_ADDRESS.street}, ${DOMICILIATION_ADDRESS.building}`, 15, 54);
            doc.text('31100 Toulouse, FRANCE', 15, 60);
            doc.text('N° SIREN : 101 512 531', 15, 66);
            doc.text('contact@domiciliation-pas-cher.com', 15, 72);

            doc.setFontSize(12);
            doc.setTextColor(30, 41, 59);
            doc.text('Facturé à :', 120, 48);
            doc.setFontSize(10);
            
            const sanitizePdfText = (str) => {
                if (!str) return '';
                let clean = String(str).replace(/ - 📞.*/, '');
                return clean.replace(/[^\x20-\x7E\xA0-\xFF]/g, '');
            };

            const clientName = clientData.company ? clientData.company : clientData.name;
            doc.text(sanitizePdfText(clientName) || 'Client', 120, 54);
            if (clientData.name && clientData.company) {
                doc.text(sanitizePdfText(clientData.name), 120, 60);
            }
            doc.text(sanitizePdfText(clientData.email) || '', 120, 66);

            doc.setDrawColor(226, 232, 240);
            doc.line(15, 80, 195, 80);
            
            doc.setFontSize(11);
            doc.setTextColor(30, 41, 59);
            doc.text('Description', 15, 88);
            doc.text('Prix unitaire HT', 130, 88);
            doc.text('Total HT', 170, 88);

            doc.line(15, 93, 195, 93);

            doc.setFontSize(10);
            doc.setTextColor(100, 116, 139);
            doc.text(`Forfait Domiciliation - ${clientData.plan || 'Standard'}`, 15, 102);
            
            const amountTTC = typeof facture.amount === 'number' ? facture.amount : parseFloat(facture.amount);
            const amountHT = amountTTC / 1.20;
            const ttc = amountTTC.toFixed(2);
            const ht = amountHT.toFixed(2);
            const tva = (amountTTC - amountHT).toFixed(2);

            doc.text(`${ht} €`, 130, 102);
            doc.text(`${ht} €`, 170, 102);

            doc.line(15, 110, 195, 110);

            doc.setFontSize(10);
            doc.setTextColor(30, 41, 59);
            doc.text('Total HT :', 130, 120);
            doc.text(`${ht} €`, 170, 120);

            doc.text('TVA (20%) :', 130, 128);
            doc.text(`${tva} €`, 170, 128);

            doc.setFontSize(12);
            doc.setFont("helvetica", "bold");
            doc.text('Total TTC :', 130, 138);
            doc.text(`${ttc} €`, 170, 138);
            
            doc.setFont("helvetica", "normal");
            doc.setFontSize(9);
            doc.setTextColor(150, 160, 170);
            doc.text('Merci de votre confiance. Domiciliation Pas Cher', 105, 280, { align: 'center' });

            doc.save(`${ref}.pdf`);
        };

        const img = new Image();
        img.src = logoUrl;
        img.onload = () => {
            buildPdfContent(img);
        };
        img.onerror = () => {
            console.error("Erreur de chargement de l'image du logo");
            buildPdfContent(null);
        };
    } catch (err) {
        console.error("Erreur lors de la génération PDF :", err);
        throw err;
    }
};
