# Firma.dev : clés, sceau et mise en production

Ce document ne contient **aucune clé ni aucun secret**. Il explique où les ranger et quoi faire, dans l'ordre, le jour de
la mise en service. Plan et décisions : `PLAN_FIRMA_SIGNATURE.md`. Fonctionnement technique : `AI_INSTRUCTIONS.md`, section 5
(« Signature Firma »).

## 1. L'espace Firma du site : « CASSIN LUDOVIC »

- Le site utilise uniquement l'espace Firma dédié **« CASSIN LUDOVIC »** (créé le 16/12/2026 : français, fuseau Europe/Paris,
  logo, titre et message de fin de signature, refus de signer désactivé). C'est ce nom qui figure sur les PDF et le certificat.
- Les clés de l'ancien espace protégé (au nom de la société « MICRODIDACT », transmises dans une conversation le 14/12/2026)
  ne doivent **jamais** être utilisées par le site : les contrats porteraient le mauvais nom. Elles sont à régénérer
  (tableau de bord Firma, rôle Owner ; à défaut Help > Contact support).
- Coût : 1 crédit (0,049 € HT) par demande **envoyée**, quel que soit le nombre de signataires ou de sceaux. Jamais remboursé
  (refus, expiration, annulation). « Relancer une nouvelle demande » dans la fiche admin consomme donc 1 crédit. La clé de test
  ne consomme rien.

## 2. Les variables

| Variable | Où | Contenu |
|---|---|---|
| `FIRMA_API_KEY` | `.env.local` (poste de développement) | Clé **test** (`firma_test_…`) de l'espace « CASSIN LUDOVIC » |
| `FIRMA_API_KEY` | Vercel, **Production** | Clé **live** (`firma_live_…`) de l'espace « CASSIN LUDOVIC » |
| `FIRMA_API_KEY` | Vercel, **Preview** et **Development** | Clé **test** : une version d'essai ne peut jamais envoyer un vrai contrat facturé |
| `FIRMA_WEBHOOK_SECRET` | Vercel, Production (et `.env.local`) | Secret de signature des webhooks. Créé par le script de l'étape 3 |
| `FIRMA_WORKSPACE_ID` | Vercel, tous les environnements (et `.env.local`) | Identifiant de l'espace « CASSIN LUDOVIC ». Pas secret |
| `FIRMA_API_KEY_LIVE` | `.env.local` uniquement | Clé live gardée pour la copier dans Vercel. **Jamais lue par le code ni par les scripts** |
| `FIRMA_ADMIN_API_KEY_TEST` | `.env.local` uniquement | Clé de test « administrateur du compte ». Sert seulement au script de configuration du webhook, en repli |

Règles :
- Une clé ne s'écrit jamais dans le code, dans un fichier versionné, dans un email ou dans une conversation. `.env.local` et
  `FIRMA_CLES.local.md` sont ignorés par git.
- Le nom d'une variable secrète ne commence jamais par `VITE_` (tout ce qui commence par `VITE_` est publié dans le site).
- **Interrupteur** : sans `FIRMA_API_KEY`, le site fonctionne exactement comme avant (signature dans le navigateur). On peut donc
  déployer le code avant d'installer la clé.
- Une clé de **test** en **Production** est refusée par le serveur : Firma est désactivé (les clients reviennent à la signature
  dans le navigateur) et la fiche admin affiche « Clé Firma de test installée en production : signature désactivée. »
- **Clé de test et base de production partagée** (poste de développement, Preview) — garde-fous du serveur :
  - une signature faite avec la clé de **test** (PDF « TEST - SANS VALEUR JURIDIQUE ») n'est honorée que par un serveur en clé
    test. La Production (clé live) ou un serveur sans Firma la **retire du dossier** à la première lecture (le contrat redevient
    « à signer », la ligne « Contrat signé électroniquement » disparaît, une trace reste dans `firma_test_signature`) ;
  - un serveur en clé test ne touche **jamais** une demande live en cours (brouillon, envoyée, ou signée mais pas encore archivée) :
    refus 409 `OTHER_MODE_REQUEST`, aucun appel à Firma ;
  - l'email « contrat signé » part quand même en test (vers l'adresse du dossier) : ne signer en test que le dossier `frefe`.

## 3. Mise en production, dans l'ordre

