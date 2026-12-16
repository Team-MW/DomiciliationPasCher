import React, { useState, useEffect } from 'react';
import { adminDataService } from '../../../services/adminDataService';
import { appAlert } from '../../../components/AppDialog/dialogApi';
import { sendAdminMessageEmail } from '../../../utils/emailService';
import { parseExtraInfo } from '../../../utils/contractLegalFields';
import { refuseConfirmText, refusalSummary, approveDemande, tunnelDocuments, demandePaymentInfo, approvalAlert, approvalFailureAlert, refusalFailureText } from './demandeMessages';
import { summarizeCompanyQuestions } from '../../../../shared/companyQuestions.js';
import { formatDateFr } from '../../../../shared/procuration.js';


export default function DemandesTab({ demandes, onUpdate, onSelectDemande, showConfirm, showAlert }) {
    const [loadingId, setLoadingId] = useState(null);
    const [nonFinalisees, setNonFinalisees] = useState([]);

    useEffect(() => {
        let cancelled = false;
        adminDataService.getInscriptionsNonFinalisees?.()
            .then(rows => { if (!cancelled) setNonFinalisees(Array.isArray(rows) ? rows : []); })
            .catch(err => console.error('Erreur chargement inscriptions non finalisées:', err));
        return () => { cancelled = true; };
    }, [demandes]);

    const handleAccepter = async (demande) => {
        setLoadingId(demande.id);
        try {
            const created = await approveDemande(adminDataService, demande.id, showConfirm);
            onUpdate();
            const { text, options } = approvalAlert(created);
            await showAlert(text, options);
        } catch (err) {
            console.error('Validation de la demande :', err);
            onUpdate(); // carte refusée : le badge « carte refusée » doit apparaître sans recharger la page
            const { text, options } = approvalFailureAlert(err);
            await showAlert(text, options);
        } finally {
            setLoadingId(null);
        }
    };

    const handleRefuser = async (id) => {
        const confirmed = await showConfirm(refuseConfirmText(demandes.find((x) => x.id === id)), { isDanger: true, title: 'Refuser le dossier', confirmText: 'Refuser le dossier' });
        if (confirmed) {
            setLoadingId(id);
            try {
                const report = await adminDataService.refuserDemande(id);
                onUpdate();
                await showAlert(refusalSummary(report), report?.alreadyCharged ? { title: 'Remboursement à faire', isWarning: true } : { title: 'Dossier refusé' });
            } catch (err) {
                console.error('Refus de la demande :', err);
                await showAlert(refusalFailureText(err), { isDanger: true });
            } finally {
                setLoadingId(null);
            }
        }
    };

    return (
        <div className="demandes-container">
            <div className="tab-header" style={{ marginBottom: '24px' }}>
                <h2 style={{ fontSize: '24px', fontWeight: '800', color: 'var(--admin-text-main)' }}>Nouvelles Souscriptions</h2>
                <p style={{ color: 'var(--admin-text-sub)', fontSize: '14px', marginTop: '4px' }}>Traitez les demandes d'accès et validez les dossiers.</p>
            </div>

            {demandes.length === 0 ? (
                <div className="empty-state-full" style={{ background: 'white', borderRadius: '12px', padding: '48px', textAlign: 'center', border: '1px solid var(--admin-border)' }}>
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" style={{ width: 48, height: 48, color: 'var(--admin-text-sub)', opacity: 0.5, marginBottom: '16px' }}><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline><line x1="16" y1="13" x2="8" y2="13"></line><line x1="16" y1="17" x2="8" y2="17"></line><polyline points="10 9 9 9 8 9"></polyline></svg>
                    <p style={{ color: 'var(--admin-text-sub)', fontSize: '16px', fontWeight: '600' }}>Aucune demande en attente de traitement.</p>
                </div>
            ) : (
                <div className="cards-grid">
                    {demandes.map(d => {
                        let extra = null;
                        try {
                            if (d.extra_info) {
                                extra = parseExtraInfo(d.extra_info);
                            }
                        } catch { /* JSON invalide : on garde la valeur par défaut */ }
                        
                        return (
                            <div key={d.id} className="case-card">
                            <div 
                                className="case-card-clickable" 
                                onClick={() => onSelectDemande(d)}
                                style={{ cursor: 'pointer' }}
                            >
                                <div className="case-card-header">
                                    <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                                        <span className="case-badge badge-success">En attente</span>
                                        {extra?.stripe_session_id && (
                                            <span className="case-badge" style={{ background: '#E0F2FE', color: '#0369A1', border: '1px solid #BAE6FD', fontSize: '10px' }}>
                                                 {extra?.payment_status === 'card_saved' ? '💳 Carte enregistrée · prélèvement à la validation' : '💳 Paiement Validé Stripe'}
                                            </span>
                                        )}
                                        {d.unreadCount > 0 && (
                                            <span className="case-badge" style={{ background: '#EEF2FF', color: '#4338CA', border: '1px solid #C7D2FE', fontSize: '10px' }}>💬 {d.unreadCount} message{d.unreadCount > 1 ? 's' : ''} non lu{d.unreadCount > 1 ? 's' : ''}</span>
                                        )}
                                        {extra?.card_declined_at && (
                                            <span className="case-badge" style={{ background: '#FEE2E2', color: '#B91C1C', border: '1px solid #FECACA', fontSize: '10px' }}>Carte refusée : attente d'une autre carte</span>
                                        )}
                                        {Array.isArray(d.missingDocuments) && extra?.payment_status === 'card_saved' && (
                                            <span className="case-badge" style={d.missingDocuments.length ? { background: '#FEF3C7', color: '#92400E', border: '1px solid #FDE68A', fontSize: '10px' } : { background: '#DCFCE7', color: '#166534', border: '1px solid #BBF7D0', fontSize: '10px' }}>
                                                {d.missingDocuments.length ? 'Justificatifs manquants' : 'Justificatifs déposés'}
                                            </span>
                                        )}
                                    </div>
                                    <span className="case-date">
                                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" style={{ width: 14, height: 14 }}><rect x="3" y="4" width="18" height="18" rx="2" ry="2"></rect><line x1="16" y1="2" x2="16" y2="6"></line><line x1="8" y1="2" x2="8" y2="6"></line><line x1="3" y1="10" x2="21" y2="10"></line></svg>
                                        {new Date(d.date).toLocaleDateString()}
                                    </span>
                                </div>
                                
                                <div className="case-card-body">
                                    <h3 className="case-title">{d.company}</h3>
                                    <p className="case-client-name">{d.clientName}</p>
                                    <p className="case-client-email" style={{ fontSize: '13px', color: 'var(--admin-text-sub)', marginTop: '4px' }}>{d.email}</p>
                                    
                                    {extra && (
                                        <div style={{ marginTop: '12px', padding: '10px', background: '#F8FAFC', borderRadius: '6px', fontSize: '12px', display: 'flex', flexDirection: 'column', gap: '6px' }}>
                                            <div><strong>Dirigeant :</strong> {extra.prenom} {extra.nom}</div>
                                            <div><strong>Tél :</strong> {extra.telephone}</div>
                                            <div style={{ color: '#6366F1', fontWeight: '700', marginTop: '4px' }}>👉 Cliquez pour voir tout le dossier</div>
                                        </div>
                                    )}
                                    
                                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '16px', paddingTop: '12px', borderTop: '1px solid var(--admin-border)' }}>
                                        <span style={{ fontSize: '13px', color: 'var(--admin-text-sub)' }}>Offre: <strong>{d.plan}</strong></span>
                                        <span style={{ fontSize: '16px', fontWeight: '800', color: 'var(--admin-text-main)' }}>{d.amount}€</span>
                                    </div>
                                </div>
                            </div>
                            
                            <div className="case-card-footer" style={{ display: 'flex', gap: '10px', padding: '16px', paddingTop: '0' }}>
                                <button
                                    className="btn-primary-sm"
                                    onClick={() => handleAccepter(d)}
                                    disabled={loadingId === d.id}
                                    style={{ flex: 2, padding: '12px', borderRadius: '8px' }}
                                >
                                    {loadingId === d.id ? '...' : 'Approuver'}
                                </button>
                                <button
                                    className="btn-outline-sm"
                                    onClick={() => handleRefuser(d.id)}
                                    disabled={loadingId === d.id}
                                    style={{ flex: 1, padding: '12px', borderRadius: '8px', background: 'transparent', border: '1px solid #E2E8F0', color: '#64748B', cursor: 'pointer' }}
                                >
                                    Refuser
                                </button>
                            </div>
                            </div>
                        );
                    })}
                </div>
            )}

            {nonFinalisees.length > 0 && (
                <div id="admin-inscriptions-non-finalisees" style={{ marginTop: '40px' }}>
                    <h3 style={{ fontSize: '18px', fontWeight: '800', color: 'var(--admin-text-main)' }}>
                        Inscriptions non finalisées ({nonFinalisees.length})
                    </h3>
                    <p style={{ color: 'var(--admin-text-sub)', fontSize: '13px', margin: '4px 0 16px' }}>
                        Le client n'a pas terminé son inscription : rien à valider. Il reçoit automatiquement des relances pour reprendre là où il s'est arrêté.
                    </p>
                    <div style={{ background: 'white', borderRadius: '12px', border: '1px solid var(--admin-border)', overflow: 'hidden' }}>
                        {nonFinalisees.map(item => (
                            <div key={`${item.kind}-${item.id || item.email}`} style={{ display: 'flex', flexWrap: 'wrap', gap: '12px', alignItems: 'center', justifyContent: 'space-between', padding: '14px 16px', borderBottom: '1px solid var(--admin-border)', fontSize: '13px' }}>
                                <div style={{ minWidth: 0 }}>
                                    <div style={{ fontWeight: 700, color: 'var(--admin-text-main)' }}>
                                        {item.kind === 'paiement' ? (item.company || item.clientName) : (item.first_name || 'Prospect')}
                                    </div>
                                    <div style={{ color: 'var(--admin-text-sub)' }}>{item.email}</div>
                                </div>
                                <div style={{ color: 'var(--admin-text-sub)' }}>Offre : <strong>{item.plan || '—'}</strong></div>
                                <span className="case-badge" style={item.kind === 'paiement'
                                    ? { background: '#FFF7ED', color: '#C2410C', border: '1px solid #FED7AA' }
                                    : { background: '#F1F5F9', color: '#475569', border: '1px solid #E2E8F0' }}>
                                    {item.kind === 'paiement'
                                        ? 'Paiement non effectué'
                                        : (item.unsubscribed_at ? 'Formulaire abandonné (relances désactivées)' : `Formulaire abandonné — étape ${item.step || 1}`)}
                                </span>
                                <span style={{ color: 'var(--admin-text-sub)' }}>
                                    {new Date(item.kind === 'paiement' ? item.date : item.updated_at).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' })}
                                </span>
                            </div>
                        ))}
                    </div>
                </div>
            )}
        </div>
    );
}

