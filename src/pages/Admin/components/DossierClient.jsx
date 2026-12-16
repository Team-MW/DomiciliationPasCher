import React, { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Icons } from './Icons';
import { adminDataService } from '../../../services/adminDataService';
import { ACCEPTED_DOCUMENT_TYPES, isAcceptedDocument, storeDocumentFile } from '../../../utils/documentFiles';
import { sendFailedPaymentEmail, sendAdminMessageEmail } from '../../../utils/emailService';
import { DOC_LABELS, DOC_REMINDER_DAYS } from '../../../../shared/documentRequest.js';
import { generateAttestationPdf, generateContratPdf } from '../../../utils/pdfGenerator';
import { resolveClientStatusFromStripe } from '../../../utils/stripeClientStatus';
import { appAlert, appConfirm } from '../../../components/AppDialog/dialogApi';
import { parseExtraInfo } from '../../../utils/contractLegalFields';
import { openDataUrl } from '../../../utils/openDataUrl';
import { HEAVY_PLACEHOLDER } from '../../../../shared/heavyPlaceholder.js';
import { clientPlanPricing, PLAN_CATALOG, resolvePlanId } from '../../../../shared/plans.js';
import { summarizeCompanyQuestions, hasCompanyQuestions } from '../../../../shared/companyQuestions.js';
import { isStripePayment, isCoveredOutsideStripe } from '../../../../shared/manualPayment.js';

const currentGridHt = (plan) => PLAN_CATALOG[resolvePlanId(plan)]?.ht;
import AddInvoiceModal from './AddInvoiceModal';
import EmailHistory from './EmailHistory';
import FirmaAdminPanel from './FirmaAdminPanel';
import { downloadFirmaSignedContract } from '../../../utils/firmaApi';
import { FIRMA_DOC_URL } from '../../../../shared/firmaContract.js';

const formatDateLong = (dateStr) => {
    if (!dateStr) return 'Non définie';
    const parts = dateStr.split('-');
    if (parts.length === 3) {
        const [year, month, day] = parts;
        const months = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
        const mIndex = parseInt(month, 10) - 1;
        if (mIndex >= 0 && mIndex < 12) {
            return `${parseInt(day, 10)} ${months[mIndex]} ${year}`;
        }
    }
    return dateStr;
};

const handleDataUrlDownload = (url, filename) => {
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
};