1. **Le sceau du Domiciliataire (propriétaire, tableau de bord Firma) — AVANT toute clé live.**
   - **Fait le 16/12/2026** : sceau « CASSIN LUDOVIC » de l'espace, image importée, marqué par défaut. Vérifié le même jour par
     `node scripts/firma-e2e.mjs` (clé test, base en mémoire, aucun email réel) : appliqué automatiquement après la signature
     du client, dans le bloc « Pour le Domiciliataire » (page 7), et cité dans le certificat. À relancer après tout changement
     du contrat, du sceau ou du code Firma.
   - https://app.firma.dev, espace **« CASSIN LUDOVIC »**, Settings > Organization Seals (rôle Owner).
   - Type « typed » (le nom de la société, pas une imitation de signature manuscrite).
   - Nom affiché : la dénomination légale exacte (« CASSIN LUDOVIC ») ; signataire : Ludovic CASSIN ; fonction : Président ;
     déclaration d'autorité en français.
   - Le marquer **par défaut** (default). Le nom d'autorité est figé à la création : relire avant de valider.
   - Sans sceau par défaut, avec la clé live, le site refuse de lancer une signature (jamais de contrat sans la partie du
     Domiciliataire) : les clients voient « La signature électronique est momentanément indisponible » et la fiche admin une
     alerte rouge.
2. **Déployer le code sans `FIRMA_API_KEY` en Production.** Rien ne change pour les clients. Les tables `firma_files`,
   `firma_locks`, `firma_webhook_events` et `firma_signers` (identifiant secret du signataire, jamais dans `extra_info`) sont
   créées automatiquement à la première utilisation.
3. **Webhook** (depuis la racine du projet, sur le poste de développement) :
   - `node scripts/firma-setup-webhook.mjs` : aperçu du plan, **aucun appel** à Firma ;
   - `node scripts/firma-setup-webhook.mjs --go` : crée (ou réutilise) le webhook de l'espace vers
     `https://www.domiciliation-pas-cher.com/api/firma-webhook` (avec `www` : sans lui, tous les appels échouent, comme le
     webhook Stripe en novembre 2026), allume les webhooks de l'espace et écrit le secret dans `.env.local` et
     `FIRMA_CLES.local.md` **sans l'afficher** ;
   - événements : `signing_request.completed`, `signing_request.expired`, `signing_request.cancelled`,
     `signing_request.recipient.declined`, `signing_request.seal.paused` ;
   - `node scripts/firma-setup-webhook.mjs --go --test` envoie en plus un événement de test (site déjà déployé).
4. **Variables Vercel** (Settings > Environment Variables, type « Sensitive » pour les secrets), dans cet ordre :
   1. `FIRMA_WEBHOOK_SECRET` : Production, valeur copiée depuis `FIRMA_CLES.local.md` ;
   2. `FIRMA_WORKSPACE_ID` : Production, Preview et Development ;
   3. `FIRMA_API_KEY` **en dernier** : Preview et Development = clé test, Production = clé live de l'espace
      « CASSIN LUDOVIC » ;
   4. **Redéployer** : une variable ne s'applique qu'au redéploiement.
