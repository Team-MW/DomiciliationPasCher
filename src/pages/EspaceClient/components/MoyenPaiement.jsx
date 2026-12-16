import React, { useState, useEffect } from 'react';
import { parseExtraInfo } from '../../../utils/contractLegalFields';
import { adminDataService } from '../../../services/adminDataService';
import { Icons } from './Icons';
import { useTranslation } from '../../../i18n/LanguageContext';
import { appAlert } from '../../../components/AppDialog/dialogApi';
import { handleCheckout } from '../../../utils/stripe';
import { isCardSavedOnly } from '../../../../shared/signupPayment.js';
import { firstPaymentPending } from '../../../../shared/dossierGate.js';
import { resolvePlanId } from '../../../data/plans.js';

export default function MoyenPaiement({ clientData, setClientData }) {
        const { t } = useTranslation();
        const [isPortalLoading, setIsPortalLoading] = useState(false);
    const [cardDetails, setCardDetails] = useState(null);

    useEffect(() => {
        const fetchCard = async () => {
            try {
                let currentStripeId = clientData?.stripeCustomerId;
                if (!currentStripeId && clientData?.extra_info) {
                    currentStripeId = parseExtraInfo(clientData.extra_info).stripe_customer_id; // gère le double encodage
                }
                if (currentStripeId) {
                    const res = await fetch(`/api/get-payment-method?customerId=${currentStripeId}`);
                    const data = await res.json();
                    if (data.last4) {
                        setCardDetails(data);
                    }
                }
            } catch (error) {
                console.error("Erreur récupération carte:", error);
            }
        };
        fetchCard();
    }, [clientData]);

    let stripeCustomerId = null;
    if (clientData?.extra_info) {
        try {
            let extraInfo = typeof clientData.extra_info === 'string' ? JSON.parse(clientData.extra_info) : clientData.extra_info;
            if (typeof extraInfo === 'string') extraInfo = JSON.parse(extraInfo);
            stripeCustomerId = extraInfo?.stripe_customer_id || null;
        } catch { /* JSON invalide : on garde la valeur par défaut */ }
    }

    const handleManagePaymentMethods = async () => {
        let currentStripeId = stripeCustomerId;
        setIsPortalLoading(true);

        if (!currentStripeId) {
            try {
                const res = await fetch('/api/ensure-stripe-customer', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        email: clientData.email,
                        name: clientData.name || clientData.company,
                        company: clientData.company
                    })
                });
                const data = await res.json();
                if (data.customerId) {
                    currentStripeId = data.customerId;
                    const updatedExtra = await adminDataService.updateClientExtraInfo(clientData.id, { stripe_customer_id: currentStripeId });
                    if (setClientData) {
                        setClientData(prev => ({ ...prev, extra_info: JSON.stringify(updatedExtra) }));
                    }
                }
            } catch (err) {
                console.error("Erreur création client Stripe:", err);
            }
        }

        if (!currentStripeId) {
            setIsPortalLoading(false);
            await appAlert(t('espaceClient.payment.portalError'));
            return;
        }

        try {
            const url = await adminDataService.createStripePortalSession(currentStripeId);
            if (url) {
                window.location.href = url;
            } else {
                await appAlert(t('espaceClient.payment.portalOpenError'));
            }
        } catch (err) {
            console.error(err);
            if (err.message && err.message.includes('No such customer')) {
                await appAlert(t('espaceClient.payment.staleId'));
                try {
                    const updatedExtra = await adminDataService.updateClientExtraInfo(clientData.id, { stripe_customer_id: null });
                    if (setClientData) {
                        setClientData(prev => ({ ...prev, extra_info: JSON.stringify(updatedExtra) }));
                    }
                } catch (e) {
                    console.error("Erreur réinitialisation Stripe ID:", e);
                }
            } else {
                await appAlert(t('espaceClient.payment.stripeError').replace('{message}', err.message));
            }
        } finally {
            setIsPortalLoading(false);
        }
    };

    // Inscription « carte d'abord » pas encore validée : rien n'est prélevé ; si la banque a refusé la carte au moment
    // de la validation, le client en enregistre une autre ici (nouvelle session Stripe pour la même demande).
    const pendingExtra = parseExtraInfo(clientData?.extra_info);
    const cardOnly = Boolean(clientData?.isTemporary) && isCardSavedOnly(pendingExtra) && !pendingExtra.stripe_subscription_id;
    // Dossier créé par l'admin, premier paiement jamais fait : le seul vrai moyen de payer est le lien de paiement (le portail
    // Stripe n'enregistre qu'une carte, il ne démarre pas l'abonnement : le client croyait avoir payé).
    // Même règle que le blocage du contrat (shared/dossierGate.js) : un règlement hors Stripe saisi par l'admin solde le 1er
    // paiement (avant : « Régler mon premier paiement » restait proposé à un client qui avait payé par virement).
    const awaitingFirstPayment = !clientData?.isTemporary && pendingExtra.payment_status === 'pending' && firstPaymentPending(pendingExtra);
    // Dossier validé dont le 1er prélèvement n'a pas abouti (banque qui demande une confirmation) : lien de confirmation Stripe.
    const confirmFirstPayment = !clientData?.isTemporary && isCardSavedOnly(pendingExtra) && firstPaymentPending(pendingExtra);
    const confirmLink = confirmFirstPayment && /^https:\/\//i.test(String(pendingExtra.payment_action_url || '')) ? pendingExtra.payment_action_url : null;
    const payLink = awaitingFirstPayment && pendingExtra.payment_token ? `/api/pay?token=${encodeURIComponent(pendingExtra.payment_token)}` : null;
    const [replacing, setReplacing] = useState(false);
    // Retour après remplacement de carte (?card_replaced=1, sans session) : message de confirmation, lu une fois à l'ouverture.
    const [cardReplacedNotice] = useState(() => {
        if (typeof window === 'undefined') return false;
        const params = new URLSearchParams(window.location.search);
        return params.get('card_replaced') === '1' && !params.get('session_id');
    });

    // Retour de Stripe après « Enregistrer une autre carte » : on fait enregistrer la nouvelle carte tout de suite (sans
    // attendre le webhook), puis on recharge l'espace pour afficher l'état à jour.
    useEffect(() => {
        if (typeof window === 'undefined') return;
        const params = new URLSearchParams(window.location.search);
        const sessionId = params.get('session_id');
        if (!sessionId || !/^cs_[A-Za-z0-9_]+$/.test(sessionId)) return;
        let cancelled = false;
        (async () => {
            try { await fetch(`/api/verify-session?session_id=${encodeURIComponent(sessionId)}`); } catch { /* le webhook prendra le relais */ }
            if (!cancelled) window.location.replace(`${window.location.pathname}?tab=paiement&card_replaced=1`);
        })();
        return () => { cancelled = true; };
    }, []);
    const handleReplaceCard = async () => {
        if (replacing) return;
        setReplacing(true);
        try {
            await handleCheckout(
                resolvePlanId(clientData.plan || pendingExtra.offre), 0, '', pendingExtra.frequence === 'annuel' ? 'year' : 'month',
                // Retour dans l'espace client (et non sur l'accueil : pas de 2e « inscription enregistrée » ni de conversion).
                `${window.location.origin}/app/espace-client?tab=paiement`, `${window.location.origin}/app/espace-client?tab=paiement`, clientData.email, clientData.name || '', { demande_id: clientData.id },
            );
        } catch (err) {
            console.error('Nouvelle carte :', err);
            setReplacing(false);
            appAlert(err?.message || t('espaceClient.payment.stripeError'));
        }
    };

    return (
        <div className="ec-tab-animate" style={{ display: 'flex', flexDirection: 'column', gap: '28px' }}>
            {cardReplacedNotice && (
                <div data-testid="card-replaced-notice" role="status" style={{ background: '#f0fdf4', border: '1.5px solid #bbf7d0', borderRadius: '14px', padding: '14px 18px', color: '#166534', fontWeight: 700, fontSize: '14px' }}>
                    {t('espaceClient.payment.cardReplacedOk')}
                </div>
            )}
            {awaitingFirstPayment && (
                <div data-testid="first-payment-banner" style={{ background: '#fff7ed', border: '1.5px solid #fed7aa', borderRadius: '14px', padding: '18px 20px' }}>
                    <div style={{ fontWeight: 800, fontSize: '15px', color: '#9a3412' }}>{t('espaceClient.payment.awaitingTitle')}</div>
                    <p style={{ margin: '6px 0 0', fontSize: '13.5px', lineHeight: 1.6, color: '#334155' }}>
                        {payLink ? t('espaceClient.payment.awaitingBody') : t('espaceClient.payment.awaitingNoLink')}
                    </p>
                    {payLink && (
                        <a href={payLink} data-testid="first-payment-link" style={{ display: 'inline-block', marginTop: '12px', padding: '10px 16px', borderRadius: '10px', background: '#ea580c', color: 'white', fontWeight: 700, fontSize: '13.5px', textDecoration: 'none' }}>
                            {t('espaceClient.payment.payNow')}
                        </a>
                    )}
                </div>
            )}
            {confirmFirstPayment && (
                <div data-testid="confirm-payment-banner" style={{ background: '#fff7ed', border: '1.5px solid #fed7aa', borderRadius: '14px', padding: '18px 20px' }}>
                    <div style={{ fontWeight: 800, fontSize: '15px', color: '#9a3412' }}>{t('espaceClient.payment.confirmTitle')}</div>
                    <p style={{ margin: '6px 0 0', fontSize: '13.5px', lineHeight: 1.6, color: '#334155' }}>
                        {confirmLink ? t('espaceClient.payment.confirmBody') : t('espaceClient.payment.confirmNoLink')}
                    </p>
                    {confirmLink && (
                        <a href={confirmLink} target="_blank" rel="noopener noreferrer" data-testid="confirm-payment-link" style={{ display: 'inline-block', marginTop: '12px', padding: '10px 16px', borderRadius: '10px', background: '#ea580c', color: 'white', fontWeight: 700, fontSize: '13.5px', textDecoration: 'none' }}>
                            {t('espaceClient.payment.confirmNow')}
                        </a>
                    )}
                </div>
            )}
            {cardOnly && (
                <div data-testid="card-saved-banner" style={{ background: pendingExtra.card_declined_at ? '#fef2f2' : '#eff6ff', border: `1.5px solid ${pendingExtra.card_declined_at ? '#fecaca' : '#bfdbfe'}`, borderRadius: '14px', padding: '18px 20px' }}>
                    <div style={{ fontWeight: 800, fontSize: '15px', color: pendingExtra.card_declined_at ? '#b91c1c' : '#1e40af' }}>
                        {pendingExtra.card_declined_at ? t('espaceClient.payment.cardDeclinedTitle') : t('espaceClient.payment.cardSavedTitle')}
                    </div>
                    <p style={{ margin: '6px 0 0', fontSize: '13.5px', lineHeight: 1.6, color: '#334155' }}>
                        {pendingExtra.card_declined_at
                            ? t('espaceClient.payment.cardDeclinedBody').replace('{reason}', pendingExtra.card_declined_reason || '')
                            : t('espaceClient.payment.cardSavedBody')}
                    </p>
                    <button type="button" onClick={handleReplaceCard} disabled={replacing} style={{ marginTop: '12px', padding: '10px 16px', borderRadius: '10px', border: 'none', background: pendingExtra.card_declined_at ? '#dc2626' : '#1d4ed8', color: 'white', fontWeight: 700, fontSize: '13.5px', cursor: replacing ? 'wait' : 'pointer', opacity: replacing ? 0.7 : 1 }}>
                        {t('espaceClient.payment.replaceCard')}
                    </button>
                </div>
            )}
            {/* Header */}
            <div className="tab-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '16px' }}>
                <div>
                    <h2 style={{ fontSize: '26px', fontWeight: '800', color: 'var(--ec-text-main)', letterSpacing: '-0.02em' }}>
                        {t('espaceClient.payment.title')}
                    </h2>
                    <p style={{ color: 'var(--ec-text-sub)', fontSize: '15px', marginTop: '6px' }}>
                        {t('espaceClient.payment.subtitle')}
                    </p>
                </div>
            </div>

            {/* Main Payment Card */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: '24px' }}>
                <div className="ec-content-card" style={{ background: 'white', padding: '32px', borderRadius: '16px', border: '1px solid var(--ec-border)', display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
                    <div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '14px', marginBottom: '24px' }}>
                            <div style={{ width: 48, height: 48, borderRadius: '12px', background: '#eff6ff', color: '#2563eb', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                                <Icons.CreditCard style={{ width: 24, height: 24 }} />
                            </div>
                            <div>
                                <h3 style={{ fontSize: '18px', fontWeight: '800', color: 'var(--ec-text-main)', margin: 0 }}>
                                    {t('espaceClient.payment.cardTitle')}
                                </h3>
                                <span style={{ fontSize: '13px', color: 'var(--ec-text-sub)' }}>
                                    {t('espaceClient.payment.cardHint')}
                                </span>
                            </div>
                        </div>

                        <p style={{ fontSize: '14px', color: '#475569', lineHeight: '1.6', marginBottom: '24px' }}>
                            {t('espaceClient.payment.body')}
                        </p>

                        <div style={{ background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '12px', padding: '16px', display: 'flex', flexDirection: 'column', gap: '8px', fontSize: '14px' }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                                <span style={{ color: '#64748b' }}>{t('espaceClient.payment.statusLabel')}</span>
                                <strong style={{ color: cardDetails && !awaitingFirstPayment ? '#10b981' : '#d97706' }}>{awaitingFirstPayment ? t('espaceClient.payment.statusAwaiting') : (cardDetails ? t('espaceClient.payment.statusOk') : t('espaceClient.payment.statusNone'))}</strong>
                            </div>
                            {cardDetails ? (
                                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                                    <span style={{ color: '#64748b' }}>{t('espaceClient.payment.cardUsed')}</span>
                                    <strong style={{ color: '#0f172a', textTransform: 'capitalize' }}>
                                        {t('espaceClient.payment.ending').replace('{brand}', cardDetails.brand).replace('{last4}', cardDetails.last4)}
                                    </strong>
                                </div>
                            ) : (
                                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                                    <span style={{ color: '#64748b' }}>{t('espaceClient.payment.provider')}</span>
                                    <strong style={{ color: '#0f172a' }}>{t('espaceClient.payment.providerValue')}</strong>
                                </div>
                            )}
                        </div>
                    </div>

                    {/* Avant validation, ou avant le 1er paiement : le portail Stripe n'est pas le bon chemin (la carte qu'on y ajoute
                        n'est ni celle prélevée à la validation, ni un paiement). */}
                    {!cardOnly && !awaitingFirstPayment && <div style={{ marginTop: '28px' }}>
                        <button
                            onClick={handleManagePaymentMethods}
                            disabled={isPortalLoading}
                            className="ec-btn-primary"
                            style={{ width: '100%', padding: '14px', borderRadius: '10px', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '10px', fontSize: '15px' }}
                        >
                            <Icons.CreditCard style={{ width: 18, height: 18 }} />
                            {isPortalLoading ? t('espaceClient.payment.connecting') : t('espaceClient.payment.updateCard')}
                        </button>
                        <p style={{ fontSize: '12px', color: '#94a3b8', textAlign: 'center', marginTop: '10px' }}>
                            {t('espaceClient.payment.redirect')}
                        </p>
                    </div>}
                </div>

                {/* Security info card */}
                <div className="ec-content-card" style={{ background: 'white', padding: '32px', borderRadius: '16px', border: '1px solid var(--ec-border)' }}>
                    <h3 style={{ fontSize: '18px', fontWeight: '800', color: 'var(--ec-text-main)', margin: '0 0 16px 0' }}>
                        {t('espaceClient.payment.securityTitle')}
                    </h3>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
                        <div style={{ display: 'flex', gap: '12px', alignItems: 'flex-start' }}>
                            <span style={{ color: '#10b981', fontSize: '18px', lineHeight: 1 }}>🛡️</span>
                            <div style={{ fontSize: '14px', color: '#475569', lineHeight: '1.5' }}>
                                <strong>{t('espaceClient.payment.noStore')}</strong>{t('espaceClient.payment.noStoreHint')}
                            </div>
                        </div>
                        <div style={{ display: 'flex', gap: '12px', alignItems: 'flex-start' }}>
                            <span style={{ color: '#3b82f6', fontSize: '18px', lineHeight: 1 }}>⚡</span>
                            <div style={{ fontSize: '14px', color: '#475569', lineHeight: '1.5' }}>
                                <strong>{t('espaceClient.payment.continuity')}</strong>{t('espaceClient.payment.continuityHint')}
                            </div>
                        </div>
                        <div style={{ display: 'flex', gap: '12px', alignItems: 'flex-start' }}>
                            <span style={{ color: '#f59e0b', fontSize: '18px', lineHeight: 1 }}>🧾</span>
                            <div style={{ fontSize: '14px', color: '#475569', lineHeight: '1.5' }}>
                                <strong>{t('espaceClient.payment.autoInvoice')}</strong>{t('espaceClient.payment.autoInvoiceHint')}
                            </div>
                        </div>
                    </div>
                </div>
            </div>
        </div>
    );
}