export default function DossierClient({ client, onBack, onUpdate, showConfirm, showAlert, detailsLoaded = true }) {
    // Synchro Stripe automatique : une seule fois par dossier ouvert (sinon elle repart à chaque rafraîchissement de la liste).
    const stripeSyncedFor = useRef(new Set());
    const [documents, setDocuments] = useState([]);
    const [mails, setMails] = useState([]);
    const [isAddingInvoice, setIsAddingInvoice] = useState(false);
    const [isLoading, setIsLoading] = useState(false);
    const [currentFolder] = useState(null);
    const [downloadingDocId, setDownloadingDocId] = useState(null);
    const [isUploading, setIsUploading] = useState(false);
    const [syncDebugText, setSyncDebugText] = useState(null);
    // Paiements Stripe déjà chargés pour une fiche : la synchronisation ne tourne qu'une fois par session, mais la fiche
    // recharge ses données à chaque rafraîchissement de l'admin. Sans ce cache, la liste repassait sur la base locale (vide).
    const stripePaymentsCache = useRef(new Map());

    const [activeDossierTab, setActiveDossierTab] = useState('details');
    const [messages, setMessages] = useState([]);
    const [newMessage, setNewMessage] = useState('');
    const [payments, setPayments] = useState([]);
    const [fileToName, setFileToName] = useState(null);
    const [customFileName, setCustomFileName] = useState('');

    const [isEditingDetails, setIsEditingDetails] = useState(false);
    const [editFormData, setEditFormData] = useState({});
    const [isSavingDetails, setIsSavingDetails] = useState(false);

    const [isStripeSearchOpen, setIsStripeSearchOpen] = useState(false);
    const [stripeSearchQuery, setStripeSearchQuery] = useState('');
    const [stripeSearchResults, setStripeSearchResults] = useState([]);
    const [isStripeSearching, setIsStripeSearching] = useState(false);

    // Courrier upload states
    const [mailFile, setMailFile] = useState(null);
    const [mailFrom, setMailFrom] = useState('');
    const [mailType, setMailType] = useState('Lettre simple');
    const [isUploadingMail, setIsUploadingMail] = useState(false);
    const [reexpeditions, setReexpeditions] = useState([]);
    const [isUpdatingReexp, setIsUpdatingReexp] = useState(false);
    const [requestedDocs, setRequestedDocs] = useState({ statuts: true, kbis: true });
    const [docRequest, setDocRequest] = useState(null);
    const [emailLogs, setEmailLogs] = useState(null);
    const [emailReload, setEmailReload] = useState(0);

    useEffect(() => {
        try {
            let info = typeof client?.extra_info === 'string' ? JSON.parse(client.extra_info) : client?.extra_info;
            if (typeof info === 'string') info = JSON.parse(info);
            setDocRequest(info?.doc_request || null);
        } catch {
            setDocRequest(null);
        }
    }, [client]);

    useEffect(() => {
        if (!client || activeDossierTab !== 'emails') return;
        let cancelled = false;
        setEmailLogs(null);
        let courrierEmail = null;
        try {
            let info = typeof client.extra_info === 'string' ? JSON.parse(client.extra_info) : client.extra_info;
            if (typeof info === 'string') info = JSON.parse(info);
            courrierEmail = info?.emailCourrier || null;
        } catch { /* extra_info illisible */ }
        adminDataService.getEmailLogs(client.email, courrierEmail)
            .then((logs) => { if (!cancelled) setEmailLogs(Array.isArray(logs) ? logs : []); })
            .catch((err) => { console.error('Historique emails :', err); if (!cancelled) setEmailLogs([]); });
        return () => { cancelled = true; };
    }, [client, activeDossierTab, emailReload]);

    useEffect(() => {
        if (client) {
            const fetchData = async () => {
                setIsLoading(true);
                try {
                    const [docs, pay, clientMails, clientReexp] = await Promise.all([
                        adminDataService.getDocuments(client.id),
                        adminDataService.getPayments(client.id),
                        adminDataService.getClientMail(client.id),
                        adminDataService.getClientReexpeditions(client.id)
                    ]);
                    setDocuments(Array.isArray(docs) ? docs : []);
                    const cachedStripe = stripePaymentsCache.current.get(client.id);
                    setPayments(cachedStripe && cachedStripe.length > 0 ? cachedStripe : (Array.isArray(pay) ? pay : []));
                    setMails(Array.isArray(clientMails) ? clientMails : []);
                    setReexpeditions(Array.isArray(clientReexp) ? clientReexp : []);
                    setIsLoading(false);

                    if (stripeSyncedFor.current.has(client.id)) return;
                    stripeSyncedFor.current.add(client.id);

                    // Synchronisation silencieuse en tâche de fond avec Stripe
                    let stripeCustomerId = null;
                    if (client.extra_info) {
                        try {
                            let extraInfo = typeof client.extra_info === 'string' ? JSON.parse(client.extra_info) : client.extra_info;
                            if (typeof extraInfo === 'string') extraInfo = JSON.parse(extraInfo);
                            stripeCustomerId = extraInfo?.stripe_customer_id || null;
                        } catch (e) {
                            console.error("Error parsing client.extra_info:", e);
                        }
                    }

                    const syncData = await adminDataService.syncStripePayments(client.email, stripeCustomerId, client.since);
                    const stripePayments = syncData.payments;
                    const subStatus = syncData.subscriptionStatus;
                    setSyncDebugText(JSON.stringify({ email: client.email, identifiantRelie: stripeCustomerId, ...syncData, payments: `${(syncData.payments || []).length} paiement(s)`, heure: new Date().toLocaleTimeString('fr-FR') }, null, 2));
                    // Le serveur vient de rattacher un paiement Stripe à un dossier « carte non enregistrée » : fiche à relire.
                    if (syncData.reconciled && typeof onUpdate === 'function') onUpdate();

                    if (stripePayments) {
                        // "le payement doit être pri de stripe et non de la db tout le temp"
                        const formattedStripe = stripePayments
                            .filter(sp => !sp.invoice_ref || !sp.invoice_ref.toLowerCase().includes('subscription'))
                            .map(sp => ({
                                ...sp,
                                invoice_ref: sp.invoice_ref || `STRIPE-${sp.id.substring(3, 10)}`
                            }));

                        // Stripe + règlements saisis à la main (virement annuel…) : avant, dès qu'un paiement Stripe
                        // existait (même en échec), les saisies manuelles disparaissaient de la fiche.
                        const stripeIds = new Set(formattedStripe.map(sp => sp.id));
                        const locals = (pay || []).filter(lp => !isStripePayment(lp) && !stripeIds.has(lp.id));
                        const merged = [...formattedStripe, ...locals].sort((a, b) => new Date(b.date) - new Date(a.date));
                        if (formattedStripe.length > 0) stripePaymentsCache.current.set(client.id, formattedStripe);
                        setPayments(merged);
                    }

                    // L'identifiant relié doit être la fiche Stripe qui porte l'abonnement actif (sinon : « Aucune facture »).
                    if (syncData.healthyCustomerId && syncData.healthyCustomerId !== stripeCustomerId) {
                        try {
                            await adminDataService.updateClientExtraInfo(client.id, { stripe_customer_id: syncData.healthyCustomerId });
                            onUpdate();
                        } catch (e) {
                            console.error('Identifiant Stripe non recalé :', e);
                        }
                    }

                    // Vérifier le statut de l'abonnement Stripe pour automatiser les statuts client
                    if (subStatus) {
                        const newClientStatus = resolveClientStatusFromStripe(client.status, subStatus, client.extra_info);

                        if (newClientStatus !== client.status) {
                            await adminDataService.updateClientStatus(client.id, newClientStatus);
                            onUpdate(); // Notification à Admin.jsx pour rafraîchir la liste générale
                        }
                    }
                } catch (stripeErr) {
                    console.warn("Silent Stripe sync failed:", stripeErr);
                    setIsLoading(false);
                }
            };
            fetchData();
        }
    }, [client]);

    useEffect(() => {
        const body = document.querySelector('.admin-body');
        if (body) body.scrollTop = 0;
    }, [activeDossierTab, currentFolder]);

    useEffect(() => {
        if (client && activeDossierTab === 'messages') {
            const fetchMessages = async () => {
                try {
                    const msgs = await adminDataService.getMessages(client.id);
                    setMessages(Array.isArray(msgs) ? msgs : []);
                    await adminDataService.markMessagesAsRead(client.id, 'admin');
                } catch (err) {
                    console.error('Messagerie admin : chargement impossible', err);
                }
            };
            fetchMessages();
        }
    }, [client, activeDossierTab]);

    const handleSendMessage = async (e) => {
        e.preventDefault();
        if (!newMessage.trim()) return;

        try {
            const msgContent = newMessage;
            const msg = await adminDataService.addMessage(client.id, {
                content: msgContent,
                sender: 'admin'
            });
            setMessages(prev => [...prev, msg]);
            setNewMessage('');

            // Email de notification au client : le message est enregistré quoi qu'il arrive,
            // mais l'admin doit savoir si le client n'a pas été prévenu.
            if (client.email) {
                sendAdminMessageEmail({
                    email: client.email,
                    nom: client.name || client.clientName || '',
                    content: msgContent,
                }).catch((err) => showAlert(`Message enregistré dans l'espace client, mais l'email de notification n'a pas pu partir.\n${err.message}`));
            }
        } catch (err) {
            await showAlert("Erreur lors de l'envoi du message");
        }
    };

    const handleFileChange = async (e) => {
        const originalFile = e.target.files[0];
        if (!originalFile) return;

        // Prevent double events
        if (e.target.value !== undefined) e.target.value = '';

        setFileToName(originalFile);
        setCustomFileName('');
    };

    const confirmFileUpload = async () => {
        if (!fileToName) return;
        const originalFile = fileToName;
        if (!isAcceptedDocument(originalFile)) {
            setFileToName(null);
            setCustomFileName('');
            appAlert('Format non accepté : envoyez un PDF ou une image (PNG, JPG).', { isWarning: true });
            return;
        }
        setIsUploading(true);

        const originalExt = originalFile.name.includes('.') ? originalFile.name.substring(originalFile.name.lastIndexOf('.')) : '';
        let finalName = customFileName.trim() || originalFile.name;
        if (customFileName.trim() && originalExt && !finalName.toLowerCase().endsWith(originalExt.toLowerCase())) {
            finalName += originalExt;
        }

        setFileToName(null);
        setCustomFileName('');

        try {
            const finalUrl = await storeDocumentFile(originalFile, `clients/${client.id}/Documents`);

            await adminDataService.addDocument(client.id, {
                name: finalName,
                size: (originalFile.size / 1024).toFixed(0) + ' KB',
                type: originalFile.type,
                owner: 'admin',
                folder: 'Documents',
                url: finalUrl
            });

            const docs = await adminDataService.getDocuments(client.id);
            setDocuments(Array.isArray(docs) ? docs : []);
        } catch (err) {
            setIsUploading(false);
            console.error("Erreur préparation fichier:", err);
            appAlert("Erreur de préparation : " + err.message);
        } finally {
            setIsUploading(false);
        }
    };


    const handleUploadClick = () => {
        document.getElementById('admin-file-upload').click();
    };

    const handleMailFileChange = async (e) => {
        const originalFile = e.target.files[0];
        if (!originalFile) return;

        setMailFile(originalFile);
    };

    const confirmMailUpload = async (e) => {
        e.preventDefault();
        if (mailFile && !isAcceptedDocument(mailFile)) {
            appAlert('Format non accepté : envoyez un PDF ou une image (PNG, JPG).', { isWarning: true });
            return;
        }
        setIsUploadingMail(true);

        try {
            const finalUrl = mailFile ? await storeDocumentFile(mailFile, `clients/${client.id}/Courriers`) : '';

            // Save mail
            await adminDataService.addClientMail(client.id, {
                company: client.company,
                type: mailType,
                from: mailFrom,
                preview: finalUrl
            });

            const updatedMails = await adminDataService.getClientMail(client.id);
            setMails(Array.isArray(updatedMails) ? updatedMails : []);

            setMailFile(null);
            setMailFrom('');
            setMailType('Lettre simple');

            // Réinitialiser le champ fichier visuellement
            const fileInput = document.getElementById('mail-file-input');
            if (fileInput) fileInput.value = '';

            showAlert("Courrier ajouté. Le client est prévenu par email (de 8 h à 20 h). Si vous déposez plusieurs courriers à la suite, un seul récapitulatif part pour les suivants, dans l'heure.");
        } catch (err) {
            console.error("Erreur ajout courrier:", err);
            appAlert("Erreur de préparation : " + err.message);
        } finally {
            setIsUploadingMail(false);
        }
    };

    const onDragOver = (e) => {
        e.preventDefault();
        e.stopPropagation();
    };

    const onDrop = (e) => {
        e.preventDefault();
        e.stopPropagation();
        handleUploadClick(); // On ouvre le widget pour plus de sécurité
    };

    // Montant TTC du contrat de CE client (grille actuelle, ou ancienne grille s'il a souscrit
    // avant : il garde son prix). Les factures Stripe sont TTC.
    const defaultInvoiceAmount = () => {
        const clientExtra = parseExtraInfo(client.extra_info);
        const pricing = clientPlanPricing(client.plan, clientExtra);
        return (clientExtra.frequence === 'annuel' ? pricing.ttcYear : pricing.ttcMonth).toFixed(2);
    };

    const handleAddInvoice = () => setIsAddingInvoice(true);

    const submitInvoice = async ({ amount, date, method, coveredUntil }) => {
        try {
            setIsLoading(true);
            const saved = await adminDataService.addPayment(client.id, { amount, date, method, coveredUntil });
            const pay = await adminDataService.getPayments(client.id);
            const stripeOnes = stripePaymentsCache.current.get(client.id) || [];
            const stripeIds = new Set(stripeOnes.map(sp => sp.id));
            setPayments([...stripeOnes, ...(pay || []).filter(lp => !isStripePayment(lp) && !stripeIds.has(lp.id))].sort((a, b) => new Date(b.date) - new Date(a.date)));
            setIsAddingInvoice(false);
            onUpdate(); // marqueur « à jour jusqu'au » et statut éventuellement repassé en actif
            if (saved?.regularized) await showAlert('Règlement enregistré. La fiche repasse en « actif » : plus de relance d’impayé jusqu’à la fin de la période couverte.', { title: 'Client régularisé' });
        } catch (err) {
            console.error('Ajout de facture :', err);
            await showAlert("Erreur lors de l'ajout de la facture. Réessayez.", { isDanger: true });
        } finally {
            setIsLoading(false);
        }
    };

    const handleSyncStripe = async () => {
        const confirmed = await showConfirm(`Vérifier les paiements réels sur Stripe pour ${client.email} ?`);
        if (!confirmed) return;

        try {
            setIsLoading(true);

            let stripeCustomerId = null;
            try {
                if (client.extra_info) {
                    let extraInfo = typeof client.extra_info === 'string' ? JSON.parse(client.extra_info) : client.extra_info;
                    if (typeof extraInfo === 'string') extraInfo = JSON.parse(extraInfo);
                    stripeCustomerId = extraInfo?.stripe_customer_id || null;
                }
            } catch (e) {
                console.error("Error parsing client.extra_info in handleSyncStripe:", e);
            }

            const syncData = await adminDataService.syncStripePayments(client.email, stripeCustomerId, client.since);
            if (syncData.reconciled) {
                onUpdate();
                await showAlert('Paiement Stripe retrouvé : la fiche est passée en « payé », les relances de carte sont arrêtées.', { title: 'Paiement rattaché' });
            }

            // Relier (ou recaler) la fiche Stripe qui porte l'abonnement actif ; sinon la première trouvée si rien n'est relié.
            const bestCustomerId = syncData.healthyCustomerId || (!stripeCustomerId ? syncData.foundCustomerId : null);
            if (bestCustomerId && bestCustomerId !== stripeCustomerId) {
                try {
                    await adminDataService.updateClientExtraInfo(client.id, { stripe_customer_id: bestCustomerId });
                    onUpdate();
                } catch (e) {
                    console.error("Erreur auto-save stripeCustomerId in admin:", e);
                }
            }

            const stripePayments = syncData.payments;
            const subStatus = syncData.subscriptionStatus;

            setSyncDebugText(JSON.stringify({ email: client.email, identifiantRelie: stripeCustomerId, ...syncData, payments: `${(syncData.payments || []).length} paiement(s)`, heure: new Date().toLocaleTimeString('fr-FR') }, null, 2));
            let addedCount = 0;
            if (stripePayments && stripePayments.length > 0) {
                if (stripePayments) {
                    const currentPayments = await adminDataService.getPayments(client.id);
                    const formattedStripe = stripePayments
                        .filter(sp => sp.id && sp.id.startsWith('in_'))
                        .map(sp => ({
                            ...sp,
                            invoice_ref: sp.invoice_ref || `STRIPE-${sp.id.substring(3, 10)}`
                        }));
                    if (formattedStripe.length > 0) {
                        const sorted = formattedStripe.sort((a, b) => new Date(b.date) - new Date(a.date));
                        stripePaymentsCache.current.set(client.id, sorted);
                        setPayments(sorted);
                    } else {
                        setPayments(currentPayments);
                    }
                    addedCount = formattedStripe.filter((sp) => !(currentPayments || []).some((cp) => cp.id === sp.id)).length;
                }
            }

            // Vérifier le statut de l'abonnement Stripe pour automatiser les statuts client
            let statusUpdated = false;
            if (subStatus) {
                const newClientStatus = resolveClientStatusFromStripe(client.status, subStatus, client.extra_info);

                if (newClientStatus !== client.status) {
                    await adminDataService.updateClientStatus(client.id, newClientStatus);
                    statusUpdated = true;
                    onUpdate();
                }
            }

            if (addedCount > 0) {
                await showAlert(`${addedCount} nouveau(x) paiement(s) récupéré(s) de Stripe !` + (statusUpdated ? " Le statut d'accès du client a été mis à jour automatiquement." : ""));
            } else {
                await showAlert("Historique déjà à jour avec Stripe." + (statusUpdated ? " Le statut d'accès du client a été mis à jour automatiquement." : ""));
            }
        } catch (err) {
            console.error(err);
            await showAlert("Erreur lors de la synchronisation Stripe.");
        } finally {
            setIsLoading(false);
        }
    };

    const handleStopStripeBilling = async () => {
        const confirmed = await showConfirm(
            `Arrêter les prélèvements Stripe de ${client.company || client.name || client.email} ?\n\n`
            + `Tous ses abonnements Stripe seront annulés et ses factures impayées annulées (plus aucune nouvelle tentative de prélèvement). `
            + `La fiche reste en place : à utiliser pour un profil de test, un client passé au virement, ou une résiliation.`,
            { isDanger: true, title: 'Arrêter les prélèvements', confirmText: 'Arrêter les prélèvements' }
        );
        if (!confirmed) return;
        setIsLoading(true);
        try {
            const r = await adminDataService.stopStripeBilling(client.id);
            const subs = Array.isArray(r?.canceled) ? r.canceled.length : 0;
            const inv = Array.isArray(r?.voided) ? r.voided.length : 0;
            await showAlert(subs || inv
                ? `${subs} abonnement(s) annulé(s), ${inv} facture(s) impayée(s) annulée(s). Plus aucun prélèvement pour cet email.`
                : 'Aucun abonnement actif ni facture ouverte trouvés dans Stripe pour cet email : rien à arrêter.', { title: 'Prélèvements arrêtés' });
            onUpdate();
        } catch (e) {
            console.error('Arrêt des prélèvements Stripe :', e);
            await showAlert(`Impossible d'arrêter les prélèvements : ${e.message || e}`, { isDanger: true });
        } finally {
            setIsLoading(false);
        }
    };

    const handleMarkImpaye = async () => {
        const confirmed = await showConfirm(`Alerte: Déclarer ce client en défaut de paiement ? Son statut passera à 'impayé' et un email d'avertissement lui sera envoyé.`, { isDanger: true });
        if (confirmed) {
            setIsLoading(true);
            try {
                await adminDataService.updateClientStatus(client.id, 'impayé');
                try {
                    await sendFailedPaymentEmail(client.email, client.name);
                    await showAlert("Le statut du client a été mis à jour avec succès (Impayé) et l'email a été envoyé !");
                } catch (mailErr) {
                    console.error("Erreur d'envoi d'email impayé :", mailErr);
                    await showAlert(`Le statut a été mis à jour, mais l'envoi de l'email a échoué.\nErreur: ${mailErr.message || mailErr}`);
                }
                onUpdate();
            } catch (e) {
                console.error("Erreur updateClientStatus:", e);
                await showAlert("Erreur de mise à jour du statut");
            } finally {
                setIsLoading(false);
            }
        }
    };

    const handleDelete = async () => {
        const nameOrCompany = client.company || client.name || "ce client";
        const hasStripeCustomer = Boolean(parseExtraInfo(client.extra_info).stripe_customer_id);
        const confirmed = await showConfirm(
            `Supprimer définitivement ${nameOrCompany} (${client.email || 'sans email'}) ?\n\n`
            + `Tout sera effacé de la base de données : fiche, messages, documents, courriers, rendez-vous, paiements, `
            + `demande d'inscription, relances, historique des emails et preuves de signature, ainsi que son compte de connexion (Clerk).\n\n`
            + `Son abonnement Stripe est annulé automatiquement : plus aucun prélèvement${hasStripeCustomer ? '' : ' (recherche par email si aucune fiche Stripe n’est reliée)'}.\n\n`
            + `Cette action est irréversible.`,
            { isDanger: true, title: 'Suppression définitive', confirmText: 'Tout supprimer' }
        );
        if (confirmed) {
            setIsLoading(true);
            try {
                const report = await adminDataService.deleteClient(client.id);
                onUpdate();
                // On dit ce qui a VRAIMENT été fait (base, compte de connexion, échecs éventuels), au lieu d'un « tout est effacé » générique.
                const lines = ['Fiche et données rattachées effacées de la base.'];
                const subs = Array.isArray(report?.stripeSubscriptionsCanceled) ? report.stripeSubscriptionsCanceled : [];
                lines.push(subs.length ? `Abonnement Stripe annulé (${subs.length}) : plus aucun prélèvement.` : 'Aucun abonnement Stripe actif trouvé pour cet email.');
                if (report?.clerkSkipped) lines.push('Compte de connexion conservé : adresse administrateur protégée.');
                else if (report?.clerkAccountsDeleted > 0) lines.push(`Compte de connexion supprimé (${report.clerkAccountsDeleted}).`);
                else lines.push('Aucun compte de connexion à supprimer.');
                const failures = Array.isArray(report?.errors) ? report.errors : [];
                if (failures.length) lines.push(`⚠ Non effacé : ${failures.join(', ')}. Relancez la suppression ou vérifiez ces éléments.`);
                await showAlert(lines.join('\n'), { title: failures.length ? 'Suppression incomplète' : 'Suppression effectuée', isWarning: failures.length > 0 });
                onBack();
            } catch (err) {
                console.error("Error deleting client:", err);
                // Cause donnée par le serveur (ex. Stripe injoignable : rien n'a été effacé) plutôt qu'un message générique.
                await showAlert(err?.status === 409 && err?.message ? err.message : "Erreur lors de la suppression du client.", { isDanger: true });
            } finally {
                setIsLoading(false);
            }
        }
    };

    if (!client) return null;


    // `storedExtra` = extra_info tel qu'en base (sert au formulaire d'édition).
    // `extra` = copie d'affichage : les URLs de PDF y sont remplacées par une génération
    // locale. Avant, ce remplacement modifiait l'objet édité, et « Modifier les infos »
    // réécrivait '#local-signature' à la place de l'URL du contrat signé en base.
    const parsedExtra = client.extra_info ? parseExtraInfo(client.extra_info) : {};
    const storedExtra = Object.keys(parsedExtra).length > 0 ? parsedExtra : null;
    const extra = storedExtra
        ? {
            ...storedExtra,
            ...(storedExtra.procurationSignatureUrl ? { procurationSignedUrl: '#local-procuration' } : {}),
            ...(storedExtra.contractSignatureUrl ? { contractSignedUrl: '#local-signature' } : {}),
        }
        : null;

    const handleSearchStripeCustomers = async () => {
        if (!stripeSearchQuery.trim()) return;
        setIsStripeSearching(true);
        try {
            const res = await fetch(`/api/stripe-customers?query=${encodeURIComponent(stripeSearchQuery)}`);
            if (res.ok) {
                const data = await res.json();
                setStripeSearchResults(data.customers || []);
            } else {
                showAlert("Erreur lors de la recherche Stripe");
            }
        } catch (e) {
            console.error(e);
            showAlert("Erreur réseau");
        } finally {
            setIsStripeSearching(false);
        }
    };

    const handleLinkStripeCustomer = async (customerId) => {
        try {
            let removeManual = false;
            if (customerId) {
                const currentPayments = await adminDataService.getPayments(client.id);
                if (currentPayments.length > 0) {
                    // Avant : suppression silencieuse et irréversible de tout l'historique local,
                    // y compris les virements / espèces saisis à la main.
                    removeManual = await showConfirm(
                        `Lier ce compte Stripe ? Les ${currentPayments.length} paiement(s) saisis localement seront supprimés (l'historique Stripe les remplacera). Cette action est irréversible.`,
                        { isDanger: true }
                    );
                    if (!removeManual) return;
                }
                await adminDataService.updateClientExtraInfo(client.id, { stripe_customer_id: customerId });
                if (removeManual) {
                    for (const p of currentPayments) {
                        await adminDataService.deletePayment(p.id);
                    }
                }
            } else {
                await adminDataService.updateClientExtraInfo(client.id, { stripe_customer_id: customerId });
            }

            showAlert(customerId ? (removeManual ? "Client Stripe lié. Anciens paiements locaux supprimés." : "Client Stripe lié avec succès.") : "Compte Stripe délié avec succès.");
            setIsStripeSearchOpen(false);
            onUpdate();
        } catch (e) {
            showAlert("Erreur lors de l'opération");
        }
    };

    const handleRequestDocuments = async () => {
        if (!client.email) {
            showAlert("Ce client n'a pas d'adresse email.");
            return;
        }
        const missing = Object.keys(requestedDocs).filter((k) => requestedDocs[k]);
        if (missing.length === 0) {
            showAlert('Cochez au moins un document à demander.');
            return;
        }
        const labels = missing.map((d) => DOC_LABELS[d]).join(' + ');
        const confirmed = await showConfirm(`Envoyer à ${client.email} une demande de : ${labels} ?\nDes relances automatiques partiront à J+${DOC_REMINDER_DAYS.join(', J+')} tant que le document n'est pas déposé.`);
        if (!confirmed) return;
        setIsLoading(true);
        try {
            const request = await adminDataService.startDocumentRequest(client, missing);
            setDocRequest(request);
            showAlert('Demande envoyée au client. Les relances automatiques sont programmées.');
        } catch (e) {
            console.error(e);
            showAlert(`Erreur lors de l'envoi de l'email : ${e.message || e}`);
        } finally {
            setIsLoading(false);
        }
    };

    const handleStopDocumentRequest = async () => {
        const confirmed = await showConfirm('Arrêter les relances automatiques (document reçu par un autre moyen) ?');
        if (!confirmed) return;
        try {
            setDocRequest(await adminDataService.stopDocumentRequest(client.id));
        } catch (e) {
            showAlert(`Erreur : ${e.message || e}`);
        }
    };

    // Retrouve le compte de connexion du client (par adresse ET par nom) et le relie à la fiche : cas « il s'est inscrit
    // mais ne trouve pas son dossier » (adresse relais iCloud, autre adresse, compte jamais relié).
    const handleFindClerkAccount = async () => {
        setIsLoading(true);
        try {
            const { accounts } = await adminDataService.clerkAccountsForClient(client.id);
            const fmt = (iso) => (iso ? new Date(iso).toLocaleDateString('fr-FR') : 'jamais');
            if (!accounts.length) {
                await showAlert("Aucun compte de connexion trouvé pour ce client (ni à son adresse, ni à son nom).\n\nIl ne s'est donc pas encore inscrit : envoyez-lui l'invitation (bouton violet) ou demandez-lui d'ouvrir le lien de l'email « Créer mon accès ».", { title: 'Aucun compte trouvé' });
                return;
            }
            const linked = accounts.find((a) => a.linkedHere);
            if (linked) {
                // Compte déjà relié mais bloqué par « email non vérifié » : l'admin doit pouvoir le débloquer d'ici aussi.
                if (!linked.verified) {
                    const ok = await showConfirm(`Le compte relié (${linked.email}) a une adresse email NON vérifiée : le client est bloqué à la connexion.\n\nLa marquer comme vérifiée (à faire seulement si vous êtes sûr qu’il s’agit bien de lui) ?`, { title: 'Email non vérifié', confirmText: 'Marquer comme vérifiée' });
                    if (ok) {
                        await adminDataService.verifyClerkEmail(linked.id);
                        await showAlert('L’adresse email est maintenant vérifiée : le client peut se connecter.', { title: 'Email vérifié' });
                        onUpdate();
                    }
                    return;
                }
                await showAlert(`Un compte de connexion est déjà relié à ce dossier (${linked.email}, adresse vérifiée).`, { title: 'Déjà relié' });
                return;
            }
            const candidates = accounts.filter((a) => !a.linkedElsewhere);
            if (!candidates.length) {
                await showAlert('Les comptes trouvés sont déjà reliés à d’autres dossiers.', { title: 'Aucun compte disponible' });
                return;
            }
            for (const a of candidates) {
                const detail = `${a.email || '(sans email)'} · ${a.name || 'sans nom'} · créé le ${fmt(a.createdAt)} · dernière connexion : ${fmt(a.lastSignInAt)}`
                    + (a.verified ? '' : '\n⚠ Adresse email NON vérifiée')
                    + (a.sameEmail ? '' : `\n⚠ Adresse différente de la fiche (${client.email}) : vérifiez qu'il s'agit bien du même client`);
                const ok = await showConfirm(`Compte de connexion trouvé :\n${detail}\n\nLe relier à ce dossier ?`, { title: 'Relier le compte', confirmText: 'Relier' });
                if (ok) {
                    await adminDataService.linkClerkAccount(client.id, a.id);
                    let verifiedNote = '';
                    if (!a.verified && await showConfirm(`L’adresse ${a.email} n’est pas vérifiée : le client sera bloqué par « email non vérifié ».\n\nLa marquer comme vérifiée (à faire seulement si vous êtes sûr qu’il s’agit bien de lui) ?`, { title: 'Email non vérifié', confirmText: 'Marquer comme vérifiée' })) {
                        await adminDataService.verifyClerkEmail(a.id);
                        verifiedNote = '\nL’adresse email est maintenant vérifiée.';
                    }
                    await showAlert(`Compte relié : le client accède maintenant à son espace avec ce compte.${verifiedNote}`, { title: 'Compte relié' });
                    onUpdate();
                    return;
                }
            }
        } catch (e) {
            console.error(e);
            await showAlert(`Recherche impossible : ${e.message || e}`);
        } finally {
            setIsLoading(false);
        }
    };

    // Client de l'ancienne grille (souscrit avant le 6 nov. 2026 à 15 h 52) : le passer au tarif actuel de SA formule,
    // dans Stripe (prochaine échéance, sans prorata) ET dans le dossier, pour que prix affiché = prix prélevé.
    const handleAlignGrid = async () => {
        const planId = resolvePlanId(client.plan);
        const pricing = clientPlanPricing(client.plan, parseExtraInfo(client.extra_info));
        const ok = await showConfirm(`Passer ${client.name} de ${pricing.ht} € HT à ${currentGridHt(client.plan)} € HT/mois (${pricing.name}) ?\n\nLe prélèvement Stripe change dès la prochaine échéance (pas de facture de prorata) et l’espace client affiche le nouveau prix. Le client passe aussi sur le contrat actuel.`, { title: 'Tarif actuel', confirmText: 'Passer au tarif actuel' });
        if (!ok) return;
        setIsLoading(true);
        try {
            const res = await fetch('/api/change-plan', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ clientId: client.id, planId, alignGrid: true }),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || data.error) throw new Error(data.message || data.error || `Erreur ${res.status}`);
            await showAlert(data.stripeUpdated
                ? 'Tarif actuel appliqué : nouveau montant dans Stripe dès la prochaine échéance, et affiché dans l’espace client.'
                : 'Tarif actuel appliqué au dossier. Aucun abonnement Stripe actif trouvé : pensez à facturer au nouveau montant.', { title: 'Tarif mis à jour' });
            onUpdate();
        } catch (e) {
            await showAlert(`Changement impossible : ${e.message || e}`);
        } finally {
            setIsLoading(false);
        }
    };

    const handleSendClerkInvitation = async () => {
        try {
            const confirmed = await showConfirm(`Envoyer une invitation Clerk à ${client.email} ?`);
            if (!confirmed) return;
            setIsLoading(true);
            const res = await fetch('/api/clerk-invite', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email: client.email })
            });
            const data = await res.json();
            if (res.ok) {
                showAlert('Invitation Clerk envoyée avec succès !');
            } else {
                showAlert(`Erreur: ${data.error}`);
            }
        } catch (e) {
            console.error(e);
            showAlert("Erreur réseau lors de l'envoi de l'invitation.");
        } finally {
            setIsLoading(false);
        }
    };

    /** Dépôt de la procuration au guichet de La Poste, saisi par l'admin (le client peut aussi le cocher lui-même). */
    const handleProcurationDeposit = async (deposited) => {
        try {
            await adminDataService.updateClientExtraInfo(client.id, { procurationDepositedAt: deposited ? new Date().toISOString() : null });
            onUpdate();
        } catch (e) {
            console.error(e);
            showAlert(`Impossible d'enregistrer : ${e.message || e}`);
        }
    };

    /** Preuve de signature (nom, IP, date) à réimprimer sur un PDF signé regénéré : celle de la fiche, sinon celle du journal. */
    const signatureProofFor = async (ex, kind) => {
        const stored = kind === 'contract' ? ex?.contractSignProof : ex?.procurationSignProof;
        if (stored) return stored;
        try {
            return await adminDataService.getSignatureProof(client.id, kind === 'contract' ? 'contrat_domiciliation' : 'procuration_postale');
        } catch {
            return null;
        }
    };

    /** Contrat signé via Firma (`#firma-contract`) : PDF scellé servi par le serveur, jamais regénéré dans le navigateur. */
    const downloadFirmaContract = async (spinnerId) => {
        if (downloadingDocId) return;
        setDownloadingDocId(spinnerId);
        try {
            await downloadFirmaSignedContract(client.id, `Contrat_Signe_${client.company || client.id}.pdf`);
        } catch (err) {
            console.error(err);
            await showAlert(`Téléchargement du contrat scellé impossible : ${err?.message || err}`, { isDanger: true });
        } finally {
            setDownloadingDocId(null);
        }
    };

    const handleSaveDetails = async () => {
        setIsSavingDetails(true);
        try {
            // On n'envoie que les champs modifiés : renvoyer tout l'objet écrasait les
            // changements faits entre-temps (signature du client, relances, Stripe…).
            const changed = Object.fromEntries(
                // Comparaison par valeur : les objets (doc_request…) sont re-parsés à chaque rendu.
                Object.entries(editFormData).filter(([key, value]) => value !== HEAVY_PLACEHOLDER && JSON.stringify((storedExtra || {})[key]) !== JSON.stringify(value))
            );
            if (Object.keys(changed).length > 0) {
                await adminDataService.updateClientExtraInfo(client.id, changed);
            }
            const displayName = [editFormData.prenom, editFormData.nom].filter(Boolean).join(' ').trim() || client.name;
            await adminDataService.updateClientProfile(client.id, {
                name: displayName,
                email: editFormData.email || client.email,
                address: editFormData.adressePerso || client.address,
                phone: editFormData.telephone || client.phone,
                company: editFormData.nomSociete || client.company,
                city: editFormData.ville || client.city,
            });
            onUpdate();
            setIsEditingDetails(false);
            showAlert("Informations mises à jour avec succès.");
        } catch (e) {
            console.error(e);
            showAlert(e?.status === 409 && e?.message ? e.message : "Erreur lors de la sauvegarde.");
        } finally {
            setIsSavingDetails(false);
        }
    };


    const renderTabContent = () => {
        switch (activeDossierTab) {
            case 'docs':
                return (
                    <>
                        {/* NOUVEAU : Bloc Génération administrative */}
                        <div style={{
                            background: '#ffffff',
                            border: '1px solid #E2E8F0',
                            padding: '24px',
                            borderRadius: '20px',
                            marginBottom: '24px',
                            boxShadow: '0 4px 24px rgba(0,0,0,0.04)'
                        }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '12px', marginBottom: '12px' }}>
                                <div style={{ width: '40px', height: '40px', background: '#F8FAFC', borderRadius: '10px', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '20px' }}><Icons.Settings style={{ width: '20px', height: '20px', color: '#64748B' }} /></div>
                                <div>
                                    <h3 style={{ fontSize: '16px', fontWeight: '800', color: '#0F172A', margin: 0 }}>Génération de Documents Officiels</h3>
                                    <div style={{ color: '#64748B', fontSize: '13px', marginTop: '2px' }}>Générez l'attestation ou le contrat pré-remplis instantanément.</div>
                                </div>
                            </div>

                            <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap', marginTop: '20px' }}>
                                <button
                                    className="btn-primary-sm"
                                    style={{ background: '#0F172A', color: 'white', display: 'flex', alignItems: 'center', gap: '8px', border: 'none', padding: '12px 20px', borderRadius: '10px', fontWeight: '600', cursor: 'pointer', fontSize: '13.5px', opacity: downloadingDocId ? 0.7 : 1, transition: 'all 0.2s' }}
                                    onClick={async () => {
                                        if (downloadingDocId) return;
                                        setDownloadingDocId('attestation');
                                        try {
                                            await generateAttestationPdf(client);
                                        } catch (err) {
                                            console.error(err);
                                        } finally {
                                            setDownloadingDocId(null);
                                        }
                                    }}
                                    disabled={downloadingDocId !== null}
                                >
                                    {downloadingDocId === 'attestation' ? (
                                        <>
                                            <div style={{ width: '14px', height: '14px', border: '2px solid currentColor', borderTopColor: 'transparent', borderRadius: '50%', animation: 'spin 0.6s linear infinite' }} />
                                            Génération...
                                        </>
                                    ) : (
                                        <><span><Icons.Download style={{ width: '16px', height: '16px' }} /></span> Attestation de Domiciliation</>
                                    )}
                                </button>
                                <button
                                    style={{ background: 'white', color: '#0F172A', border: '1px solid #CBD5E1', display: 'flex', alignItems: 'center', gap: '8px', padding: '12px 20px', borderRadius: '10px', fontWeight: '600', cursor: 'pointer', fontSize: '13.5px', opacity: downloadingDocId ? 0.7 : 1, transition: 'all 0.2s', boxShadow: '0 1px 2px rgba(0,0,0,0.05)' }}
                                    onClick={async () => {
                                        if (downloadingDocId) return;
                                        setDownloadingDocId('contrat-vierge');
                                        try {
                                            await generateContratPdf(client);
                                        } catch (err) {
                                            console.error(err);
                                        } finally {
                                            setDownloadingDocId(null);
                                        }
                                    }}
                                    disabled={downloadingDocId !== null}
                                >
                                    {downloadingDocId === 'contrat-vierge' ? (
                                        <>
                                            <div style={{ width: '14px', height: '14px', border: '2px solid currentColor', borderTopColor: 'transparent', borderRadius: '50%', animation: 'spin 0.6s linear infinite' }} />
                                            Génération...
                                        </>
                                    ) : (
                                        <><span><Icons.FileText style={{ width: '16px', height: '16px' }} /></span> Contrat de Domiciliation</>
                                    )}
                                </button>
                            </div>

                            {/* Documents Communs de l'Établissement */}
                            <div style={{ background: '#F8FAFC', borderRadius: '12px', padding: '16px', marginTop: '24px', border: '1px solid #E2E8F0' }}>
                                <span style={{ fontSize: '12.5px', fontWeight: '700', color: '#475569', display: 'block', marginBottom: '12px' }}><Icons.Folder style={{ width: '16px', height: '16px', color: '#475569', display: 'inline-block', verticalAlign: 'middle', marginRight: '6px' }} /> Documents Communs Domiciliataire (Toulouse) :</span>
                                <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                                    <a
                                        href="/Agrement_CASSIN.pdf"
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        style={{ textDecoration: 'none', background: 'white', color: '#475569', border: '1px solid #CBD5E1', display: 'inline-flex', alignItems: 'center', gap: '8px', padding: '8px 14px', borderRadius: '8px', fontWeight: '600', cursor: 'pointer', fontSize: '12.5px', boxShadow: '0 1px 2px rgba(0,0,0,0.03)' }}
                                    >
                                        🛡️ Agrément CASSIN.pdf
                                    </a>
                                    <a
                                        href="/Extrait_KBIS_CASSIN.pdf"
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        style={{ textDecoration: 'none', background: 'white', color: '#475569', border: '1px solid #CBD5E1', display: 'inline-flex', alignItems: 'center', gap: '8px', padding: '8px 14px', borderRadius: '8px', fontWeight: '600', cursor: 'pointer', fontSize: '12.5px', boxShadow: '0 1px 2px rgba(0,0,0,0.03)' }}
                                    >
                                        🏢 Extrait KBIS CASSIN.pdf
                                    </a>
                                    <a
                                        href="/Procuration_Postale.pdf"
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        style={{ textDecoration: 'none', background: 'white', color: '#475569', border: '1px solid #CBD5E1', display: 'inline-flex', alignItems: 'center', gap: '8px', padding: '8px 14px', borderRadius: '8px', fontWeight: '600', cursor: 'pointer', fontSize: '12.5px', boxShadow: '0 1px 2px rgba(0,0,0,0.03)' }}
                                    >
                                        <Icons.Mail style={{ width: '16px', height: '16px', display: 'inline-block', verticalAlign: 'middle', marginRight: '6px' }} /> Procuration Postale.pdf
                                    </a>
                                </div>
                            </div>

                            <div style={{ background: '#EFF6FF', borderRadius: '12px', padding: '16px', marginTop: '16px', border: '1px solid #BFDBFE' }}>
                                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' }}>
                                    <span style={{ fontSize: '12.5px', fontWeight: '600', color: '#1E3A8A' }}>
                                        Document manquant ? Le client reçoit un email puis des relances à J+{DOC_REMINDER_DAYS.join(', J+')}.
                                    </span>
                                    <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
                                        {Object.keys(DOC_LABELS).map((doc) => (
                                            <label key={doc} style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '12.5px', color: '#1E3A8A', fontWeight: 600 }}>
                                                <input
                                                    type="checkbox"
                                                    id={`admin-request-doc-${doc}`}
                                                    checked={requestedDocs[doc]}
                                                    onChange={(e) => setRequestedDocs((r) => ({ ...r, [doc]: e.target.checked }))}
                                                />
                                                {DOC_LABELS[doc]}
                                            </label>
                                        ))}
                                        <button
                                            type="button"
                                            id="admin-request-documents-btn"
                                            onClick={handleRequestDocuments}
                                            disabled={isLoading}
                                            style={{ background: '#1A56DB', color: 'white', border: 'none', display: 'inline-flex', alignItems: 'center', gap: '8px', padding: '8px 14px', borderRadius: '8px', fontWeight: '600', cursor: 'pointer', fontSize: '12.5px', opacity: isLoading ? 0.7 : 1 }}
                                        >
                                            <Icons.Mail style={{ width: '16px', height: '16px' }} /> Demander le document
                                        </button>
                                    </div>
                                </div>
                                {docRequest?.requested_at && (
                                    <div id="admin-doc-request-status" style={{ marginTop: '12px', fontSize: '12px', color: '#334155', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' }}>
                                        <span>
                                            Demande du {new Date(docRequest.requested_at).toLocaleDateString('fr-FR')} : {(docRequest.missing || []).map((d) => DOC_LABELS[d] || d).join(', ')}
                                            {' — '}
                                            {docRequest.completed_at
                                                ? `terminée le ${new Date(docRequest.completed_at).toLocaleDateString('fr-FR')}`
                                                : docRequest.initial_pending
                                                ? 'premier email prévu au prochain envoi quotidien (vers 9 h)'
                                                : `relances envoyées : ${(docRequest.reminders_sent || []).length ? (docRequest.reminders_sent || []).map((d) => `J+${d}`).join(', ') : 'aucune pour l’instant'}`}
                                        </span>
                                        {!docRequest.completed_at && (
                                            <button type="button" onClick={handleStopDocumentRequest} style={{ background: 'white', color: '#475569', border: '1px solid #CBD5E1', padding: '4px 10px', borderRadius: '6px', fontSize: '12px', cursor: 'pointer' }}>
                                                Arrêter les relances
                                            </button>
                                        )}
                                    </div>
                                )}
                            </div>
                        </div>

                        {/* ── DOCUMENTS JUSTIFICATIFS ─────────────────────── */}
                        {(extra?.pieceIdentiteUrl || extra?.justificatifDomicileUrl || extra?.statutsUrl || extra?.kbisUrl || extra?.contractSignedUrl || extra?.procurationSignedUrl) && (
                            <div style={{
                                borderRadius: '20px', overflow: 'hidden', marginBottom: '24px',
                                background: 'white',
                                boxShadow: '0 4px 24px rgba(0,0,0,0.04)',
                                border: '1px solid #e2e8f0'
                            }}>
                                <div style={{
                                    background: '#f8fafc',
                                    padding: '16px 24px', color: '#0f172a',
                                    display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                                    borderBottom: '1px solid #e2e8f0'
                                }}>
                                    <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                                        <div style={{ width: '36px', height: '36px', background: 'white', borderRadius: '10px', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '18px', boxShadow: '0 1px 2px rgba(0,0,0,0.03)', border: '1px solid #e2e8f0' }}><Icons.IdCard style={{ width: '20px', height: '20px', color: '#64748B' }} /></div>
                                        <div>
                                            <div style={{ fontWeight: 800, fontSize: '15px' }}>
                                                Documents Justificatifs
                                            </div>
                                            <div style={{ fontSize: '12px', color: '#64748b', marginTop: '2px' }}>
                                                Déposés par le client
                                            </div>
                                        </div>
                                    </div>
                                </div>
                                <div style={{ background: 'white', padding: '20px 24px', display: 'flex', gap: '12px', flexWrap: 'wrap' }}>
                                    {extra?.pieceIdentiteUrl && (
                                        <a
                                            href={extra.pieceIdentiteUrl.startsWith('data:') ? '#' : extra.pieceIdentiteUrl}
                                            onClick={(e) => {
                                                if (extra.pieceIdentiteUrl.startsWith('data:')) {
                                                    e.preventDefault();
                                                    handleDataUrlDownload(extra.pieceIdentiteUrl, 'Piece_Identite.pdf');
                                                }
                                            }}
                                            target={extra.pieceIdentiteUrl.startsWith('data:') ? undefined : "_blank"}
                                            rel="noopener noreferrer"
                                            style={{
                                                display: 'inline-flex', alignItems: 'center', gap: '8px',
                                                padding: '9px 16px', borderRadius: '8px', textDecoration: 'none',
                                                background: '#f1f5f9', border: '1px solid #cbd5e1',
                                                color: '#334155', fontWeight: 600, fontSize: '13px'
                                            }}
                                        >
                                            <Icons.Eye style={{ width: '16px', height: '16px', marginRight: '6px' }} /> Voir la Pièce d'identité
                                        </a>
                                    )}
                                    {extra?.justificatifDomicileUrl && (
                                        <a
                                            href={extra.justificatifDomicileUrl.startsWith('data:') ? '#' : extra.justificatifDomicileUrl}
                                            onClick={(e) => {
                                                if (extra.justificatifDomicileUrl.startsWith('data:')) {
                                                    e.preventDefault();
                                                    handleDataUrlDownload(extra.justificatifDomicileUrl, 'Justificatif_Domicile.pdf');
                                                }
                                            }}
                                            target={extra.justificatifDomicileUrl.startsWith('data:') ? undefined : "_blank"}
                                            rel="noopener noreferrer"
                                            style={{
                                                display: 'inline-flex', alignItems: 'center', gap: '8px',
                                                padding: '9px 16px', borderRadius: '8px', textDecoration: 'none',
                                                background: '#f1f5f9', border: '1px solid #cbd5e1',
                                                color: '#334155', fontWeight: 600, fontSize: '13px'
                                            }}
                                        >
                                            <Icons.Eye style={{ width: '16px', height: '16px', marginRight: '6px' }} /> Voir le Justificatif de domicile
                                        </a>
                                    )}
                                    {(Array.isArray(extra?.justificatifDomicileUrls) ? extra.justificatifDomicileUrls : []).map((url, i) => (
                                        (typeof url === 'string' && url && url !== extra?.justificatifDomicileUrl && !url.startsWith('data:')) ? (
                                            <a key={url} href={url} target="_blank" rel="noopener noreferrer"
                                                style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', padding: '9px 16px', borderRadius: '8px', textDecoration: 'none', background: '#f1f5f9', border: '1px solid #cbd5e1', color: '#334155', fontWeight: 600, fontSize: '13px' }}>
                                                <Icons.Eye style={{ width: '16px', height: '16px', marginRight: '6px' }} /> Justificatif de domicile ({i + 1})
                                            </a>
                                        ) : null
                                    ))}
                                    {extra?.statutsUrl && !String(extra.statutsUrl).startsWith('data:') && (
                                        <a href={extra.statutsUrl} target="_blank" rel="noopener noreferrer"
                                            style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', padding: '9px 16px', borderRadius: '8px', textDecoration: 'none', background: '#f1f5f9', border: '1px solid #cbd5e1', color: '#334155', fontWeight: 600, fontSize: '13px' }}>
                                            <Icons.Eye style={{ width: '16px', height: '16px', marginRight: '6px' }} /> Voir les Statuts
                                        </a>
                                    )}
                                    {extra?.kbisUrl && (
                                        <a
                                            href={extra.kbisUrl.startsWith('data:') ? '#' : extra.kbisUrl}
                                            onClick={(e) => {
                                                if (extra.kbisUrl.startsWith('data:')) {
                                                    e.preventDefault();
                                                    handleDataUrlDownload(extra.kbisUrl, 'Extrait_KBIS.pdf');
                                                }
                                            }}
                                            target={extra.kbisUrl.startsWith('data:') ? undefined : "_blank"}
                                            rel="noopener noreferrer"
                                            style={{
                                                display: 'inline-flex', alignItems: 'center', gap: '8px',
                                                padding: '9px 16px', borderRadius: '8px', textDecoration: 'none',
                                                background: '#f1f5f9', border: '1px solid #cbd5e1',
                                                color: '#334155', fontWeight: 600, fontSize: '13px'
                                            }}
                                        >
                                            <Icons.Eye style={{ width: '16px', height: '16px', marginRight: '6px' }} /> Voir l'Extrait KBIS
                                        </a>
                                    )}
                                    {extra?.contractSignedUrl && (
                                        <a
                                            href={extra.contractSignedUrl === '#local-signature' || extra.contractSignedUrl === FIRMA_DOC_URL || extra.contractSignedUrl.startsWith('data:') ? '#' : extra.contractSignedUrl}
                                            onClick={async (e) => {
                                                if (extra.contractSignedUrl === FIRMA_DOC_URL) {
                                                    // Contrat signé via Firma : PDF scellé stocké chez nous.
                                                    e.preventDefault();
                                                    await downloadFirmaContract('contrat-signe');
                                                } else if (extra.contractSignedUrl.startsWith('data:')) {
                                                    e.preventDefault();
                                                    handleDataUrlDownload(extra.contractSignedUrl, `Contrat_Signe_${client.company || client.id}.pdf`);
                                                } else if (extra.contractSignedUrl === '#local-signature') {
                                                    e.preventDefault();
                                                    if (downloadingDocId) return;
                                                    if (extra?.contractSignatureUrl) {
                                                        setDownloadingDocId('contrat-signe');
                                                        try {
                                                            const { generateSignedContratBlob } = await import('../../../utils/pdfGenerator');
                                                            const blob = await generateSignedContratBlob(client, extra.contractSignatureUrl, await signatureProofFor(extra, 'contract'));
                                                            const url = URL.createObjectURL(blob);
                                                            const a = document.createElement('a');
                                                            a.href = url;
                                                            a.download = `Contrat_Signe_${client.company || client.id}.pdf`;
                                                            document.body.appendChild(a);
                                                            a.click();
                                                            document.body.removeChild(a);
                                                            URL.revokeObjectURL(url);
                                                        } catch (err) {
                                                            console.error(err);
                                                        } finally {
                                                            setDownloadingDocId(null);
                                                        }
                                                    }
                                                }
                                            }}
                                            target={extra.contractSignedUrl === '#local-signature' || extra.contractSignedUrl === FIRMA_DOC_URL || extra.contractSignedUrl.startsWith('data:') ? '_self' : '_blank'}
                                            rel="noopener noreferrer"
                                            style={{
                                                display: 'inline-flex', alignItems: 'center', gap: '8px',
                                                padding: '9px 16px', borderRadius: '8px', textDecoration: 'none',
                                                background: '#f1f5f9', border: '1px solid #cbd5e1',
                                                color: '#334155', fontWeight: 600, fontSize: '13px',
                                                opacity: downloadingDocId === 'contrat-signe' ? 0.6 : 1,
                                                pointerEvents: downloadingDocId ? 'none' : 'auto'
                                            }}
                                        >
                                            {downloadingDocId === 'contrat-signe' ? (extra.contractSignedUrl === FIRMA_DOC_URL ? 'Téléchargement...' : 'Génération...') : <><Icons.Eye style={{ width: '16px', height: '16px', marginRight: '6px' }} /> Voir le Contrat</>}
                                        </a>
                                    )}
                                    {extra?.procurationSignedUrl && (
                                        <a
                                            href={extra.procurationSignedUrl === '#local-procuration' || extra.procurationSignedUrl.startsWith('data:') ? '#' : extra.procurationSignedUrl}
                                            onClick={async (e) => {
                                                if (extra.procurationSignedUrl.startsWith('data:')) {
                                                    e.preventDefault();
                                                    handleDataUrlDownload(extra.procurationSignedUrl, `Procuration_${client.company || client.id}.pdf`);
                                                } else if (extra.procurationSignedUrl === '#local-procuration') {
                                                    e.preventDefault();
                                                    if (downloadingDocId) return;
                                                    if (extra?.procurationSignatureUrl) {
                                                        setDownloadingDocId('procuration-signe');
                                                        try {
                                                            const { generateSignedProcurationBlob } = await import('../../../utils/pdfGenerator');
                                                            const blob = await generateSignedProcurationBlob(client, extra.procurationSignatureUrl, extra.procurationData || {}, await signatureProofFor(extra, 'procuration'));
                                                            const url = URL.createObjectURL(blob);
                                                            const a = document.createElement('a');
                                                            a.href = url;
                                                            a.download = `Procuration_${client.company || client.id}.pdf`;
                                                            document.body.appendChild(a);
                                                            a.click();
                                                            document.body.removeChild(a);
                                                            URL.revokeObjectURL(url);
                                                        } catch (err) {
                                                            console.error(err);
                                                        } finally {
                                                            setDownloadingDocId(null);
                                                        }
                                                    }
                                                }
                                            }}
                                            target={extra.procurationSignedUrl === '#local-procuration' || extra.procurationSignedUrl.startsWith('data:') ? '_self' : '_blank'}
                                            rel="noopener noreferrer"
                                            style={{
                                                display: 'inline-flex', alignItems: 'center', gap: '8px',
                                                padding: '9px 16px', borderRadius: '8px', textDecoration: 'none',
                                                background: '#f1f5f9', border: '1px solid #cbd5e1',
                                                color: '#334155', fontWeight: 600, fontSize: '13px',
                                                opacity: downloadingDocId === 'procuration-signe' ? 0.6 : 1,
                                                pointerEvents: downloadingDocId ? 'none' : 'auto'
                                            }}
                                        >
                                            {downloadingDocId === 'procuration-signe' ? 'Génération...' : <><Icons.Eye style={{ width: '16px', height: '16px', marginRight: '6px' }} /> Voir la Procuration</>}
                                        </a>
                                    )}
                                </div>
                            </div>
                        )}

                        {/* ── STATUT SIGNATURE ÉLECTRONIQUE ─────────────────────── */}
                        {(() => {
                            const contractSigned = extra?.contractSigned;
                            const contractUrl = extra?.contractSignedUrl || (extra?.contractSignatureUrl ? '#local-signature' : null);
                            const contractAt = extra?.contractSignedAt;
                            const procUrl = extra?.procurationSignedUrl || (extra?.procurationSignatureUrl ? '#local-procuration' : null);
                            return (
                                <>
                                    <div style={{
                                        borderRadius: '20px', overflow: 'hidden', marginBottom: '24px',
                                        border: contractSigned ? '2px solid #bbf7d0' : '2px solid #e2e8f0',
                                        boxShadow: '0 4px 24px rgba(0,0,0,0.04)'
                                    }}>
                                        <div style={{
                                            background: contractSigned
                                                ? 'linear-gradient(135deg, #064e3b 0%, #065f46 100%)'
                                                : '#f8fafc',
                                            padding: '20px 24px', color: contractSigned ? 'white' : '#0f172a',
                                            display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                                            borderBottom: contractSigned ? 'none' : '1px solid #e2e8f0'
                                        }}>
                                            <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                                                <span style={{ fontSize: '24px' }}>{contractSigned ? <><Icons.Check style={{ width: '24px', height: '24px', color: '#10B981' }} /></> : <><Icons.Hourglass style={{ width: '24px', height: '24px', color: '#D97706' }} /></>}</span>
                                                <div>
                                                    <div style={{ fontWeight: 800, fontSize: '15px' }}>
                                                        {contractSigned ? 'Contrat signé électroniquement' : 'En attente de signature du contrat'}
                                                    </div>
                                                    <div style={{ fontSize: '12px', color: contractSigned ? 'rgba(255,255,255,0.7)' : '#64748b', marginTop: '2px' }}>
                                                        {contractSigned && contractAt
                                                            ? `Signé le ${new Date(contractAt).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' })} à ${new Date(contractAt).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}`
                                                            : 'Le client n\'a pas encore signé son contrat de domiciliation'}
                                                    </div>
                                                </div>
                                            </div>
                                            {contractSigned && (
                                                <span style={{ background: '#dcfce7', color: '#15803d', fontSize: '11px', fontWeight: 700, padding: '4px 12px', borderRadius: '99px' }}>
                                                    Validé ✔
                                                </span>
                                            )}
                                        </div>
                                        {/* Contrat signé via Firma (#firma-contract) : le PDF scellé se télécharge depuis le
                                            panneau Firma ci-dessous (downloadFirmaSignedContract), jamais regénéré ici. */}
                                        {contractSigned && contractUrl && contractUrl !== FIRMA_DOC_URL && (
                                            <div style={{ background: 'white', padding: '12px 20px' }}>
                                                <a
                                                    href={contractUrl === '#local-signature' || contractUrl.startsWith('data:') ? '#' : contractUrl}
                                                    onClick={async (e) => {
                                                        if (contractUrl && contractUrl.startsWith('data:')) {
                                                            e.preventDefault();
                                                            handleDataUrlDownload(contractUrl, `Contrat_Signe_${client.company || client.id}.pdf`);
                                                            return;
                                                        }
                                                        if (contractUrl === '#local-signature') {
                                                            e.preventDefault();
                                                            if (downloadingDocId) return;
                                                            if (extra?.contractSignatureUrl) {
                                                                setDownloadingDocId('contrat-signe');
                                                                try {
                                                                    const { generateSignedContratBlob } = await import('../../../utils/pdfGenerator');
                                                                    const blob = await generateSignedContratBlob(client, extra.contractSignatureUrl, await signatureProofFor(extra, 'contract'));
                                                                    const url = URL.createObjectURL(blob);
                                                                    const a = document.createElement('a');
                                                                    a.href = url;
                                                                    a.download = `Contrat_Signe_${client.company || client.id}.pdf`;
                                                                    document.body.appendChild(a);
                                                                    a.click();
                                                                    document.body.removeChild(a);
                                                                    URL.revokeObjectURL(url);
                                                                } catch (err) {
                                                                    console.error(err);
                                                                } finally {
                                                                    setDownloadingDocId(null);
                                                                }
                                                            }
                                                        }
                                                    }}
                                                    target={contractUrl === '#local-signature' || contractUrl.startsWith('data:') ? '_self' : '_blank'}
                                                    rel="noopener noreferrer"
                                                    style={{
                                                        display: 'inline-flex', alignItems: 'center', gap: '8px',
                                                        padding: '9px 16px', borderRadius: '8px', textDecoration: 'none',
                                                        background: '#f0fdf4', border: '1.5px solid #bbf7d0',
                                                        color: '#15803d', fontWeight: 700, fontSize: '13px',
                                                        pointerEvents: downloadingDocId ? 'none' : 'auto',
                                                        opacity: downloadingDocId ? 0.7 : 1
                                                    }}
                                                >
                                                    {downloadingDocId === 'contrat-signe' ? (
                                                        <>
                                                            <div style={{ width: '14px', height: '14px', border: '2px solid currentColor', borderTopColor: 'transparent', borderRadius: '50%', animation: 'spin 0.6s linear infinite' }} />
                                                            Génération du PDF...
                                                        </>
                                                    ) : (
                                                        <><Icons.Download style={{ width: '16px', height: '16px' }} /> Télécharger le contrat signé (PDF)</>
                                                    )}
                                                </a>
                                            </div>
                                        )}
                                        {/* Signature Firma : statut, nouvelle demande, archivage, PDF scellé (rien pour un ancien contrat signé). */}
                                        <FirmaAdminPanel client={client} showConfirm={showConfirm} showAlert={showAlert} onUpdate={onUpdate} />
                                    </div>

                                    {/* PROCURATION POSTALE */}
                                    <div style={{
                                        borderRadius: '20px', overflow: 'hidden', marginBottom: '24px',
                                        border: extra?.procurationSigned ? '2px solid #bbf7d0' : '2px solid #e2e8f0',
                                        boxShadow: '0 4px 24px rgba(0,0,0,0.04)'
                                    }}>
                                        <div style={{
                                            background: extra?.procurationSigned
                                                ? 'linear-gradient(135deg, #064e3b 0%, #065f46 100%)'
                                                : '#f8fafc',
                                            padding: '20px 24px', color: extra?.procurationSigned ? 'white' : '#0f172a',
                                            display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                                            borderBottom: extra?.procurationSigned ? 'none' : '1px solid #e2e8f0'
                                        }}>
                                            <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                                                <span style={{ fontSize: '24px' }}>{extra?.procurationSigned ? <><Icons.Check style={{ width: '24px', height: '24px', color: '#10B981' }} /></> : <><Icons.Hourglass style={{ width: '24px', height: '24px', color: '#D97706' }} /></>}</span>
                                                <div>
                                                    <div style={{ fontWeight: 800, fontSize: '15px' }}>
                                                        {!extra?.procurationSigned
                                                            ? 'En attente de signature de la procuration'
                                                            : extra?.procurationDepositedAt ? 'Procuration signée et déposée à La Poste' : 'Procuration signée · dépôt à La Poste en attente'}
                                                    </div>
                                                    <div style={{ fontSize: '12px', color: extra?.procurationSigned ? 'rgba(255,255,255,0.7)' : '#64748b', marginTop: '2px' }}>
                                                        {extra?.procurationSigned && extra?.procurationSignedAt
                                                            ? `Signée le ${new Date(extra.procurationSignedAt).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' })} à ${new Date(extra.procurationSignedAt).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}`
                                                            : 'Le client n\'a pas encore signé sa procuration postale'}
                                                        {extra?.procurationSigned && (extra?.procurationDepositedAt
                                                            ? ` · déposée à La Poste le ${new Date(extra.procurationDepositedAt).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' })}`
                                                            : ` · pas encore déposée à La Poste (${(extra?.dpc_procuration_reminders || []).length} relance(s) envoyée(s))`)}
                                                    </div>
                                                </div>
                                            </div>
                                            {extra?.procurationSigned && (
                                                <span style={{ background: extra?.procurationDepositedAt ? '#dcfce7' : '#fef3c7', color: extra?.procurationDepositedAt ? '#15803d' : '#b45309', fontSize: '11px', fontWeight: 700, padding: '4px 12px', borderRadius: '99px' }}>
                                                    {extra?.procurationDepositedAt ? 'Validé ✔' : 'À déposer'}
                                                </span>
                                            )}
                                        </div>
                                        {extra?.procurationSigned && (
                                            <div style={{ background: 'white', padding: '12px 20px 0' }}>
                                                <button
                                                    type="button"
                                                    onClick={() => handleProcurationDeposit(!extra?.procurationDepositedAt)}
                                                    style={{ padding: '8px 14px', borderRadius: '8px', border: '1px solid #cbd5e1', background: '#f8fafc', color: '#0f172a', fontSize: '12px', fontWeight: 600, cursor: 'pointer' }}
                                                >
                                                    {extra?.procurationDepositedAt ? 'Annuler le dépôt à La Poste' : 'Marquer comme déposée à La Poste'}
                                                </button>
                                            </div>
                                        )}
                                        {extra?.procurationSigned && procUrl && (
                                            <div style={{ background: 'white', padding: '12px 20px' }}>
                                                <a
                                                    href={procUrl === '#local-procuration' || procUrl.startsWith('data:') ? '#' : procUrl}
                                                    onClick={async (e) => {
                                                        if (procUrl && procUrl.startsWith('data:')) {
                                                            e.preventDefault();
                                                            handleDataUrlDownload(procUrl, `Procuration_${client.company || client.id}.pdf`);
                                                            return;
                                                        }
                                                        if (procUrl === '#local-procuration') {
                                                            e.preventDefault();
                                                            if (downloadingDocId) return;
                                                            if (extra?.procurationSignatureUrl) {
                                                                setDownloadingDocId('procuration-signe');
                                                                try {
                                                                    const { generateSignedProcurationBlob } = await import('../../../utils/pdfGenerator');
                                                                    const blob = await generateSignedProcurationBlob(client, extra.procurationSignatureUrl, extra.procurationData || {}, await signatureProofFor(extra, 'procuration'));
                                                                    const url = URL.createObjectURL(blob);
                                                                    const a = document.createElement('a');
                                                                    a.href = url;
                                                                    a.download = `Procuration_${client.company || client.id}.pdf`;
                                                                    document.body.appendChild(a);
                                                                    a.click();
                                                                    document.body.removeChild(a);
                                                                    URL.revokeObjectURL(url);
                                                                } catch (err) {
                                                                    console.error(err);
                                                                } finally {
                                                                    setDownloadingDocId(null);
                                                                }
                                                            }
                                                        }
                                                    }}
                                                    target={procUrl === '#local-procuration' || procUrl.startsWith('data:') ? '_self' : '_blank'}
                                                    rel="noopener noreferrer"
                                                    style={{
                                                        display: 'inline-flex', alignItems: 'center', gap: '8px',
                                                        padding: '10px 16px', borderRadius: '8px', textDecoration: 'none',
                                                        background: '#f0fdf4', border: '1.5px solid #bbf7d0',
                                                        color: '#15803d', fontWeight: 700, fontSize: '13px',
                                                        pointerEvents: downloadingDocId ? 'none' : 'auto',
                                                        opacity: downloadingDocId ? 0.7 : 1
                                                    }}
                                                >
                                                    {downloadingDocId === 'procuration-signe' ? (
                                                        <>
                                                            <div style={{ width: '14px', height: '14px', border: '2px solid currentColor', borderTopColor: 'transparent', borderRadius: '50%', animation: 'spin 0.6s linear infinite' }} />
                                                            Génération du PDF...
                                                        </>
                                                    ) : (
                                                        <><Icons.Download style={{ width: '16px', height: '16px' }} /> Télécharger la procuration</>
                                                    )}
                                                </a>
                                            </div>
                                        )}
                                    </div>
                                </>
                            );
                        })()}

                        <div style={{
                            borderRadius: '20px', overflow: 'hidden', marginBottom: '24px',
                            background: 'white',
                            boxShadow: '0 4px 24px rgba(0,0,0,0.04)',
                            border: '1px solid #e2e8f0'
                        }}>
                            <div style={{
                                background: '#f8fafc',
                                padding: '16px 24px', color: '#0f172a',
                                display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                                borderBottom: '1px solid #e2e8f0'
                            }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                                    <div style={{ width: '36px', height: '36px', background: 'white', borderRadius: '10px', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '18px', boxShadow: '0 1px 2px rgba(0,0,0,0.03)', border: '1px solid #e2e8f0' }}>📂</div>
                                    <div>
                                        <div style={{ fontWeight: 800, fontSize: '15px' }}>
                                            Documents Déposés / Partagés
                                        </div>
                                        <div style={{ fontSize: '12px', color: '#64748b', marginTop: '2px' }}>
                                            Documents additionnels liés au client
                                        </div>
                                    </div>
                                </div>
                                <div style={{ display: 'flex', gap: '8px' }}>
                                    <input
                                        type="file"
                                        id="admin-file-upload"
                                        accept={ACCEPTED_DOCUMENT_TYPES}
                                        style={{ display: 'none' }}
                                        onChange={handleFileChange}
                                        disabled={isUploading}
                                    />
                                    <button
                                        style={{ background: '#0F172A', color: 'white', border: 'none', padding: '8px 16px', borderRadius: '8px', fontWeight: '600', cursor: 'pointer', fontSize: '12.5px', display: 'flex', alignItems: 'center', gap: '6px' }}
                                        onClick={handleUploadClick}
                                        disabled={isUploading}
                                    >
                                        {isUploading ? 'Envoi...' : <><span><Icons.UploadCloud style={{ width: '16px', height: '16px' }} /></span> Uploader</>}
                                    </button>
                                </div>
                            </div>
                            <div style={{ padding: '20px 24px' }}>
                                <div
                                    className="card-body"
                                    onDragOver={onDragOver}
                                    onDrop={onDrop}
                                    style={{ minHeight: '250px', position: 'relative' }}
                                >
                                    {isUploading && (
                                        <div style={{
                                            position: 'absolute',
                                            top: 0, left: 0, right: 0, bottom: 0,
                                            background: 'rgba(255, 255, 255, 0.8)',
                                            display: 'flex',
                                            flexDirection: 'column',
                                            alignItems: 'center',
                                            justifyContent: 'center',
                                            zIndex: 10,
                                            borderRadius: '12px',
                                            backdropFilter: 'blur(2px)'
                                        }}>
                                            <div style={{
                                                width: '36px',
                                                height: '36px',
                                                border: '3.5px solid #e2e8f0',
                                                borderTopColor: '#6366F1',
                                                borderRadius: '50%',
                                                animation: 'spin 0.8s linear infinite',
                                                marginBottom: '12px'
                                            }} />
                                            <p style={{ margin: 0, fontWeight: 700, fontSize: '14px', color: '#1E293B' }}>
                                                Traitement et envoi du document...
                                            </p>
                                        </div>
                                    )}
                                    {isLoading && (!documents || documents.length === 0) ? (
                                        <div className="empty-state-full"><p>Chargement...</p></div>
                                    ) : (
                                        <div style={{ display: 'flex', flexDirection: 'column', gap: '24px', width: '100%' }}>
                                            {/* Documents from Client */}
                                            <div>
                                                <h3 style={{ fontSize: '14px', fontWeight: 600, color: '#475569', marginBottom: '12px', borderBottom: '1px solid #e2e8f0', paddingBottom: '8px' }}>
                                                    Documents déposés par le client
                                                </h3>
                                                <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                                                    {(documents || []).filter(doc => {
                                                        if (!doc || doc.owner !== 'client') return false;
                                                        const name = doc.name?.toLowerCase() || '';
                                                        if (name.includes('kbis')) return false;
                                                        if (name.includes('contrat signé')) return false;
                                                        if (name.includes('procuration signée')) return false;
                                                        if (name.includes('procuration postale')) return false;
                                                        return true;
                                                    }).map(doc => {
                                                        return (
                                                            <div key={doc.id} style={{
                                                                display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                                                                background: 'white', border: '1px solid #e2e8f0', borderRadius: '10px',
                                                                padding: '12px 16px', width: '100%', maxWidth: '450px',
                                                                boxShadow: '0 1px 3px rgba(0,0,0,0.02)', position: 'relative'
                                                            }}>
                                                                {downloadingDocId === doc.id && (
                                                                    <div style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, background: 'rgba(255,255,255,0.8)', display: 'flex', alignItems: 'center', justifyContent: 'center', borderRadius: '10px', zIndex: 10 }}>
                                                                        <div style={{ width: '16px', height: '16px', border: '2px solid #E2E8F0', borderTopColor: '#6366F1', borderRadius: '50%', animation: 'spin 0.6s linear infinite' }} />
                                                                    </div>
                                                                )}
                                                                <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                                                                    <div style={{ width: '32px', height: '32px', borderRadius: '8px', background: '#f8fafc', border: '1px solid #e2e8f0', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '16px' }}>
                                                                        📄
                                                                    </div>
                                                                    <span style={{ fontWeight: 600, color: '#334155', fontSize: '13.5px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: '220px' }} title={doc.title || doc.name || 'Document'}>
                                                                        {doc.title || doc.name || 'Document sans titre'}
                                                                    </span>
                                                                </div>
                                                                <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                                                                    <a
                                                                        href={(doc.url === '#local-signature' || doc.url === '#local-procuration' || doc.url === FIRMA_DOC_URL || (doc.url && doc.url.startsWith('data:'))) ? '#' : doc.url}
                                                                        onClick={async (e) => {
                                                                            if (doc.url === FIRMA_DOC_URL) {
                                                                                // Contrat signé via Firma : PDF scellé stocké chez nous.
                                                                                e.preventDefault();
                                                                                await downloadFirmaContract(doc.id);
                                                                                return;
                                                                            }
                                                                            if (doc.url && doc.url.startsWith('data:')) {
                                                                                e.preventDefault();
                                                                                handleDataUrlDownload(doc.url, doc.name || 'document.pdf');
                                                                                return;
                                                                            }
                                                                            if (doc.url === '#local-signature') {
                                                                                e.preventDefault();
                                                                                if (downloadingDocId) return;
                                                                                let extraInfo = typeof client.extra_info === 'string' ? JSON.parse(client.extra_info) : client.extra_info;
                                                                                if (extraInfo?.contractSignatureUrl) {
                                                                                    setDownloadingDocId(doc.id);
                                                                                    try {
                                                                                        const { generateSignedContratBlob } = await import('../../../utils/pdfGenerator');
                                                                                        const blob = await generateSignedContratBlob(client, extraInfo.contractSignatureUrl, await signatureProofFor(extraInfo, 'contract'));
                                                                                        const url = URL.createObjectURL(blob);
                                                                                        const a = document.createElement('a');
                                                                                        a.href = url;
                                                                                        a.download = `Contrat_Signe_${client.company || client.id}.pdf`;
                                                                                        document.body.appendChild(a);
                                                                                        a.click();
                                                                                        document.body.removeChild(a);
                                                                                        URL.revokeObjectURL(url);
                                                                                    } catch (err) {
                                                                                        console.error(err);
                                                                                    } finally {
                                                                                        setDownloadingDocId(null);
                                                                                    }
                                                                                }
                                                                            } else if (doc.url === '#local-procuration') {
                                                                                e.preventDefault();
                                                                                if (downloadingDocId) return;
                                                                                let extraInfo = typeof client.extra_info === 'string' ? JSON.parse(client.extra_info) : client.extra_info;
                                                                                if (extraInfo?.procurationSignatureUrl) {
                                                                                    setDownloadingDocId(doc.id);
                                                                                    try {
                                                                                        const { generateSignedProcurationBlob } = await import('../../../utils/pdfGenerator');
                                                                                        const blob = await generateSignedProcurationBlob(client, extraInfo.procurationSignatureUrl, extraInfo.procurationData || {}, await signatureProofFor(extraInfo, 'procuration'));
                                                                                        const url = URL.createObjectURL(blob);
                                                                                        const a = document.createElement('a');
                                                                                        a.href = url;
                                                                                        a.download = `Procuration_${client.company || client.id}.pdf`;
                                                                                        document.body.appendChild(a);
                                                                                        a.click();
                                                                                        document.body.removeChild(a);
                                                                                        URL.revokeObjectURL(url);
                                                                                    } catch (err) {
                                                                                        console.error(err);
                                                                                    } finally {
                                                                                        setDownloadingDocId(null);
                                                                                    }
                                                                                }
                                                                            }
                                                                        }}
                                                                        target={(doc.url === '#local-signature' || doc.url === '#local-procuration' || doc.url === FIRMA_DOC_URL || (doc.url && doc.url.startsWith('data:'))) ? '_self' : '_blank'}
                                                                        rel="noopener noreferrer"
                                                                        style={{ color: '#0f172a', background: '#f8fafc', border: '1px solid #e2e8f0', padding: '6px 12px', borderRadius: '6px', fontSize: '12.5px', fontWeight: 600, textDecoration: 'none', transition: 'all 0.2s' }}
                                                                    >
                                                                        Ouvrir
                                                                    </a>
                                                                    <button
                                                                        onClick={async (e) => {
                                                                            e.preventDefault();
                                                                            e.stopPropagation();
                                                                            if (await appConfirm("Supprimer ce document ?", { isDanger: true, confirmText: 'Supprimer', title: 'Supprimer le document' })) {
                                                                                try {
                                                                                    await adminDataService.deleteDocument(doc.id);
                                                                                    const updatedDocs = await adminDataService.getDocuments(client.id);
                                                                                    setDocuments(Array.isArray(updatedDocs) ? updatedDocs : []);
                                                                                } catch (err) {
                                                                                    appAlert("Erreur lors de la suppression");
                                                                                }
                                                                            }
                                                                        }}
                                                                        style={{ color: '#ef4444', background: '#fee2e2', border: '1px solid #fca5a5', padding: '6px 12px', borderRadius: '6px', fontSize: '12.5px', fontWeight: 600, cursor: 'pointer', transition: 'all 0.2s' }}
                                                                        title="Supprimer ce document"
                                                                    >
                                                                        Supprimer
                                                                    </button>
                                                                </div>
                                                            </div>
                                                        );
                                                    })}
                                                    {(documents || []).filter(doc => {
                                                        if (!doc || doc.owner !== 'client') return false;
                                                        const name = doc.name?.toLowerCase() || '';
                                                        if (name.includes('kbis')) return false;
                                                        if (name.includes('contrat signé')) return false;
                                                        if (name.includes('procuration signée')) return false;
                                                        if (name.includes('procuration postale')) return false;
                                                        return true;
                                                    }).length === 0 && (
                                                            <div style={{ fontSize: '13px', color: '#94A3B8', fontStyle: 'italic' }}>Aucun document déposé par le client.</div>
                                                        )}
                                                </div>
                                            </div>

                                            {/* Documents from Admin */}
                                            <div>
                                                <h3 style={{ fontSize: '14px', fontWeight: 600, color: '#475569', marginBottom: '12px', borderBottom: '1px solid #e2e8f0', paddingBottom: '8px' }}>
                                                    Documents déposés par MW CREA (Admin)
                                                </h3>
                                                <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                                                    {(documents || []).filter(doc => doc && doc.owner !== 'client').map(doc => {
                                                        return (
                                                            <div key={doc.id} style={{
                                                                display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                                                                background: 'white', border: '1px solid #e2e8f0', borderRadius: '10px',
                                                                padding: '12px 16px', width: '100%', maxWidth: '450px',
                                                                boxShadow: '0 1px 3px rgba(0,0,0,0.02)', position: 'relative'
                                                            }}>
                                                                {downloadingDocId === doc.id && (
                                                                    <div style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, background: 'rgba(255,255,255,0.8)', display: 'flex', alignItems: 'center', justifyContent: 'center', borderRadius: '10px', zIndex: 10 }}>
                                                                        <div style={{ width: '16px', height: '16px', border: '2px solid #E2E8F0', borderTopColor: '#6366F1', borderRadius: '50%', animation: 'spin 0.6s linear infinite' }} />
                                                                    </div>
                                                                )}
                                                                <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                                                                    <div style={{ width: '32px', height: '32px', borderRadius: '8px', background: '#f8fafc', border: '1px solid #e2e8f0', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '16px' }}>
                                                                        📄
                                                                    </div>
                                                                    <span style={{ fontWeight: 600, color: '#334155', fontSize: '13.5px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: '220px' }} title={doc.title || doc.name || 'Document'}>
                                                                        {doc.title || doc.name || 'Document sans titre'}
                                                                    </span>
                                                                </div>
                                                                <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                                                                    <a
                                                                        href={(doc.url && doc.url.startsWith('data:')) ? '#' : doc.url}
                                                                        onClick={(e) => {
                                                                            if (doc.url && doc.url.startsWith('data:')) {
                                                                                e.preventDefault();
                                                                                handleDataUrlDownload(doc.url, doc.name || 'document.pdf');
                                                                            }
                                                                        }}
                                                                        target={(doc.url && doc.url.startsWith('data:')) ? undefined : "_blank"}
                                                                        rel="noopener noreferrer"
                                                                        style={{ color: '#0f172a', background: '#f8fafc', border: '1px solid #e2e8f0', padding: '6px 12px', borderRadius: '6px', fontSize: '12.5px', fontWeight: 600, textDecoration: 'none', transition: 'all 0.2s' }}
                                                                    >
                                                                        Ouvrir
                                                                    </a>
                                                                    <button
                                                                        onClick={async (e) => {
                                                                            e.preventDefault();
                                                                            e.stopPropagation();
                                                                            if (await appConfirm("Supprimer ce document ?", { isDanger: true, confirmText: 'Supprimer', title: 'Supprimer le document' })) {
                                                                                try {
                                                                                    await adminDataService.deleteDocument(doc.id);
                                                                                    const updatedDocs = await adminDataService.getDocuments(client.id);
                                                                                    setDocuments(Array.isArray(updatedDocs) ? updatedDocs : []);
                                                                                } catch (err) {
                                                                                    appAlert("Erreur lors de la suppression");
                                                                                }
                                                                            }
                                                                        }}
                                                                        style={{ color: '#ef4444', background: '#fee2e2', border: '1px solid #fca5a5', padding: '6px 12px', borderRadius: '6px', fontSize: '12.5px', fontWeight: 600, cursor: 'pointer', transition: 'all 0.2s' }}
                                                                        title="Supprimer ce document"
                                                                    >
                                                                        Supprimer
                                                                    </button>
                                                                </div>
                                                            </div>
                                                        );
                                                    })}
                                                    {(documents || []).filter(doc => doc && doc.owner !== 'client').length === 0 && (
                                                        <div style={{ fontSize: '13px', color: '#94A3B8', fontStyle: 'italic' }}>Aucun document administratif.</div>
                                                    )}
                                                </div>
                                            </div>
                                        </div>
                                    )}
                                </div>
                            </div>
                        </div>
                    </>
                );
            case 'courrier':
                return (
                    <>
                        <div style={{
                            background: '#ffffff',
                            border: '1px solid #E2E8F0',
                            padding: '24px',
                            borderRadius: '20px',
                            marginBottom: '24px',
                            boxShadow: '0 4px 24px rgba(0,0,0,0.04)'
                        }}>
                            <h3 style={{ fontSize: '16px', fontWeight: '800', color: '#0F172A', margin: '0 0 16px 0' }}>Demandes de réexpédition physique</h3>
                            {reexpeditions.length === 0 ? (
                                <div style={{ color: '#64748B', fontSize: '13px' }}>Aucune demande pour ce client.</div>
                            ) : (
                                <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                                    {reexpeditions.map((r) => (
                                        <div key={r.id} style={{ padding: '16px', borderRadius: '12px', border: '1px solid #E2E8F0', background: r.status === 'en_attente' ? '#FFFBEB' : 'white' }}>
                                            <div style={{ display: 'flex', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' }}>
                                                <div>
                                                    <div style={{ fontWeight: 700, fontSize: '14px', color: '#0F172A' }}>{r.address}</div>
                                                    {r.notes ? <div style={{ fontSize: '12px', color: '#64748B', marginTop: '4px' }}>{r.notes}</div> : null}
                                                    <div style={{ fontSize: '11px', color: '#94A3B8', marginTop: '6px' }}>
                                                        {r.createdAt ? new Date(r.createdAt).toLocaleString('fr-FR') : ''} · {r.status === 'en_attente' ? 'En attente' : r.status === 'expediee' ? 'Expédiée' : 'Refusée'}
                                                    </div>
                                                </div>
                                                {r.status === 'en_attente' && (
                                                    <div style={{ display: 'flex', gap: '8px' }}>
                                                        <button
                                                            type="button"
                                                            disabled={isUpdatingReexp}
                                                            onClick={async () => {
                                                                setIsUpdatingReexp(true);
                                                                try {
                                                                    await adminDataService.updateReexpeditionStatus(r.id, 'expediee');
                                                                    if (client.email) {
                                                                        const { sendReexpeditionStatusEmail } = await import('../../../utils/emailService');
                                                                        const mailed = await sendReexpeditionStatusEmail({
                                                                            email: client.email,
                                                                            nom: client.name,
                                                                            status: 'expediee',
                                                                            address: r.address,
                                                                        });
                                                                        if (!mailed) await showAlert?.('Statut enregistré, mais l’email au client n’a pas pu partir (voir l’historique des emails).');
                                                                    }
                                                                    await adminDataService.addMessage(client.id, {
                                                                        sender: 'admin',
                                                                        content: `Votre courrier a été réexpédié vers : ${r.address}`,
                                                                    });
                                                                    const updated = await adminDataService.getClientReexpeditions(client.id);
                                                                    setReexpeditions(Array.isArray(updated) ? updated : []);
                                                                    onUpdate?.();
                                                                } catch (e) {
                                                                    console.error(e);
                                                                    await showAlert?.('Erreur lors du traitement.');
                                                                } finally {
                                                                    setIsUpdatingReexp(false);
                                                                }
                                                            }}
                                                            style={{ padding: '8px 12px', background: '#10B981', color: 'white', border: 'none', borderRadius: '8px', fontWeight: 600, cursor: 'pointer', fontSize: '13px' }}
                                                        >
                                                            Marquer expédiée
                                                        </button>
                                                        <button
                                                            type="button"
                                                            disabled={isUpdatingReexp}
                                                            onClick={async () => {
                                                                setIsUpdatingReexp(true);
                                                                try {
                                                                    await adminDataService.updateReexpeditionStatus(r.id, 'refusee');
                                                                    if (client.email) {
                                                                        const { sendReexpeditionStatusEmail } = await import('../../../utils/emailService');
                                                                        const mailed = await sendReexpeditionStatusEmail({
                                                                            email: client.email,
                                                                            nom: client.name,
                                                                            status: 'refusee',
                                                                            address: r.address,
                                                                        });
                                                                        if (!mailed) await showAlert?.('Statut enregistré, mais l’email au client n’a pas pu partir (voir l’historique des emails).');
                                                                    }
                                                                    await adminDataService.addMessage(client.id, {
                                                                        sender: 'admin',
                                                                        content: 'Votre demande de réexpédition n’a pas pu être traitée. Contactez-nous pour plus d’informations.',
                                                                    });
                                                                    const updated = await adminDataService.getClientReexpeditions(client.id);
                                                                    setReexpeditions(Array.isArray(updated) ? updated : []);
                                                                    onUpdate?.();
                                                                } catch (e) {
                                                                    console.error(e);
                                                                    await showAlert?.('Erreur lors du traitement.');
                                                                } finally {
                                                                    setIsUpdatingReexp(false);
                                                                }
                                                            }}
                                                            style={{ padding: '8px 12px', background: 'white', color: '#EF4444', border: '1px solid #FECACA', borderRadius: '8px', fontWeight: 600, cursor: 'pointer', fontSize: '13px' }}
                                                        >
                                                            Refuser
                                                        </button>
                                                    </div>
                                                )}
                                            </div>
                                        </div>
                                    ))}
                                </div>
                            )}
                        </div>
                        <div style={{
                            background: '#ffffff',
                            border: '1px solid #E2E8F0',
                            padding: '24px',
                            borderRadius: '20px',
                            marginBottom: '24px',
                            boxShadow: '0 4px 24px rgba(0,0,0,0.04)'
                        }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '12px', marginBottom: '24px' }}>
                                <div style={{ width: '40px', height: '40px', background: '#F8FAFC', borderRadius: '10px', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '20px' }}><Icons.Mailbox style={{ width: '20px', height: '20px', color: '#64748B' }} /></div>
                                <div>
                                    <h3 style={{ fontSize: '16px', fontWeight: '800', color: '#0F172A', margin: 0 }}>Dépôt de Courrier</h3>
                                    <div style={{ color: '#64748B', fontSize: '13px', marginTop: '2px' }}>Numérisez et déposez les courriers reçus pour ce client. Une notification email lui sera envoyée.</div>
                                </div>
                            </div>

                            <form onSubmit={confirmMailUpload} style={{ display: 'flex', flexDirection: 'column', gap: '16px', background: '#F8FAFC', padding: '20px', borderRadius: '12px', border: '1px solid #E2E8F0' }}>
                                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '16px' }}>
                                    <div>
                                        <label style={{ fontSize: '13px', fontWeight: '700', color: '#334155', display: 'block', marginBottom: '6px' }}>Expéditeur du courrier</label>
                                        <input
                                            type="text"
                                            value={mailFrom}
                                            onChange={e => setMailFrom(e.target.value)}
                                            placeholder="Ex: URSSAF, Impôts, Fournisseur..."
                                            style={{ width: '100%', padding: '10px 14px', borderRadius: '8px', border: '1px solid #CBD5E1', fontSize: '14px', boxSizing: 'border-box' }}
                                            required
                                        />
                                    </div>
                                    <div>
                                        <label style={{ fontSize: '13px', fontWeight: '700', color: '#334155', display: 'block', marginBottom: '6px' }}>Type de courrier</label>
                                        <select
                                            value={mailType}
                                            onChange={e => setMailType(e.target.value)}
                                            style={{ width: '100%', padding: '10px 14px', borderRadius: '8px', border: '1px solid #CBD5E1', fontSize: '14px', boxSizing: 'border-box' }}
                                        >
                                            <option value="Lettre simple">Lettre simple</option>
                                            <option value="Lettre recommandée">Lettre recommandée</option>
                                            <option value="Colis">Colis</option>
                                        </select>
                                    </div>
                                </div>

                                <div>
                                    <label style={{ fontSize: '13px', fontWeight: '700', color: '#334155', display: 'block', marginBottom: '6px' }}>Fichier numérisé (PDF ou Image)</label>
                                    <input
                                        id="mail-file-input"
                                        type="file"
                                        accept={ACCEPTED_DOCUMENT_TYPES}
                                        onChange={handleMailFileChange}
                                        style={{ width: '100%', padding: '10px 14px', borderRadius: '8px', border: '1px dashed #94A3B8', fontSize: '14px', boxSizing: 'border-box', background: 'white' }}
                                    />
                                </div>

                                <button
                                    type="submit"
                                    disabled={isUploadingMail}
                                    style={{ background: '#0F172A', color: 'white', border: 'none', padding: '12px 24px', borderRadius: '8px', fontWeight: '600', cursor: isUploadingMail ? 'not-allowed' : 'pointer', fontSize: '14px', opacity: isUploadingMail ? 0.7 : 1, marginTop: '8px', display: 'flex', justifyContent: 'center', gap: '8px' }}
                                >
                                    {isUploadingMail ? 'Envoi en cours...' : <><span><Icons.Send style={{ width: '16px', height: '16px' }} /></span> Déposer le courrier et notifier</>}
                                </button>
                            </form>
                        </div>

                        <div style={{
                            background: '#ffffff',
                            border: '1px solid #E2E8F0',
                            padding: '24px',
                            borderRadius: '20px',
                            boxShadow: '0 4px 24px rgba(0,0,0,0.04)'
                        }}>
                            <h3 style={{ fontSize: '16px', fontWeight: '800', color: '#0F172A', margin: '0 0 16px 0' }}>Historique des courriers</h3>

                            {(!mails || mails.length === 0) ? (
                                <div style={{ textAlign: 'center', padding: '40px', color: '#64748B', background: '#F8FAFC', borderRadius: '12px', border: '1px dashed #CBD5E1' }}>
                                    Aucun courrier numérisé pour ce client.
                                </div>
                            ) : (
                                <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                                    {mails.map(m => (
                                        <div key={m.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '16px', borderRadius: '12px', border: '1px solid #E2E8F0', background: 'white' }}>
                                            <div style={{ display: 'flex', alignItems: 'center', gap: '16px' }}>
                                                <div style={{ width: '40px', height: '40px', borderRadius: '8px', background: '#F1F5F9', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '20px' }}>
                                                    {m.type === 'Colis' ? <><Icons.Package style={{ width: '20px', height: '20px', color: '#64748B' }} /></> : m.type.includes('recommandée') ? <><Icons.FileText style={{ width: '16px', height: '16px' }} /></> : <><Icons.Mail style={{ width: '16px', height: '16px', display: 'inline-block', verticalAlign: 'middle', marginRight: '6px' }} /></>}
                                                </div>
                                                <div>
                                                    <div style={{ fontWeight: '700', fontSize: '14px', color: '#0F172A' }}>{m.from}</div>
                                                    <div style={{ fontSize: '12px', color: '#64748B', display: 'flex', gap: '8px', marginTop: '4px' }}>
                                                        <span style={{ background: '#F1F5F9', padding: '2px 8px', borderRadius: '10px' }}>{m.type}</span>
                                                        <span>•</span>
                                                        <span>{formatDateLong(m.date)}</span>
                                                    </div>
                                                </div>
                                            </div>
                                            <div style={{ display: 'flex', gap: '8px' }}>
                                                {m.preview && (
                                                    <a
                                                        href={m.preview}
                                                        target="_blank"
                                                        rel="noopener noreferrer"
                                                        onClick={(e) => { if (String(m.preview).startsWith('data:')) { e.preventDefault(); openDataUrl(m.preview); } }}
                                                        style={{ padding: '8px 16px', background: '#F8FAFC', color: '#0F172A', border: '1px solid #E2E8F0', borderRadius: '6px', fontSize: '13px', fontWeight: '600', textDecoration: 'none', cursor: 'pointer' }}
                                                    >
                                                        Ouvrir
                                                    </a>
                                                )}
                                                <button
                                                    onClick={async () => {
                                                        if (!(await showConfirm('Supprimer définitivement ce courrier ?', { isDanger: true, confirmText: 'Supprimer' }))) return;
                                                        try {
                                                            await adminDataService.deleteMail(m.id);
                                                            const updatedMails = await adminDataService.getClientMail(client.id);
                                                            setMails(Array.isArray(updatedMails) ? updatedMails : []);
                                                        } catch (err) {
                                                            console.error('Suppression du courrier :', err);
                                                            await showAlert('Suppression impossible. Réessayez.', { isDanger: true });
                                                        }
                                                    }}
                                                    style={{ padding: '8px 12px', background: 'transparent', color: '#EF4444', border: '1px solid #FEE2E2', borderRadius: '6px', fontSize: '13px', fontWeight: '600', cursor: 'pointer' }}
                                                >
                                                    Supprimer
                                                </button>
                                            </div>
                                        </div>
                                    ))}
                                </div>
                            )}
                        </div>
                    </>
                );
            case 'messages':
                return (
                    <>
                        <div className="card-header" style={{ borderBottom: '1px solid #F1F5F9', paddingBottom: '16px' }}>
                            <h2 style={{ fontSize: '18px', fontWeight: '700', color: '#0F172A' }}>Chat avec {client.name}</h2>
                        </div>
                        <div className="card-body" style={{ height: '400px', display: 'flex', flexDirection: 'column', background: '#FFFFFF' }}>
                            <div className="messages-list" style={{ flex: 1, overflowY: 'auto', padding: '20px', display: 'flex', flexDirection: 'column', gap: '16px' }}>
                                {messages.length === 0 ? (
                                    <div style={{ textAlign: 'center', color: '#64748B', marginTop: '40px', fontSize: '14px' }}>
                                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" style={{ width: 40, height: 40, opacity: 0.3, marginBottom: '12px' }}><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"></path></svg>
                                        <p>Aucun message. Envoyez le premier message au client.</p>
                                    </div>
                                ) : (
                                    messages.map(m => (
                                        <div key={m.id} style={{ alignSelf: m.sender === 'admin' ? 'flex-end' : 'flex-start', maxWidth: '75%' }}>
                                            <div style={{
                                                background: m.sender === 'admin' ? '#0F172A' : '#F1F5F9',
                                                color: m.sender === 'admin' ? '#FFFFFF' : '#0F172A',
                                                padding: '12px 16px',
                                                borderRadius: '12px',
                                                fontSize: '14px',
                                                fontWeight: '500',
                                                lineHeight: '1.5',
                                                boxShadow: '0 1px 2px rgba(0,0,0,0.05)',
                                                borderBottomRightRadius: m.sender === 'admin' ? '2px' : '12px',
                                                borderBottomLeftRadius: m.sender === 'admin' ? '12px' : '2px'
                                            }}>
                                                {m.content}
                                            </div>
                                            <div style={{ fontSize: '11px', color: '#94A3B8', marginTop: '6px', textAlign: m.sender === 'admin' ? 'right' : 'left', padding: '0 4px' }}>
                                                {new Date(m.createdAt).toLocaleString('fr-FR', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: 'short' })}
                                            </div>
                                        </div>
                                    ))
                                )}
                            </div>
                            <form onSubmit={handleSendMessage} style={{ padding: '16px', borderTop: '1px solid #F1F5F9', display: 'flex', gap: '12px', background: '#F8FAFC', borderBottomLeftRadius: '12px', borderBottomRightRadius: '12px' }}>
                                <input
                                    type="text"
                                    placeholder="Écrivez votre message..."
                                    style={{
                                        flex: 1,
                                        height: '44px',
                                        borderRadius: '8px',
                                        border: '1px solid #E2E8F0',
                                        padding: '0 16px',
                                        fontSize: '14px',
                                        background: '#FFFFFF',
                                        color: '#0F172A',
                                        outline: 'none',
                                        transition: 'border-color 0.2s'
                                    }}
                                    value={newMessage}
                                    onChange={e => setNewMessage(e.target.value)}
                                />
                                <button
                                    type="submit"
                                    style={{
                                        background: '#0F172A',
                                        color: '#FFFFFF',
                                        border: 'none',
                                        borderRadius: '8px',
                                        padding: '0 16px',
                                        fontWeight: '600',
                                        fontSize: '14px',
                                        cursor: 'pointer',
                                        display: 'flex',
                                        alignItems: 'center',
                                        gap: '6px'
                                    }}
                                >
                                    Envoyer
                                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" style={{ width: 14, height: 14 }}><line x1="22" y1="2" x2="11" y2="13"></line><polygon points="22 2 15 22 11 13 2 9 22 2"></polygon></svg>
                                </button>
                            </form>
                        </div>
                    </>
                );
            case 'facturation':
                return (
                    <>
                        <div className="card-header" style={{ display: 'block', borderBottom: '1px solid #F1F5F9', paddingBottom: '16px' }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                                <h2 style={{ fontSize: '18px', fontWeight: '700', color: '#0F172A' }}>Historique de facturation ({client.name})</h2>
                                {extra?.stripe_customer_id ? (
                                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                                        <div style={{ padding: '4px 10px', background: '#F1F5F9', borderRadius: '6px', fontSize: '12px', color: '#475569', border: '1px solid #E2E8F0' }}>
                                            <span style={{ fontWeight: 600 }}>ID Stripe:</span>
                                            <code style={{ fontFamily: 'monospace', color: '#0F172A', marginLeft: '4px' }}>{extra.stripe_customer_id}</code>
                                        </div>
                                        <button
                                            onClick={() => setIsStripeSearchOpen(!isStripeSearchOpen)}
                                            style={{ padding: '4px 8px', fontSize: '11px', background: 'white', border: '1px solid #cbd5e1', borderRadius: '4px', cursor: 'pointer' }}
                                        >
                                            Modifier
                                        </button>
                                        <button
                                            onClick={async () => {
                                                const confirmed = await showConfirm('Voulez-vous vraiment délier ce compte Stripe ?', { isDanger: true });
                                                if (confirmed) handleLinkStripeCustomer(null);
                                            }}
                                            style={{ padding: '4px 8px', fontSize: '11px', background: '#FEF2F2', color: '#EF4444', border: '1px solid #FCA5A5', borderRadius: '4px', cursor: 'pointer' }}
                                        >
                                            Délier
                                        </button>
                                    </div>
                                ) : (
                                    <button
                                        onClick={() => setIsStripeSearchOpen(!isStripeSearchOpen)}
                                        style={{ padding: '6px 12px', fontSize: '12px', background: '#6366F1', color: 'white', border: 'none', borderRadius: '6px', cursor: 'pointer', fontWeight: '600' }}
                                    >
                                        🔗 Lier un compte Stripe
                                    </button>
                                )}
                            </div>

                            {isStripeSearchOpen && (
                                <div style={{ marginTop: '16px', padding: '16px', background: '#F8FAFC', borderRadius: '8px', border: '1px solid #E2E8F0' }}>
                                    <h4 style={{ fontSize: '13px', fontWeight: '600', marginBottom: '8px', color: '#334155' }}>Rechercher un client Stripe</h4>
                                    <div style={{ display: 'flex', gap: '8px', marginBottom: '12px' }}>
                                        <input
                                            type="text"
                                            placeholder="Nom ou Email"
                                            value={stripeSearchQuery}
                                            onChange={e => setStripeSearchQuery(e.target.value)}
                                            onKeyDown={e => e.key === 'Enter' && handleSearchStripeCustomers()}
                                            style={{ flex: 1, padding: '8px', border: '1px solid #CBD5E1', borderRadius: '6px', fontSize: '13px' }}
                                        />
                                        <button
                                            onClick={handleSearchStripeCustomers}
                                            disabled={isStripeSearching}
                                            style={{ padding: '8px 16px', background: '#0F172A', color: 'white', border: 'none', borderRadius: '6px', cursor: 'pointer', fontSize: '13px', fontWeight: '600' }}
                                        >
                                            {isStripeSearching ? 'Recherche...' : 'Rechercher'}
                                        </button>
                                    </div>
                                    {stripeSearchResults.length > 0 ? (
                                        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                                            {stripeSearchResults.map(sc => (
                                                <div key={sc.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: 'white', padding: '8px 12px', border: '1px solid #E2E8F0', borderRadius: '6px' }}>
                                                    <div>
                                                        <div style={{ fontSize: '13px', fontWeight: '600', color: '#0F172A' }}>{sc.name || 'Sans nom'}</div>
                                                        <div style={{ fontSize: '11px', color: '#64748B' }}>{sc.email || 'Sans email'} • {sc.id}</div>
                                                    </div>
                                                    <button
                                                        onClick={() => handleLinkStripeCustomer(sc.id)}
                                                        style={{ padding: '6px 12px', fontSize: '11px', background: '#10B981', color: 'white', border: 'none', borderRadius: '4px', cursor: 'pointer', fontWeight: '600' }}
                                                    >
                                                        Sélectionner
                                                    </button>
                                                </div>
                                            ))}
                                        </div>
                                    ) : (
                                        <div style={{ fontSize: '12px', color: '#64748B', textAlign: 'center', padding: '10px' }}>
                                            Aucun résultat
                                        </div>
                                    )}
                                </div>
                            )}
                        </div>
                        <div className="card-body" style={{ minHeight: '250px', padding: '24px', background: '#FFFFFF' }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '24px' }}>
                                <div>
                                    <h3 style={{ fontSize: '16px', fontWeight: '600', color: '#1E293B', marginBottom: '4px' }}>Paiements Abonnements</h3>
                                    <p style={{ color: '#64748B', fontSize: '13px' }}>Historique des derniers prélèvements effectués pour ce compte.</p>
                                </div>
                                <div style={{ display: 'flex', gap: '10px' }}>
                                    <button
                                        className="btn-secondary-sm"
                                        onClick={handleSyncStripe}
                                        style={{
                                            display: 'flex',
                                            alignItems: 'center',
                                            gap: '6px',
                                            border: '1px solid #E2E8F0',
                                            background: '#FFFFFF',
                                            color: '#334155',
                                            fontWeight: '600',
                                            padding: '8px 14px',
                                            borderRadius: '8px',
                                            cursor: 'pointer',
                                            boxShadow: '0 1px 2px rgba(0,0,0,0.05)',
                                            fontSize: '13px'
                                        }}
                                    >
                                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" style={{ width: 14, height: 14 }}><path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67"></path></svg>
                                        Sync Stripe
                                    </button>
                                    <button
                                        className="btn-primary-sm"
                                        onClick={handleAddInvoice}
                                        style={{
                                            display: 'flex',
                                            alignItems: 'center',
                                            gap: '6px',
                                            background: '#0F172A',
                                            color: '#FFFFFF',
                                            border: 'none',
                                            fontWeight: '600',
                                            padding: '8px 14px',
                                            borderRadius: '8px',
                                            cursor: 'pointer',
                                            boxShadow: '0 1px 2px rgba(0,0,0,0.05)',
                                            fontSize: '13px'
                                        }}
                                    >
                                        + Ajouter une facture
                                    </button>
                                </div>
                            </div>

                            {(() => {
                                const ex = parseExtraInfo(client.extra_info);
                                if (!ex.manual_paid_until) return null;
                                const covered = isCoveredOutsideStripe(ex);
                                const until = new Date(ex.manual_paid_until).toLocaleDateString('fr-FR', { day: '2-digit', month: 'long', year: 'numeric' });
                                return (
                                    <div style={{ marginBottom: '14px', padding: '12px 16px', borderRadius: '10px', background: covered ? '#F0FDF4' : '#FFF7ED', border: `1px solid ${covered ? '#BBF7D0' : '#FED7AA'}`, color: covered ? '#166534' : '#9A3412', fontSize: '13px', fontWeight: '600' }}>
                                        {covered
                                            ? `Réglé hors Stripe (${ex.manual_paid_method || 'saisie manuelle'}) : client à jour jusqu'au ${until}. Les échecs de prélèvement Stripe sont ignorés jusqu'à cette date.`
                                            : `Le règlement hors Stripe a expiré le ${until} : enregistrez le nouveau règlement, ou l'abonnement Stripe redevient la référence.`}
                                    </div>
                                );
                            })()}
                            <div style={{ border: '1px solid #F1F5F9', borderRadius: '12px', overflow: 'hidden', boxShadow: '0 1px 3px rgba(0,0,0,0.02)' }}>
                                <table className="admin-table" style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left' }}>
                                    <thead>
                                        <tr style={{ background: '#F8FAFC', borderBottom: '1px solid #F1F5F9' }}>
                                            <th style={{ padding: '12px 16px', fontSize: '12px', fontWeight: '600', color: '#64748B', textTransform: 'uppercase' }}>Facture ID</th>
                                            <th style={{ padding: '12px 16px', fontSize: '12px', fontWeight: '600', color: '#64748B', textTransform: 'uppercase' }}>Date</th>
                                            <th style={{ padding: '12px 16px', fontSize: '12px', fontWeight: '600', color: '#64748B', textTransform: 'uppercase' }}>Montant</th>
                                            <th style={{ padding: '12px 16px', fontSize: '12px', fontWeight: '600', color: '#64748B', textTransform: 'uppercase' }}>Méthode</th>
                                            <th style={{ padding: '12px 16px', fontSize: '12px', fontWeight: '600', color: '#64748B', textTransform: 'uppercase' }}>Statut</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {payments.length === 0 ? (
                                            <tr>
                                                <td colSpan="5" style={{ textAlign: 'center', padding: '60px 20px', color: '#64748B', background: '#FFFFFF' }}>
                                                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" style={{ width: 40, height: 40, opacity: 0.3, marginBottom: '12px' }}><rect x="2" y="4" width="20" height="16" rx="2"></rect><line x1="2" y1="10" x2="22" y2="10"></line></svg>
                                                    <p style={{ fontSize: '14px', marginBottom: '16px' }}>Aucune facture enregistrée pour ce client.</p>
                                                </td>
                                            </tr>
                                        ) : (
                                            payments.map(p => (
                                                <tr key={p.id} style={{ borderBottom: '1px solid #F1F5F9', transition: 'background 0.2s' }}>
                                                    <td style={{ padding: '16px', fontSize: '14px', fontWeight: '500', color: '#0F172A' }}>{p.invoice_ref}</td>
                                                    <td style={{ padding: '16px', fontSize: '14px', color: '#475569' }}>{new Date(p.date).toLocaleDateString('fr-FR', { day: '2-digit', month: 'short', year: 'numeric' })}</td>
                                                    <td style={{ padding: '16px', fontSize: '14px', fontWeight: '600', color: '#0F172A' }}>{p.amount} €</td>
                                                    <td style={{ padding: '16px', fontSize: '14px', color: '#475569' }}>{p.method}</td>
                                                    <td style={{ padding: '16px' }}>
                                                        <span style={{
                                                            background: p.status === 'payé' ? '#DCFCE7' : '#FEE2E2',
                                                            color: p.status === 'payé' ? '#166534' : '#991B1B',
                                                            padding: '4px 10px',
                                                            borderRadius: '99px',
                                                            fontSize: '12px',
                                                            fontWeight: '600',
                                                            display: 'inline-block'
                                                        }}>
                                                            {p.status}
                                                        </span>
                                                        {(p.invoice_url || p.receipt_url) ? (
                                                            <button
                                                                onClick={() => window.open(p.invoice_url || p.receipt_url, '_blank')}
                                                                style={{
                                                                    marginLeft: '12px',
                                                                    fontSize: '12px',
                                                                    fontWeight: '600',
                                                                    padding: '4px 10px',
                                                                    borderRadius: '6px',
                                                                    background: '#3B82F6',
                                                                    color: 'white',
                                                                    border: 'none',
                                                                    cursor: 'pointer',
                                                                    display: 'inline-flex',
                                                                    alignItems: 'center',
                                                                    gap: '4px'
                                                                }}
                                                                title="Télécharger la facture officielle Stripe"
                                                            >
                                                                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>
                                                                Stripe
                                                            </button>
                                                        ) : null}
                                                        {/* Une facture Stripe (in_…) n'existe pas dans notre base : elle reviendrait à chaque synchro. */}
                                                        {!String(p.id).startsWith('in_') && <button
                                                            onClick={async () => {
                                                                const confirmed = await showConfirm(`Supprimer le paiement ${p.invoice_ref} ?`);
                                                                if (confirmed) {
                                                                    try {
                                                                        const removed = await adminDataService.deletePayment(p.id);
                                                                        setPayments(prev => prev.filter(x => x.id !== p.id));
                                                                        if (removed?.coverageRemoved) {
                                                                            onUpdate();
                                                                            await showAlert("Paiement supprimé. La mention « à jour jusqu'au » qu'il avait posée est retirée : les relances d'impayé reprennent normalement. Ressaisissez un autre règlement s'il y en a un.");
                                                                        }
                                                                    } catch (err) {
                                                                        await showAlert("Erreur de suppression");
                                                                    }
                                                                }
                                                            }}
                                                            style={{
                                                                background: 'transparent',
                                                                border: 'none',
                                                                color: '#DC2626',
                                                                cursor: 'pointer',
                                                                marginLeft: '12px',
                                                                opacity: 0.6
                                                            }}
                                                            title="Supprimer"
                                                        >
                                                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" style={{ width: 14, height: 14 }}><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg>
                                                        </button>}
                                                    </td>
                                                </tr>
                                            ))
                                        )}
                                    </tbody>
                                </table>
                            {syncDebugText && (
                                <details style={{ marginTop: '12px', fontSize: '12px', color: '#64748B' }}>
                                    <summary style={{ cursor: 'pointer', fontWeight: 600 }}>Détails techniques de la dernière synchronisation Stripe</summary>
                                    <pre style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all', background: '#F8FAFC', border: '1px solid #E2E8F0', borderRadius: '8px', padding: '10px', marginTop: '8px' }}>{syncDebugText}</pre>
                                </details>
                            )}
                            </div>
                        </div>
                    </>
                );

            case 'emails':
                return <EmailHistory logs={emailLogs} clientEmail={client.email} onRefresh={() => setEmailReload((n) => n + 1)} />;
            case 'details':
            default:
                return (
                    <>
                        <div className="card-header" style={{ borderBottom: '1px solid #F1F5F9', paddingBottom: '16px', marginBottom: '24px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                            <h2 style={{ fontSize: '18px', fontWeight: '700', color: '#0F172A' }}>Fiche Client Détaillée</h2>
                            {extra && (
                                <div>
                                    {!isEditingDetails ? (
                                        <button
                                            disabled={!detailsLoaded}
                                            title={detailsLoaded ? undefined : 'Chargement de la fiche complète…'}
                                            onClick={() => { setEditFormData(storedExtra || {}); setIsEditingDetails(true); }}
                                            style={{ display: 'flex', alignItems: 'center', gap: '6px', padding: '6px 12px', background: '#3b82f6', color: 'white', borderRadius: '6px', border: 'none', cursor: 'pointer', fontSize: '13px', fontWeight: '600' }}
                                        >
                                            <Icons.Edit style={{ width: 14, height: 14 }} /> Modifier les infos
                                        </button>
                                    ) : (
                                        <div style={{ display: 'flex', gap: '8px' }}>
                                            <button
                                                onClick={() => setIsEditingDetails(false)}
                                                style={{ padding: '6px 12px', background: 'white', color: '#64748b', border: '1px solid #cbd5e1', borderRadius: '6px', cursor: 'pointer', fontSize: '13px', fontWeight: '600' }}
                                            >
                                                Annuler
                                            </button>
                                            <button
                                                onClick={handleSaveDetails}
                                                disabled={isSavingDetails}
                                                style={{ padding: '6px 12px', background: '#10b981', color: 'white', borderRadius: '6px', border: 'none', cursor: 'pointer', fontSize: '13px', fontWeight: '600' }}
                                            >
                                                {isSavingDetails ? 'Sauvegarde...' : '💾 Sauvegarder'}
                                            </button>
                                        </div>
                                    )}
                                </div>
                            )}
                        </div>
                        <div className="card-body" style={{ padding: '0 24px 24px 24px' }}>
                            {extra ? (
                                <>
                                    {/* Section Dirigeant */}
                                    <h3 style={{ fontSize: '11px', fontWeight: '700', color: '#64748B', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: '12px' }}>👤 Coordonnées du Dirigeant</h3>
                                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(200px, 1fr))', gap: '16px', marginBottom: '24px' }}>
                                        {[
                                            { key: 'nom', label: 'Nom' },
                                            { key: 'prenom', label: 'Prénom' },
                                            { key: 'email', label: 'Email', isEmail: true },
                                            { key: 'telephone', label: 'Téléphone', fallbackKey: 'phone' },
                                            { key: 'dateNaissance', label: 'Date Naissance' },
                                            { key: 'lieuNaissance', label: 'Lieu Naissance' },
                                            { key: 'nationalite', label: 'Nationalité' },
                                            { key: 'qualite', label: 'Qualité' },
                                            { key: 'adressePerso', label: 'Adresse Personnelle', fullWidth: true, fallbackKey: 'address' },
                                            { key: 'adresseReexp', label: 'Adresse de réexpédition', fullWidth: true }
                                        ].map(field => (
                                            <div key={field.key} style={{ background: '#FFFFFF', border: '1px solid #E2E8F0', borderRadius: '12px', padding: '16px', boxShadow: '0 1px 2px rgba(0,0,0,0.03)', gridColumn: field.fullWidth ? '1 / -1' : 'auto' }}>
                                                <div style={{ fontSize: '11px', fontWeight: '600', color: '#64748B', marginBottom: '6px', textTransform: 'uppercase' }}>{field.label}</div>
                                                {isEditingDetails ? (
                                                    <input
                                                        type="text"
                                                        value={editFormData[field.key] || ''}
                                                        onChange={e => setEditFormData({ ...editFormData, [field.key]: e.target.value })}
                                                        style={{ width: '100%', padding: '6px', fontSize: '14px', border: '1px solid #cbd5e1', borderRadius: '4px' }}
                                                    />
                                                ) : (
                                                    <div style={{ fontSize: '15px', fontWeight: '700', color: '#0F172A', wordBreak: 'break-word' }}>{extra[field.key] || (field.fallbackKey ? extra[field.fallbackKey] : null) || (field.isEmail ? client.email : null) || 'N/A'}</div>
                                                )}
                                            </div>
                                        ))}
                                    </div>

                                    {/* Section Entreprise */}
                                    <h3 style={{ fontSize: '11px', fontWeight: '700', color: '#64748B', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: '12px' }}>🏢 Informations Entreprise</h3>
                                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(200px, 1fr))', gap: '16px', marginBottom: '24px' }}>
                                        {[
                                            { key: 'nomSociete', label: 'Nom Société', fallbackKey: 'company' },
                                            { key: 'siren', label: 'SIREN / SIRET', fallbackKey: 'siret' },
                                            { key: 'formeJuridique', label: 'Forme Juridique' },
                                            { key: 'typeProjet', label: 'Type Projet', isSelect: true, options: [{ v: 'creation', l: 'Création' }, { v: 'transfert', l: 'Transfert' }, { v: 'domiciliation', l: 'Domiciliation' }] },
                                            { key: 'activite', label: 'Activité', fullWidth: true }
                                        ].map(field => (
                                            <div key={field.key} style={{ background: '#FFFFFF', border: '1px solid #E2E8F0', borderRadius: '12px', padding: '16px', boxShadow: '0 1px 2px rgba(0,0,0,0.03)', gridColumn: field.fullWidth ? '1 / -1' : 'auto' }}>
                                                <div style={{ fontSize: '11px', fontWeight: '600', color: '#64748B', marginBottom: '6px', textTransform: 'uppercase' }}>{field.label}</div>
                                                {isEditingDetails ? (
                                                    field.isSelect ? (
                                                        <select
                                                            value={editFormData[field.key] || ''}
                                                            onChange={e => setEditFormData({ ...editFormData, [field.key]: e.target.value })}
                                                            style={{ width: '100%', padding: '6px', fontSize: '14px', border: '1px solid #cbd5e1', borderRadius: '4px' }}
                                                        >
                                                            <option value="">Sélectionner</option>
                                                            {field.options.map(opt => <option key={opt.v} value={opt.v}>{opt.l}</option>)}
                                                        </select>
                                                    ) : (
                                                        <input
                                                            type="text"
                                                            value={editFormData[field.key] || ''}
                                                            onChange={e => setEditFormData({ ...editFormData, [field.key]: e.target.value })}
                                                            style={{ width: '100%', padding: '6px', fontSize: '14px', border: '1px solid #cbd5e1', borderRadius: '4px' }}
                                                        />
                                                    )
                                                ) : (
                                                    <div style={{ fontSize: '15px', fontWeight: '700', color: '#0F172A', wordBreak: 'break-word' }}>
                                                        {field.isSelect ? (field.options.find(o => o.v === extra[field.key])?.l || extra[field.key] || 'N/A') : (extra[field.key] || 'N/A')}
                                                    </div>
                                                )}
                                            </div>
                                        ))}
                                    </div>

                                    {/* Obligations du domiciliataire (art. R123-168 C. com.) : réponses données dans le tunnel */}
                                    {(() => {
                                        const cq = summarizeCompanyQuestions(extra, { lang: 'fr' });
                                        const ok = hasCompanyQuestions(extra);
                                        return (
                                            <div style={{ background: ok ? '#F0FDF4' : '#FFFBEB', border: `1px solid ${ok ? '#BBF7D0' : '#FDE68A'}`, borderRadius: '12px', padding: '16px', marginBottom: '24px' }}>
                                                <div style={{ fontSize: '11px', fontWeight: '700', color: '#64748B', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: '10px' }}>⚖️ Contrôle R123-168 — lieux déclarés par le client</div>
                                                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '12px' }}>
                                                    <div>
                                                        <div style={{ fontSize: '11px', fontWeight: '600', color: '#64748B', textTransform: 'uppercase', marginBottom: '4px' }}>Documents comptables conservés</div>
                                                        <div style={{ fontSize: '14px', fontWeight: '600', color: '#0F172A' }}>{cq.accounting || 'Non renseigné (dossier créé avant l’ajout de la question)'}</div>
                                                    </div>
                                                    <div>
                                                        <div style={{ fontSize: '11px', fontWeight: '600', color: '#64748B', textTransform: 'uppercase', marginBottom: '4px' }}>Lieux d’exercice de l’activité</div>
                                                        <div style={{ fontSize: '14px', fontWeight: '600', color: '#0F172A' }}>{cq.activity || 'Non renseigné (dossier créé avant l’ajout de la question)'}</div>
                                                    </div>
                                                </div>
                                            </div>
                                        );
                                    })()}

                                    {/* Section Domiciliation */}
                                    <h3 style={{ fontSize: '11px', fontWeight: '700', color: '#64748B', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: '12px' }}><Icons.Settings style={{ width: '20px', height: '20px', color: '#64748B' }} /> Domiciliation & Forfait</h3>
                                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(200px, 1fr))', gap: '16px' }}>
                                        <div style={{ background: '#FFFFFF', border: '1px solid #E2E8F0', borderRadius: '12px', padding: '16px', boxShadow: '0 1px 2px rgba(0,0,0,0.03)' }}>
                                            <div style={{ fontSize: '11px', fontWeight: '600', color: '#64748B', marginBottom: '6px', textTransform: 'uppercase' }}>Adresse choisie</div>
                                            {isEditingDetails ? (
                                                <input type="text" value={editFormData.ville || ''} onChange={e => setEditFormData({ ...editFormData, ville: e.target.value })} style={{ width: '100%', padding: '6px', fontSize: '14px', border: '1px solid #cbd5e1', borderRadius: '4px' }} />
                                            ) : (
                                                <div style={{ fontSize: '15px', fontWeight: '700', color: '#0F172A' }}>{extra.ville || 'Toulouse'}</div>
                                            )}
                                        </div>
                                        <div style={{ background: '#FFFFFF', border: '1px solid #E2E8F0', borderRadius: '12px', padding: '16px', boxShadow: '0 1px 2px rgba(0,0,0,0.03)' }}>
                                            <div style={{ fontSize: '11px', fontWeight: '600', color: '#64748B', marginBottom: '6px', textTransform: 'uppercase' }}>Offre Courrier</div>
                                            {/* Lecture seule : changer l'offre ici ne changeait que le dossier (ni la colonne plan, ni le prix, ni Stripe). */}
                                            <div style={{ fontSize: '14px', fontWeight: '700', color: '#2563EB' }}>
                                                {{ 'scan-plus': 'Confort — numérisation', physique: 'Premium — numérisation, réexpédition, colis' }[resolvePlanId(client.plan || extra.offre)] || 'Essentiel — notification'}
                                            </div>
                                            {isEditingDetails && <div style={{ fontSize: '11.5px', color: '#64748B', marginTop: '4px' }}>À changer par le client (Mon abonnement → Changer de formule) : l'abonnement Stripe suit.</div>}
                                        </div>
                                        <div style={{ background: '#FFFFFF', border: '1px solid #E2E8F0', borderRadius: '12px', padding: '16px', boxShadow: '0 1px 2px rgba(0,0,0,0.03)' }}>
                                            <div style={{ fontSize: '11px', fontWeight: '600', color: '#64748B', marginBottom: '6px', textTransform: 'uppercase' }}>Fréquence</div>
                                            {/* Lecture seule : la fréquence est celle de l'abonnement Stripe (la changer ici ne modifiait que l'affichage et le contrat). */}
                                            <div style={{ fontSize: '13px', fontWeight: '600', color: '#0F172A' }}>{extra.frequence === 'annuel' ? (extra.grille_tarifaire ? 'Annuelle (−20 %)' : 'Annuelle (10 mensualités)') : 'Mensuelle'}</div>
                                            {isEditingDetails && <div style={{ fontSize: '11.5px', color: '#64748B', marginTop: '4px' }}>Fixée par l'abonnement Stripe.</div>}
                                        </div>
                                    </div>
                                </>
                            ) : (
                                <div style={{ padding: '20px', textAlign: 'center', color: '#64748B' }}>
                                    <p>Aucune information détaillée d'inscription disponible pour ce client.</p>
                                    {!isEditingDetails && (
                                        <button
                                            onClick={() => { setEditFormData({}); setIsEditingDetails(true); }}
                                            style={{ marginTop: '10px', padding: '6px 12px', background: '#3b82f6', color: 'white', borderRadius: '6px', border: 'none', cursor: 'pointer', fontSize: '13px', fontWeight: '600' }}
                                        >
                                            ➕ Ajouter des informations
                                        </button>
                                    )}
                                    {isEditingDetails && (
                                        <div style={{ marginTop: '20px', textAlign: 'left' }}>
                                            <h3 style={{ fontSize: '11px', fontWeight: '700', color: '#64748B', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: '12px' }}>Nouveau profil</h3>
                                            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                                                <input placeholder="Prénom" value={editFormData.prenom || ''} onChange={e => setEditFormData({ ...editFormData, prenom: e.target.value })} style={{ padding: '8px', border: '1px solid #cbd5e1', borderRadius: '4px' }} />
                                                <input placeholder="Nom" value={editFormData.nom || ''} onChange={e => setEditFormData({ ...editFormData, nom: e.target.value })} style={{ padding: '8px', border: '1px solid #cbd5e1', borderRadius: '4px' }} />
                                                <input placeholder="Téléphone" value={editFormData.telephone || ''} onChange={e => setEditFormData({ ...editFormData, telephone: e.target.value })} style={{ padding: '8px', border: '1px solid #cbd5e1', borderRadius: '4px' }} />
                                                <input placeholder="SIRET" value={editFormData.siret || ''} onChange={e => setEditFormData({ ...editFormData, siret: e.target.value })} style={{ padding: '8px', border: '1px solid #cbd5e1', borderRadius: '4px' }} />
                                                <div style={{ display: 'flex', gap: '10px', marginTop: '10px' }}>
                                                    <button onClick={() => setIsEditingDetails(false)} style={{ padding: '8px 16px' }}>Annuler</button>
                                                    <button onClick={handleSaveDetails} style={{ padding: '8px 16px', background: '#10b981', color: 'white', border: 'none', borderRadius: '4px' }}>{isSavingDetails ? 'Sauvegarde...' : 'Sauvegarder'}</button>
                                                </div>
                                            </div>
                                        </div>
                                    )}
                                </div>
                            )}
                        </div>
                    </>
                );
        }
    };

    return (
        <div className="dossier-animate">
            {isAddingInvoice && (
                <AddInvoiceModal
                    defaultAmount={defaultInvoiceAmount()}
                    frequence={parseExtraInfo(client.extra_info).frequence === 'annuel' ? 'annuel' : 'mensuel'}
                    clientLabel={client.company || client.name || client.email}
                    onCancel={() => setIsAddingInvoice(false)}
                    onSubmit={submitInvoice}
                />
            )}
            <div className="dossier-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '24px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '16px' }}>
                    <button onClick={onBack} className="btn-back" style={{ marginBottom: 0 }}>
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" style={{ width: 14 }}><line x1="19" y1="12" x2="5" y2="12"></line><polyline points="12 19 5 12 12 5"></polyline></svg>
                        Retour
                    </button>
                    <div className="dossier-title">
                        <h1 style={{ fontSize: '24px', fontWeight: '800', color: '#0F172A', letterSpacing: '-0.025em', margin: 0 }}>{client.company}</h1>
                    </div>
                </div>
                <button
                    onClick={async () => {
                        const approvalExtra = parseExtraInfo(client.extra_info);
                        const personName = [approvalExtra.prenom, approvalExtra.nom].filter(Boolean).join(' ') || client.name || '';
                        const pendingLink = approvalExtra.payment_status === 'pending' && approvalExtra.payment_token;
                        const confirmed = await showConfirm(pendingLink
                            ? `Renvoyer le lien de paiement (carte à enregistrer) à ${client.email} ?`
                            : `Renvoyer l'email « dossier validé » à ${client.email} ?`);
                        if (confirmed) {
                            try {
                                if (pendingLink) {
                                    // Carte non enregistrée : c'est le LIEN DE PAIEMENT qu'il faut renvoyer, pas « votre dossier est validé ».
                                    const { sendAccountCreatedEmail } = await import('../../../utils/emailService');
                                    await sendAccountCreatedEmail(client.email, personName, { paymentToken: approvalExtra.payment_token, plan: client.plan, frequence: approvalExtra.frequence });
                                    await showAlert('Lien de paiement renvoyé au client.');
                                } else {
                                    const { sendApprovalEmail } = await import('../../../utils/emailService');
                                    const result = await sendApprovalEmail(client.email, personName);
                                    if (result.success) {
                                        await showAlert("Email de relance envoyé avec succès !");
                                    } else {
                                        await showAlert(`Erreur Email : ${result.error}`);
                                    }
                                }
                            } catch (e) {
                                console.error(e);
                                await showAlert("Erreur inattendue lors de l'envoi.");
                            }
                        }
                    }}
                    style={{ background: '#3b82f6', color: 'white', border: 'none', padding: '8px 16px', borderRadius: '8px', fontWeight: 600, cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '8px', fontSize: '14px', boxShadow: '0 4px 6px -1px rgba(59, 130, 246, 0.2)' }}
                >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ width: 16 }}><path d="M22 2L11 13"></path><path d="M22 2L15 22L11 13L2 9L22 2Z"></path></svg>
                    {extra?.payment_status === 'pending' && extra?.payment_token ? 'Renvoyer le lien de paiement' : 'Relancer Email Bienvenue'}
                </button>
            </div>

            {extra?.payment_status === 'pending' && (
                <div id="admin-payment-pending-banner" style={{ background: '#FFF7ED', border: '1px solid #FED7AA', color: '#9A3412', borderRadius: '10px', padding: '12px 16px', marginBottom: '16px', fontSize: '13px', fontWeight: 600 }}>
                    Paiement en attente : aucun abonnement Stripe trouvé, le client n'a pas encore enregistré sa carte bancaire
                    {extra.payment_requested_at ? ` (lien envoyé le ${new Date(extra.payment_requested_at).toLocaleDateString('fr-FR')}` : ' ('}
                    {(extra.payment_reminders_sent || []).length ? `, relances : ${extra.payment_reminders_sent.map((d) => `J+${d}`).join(', ')})` : ')'}.
                    Relances automatiques à J+2 et J+5.
                </div>
            )}

            <div style={{ display: 'inline-flex', padding: '4px', background: '#F1F5F9', borderRadius: '8px', marginBottom: '24px', gap: '4px' }}>
                <button
                    data-testid="tab-details"
                    onClick={() => setActiveDossierTab('details')}
                    style={{ padding: '8px 16px', borderRadius: '6px', border: 'none', background: activeDossierTab === 'details' ? 'white' : 'transparent', color: activeDossierTab === 'details' ? '#0F172A' : '#64748B', fontWeight: 600, boxShadow: activeDossierTab === 'details' ? '0 1px 3px rgba(0,0,0,0.1)' : 'none', cursor: 'pointer', transition: 'all 0.2s' }}
                >
                    Détails Client
                </button>
                <button data-testid="tab-docs" onClick={() => setActiveDossierTab('docs')} style={{ padding: '8px 16px', borderRadius: '6px', border: 'none', background: activeDossierTab === 'docs' ? 'white' : 'transparent', color: activeDossierTab === 'docs' ? '#0F172A' : '#64748B', fontWeight: 600, boxShadow: activeDossierTab === 'docs' ? '0 1px 3px rgba(0,0,0,0.1)' : 'none', cursor: 'pointer', transition: 'all 0.2s' }}>Documents</button>
                <button data-testid="tab-docs-hidden" style={{ display: 'none' }}>Documents</button>
                <button
                    onClick={() => setActiveDossierTab('courrier')}
                    style={{ padding: '8px 16px', borderRadius: '6px', border: 'none', background: activeDossierTab === 'courrier' ? 'white' : 'transparent', color: activeDossierTab === 'courrier' ? '#0F172A' : '#64748B', fontWeight: 600, boxShadow: activeDossierTab === 'courrier' ? '0 1px 3px rgba(0,0,0,0.1)' : 'none', cursor: 'pointer', transition: 'all 0.2s' }}
                >
                    Courrier
                    {reexpeditions.some((r) => r.status === 'en_attente') && activeDossierTab !== 'courrier' && (
                        <span style={{ marginLeft: '8px', background: '#F59E0B', color: 'white', fontSize: '10px', width: '18px', height: '18px', borderRadius: '50%', display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>
                            {reexpeditions.filter((r) => r.status === 'en_attente').length}
                        </span>
                    )}
                </button>


                <button
                    data-testid="tab-messages"
                    onClick={() => setActiveDossierTab('messages')}
                    style={{ padding: '8px 16px', borderRadius: '6px', border: 'none', background: activeDossierTab === 'messages' ? 'white' : 'transparent', color: activeDossierTab === 'messages' ? '#0F172A' : '#64748B', fontWeight: 600, boxShadow: activeDossierTab === 'messages' ? '0 1px 3px rgba(0,0,0,0.1)' : 'none', cursor: 'pointer', transition: 'all 0.2s', display: 'flex', alignItems: 'center', gap: '8px' }}
                >
                    Messagerie
                    {parseInt(client.unreadCount) > 0 && activeDossierTab !== 'messages' && (
                        <span style={{
                            background: '#6366F1',
                            color: 'white',
                            fontSize: '10px',
                            width: '18px',
                            height: '18px',
                            borderRadius: '50%',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center'
                        }}>
                            {client.unreadCount}
                        </span>
                    )}
                </button>
                <button
                    onClick={() => setActiveDossierTab('facturation')}
                    style={{ padding: '8px 16px', borderRadius: '6px', border: 'none', background: activeDossierTab === 'facturation' ? 'white' : 'transparent', color: activeDossierTab === 'facturation' ? '#0F172A' : '#64748B', fontWeight: 600, boxShadow: activeDossierTab === 'facturation' ? '0 1px 3px rgba(0,0,0,0.1)' : 'none', cursor: 'pointer', transition: 'all 0.2s' }}
                >
                    Facturation
                </button>
                <button
                    data-testid="tab-emails"
                    onClick={() => setActiveDossierTab('emails')}
                    style={{ padding: '8px 16px', borderRadius: '6px', border: 'none', background: activeDossierTab === 'emails' ? 'white' : 'transparent', color: activeDossierTab === 'emails' ? '#0F172A' : '#64748B', fontWeight: 600, boxShadow: activeDossierTab === 'emails' ? '0 1px 3px rgba(0,0,0,0.1)' : 'none', cursor: 'pointer', transition: 'all 0.2s' }}
                >
                    Emails
                </button>
            </div>

            <div className="dossier-grid">
                <div className="content-card">
                    {renderTabContent()}
                </div>

                <div className="dossier-sidebar">
                    <div style={{ background: '#FFFFFF', border: '1px solid #E2E8F0', borderRadius: '12px', padding: '24px', boxShadow: '0 1px 3px rgba(0,0,0,0.02)' }}>
                        <h3 style={{ fontSize: '14px', fontWeight: '700', color: '#0F172A', marginBottom: '20px', borderBottom: '1px solid #F1F5F9', paddingBottom: '12px', textTransform: 'uppercase', letterSpacing: '0.05em' }}>Informations</h3>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '16px', marginBottom: '24px' }}>
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                                <span style={{ fontSize: '11px', fontWeight: '600', color: '#64748B', textTransform: 'uppercase' }}>CLERK USER ID</span>
                                <code style={{ fontSize: '11px', background: '#F8FAFC', padding: '4px 8px', borderRadius: '6px', border: '1px solid #E2E8F0', wordBreak: 'break-all', color: '#334155' }}>{client.clerkId || "user_unknown"}</code>
                                {/* Toujours visible : sert aussi à débloquer un compte déjà relié dont l'email n'est pas vérifié. */}
                                <button
                                    onClick={handleFindClerkAccount}
                                    style={{ marginTop: '8px', padding: '6px 12px', fontSize: '11px', background: '#0F172A', color: 'white', borderRadius: '6px', border: 'none', cursor: 'pointer', fontWeight: 700 }}
                                >
                                    {(!client.clerkId || client.clerkId === "user_unknown") ? 'Chercher son compte de connexion' : 'Vérifier son compte de connexion'}
                                </button>
                                {(!client.clerkId || client.clerkId === "user_unknown") && (
                                    <button
                                        onClick={handleSendClerkInvitation}
                                        style={{ marginTop: '8px', padding: '6px 12px', fontSize: '11px', background: '#6366F1', color: 'white', borderRadius: '6px', border: 'none', cursor: 'pointer' }}
                                    >
                                        <Icons.Mail style={{ width: '16px', height: '16px', display: 'inline-block', verticalAlign: 'middle', marginRight: '6px' }} /> Envoyer Invitation Clerk
                                    </button>
                                )}
                            </div>
                            {(() => {
                                const pricing = clientPlanPricing(client.plan, parseExtraInfo(client.extra_info));
                                // Seulement si le prix change vraiment (Essentiel 20 → 16) : Confort/Premium ont le même prix, et
                                // les basculer réduirait leurs scans illimités à 40 / 100.
                                if (!pricing.legacy || pricing.ht === currentGridHt(client.plan)) return null;
                                return (
                                    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', background: '#FFFBEB', border: '1px solid #FDE68A', borderRadius: '8px', padding: '10px' }}>
                                        <span style={{ fontSize: '11px', fontWeight: '600', color: '#92400E', textTransform: 'uppercase' }}>Ancien tarif</span>
                                        <span style={{ fontSize: '12px', color: '#78350F' }}>{pricing.name} à {pricing.ht} € HT/mois (ancienne grille). Tarif actuel : {currentGridHt(client.plan)} € HT.</span>
                                        <button
                                            onClick={handleAlignGrid}
                                            style={{ marginTop: '6px', padding: '6px 12px', fontSize: '11px', background: '#B45309', color: 'white', borderRadius: '6px', border: 'none', cursor: 'pointer', fontWeight: 700 }}
                                        >
                                            Passer au tarif actuel
                                        </button>
                                    </div>
                                );
                            })()}
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                                <span style={{ fontSize: '11px', fontWeight: '600', color: '#64748B', textTransform: 'uppercase' }}>GÉRANT</span>
                                <span style={{ fontSize: '14px', fontWeight: '700', color: '#0F172A' }}>{client.name}</span>
                            </div>
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                                <span style={{ fontSize: '11px', fontWeight: '600', color: '#64748B', textTransform: 'uppercase' }}>EMAIL</span>
                                <span style={{ fontSize: '13px', fontWeight: '600', color: '#0F172A', wordBreak: 'break-all' }}>{client.email}</span>
                            </div>
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                                <span style={{ fontSize: '11px', fontWeight: '600', color: '#64748B', textTransform: 'uppercase' }}>FORMULE</span>
                                <span style={{ fontSize: '14px', fontWeight: '700', color: '#2563EB' }}>{client.plan}</span>
                            </div>
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                                <span style={{ fontSize: '11px', fontWeight: '600', color: '#64748B', textTransform: 'uppercase' }}>DATE D'ENTRÉE</span>
                                <span style={{ fontSize: '13px', fontWeight: '600', color: '#0F172A' }}>{formatDateLong(client.since)}</span>
                            </div>

                            {/* --- NOUVELLES INFOS (extra_info) --- */}
                            {extra?.prenom && extra?.nom && (
                                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', marginTop: '8px', paddingTop: '8px', borderTop: '1px dashed #E2E8F0' }}>
                                    <span style={{ fontSize: '11px', fontWeight: '600', color: '#64748B', textTransform: 'uppercase' }}>IDENTITÉ COMPLÈTE</span>
                                    <span style={{ fontSize: '13px', fontWeight: '600', color: '#0F172A' }}>{extra.prenom} {extra.nom}</span>
                                </div>
                            )}
                            {(extra?.telephone || extra?.phone) && (
                                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                                    <span style={{ fontSize: '11px', fontWeight: '600', color: '#64748B', textTransform: 'uppercase' }}>TÉLÉPHONE</span>
                                    <span style={{ fontSize: '13px', fontWeight: '600', color: '#0F172A' }}>{extra.telephone || extra.phone}</span>
                                </div>
                            )}
                            {(extra?.adressePerso || extra?.address) && (
                                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                                    <span style={{ fontSize: '11px', fontWeight: '600', color: '#64748B', textTransform: 'uppercase' }}>ADRESSE PERSO.</span>
                                    <span style={{ fontSize: '13px', fontWeight: '600', color: '#0F172A' }}>{extra.adressePerso || extra.address}</span>
                                </div>
                            )}
                            {(extra?.adresseReexp || extra?.adresseReexpedition) && (
                                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                                    <span style={{ fontSize: '11px', fontWeight: '600', color: '#64748B', textTransform: 'uppercase' }}>RÉEXPÉDITION</span>
                                    <span style={{ fontSize: '13px', fontWeight: '600', color: '#0F172A' }}>{extra.adresseReexp || extra.adresseReexpedition}</span>
                                </div>
                            )}
                            {(extra?.siren || extra?.siret) && (
                                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                                    <span style={{ fontSize: '11px', fontWeight: '600', color: '#64748B', textTransform: 'uppercase' }}>SIRET</span>
                                    <span style={{ fontSize: '13px', fontWeight: '600', color: '#0F172A' }}>{extra.siren || extra.siret}</span>
                                </div>
                            )}
                            {extra?.activite && (
                                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                                    <span style={{ fontSize: '11px', fontWeight: '600', color: '#64748B', textTransform: 'uppercase' }}>ACTIVITÉ</span>
                                    <span style={{ fontSize: '13px', fontWeight: '600', color: '#0F172A' }}>{extra.activite}</span>
                                </div>
                            )}
                        </div>
                        <div className="info-actions" style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                            <button
                                className="btn-danger-outline"
                                onClick={handleMarkImpaye}
                                disabled={isLoading}
                                style={{ background: '#fff1f2', color: '#9f1239', borderColor: '#fda4af', borderStyle: 'solid', borderWidth: '1px', padding: '10px', borderRadius: '8px', fontWeight: '600', cursor: 'pointer', fontSize: '13px', width: '100%' }}
                            >
                                {isLoading ? 'Chargement...' : 'Le client a un impayé'}
                            </button>
                            <button
                                className="btn-danger-outline"
                                onClick={handleStopStripeBilling}
                                disabled={isLoading}
                                style={{ background: '#FFF7ED', color: '#9A3412', borderColor: '#FDBA74', borderStyle: 'solid', borderWidth: '1px', padding: '10px', borderRadius: '8px', fontWeight: '600', cursor: 'pointer' }}
                            >
                                {isLoading ? 'Chargement...' : 'Arrêter les prélèvements Stripe'}
                            </button>
                            <button
                                className="btn-danger-outline"
                                onClick={handleDelete}
                                disabled={isLoading}
                                style={{ background: '#FFFFFF', color: '#DC2626', borderColor: '#FCA5A5', borderStyle: 'solid', borderWidth: '1px', padding: '10px', borderRadius: '8px', fontWeight: '600', cursor: 'pointer', fontSize: '13px', width: '100%' }}
                            >
                                {isLoading ? 'Suppression...' : 'Supprimer le profil'}
                            </button>
                        </div>
                    </div>
                </div>
            </div>

            {/* Custom Modal for Naming Documents */}
            {fileToName && typeof document !== 'undefined' && createPortal(
                <div style={{ position: 'fixed', top: 0, left: 0, right: 0, bottom: 0, background: 'rgba(15, 23, 42, 0.5)', backdropFilter: 'blur(4px)', zIndex: 99999, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '20px' }}>
                    <div style={{ background: 'white', padding: '32px', borderRadius: '16px', width: '100%', maxWidth: '420px', boxShadow: '0 20px 25px -5px rgba(0, 0, 0, 0.1), 0 10px 10px -5px rgba(0, 0, 0, 0.04)' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', marginBottom: '20px' }}>
                            <div style={{ width: '40px', height: '40px', borderRadius: '10px', background: '#EFF6FF', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '20px', color: '#3B82F6' }}>
                                📄
                            </div>
                            <h2 style={{ margin: 0, fontSize: '18px', fontWeight: '700', color: '#0F172A' }}>Nommer le document</h2>
                        </div>
                        <p style={{ fontSize: '14px', color: '#64748B', marginBottom: '20px', lineHeight: 1.5 }}>
                            Entrez un nom pour votre document ou laissez ce champ vide pour utiliser le nom d'origine.
                        </p>
                        <input
                            type="text"
                            value={customFileName}
                            onChange={(e) => setCustomFileName(e.target.value)}
                            placeholder={fileToName.name}
                            style={{
                                width: '100%', padding: '12px 16px', borderRadius: '10px', border: '1px solid #CBD5E1',
                                outline: 'none', marginBottom: '24px', fontSize: '14px', boxSizing: 'border-box',
                                transition: 'border-color 0.2s'
                            }}
                            autoFocus
                            onKeyDown={(e) => {
                                if (e.key === 'Enter') confirmFileUpload();
                            }}
                        />
                        <div style={{ display: 'flex', gap: '12px', justifyContent: 'flex-end' }}>
                            <button
                                onClick={() => {
                                    setFileToName(null);
                                    setCustomFileName('');
                                }}
                                style={{ padding: '10px 16px', borderRadius: '8px', border: '1px solid #E2E8F0', background: 'white', color: '#475569', cursor: 'pointer', fontWeight: 600, fontSize: '14px' }}
                            >
                                Annuler
                            </button>
                            <button
                                onClick={confirmFileUpload}
                                style={{ padding: '10px 16px', borderRadius: '8px', border: 'none', background: '#3B82F6', color: 'white', cursor: 'pointer', fontWeight: 600, fontSize: '14px' }}
                            >
                                {isUploading ? 'Envoi...' : 'Valider'}
                            </button>
                        </div>
                    </div>
                </div>,
                document.body
            )}
        </div>
    );
}
