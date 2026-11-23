import { parisDateIso } from '../../../../shared/parisDate.js';
import React, { useState } from 'react';
import { MANUAL_PAYMENT_METHODS, coveredUntilFor } from '../../../../shared/manualPayment.js';

/**
 * Ajout manuel d'une facture (paiement) dans le dossier client.
 * Remplace les deux `prompt()` du navigateur : montant prérempli au prix du contrat du client,
 * sélecteur de date, validation avant envoi.
 */
export default function AddInvoiceModal({ defaultAmount, clientLabel, frequence = 'mensuel', onCancel, onSubmit }) {
    const [amount, setAmount] = useState(String(defaultAmount ?? '').replace('.', ','));
    const [date, setDate] = useState(() => parisDateIso());
    const [method, setMethod] = useState(MANUAL_PAYMENT_METHODS[0]);
    const [coveredUntil, setCoveredUntil] = useState(() => coveredUntilFor(parisDateIso(), frequence));
    const [coveredTouched, setCoveredTouched] = useState(false);
    const changeDate = (next) => {
        setDate(next);
        if (!coveredTouched && /^\d{4}-\d{2}-\d{2}$/.test(next)) setCoveredUntil(coveredUntilFor(next, frequence));
    };
    const [error, setError] = useState('');
    const [saving, setSaving] = useState(false);

    const handleSubmit = async (e) => {
        e.preventDefault();
        const value = Number(String(amount).trim().replace(/\s/g, '').replace(',', '.'));
        if (!Number.isFinite(value) || value <= 0) {
            setError('Indiquez un montant TTC supérieur à 0 (ex. 28,80).');
            return;
        }
        if (value > 10000) {
            setError('Montant inhabituel (plus de 10 000 €) : vérifiez la saisie.');
            return;
        }
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(new Date(date).getTime())) {
            setError('Indiquez une date valide.');
            return;
        }
        if (!/^\d{4}-\d{2}-\d{2}$/.test(coveredUntil) || coveredUntil < date) {
            setError('La période couverte doit se terminer après la date du règlement.');
            return;
        }
        setError('');
        setSaving(true);
        try {
            await onSubmit({ amount: Math.round(value * 100) / 100, date, method, coveredUntil });
        } finally {
            setSaving(false);
        }
    };

    return (
        <div className="admin-modal-overlay" style={{ zIndex: 1000 }} role="presentation" onClick={() => !saving && onCancel()}>
            <div
                className="admin-modal"
                style={{ maxWidth: '440px' }}
                role="dialog"
                aria-modal="true"
                aria-labelledby="add-invoice-title"
                onClick={(e) => e.stopPropagation()}
            >
                <div className="modal-header">
                    <h2 id="add-invoice-title">Ajouter une facture</h2>
                    <button type="button" className="btn-close" onClick={onCancel} disabled={saving} aria-label="Fermer">×</button>
                </div>
                <form onSubmit={handleSubmit} className="modal-form">
                    {clientLabel && (
                        <p style={{ margin: '0 0 16px', fontSize: '13px', color: '#64748B' }}>Client : <strong style={{ color: '#0F172A' }}>{clientLabel}</strong></p>
                    )}
                    <div className="form-group">
                        <label htmlFor="invoice-amount">Montant TTC (€)</label>
                        <input
                            id="invoice-amount"
                            type="text"
                            inputMode="decimal"
                            value={amount}
                            onChange={(e) => setAmount(e.target.value)}
                            autoFocus
                            required
                        />
                        <small style={{ color: '#64748B', fontSize: '12px' }}>Prérempli avec le prix du contrat de ce client.</small>
                    </div>
                    <div className="form-group" style={{ marginTop: '14px' }}>
                        <label htmlFor="invoice-date">Date du règlement</label>
                        <input id="invoice-date" type="date" value={date} onChange={(e) => changeDate(e.target.value)} required />
                    </div>
                    <div className="form-group" style={{ marginTop: '14px' }}>
                        <label htmlFor="invoice-method">Mode de règlement</label>
                        <select id="invoice-method" value={method} onChange={(e) => setMethod(e.target.value)}>
                            {MANUAL_PAYMENT_METHODS.map((m) => <option key={m} value={m}>{m}</option>)}
                        </select>
                    </div>
                    <div className="form-group" style={{ marginTop: '14px' }}>
                        <label htmlFor="invoice-covered">Client à jour jusqu'au</label>
                        <input id="invoice-covered" type="date" value={coveredUntil} min={date} onChange={(e) => { setCoveredTouched(true); setCoveredUntil(e.target.value); }} required />
                        <small style={{ color: '#64748B', fontSize: '12px' }}>
                            Prérempli : {frequence === 'annuel' ? '12 mois' : '1 mois'} après le règlement. Jusqu'à cette date, aucune relance d'impayé, aucun blocage ni résiliation automatique, même si Stripe affiche un échec de prélèvement. Si la fiche est en « échec de paiement », elle repasse en actif.
                        </small>
                    </div>
                    {error && (
                        <div role="alert" style={{ marginTop: '14px', padding: '10px 12px', background: '#FEF2F2', color: '#B91C1C', borderRadius: '8px', fontSize: '13px' }}>
                            {error}
                        </div>
                    )}
                    <div className="modal-footer" style={{ marginTop: '20px' }}>
                        <button type="button" className="btn-secondary" onClick={onCancel} disabled={saving}>Annuler</button>
                        <button type="submit" className="btn-primary" disabled={saving}>{saving ? 'Enregistrement…' : 'Enregistrer le règlement'}</button>
                    </div>
                </form>
            </div>
        </div>
    );
}
