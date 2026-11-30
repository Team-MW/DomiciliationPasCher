#!/usr/bin/env node
/**
 * Arrêter les prélèvements Stripe d'un client depuis le poste de l'admin (sans passer par le Dashboard).
 *
 *   node scripts/maintenance/stripe-stop-billing.mjs <email ou cus_…> [autre email…]          → aperçu (rien n'est modifié)
 *   node scripts/maintenance/stripe-stop-billing.mjs <email ou cus_…> --go                      → annule abonnements + factures ouvertes
 *   node scripts/maintenance/stripe-stop-billing.mjs --list                                     → tous les abonnements facturables du compte
 *
 * Clé : fichier .env.stripe-admin.local à la racine (jamais commité, ignoré par git) contenant
 *   STRIPE_ADMIN_KEY=rk_live_…
 * Créer une clé RESTREINTE dans Stripe (Développeurs → Clés API → Créer une clé restreinte) avec seulement :
 *   Customers : lecture · Subscriptions : écriture · Invoices : écriture. Rien d'autre.
 * Même traitement que le bouton « Arrêter les prélèvements Stripe » de la fiche admin (cancelStripeSubscriptionsFor).
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import Stripe from 'stripe';
import { cancelStripeSubscriptionsFor } from '../../api/_stripe-billing.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function loadKey() {
    if (process.env.STRIPE_ADMIN_KEY) return process.env.STRIPE_ADMIN_KEY;
    try {
        const text = readFileSync(path.join(root, '.env.stripe-admin.local'), 'utf8');
        const m = text.match(/^\s*STRIPE_ADMIN_KEY\s*=\s*"?([^"\s]+)"?\s*$/m);
        if (m) return m[1];
    } catch { /* fichier absent */ }
    console.error('Clé absente : créez .env.stripe-admin.local avec STRIPE_ADMIN_KEY=rk_live_… (clé restreinte, voir en-tête du script).');
    process.exit(2);
}

const args = process.argv.slice(2);
const go = args.includes('--go');
const list = args.includes('--list');
const targets = args.filter((a) => !a.startsWith('--'));
if (!list && targets.length === 0) {
    console.error('Usage : stripe-stop-billing.mjs <email|cus_…> [--go] | --list');
    process.exit(1);
}

const key = loadKey();
const stripe = new Stripe(key);
const euros = (n, cur = 'eur') => `${(Number(n || 0) / 100).toFixed(2).replace('.', ',')} ${cur.toUpperCase()}`;
const day = (t) => (t ? new Date(t * 1000).toLocaleDateString('fr-FR') : '-');

async function describe(customerIds) {
    const rows = [];
    for (const cid of customerIds) {
        let customer;
        try { customer = await stripe.customers.retrieve(cid); } catch { continue; }
        if (customer.deleted) continue;
        const subs = await stripe.subscriptions.list({ customer: cid, status: 'all', limit: 100 });
        const open = await stripe.invoices.list({ customer: cid, status: 'open', limit: 100 });
        rows.push({ customer, subs: subs.data.filter((s) => !['canceled', 'incomplete_expired'].includes(s.status)), open: open.data });
    }
    return rows;
}

async function customerIdsFor(target) {
    if (/^cus_/.test(target)) return [target];
    const found = await stripe.customers.list({ email: target.trim().toLowerCase(), limit: 100 });
    return found.data.map((c) => c.id);
}

if (list) {
    console.log('Abonnements facturables du compte :');
    for await (const sub of stripe.subscriptions.list({ status: 'all', limit: 100, expand: ['data.customer'] })) {
        if (['canceled', 'incomplete_expired'].includes(sub.status)) continue;
        const c = sub.customer;
        const price = sub.items.data[0]?.price;
        console.log(`  ${sub.status.padEnd(10)} ${String(c.email || '').padEnd(38)} ${String(c.name || '').padEnd(26)} ${euros(price?.unit_amount, price?.currency)}/${price?.recurring?.interval || '?'}  ${sub.id}  ${c.id}`);
    }
    process.exit(0);
}

let anything = false;
for (const target of targets) {
    const ids = await customerIdsFor(target);
    const rows = await describe(ids);
    console.log(`\n${target} → ${rows.length} fiche(s) Stripe`);
    for (const r of rows) {
        console.log(`  ${r.customer.id}  ${r.customer.email || ''}  ${r.customer.name || ''}`);
        for (const s of r.subs) console.log(`    abonnement ${s.id}  ${s.status}  créé le ${day(s.created)}`);
        for (const i of r.open) console.log(`    facture ouverte ${i.id}  ${euros(i.amount_due, i.currency)}  ${i.attempt_count} tentative(s)  prochaine ${day(i.next_payment_attempt)}`);
        if (r.subs.length || r.open.length) anything = true;
    }
}

if (!anything) {
    console.log('\nRien à arrêter : aucun abonnement actif ni facture ouverte.');
    process.exit(0);
}
if (!go) {
    console.log('\nAperçu seulement. Relancez avec --go pour annuler ces abonnements et factures.');
    process.exit(0);
}

for (const target of targets) {
    const r = await cancelStripeSubscriptionsFor(stripe, /^cus_/.test(target) ? { customerId: target } : { email: target });
    console.log(`\n${target} : ${r.canceled.length} abonnement(s) annulé(s) ${r.canceled.join(', ')} ; ${r.voided.length} facture(s) annulée(s) ${r.voided.join(', ')}`);
}
console.log('\nTerminé : plus aucune tentative de prélèvement pour ces fiches.');
