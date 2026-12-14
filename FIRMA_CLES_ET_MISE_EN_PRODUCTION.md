# Firma.dev : où vont les clés, et comment passer en production

Ce document ne contient **aucune clé**. Il explique où les ranger et quoi faire le jour de la mise en service.
Plan technique complet : `PLAN_FIRMA_SIGNATURE.md`.

## 1. Les deux clés

| Clé | Commence par | À quoi elle sert | Où elle est rangée |
|---|---|---|---|
| Test | `firma_test_` | Développement et essais. Les documents sont marqués « test », rien n'est facturé. | Fichier `.env.local` sur le poste de développement (ignoré par git), variable `FIRMA_API_KEY`. **Déjà en place depuis le 14/12/2026.** |
| Production | `firma_live_` | Vrais contrats des clients. Chaque document envoyé est facturé 0,049 € HT. | **Uniquement dans Vercel**, variable `FIRMA_API_KEY`, environnement « Production ». **Pas encore installée, volontairement.** |

Règles :
- Une clé ne s'écrit jamais dans le code, dans un fichier versionné, dans un email ou dans une conversation.
- Le nom de la variable ne commence jamais par `VITE_` : tout ce qui commence par `VITE_` est publié dans le site.
- La même variable `FIRMA_API_KEY` porte la clé de test en local et la clé de production sur Vercel : le code n'a pas à savoir laquelle il utilise.

## 2. À faire avant la mise en production : régénérer la clé de production

La clé de production a été transmise dans une conversation le 14/12/2026. Par précaution, elle doit être considérée comme
exposée. **Avant de l'installer**, régénérez-la :

1. Ouvrez https://app.firma.dev/dashboard, rubrique des clés API.
2. Régénérez la clé de production. L'ancienne cesse de fonctionner.
3. Copiez la nouvelle clé directement dans Vercel (étape 3), sans la coller ailleurs.

La clé de test peut rester telle quelle : elle ne donne accès qu'à des documents d'essai.

## 3. Le jour de la mise en production

À faire dans l'ordre, une fois le développement terminé et testé avec la clé de test.

1. **Vercel, clé de production**
   - Projet du site, Settings, Environment Variables.
   - Nom : `FIRMA_API_KEY`. Valeur : la clé `firma_live_…` régénérée. Environnement : **Production** uniquement. Type « Sensitive ».
2. **Vercel, clé de test pour les aperçus**
   - Même nom `FIRMA_API_KEY`, valeur `firma_test_…`, environnements **Preview** et **Development**.
   - Ainsi, une version d'essai du site ne peut jamais envoyer un vrai contrat facturé.
3. **Webhook Firma** (pour que le site soit prévenu quand un contrat est signé)
   - Dans le tableau de bord Firma, créez un webhook vers `https://www.domiciliation-pas-cher.com/api/firma-webhook`.
   - Attention au `www` : sans lui, les appels échouent (même erreur que le webhook Stripe en novembre 2026).
   - Événements : `signing_request.recipient.signed`, `signing_request.completed`, `signing_request.recipient.declined`, `signing_request.expired`.
   - Copiez le secret de signature affiché par Firma dans Vercel : variable `FIRMA_WEBHOOK_SECRET`, environnement Production.
4. **Redéployer** le site pour que les variables soient prises en compte.
5. **Essai réel** avec un compte de test du site :
   - signer un contrat ;
   - vérifier dans Firma que la demande apparaît sans la mention « test » ;
   - vérifier que le PDF scellé et son certificat arrivent dans « Mes documents » et dans l'email « contrat signé ».
6. **Contrôle le lendemain** : dans le tableau de bord Firma, les webhooks doivent être en succès.

## 4. En cas de problème

| Symptôme | Cause probable | Quoi faire |
|---|---|---|
| « Signature indisponible » pour tous les clients | Clé absente, fausse ou régénérée sans mise à jour dans Vercel | Vérifier `FIRMA_API_KEY` en Production, puis redéployer |
| Le client a signé mais le site affiche « en attente » | Webhook en échec (adresse sans `www`, secret différent) | Vérifier l'adresse et `FIRMA_WEBHOOK_SECRET` ; le contrôle quotidien du site rattrape les signatures manquées |
| Documents marqués « test » en production | Clé de test installée sur l'environnement Production | Remplacer par la clé `firma_live_…` |
| Facture Firma inattendue | Clé de production utilisée en développement ou en aperçu | Vérifier que Preview et Development portent la clé de test |

## 5. Si une clé fuit

Régénérez-la dans le tableau de bord Firma, mettez la nouvelle valeur dans Vercel, redéployez. L'ancienne clé est
immédiatement inutilisable. Aucune modification du code n'est nécessaire.