5. **Essais réels**, avec le compte de test du site (`frefe`, dossier dont le contrat n'est pas encore signé), d'abord sur une
   version Preview (clé test), puis une fois en Production (1 crédit). Le contrat « signé » en Preview est un contrat de **test** :
   à la première ouverture du dossier en Production, il est retiré automatiquement (fiche admin : « Signature faite avec la clé de
   TEST … retirée du dossier ») et `frefe` peut signer pour de vrai. Sur ordinateur (Chrome), Safari (Mac) et iPhone :
   - « Signer mon contrat » ouvre la fenêtre de signature dans l'espace client ; signature et paraphes possibles ; à la fin,
     l'espace client affiche le contrat signé et « Télécharger mon contrat signé (PDF scellé) » ;
   - **aucun email de Firma** reçu (utiliser une adresse que vous lisez) ;
   - en test, le PDF porte le filigrane « TESTING » ; en Production, non ;
   - le sceau « CASSIN LUDOVIC » est appliqué dans le bloc « Pour le Domiciliataire », et le certificat de signature est à la
     fin du PDF ;
   - « Fait à Toulouse, le … » porte la date du jour de la signature (JJ/MM/AAAA, posée par Firma), pas la date de validation ;
   - notre email « contrat signé » arrive avec le PDF en pièce jointe ;
   - fiche admin : « Signé le … · PDF scellé Firma · e-mail envoyé le … », et le téléchargement fonctionne.
6. **Le lendemain** : tableau de bord Firma > Webhooks, les livraisons doivent être en succès ; aucune fiche ne doit rester en
   « archivage du PDF scellé en attente ».

Rattrapage horaire (`api/cron/reminders.js`) : il passe **après** les autres tâches du cron (courrier, relances, impayés, contrôle
de santé) et doit avoir fini 50 s après le début de l'appel ; appels Firma de 8 s au plus, sans nouvel essai, arrêt au premier signe
de panne. Il lit d'abord la liste des demandes terminées chez Firma (un appel) : une signature dont le webhook s'est perdu passe en
tête, quel que soit le nombre de demandes en attente.

## 4. En cas de problème

| Symptôme | Cause probable | Quoi faire |
|---|---|---|
| Fiche admin : alerte rouge « Signature Firma indisponible : aucun sceau d’organisation par défaut… » ; clients : « momentanément indisponible » | Clé live installée sans sceau par défaut dans l'espace « CASSIN LUDOVIC » | Créer le sceau et le marquer par défaut (étape 1), recharger la fiche (le site revérifie au plus tard après 1 minute) |
| Fiche admin : alerte rouge « Firma ne répond pas pour le moment (lecture du sceau impossible) » | Firma lent ou en panne, ou limite de débit (429) : ce n'est PAS un sceau manquant | Attendre ; le site relit les sceaux toutes les 15 s (un sceau vu actif dans l'heure reste utilisé) |
| Fiche admin : « Clé Firma de test installée en production » | Clé `firma_test_…` dans la variable Production | Mettre la clé live, redéployer |
| Les clients signent dans le navigateur comme avant | `FIRMA_API_KEY` absente ou invalide en Production, ou pas de redéploiement | Vérifier la variable, redéployer |
| Fiche admin : « Signé chez Firma le … · archivage du PDF scellé en attente » | Webhook manqué, certificat pas encore prêt chez Firma, ou échec d'enregistrement en base (« Dernière erreur » affichée) | « Relancer l’archivage » ; le rattrapage automatique horaire le fait aussi. Si l'erreur persiste : journaux Vercel (`[firma`) et existence de la table `firma_files` |
| Le client a signé mais le site reste « en attente » plus d'une heure | Webhook en échec (adresse sans `www`, secret différent de Vercel, webhooks de l'espace éteints) et rattrapage bloqué | Vérifier le webhook dans Firma et `FIRMA_WEBHOOK_SECRET` (Production), redéployer, puis « Relancer l’archivage » |
| Webhook désactivé par Firma | 50 échecs de suite | Corriger la cause, le réactiver dans le tableau de bord ; le rattrapage horaire couvre l'intervalle |
| Fiche admin : « e-mail non envoyé » | Panne d'envoi des emails (SMTP) | Le cron réessaie jusqu'à 5 fois ; sinon télécharger le PDF scellé et l'envoyer à la main |
| « Demande expirée le … » / « Signature refusée par le client » / « Demande annulée » | Pas de signature en 30 jours, refus, annulation | « Relancer une nouvelle demande » (1 crédit) |
| « Demande créée en mode test : ignorée par ce serveur. » | Demande créée avec la clé de test avant le passage en live | « Relancer une nouvelle demande » (ou le client clique sur « Signer mon contrat ») |
| « Signature faite avec la clé de TEST (sans valeur juridique) : retirée du dossier » | Contrat signé en Preview ou en local (clé test) sur la base de production | Normal : le client signe à nouveau (« Relancer une nouvelle demande » possible) |
| Poste de développement / Preview : « Une demande de signature réelle (clé live) est en cours pour ce dossier » (409 `OTHER_MODE_REQUEST`) | Le serveur en clé test refuse de remplacer une demande live en cours | Ne pas tester sur ce dossier ; utiliser `frefe` |
| Client : « Trop de nouvelles demandes de signature aujourd’hui » (429) | Plus de 3 demandes créées en 24 h depuis son espace (chaque modification des informations du contrat en recrée une : 1 crédit) | « Relancer une nouvelle demande » depuis la fiche admin si la demande est légitime |
| Clients : « momentanément indisponible » alors que le sceau existe | Firma en panne, ou plus de crédits (erreur 402) | Attendre / recharger les crédits Firma ; les clients peuvent réessayer, rien n'est perdu |
| Facture Firma inattendue | Clé live utilisée en Preview ou en Development | Preview et Development doivent porter la clé test |

## 5. Si une clé ou le secret fuit

- **Clé** : la régénérer dans le tableau de bord Firma (espace « CASSIN LUDOVIC »), mettre la nouvelle valeur dans Vercel (et
  dans `.env.local` pour la clé test), redéployer. Aucune modification du code n'est nécessaire.
- **Secret du webhook** : le changer dans le tableau de bord Firma (Webhooks, rotation du secret : au plus une fois par heure),
  remplacer `FIRMA_WEBHOOK_SECRET` dans Vercel et dans `.env.local`, redéployer. Pendant l'intervalle, le rattrapage horaire
  finalise les signatures.

## 6. Points à garder en tête

- Pas de code par email (OTP) : décision du propriétaire (D1). Signature avancée + sceau d'organisation : la validité pour
  l'INPI est à confirmer par le propriétaire ou son conseil.
- Les contrats déjà signés avec l'ancien système restent valables et téléchargeables comme avant ; aucun client ne resigne.
- Les emails de Firma sont tous coupés ; ne jamais ajouter de destinataire en copie (Firma lui enverrait le PDF final).
- Non fait : rappel automatique au client qui n'a pas signé sous 3 jours (F7).