export function DemandeDetailsModal({ demande, onClose, onAccept, onReject, loadingId, onMessagesRead }) {
    const [messages, setMessages] = useState([]);
    const [newMessage, setNewMessage] = useState('');
    const [additionalDocs, setAdditionalDocs] = useState([]);
    const [isLoadingData, setIsLoadingData] = useState(true);

    useEffect(() => {
        const fetchData = async () => {
            try {
                // Fetch messages (they are linked to the 'req_...' ID in the DB)
                const msgs = await adminDataService.getMessages(demande.id);
                setMessages(msgs || []);
                // Messages du client lus par l'admin : la pastille disparaît.
                if ((msgs || []).some((m) => m.sender === 'client' && m.status === 'sent')) {
                    // Puis la liste est rechargée : la pastille « 💬 non lu » de la carte disparaît sans recharger la page.
                    adminDataService.markMessagesAsRead(demande.id, 'admin').then(() => onMessagesRead?.()).catch(() => {});
                }
                
                // Fetch additional documents uploaded by client while pending
                const docs = await adminDataService.getDocuments(demande.id);
                setAdditionalDocs(docs || []);
            } catch (err) {
                console.error("Error fetching demande data:", err);
            } finally {
                setIsLoadingData(false);
            }
        };
        fetchData();
    }, [demande.id]);

    const handleSendMessage = async (e) => {
        e.preventDefault();
        if (!newMessage.trim()) return;

        try {
            const msgContent = newMessage;
            const msg = await adminDataService.addMessage(demande.id, {
                content: msgContent,
                sender: 'admin'
            });
            setMessages(prev => [...prev, msg]);
            setNewMessage('');

            // Send notification email
            if (demande.email) {
                sendAdminMessageEmail({
                    email: demande.email,
                    // clientName contient aussi le téléphone (« Prénom Nom - 📞 06… ») : on ne garde que le nom.
                    nom: String(demande.clientName || '').replace(/\s*-?\s*📞.*$/, '').trim(),
                    content: msgContent,
                }).catch((err) => appAlert(`Message enregistré, mais l'email de notification n'a pas pu partir.\n${err.message}`));
            }
        } catch (err) {
            await appAlert("Erreur lors de l'envoi du message");
        }
    };

    let extra = null;
    try {
        if (demande.extra_info) {
            extra = parseExtraInfo(demande.extra_info);
        }
    } catch { /* JSON invalide : on garde la valeur par défaut */ }

    return (
        <div className="admin-modal-overlay" style={{ alignItems: 'flex-start', paddingTop: '40px', overflowY: 'auto' }}>
            <div className="admin-modal" style={{ maxWidth: '650px', marginBottom: '40px' }}>
                {/* Header */}
                <div className="modal-header">
                    <h2>Dossier de Souscription</h2>
                    <button className="btn-close" onClick={onClose}>✕</button>
                </div>
                
                {/* Body */}
                <div style={{ padding: '32px' }}>
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '24px', marginBottom: '32px' }}>
                        <div>
                            <label style={{ fontSize: '11px', fontWeight: '800', color: '#94A3B8', textTransform: 'uppercase', marginBottom: '6px', display: 'block' }}>Société / Projet</label>
                            <div style={{ fontSize: '18px', fontWeight: '800', color: '#0F172A' }}>{demande.company}</div>
                        </div>
                        <div style={{ textAlign: 'right' }}>
                            <label style={{ fontSize: '11px', fontWeight: '800', color: '#94A3B8', textTransform: 'uppercase', marginBottom: '6px', display: 'block' }}>Reçu le</label>
                            <div style={{ fontSize: '14px', fontWeight: '600' }}>{new Date(demande.date).toLocaleString()}</div>
                        </div>
                    </div>

                    <div style={{ display: 'flex', flexDirection: 'column', gap: '32px' }}>
                        {/* Section Dirigeant */}
                        <section>
                            <h3 style={{ fontSize: '14px', fontWeight: '800', color: '#0F172A', marginBottom: '16px', display: 'flex', alignItems: 'center', gap: '8px' }}>
                                <span style={{ width: '24px', height: '24px', background: '#F1F5F9', borderRadius: '6px', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>👤</span>
                                Dirigeant
                            </h3>
                            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '16px', background: '#F8FAFC', padding: '20px', borderRadius: '12px', border: '1px solid #F1F5F9' }}>
                                <div className="info-group"><label>Nom complet</label><span>{extra?.prenom} {extra?.nom}</span></div>
                                <div className="info-group"><label>Téléphone</label><span>{extra?.telephone}</span></div>
                                <div className="info-group"><label>E-mail</label><span>{demande.email}</span></div>
                                <div className="info-group"><label>Qualité</label><span>{extra?.qualite || 'Gérant'}</span></div>
                                <div className="info-group"><label>Nationalité</label><span>{extra?.nationalite || 'Française'}</span></div>
                                <div className="info-group" style={{ gridColumn: 'span 2' }}><label>Naissance</label><span>{formatDateFr(extra?.dateNaissance)} à {extra?.lieuNaissance}</span></div>
                                {extra?.adressePerso && <div className="info-group" style={{ gridColumn: 'span 2' }}><label>Adresse personnelle</label><span>{extra.adressePerso}</span></div>}
                            </div>
                        </section>

                        {/* Section Entreprise */}
                        <section>
                            <h3 style={{ fontSize: '14px', fontWeight: '800', color: '#0F172A', marginBottom: '16px', display: 'flex', alignItems: 'center', gap: '8px' }}>
                                <span style={{ width: '24px', height: '24px', background: '#F1F5F9', borderRadius: '6px', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>🏢</span>
                                Informations Entreprise
                            </h3>
                            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '16px', background: '#F8FAFC', padding: '20px', borderRadius: '12px', border: '1px solid #F1F5F9' }}>
                                <div className="info-group"><label>Forme juridique</label><span>{extra?.formeJuridique}</span></div>
                                <div className="info-group"><label>Type de projet</label><span>{extra?.typeProjet === 'creation' ? 'Création' : extra?.typeProjet === 'transfert' ? 'Transfert' : 'Domiciliation seule'}</span></div>
                                <div className="info-group" style={{ gridColumn: 'span 2' }}><label>Activité</label><span>{extra?.activite}</span></div>
                                {extra?.siren && <div className="info-group"><label>SIREN</label><span>{extra?.siren}</span></div>}
                                <div className="info-group"><label>Ville</label><span>{extra?.ville || 'Toulouse (31)'}</span></div>
                                {(() => {
                                    // Réponses R123-168 du tunnel (conservation des documents comptables, lieux d'activité).
                                    const q = summarizeCompanyQuestions(extra || {}, { homeAddress: extra?.adressePerso || '' });
                                    return (
                                        <>
                                            <div className="info-group" style={{ gridColumn: 'span 2' }}><label>Documents comptables conservés</label><span>{q.accounting || 'Non renseigné'}</span></div>
                                            <div className="info-group" style={{ gridColumn: 'span 2' }}><label>Lieux d'exercice de l'activité</label><span>{q.activity || 'Non renseigné'}</span></div>
                                        </>
                                    );
                                })()}
                            </div>
                        </section>

                        {/* Section Documents */}
                        <section>
                            <h3 style={{ fontSize: '14px', fontWeight: '800', color: '#0F172A', marginBottom: '16px', display: 'flex', alignItems: 'center', gap: '8px' }}>
                                <span style={{ width: '24px', height: '24px', background: '#F1F5F9', borderRadius: '6px', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>📄</span>
                                Documents justificatifs
                            </h3>
                            <div style={{ display: 'grid', gridTemplateColumns: '1fr', gap: '12px' }}>
                                {tunnelDocuments(extra).map((doc) => (
                                    <div key={doc.key} style={{ background: '#F8FAFC', padding: '16px', borderRadius: '12px', border: '1px solid #E2E8F0', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                                        <div>
                                            <div style={{ fontWeight: '700', color: '#0F172A', fontSize: '14px' }}>{doc.label}</div>
                                            <div style={{ color: '#64748B', fontSize: '12px' }}>Document fourni lors de la souscription</div>
                                        </div>
                                        <a href={doc.url} target="_blank" rel="noopener noreferrer" className="btn-outline-sm" style={{ padding: '8px 12px', borderRadius: '6px', fontSize: '13px', textDecoration: 'none', border: '1px solid #CBD5E1', color: '#475569', fontWeight: '600' }}>
                                            Voir le document
                                        </a>
                                    </div>
                                ))}
                                {(tunnelDocuments(extra).length === 0 && additionalDocs.length === 0) && (
                                    <div style={{ background: '#FFFBEB', padding: '16px', borderRadius: '12px', border: '1px solid #FDE68A', color: '#92400E', fontSize: '13.5px' }}>
                                        <strong>Aucun document n'a été fourni lors de la souscription.</strong>
                                        <div style={{ marginTop: '4px' }}>Le client devra téléverser les documents suivants depuis son espace client :</div>
                                        <ul style={{ margin: '8px 0 0 0', paddingLeft: '20px', color: '#B45309' }}>
                                            <li>Pièce d'identité (Recto/Verso)</li>
                                            <li>Justificatif de domicile (moins de 3 mois)</li>
                                            <li>Projet de statuts ou KBIS (pour les sociétés)</li>
                                        </ul>
                                    </div>
                                )}
                                {additionalDocs.map(doc => (
                                    <div key={doc.id} style={{ background: '#F8FAFC', padding: '16px', borderRadius: '12px', border: '1px dashed #3B82F6', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                                        <div>
                                            <div style={{ fontWeight: '700', color: '#0F172A', fontSize: '14px' }}>{doc.name}</div>
                                            <div style={{ color: '#3B82F6', fontSize: '12px', fontWeight: '500' }}>Document téléversé après souscription</div>
                                        </div>
                                        <a href={doc.url} target="_blank" rel="noopener noreferrer" className="btn-outline-sm" style={{ padding: '8px 12px', borderRadius: '6px', fontSize: '13px', textDecoration: 'none', border: '1px solid #BFDBFE', color: '#1D4ED8', fontWeight: '600', background: '#EFF6FF' }}>
                                            Voir le document
                                        </a>
                                    </div>
                                ))}
                            </div>
                        </section>

                        {/* Section Paiement */}
                        <section>
                            <h3 style={{ fontSize: '14px', fontWeight: '800', color: '#0F172A', marginBottom: '16px', display: 'flex', alignItems: 'center', gap: '8px' }}>
                                <span style={{ width: '24px', height: '24px', background: '#F1F5F9', borderRadius: '6px', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>💳</span>
                                Paiement & Offre
                            </h3>
                            <div style={{ background: '#EEF2FF', padding: '20px', borderRadius: '12px', border: '1px solid #E0E7FF' }}>
                                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '10px' }}>
                                    <span style={{ color: '#4338CA', fontSize: '14px' }}>Offre choisie :</span>
                                    <strong style={{ color: '#1E1B4B' }}>{demande.plan}</strong>
                                </div>
                                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '10px' }}>
                                    <span style={{ color: '#4338CA', fontSize: '14px' }}>Fréquence :</span>
                                    <strong style={{ color: '#1E1B4B' }}>{extra?.frequence === 'annuel' ? 'Annuelle' : 'Mensuelle'}</strong>
                                </div>
                                {(() => {
                                    const pay = demandePaymentInfo(demande, extra || {});
                                    return (
                                        <>
                                            <div style={{ display: 'flex', justifyContent: 'space-between', borderTop: '1px solid #C7D2FE', paddingTop: '12px', marginTop: '12px' }}>
                                                <span style={{ color: '#4338CA', fontWeight: '800' }}>{pay.label}</span>
                                                <strong style={{ color: '#4338CA', fontSize: '20px' }}>{pay.amount}</strong>
                                            </div>
                                            {pay.note && <div style={{ marginTop: '8px', fontSize: '12.5px', color: '#4338CA' }}>{pay.note}</div>}
                                        </>
                                    );
                                })()}
                                {extra?.stripe_session_id && (
                                    <div style={{ marginTop: '16px', fontSize: '11px', color: '#6366F1', background: 'white', padding: '10px', borderRadius: '8px', border: '1px dashed #C7D2FE', wordBreak: 'break-all' }}>
                                        <strong>Stripe ID:</strong> {extra.stripe_session_id}
                                    </div>
                                )}
                            </div>
                        </section>

                        {/* Section Messagerie */}
                        <section>
                            <h3 style={{ fontSize: '14px', fontWeight: '800', color: '#0F172A', marginBottom: '16px', display: 'flex', alignItems: 'center', gap: '8px' }}>
                                <span style={{ width: '24px', height: '24px', background: '#F1F5F9', borderRadius: '6px', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>💬</span>
                                Messagerie (Client en attente)
                            </h3>
                            <div style={{ background: '#FFFFFF', borderRadius: '12px', border: '1px solid #E2E8F0', overflow: 'hidden' }}>
                                <div style={{ height: '300px', overflowY: 'auto', padding: '20px', display: 'flex', flexDirection: 'column', gap: '16px', background: '#F8FAFC' }}>
                                    {isLoadingData ? (
                                        <div style={{ textAlign: 'center', color: '#64748B', marginTop: '40px' }}>Chargement des messages...</div>
                                    ) : messages.length === 0 ? (
                                        <div style={{ textAlign: 'center', color: '#64748B', marginTop: '40px', fontSize: '13px' }}>
                                            Aucun message. Envoyez un message au client s'il manque des documents.
                                        </div>
                                    ) : (
                                        messages.map(m => (
                                            <div key={m.id} style={{ alignSelf: m.sender === 'admin' ? 'flex-end' : 'flex-start', maxWidth: '85%' }}>
                                                <div style={{
                                                    background: m.sender === 'admin' ? '#0F172A' : '#FFFFFF',
                                                    color: m.sender === 'admin' ? '#FFFFFF' : '#0F172A',
                                                    padding: '10px 14px',
                                                    borderRadius: '12px',
                                                    fontSize: '13px',
                                                    lineHeight: '1.5',
                                                    boxShadow: '0 1px 2px rgba(0,0,0,0.05)',
                                                    border: m.sender === 'admin' ? 'none' : '1px solid #E2E8F0',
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
                                <form onSubmit={handleSendMessage} style={{ padding: '16px', borderTop: '1px solid #E2E8F0', display: 'flex', gap: '12px', background: '#FFFFFF' }}>
                                    <input
                                        type="text"
                                        placeholder="Demandez des documents ou renseignez le client..."
                                        style={{
                                            flex: 1,
                                            height: '40px',
                                            borderRadius: '8px',
                                            border: '1px solid #CBD5E1',
                                            padding: '0 16px',
                                            fontSize: '13px',
                                            outline: 'none',
                                            background: '#F8FAFC'
                                        }}
                                        value={newMessage}
                                        onChange={e => setNewMessage(e.target.value)}
                                    />
                                    <button
                                        type="submit"
                                        style={{
                                            background: '#3B82F6',
                                            color: '#FFFFFF',
                                            border: 'none',
                                            borderRadius: '8px',
                                            padding: '0 20px',
                                            fontSize: '13px',
                                            fontWeight: '600',
                                            cursor: 'pointer',
                                            display: 'flex',
                                            alignItems: 'center'
                                        }}
                                    >
                                        Envoyer
                                    </button>
                                </form>
                            </div>
                        </section>
                    </div>
                </div>

                {/* Footer */}
                <div className="modal-footer" style={{ padding: '32px', background: '#F8FAFC', borderTop: '1px solid #E2E8F0', display: 'flex', gap: '16px' }}>
                    <button 
                        className="btn-primary-sm" 
                        onClick={() => onAccept(demande.id)}
                        disabled={loadingId === demande.id}
                        style={{ flex: 2, padding: '16px', background: '#0F172A', color: 'white', border: 'none', borderRadius: '12px', fontSize: '15px', fontWeight: '700', cursor: 'pointer' }}
                    >
                        {loadingId === demande.id ? 'Traitement...' : 'Approuver la demande'}
                    </button>
                    <button 
                        className="btn-secondary" 
                        onClick={() => onReject(demande.id)}
                        disabled={loadingId === demande.id}
                        style={{ flex: 1, padding: '16px', borderRadius: '12px', fontSize: '15px', fontWeight: '700', border: '1px solid #E2E8F0', background: 'white', color: '#64748B', cursor: 'pointer' }}
                    >
                        Refuser
                    </button>
                </div>
            </div>
        </div>
    );
}
