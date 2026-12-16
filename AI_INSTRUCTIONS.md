# Instructions pour l'IA

À lire **en entier avant toute modification**. Application de domiciliation d'entreprises à Toulouse
(site public, tunnel d'inscription, espace client, admin) : React 18 + Vite, fonctions serveur Vercel
(`api/`), Clerk (connexion), PlanetScale (base), Stripe (paiement), Gmail SMTP (emails).

Ce fichier est **vivant** : à la fin de chaque intervention, mets à jour la section concernée et ajoute
une ligne au [Journal des leçons](#journal-des-leçons) si tu as découvert un piège. Une instruction
devenue fausse est pire qu'une instruction absente : corrige-la ou supprime-la.

---dd

## 1. Règles absolues

1. **Ne jamais committer ni pousser** sans demande explicite de l'utilisateur.
2. **Ne jamais `--no-verify`.** Le hook `pre-push` lance `npm run verify` (section 9). S'il échoue, il y a
   un vrai problème : corrige le code, jamais le test pour le faire passer.
3. **Base de production** : seul compte manipulable = `frefe` / `benilias757@gmail.com`. Jamais de
   `DELETE` / `TRUNCATE` / `DROP` global. Ne jamais toucher aux contrats, signatures ou documents d'un
   autre client. Les lectures de la base de production par l'IA sont bloquées par les permissions :
   ne pas les contourner.
4. **Fichiers verrouillés** (hook `pre-commit`) : `src/utils/pdfGenerator.js`, `src/utils/cloudinary.js`.
   Le hook (`scripts/check-protected-files.mjs`) accepte un fichier protégé UNIQUEMENT si son empreinte est approuvée dans
   `scripts/protected-approvals.json` ; toute modification ultérieure reverrouille. Après un changement validé par le
   propriétaire : `node scripts/check-protected-files.mjs --approve <fichier>`. Ne jamais utiliser `--no-verify`.
   Exception accordée par le propriétaire (6 nov. 2026) : le CONTENU de `pdfGenerator.js` (textes, adresses, numéros,
   dates) peut être corrigé ; la façon de générer et de télécharger les PDF ne change pas. Adresse = `shared/company.js`
   (`DOMICILIATION_ADDRESS`, `COMPANY_SIRET`), jamais écrite à la main. Tests : `tests/pdfContent.test.js`.
   Ne pas les modifier. Pour changer le contrat, passer par `src/utils/contractBuilder*.js` (section 5).
5. **Aucun secret côté navigateur** : tout ce qui commence par `VITE_` est publié dans le JavaScript du
   site. Mots de passe, clés secrètes, SMTP → variables serveur sans `VITE_`, lues via `api/_env.js`.
6. **Prix, noms de formules, quotas, frais** : uniquement `shared/plans.js`. **Adresse de domiciliation et
   n° d'agrément** : uniquement `shared/company.js` (toujours complète : « Bâtiment B, Lot 308 »).
   **Email de contact** : `CONTACT_EMAIL` (`src/constants/contact.js`), domaine `.com` (le `.fr` est mort).
   Jamais en dur dans un composant (des tests le vérifient).
7. **Toute nouvelle clé de traduction** existe en `fr`, `en` et `ru`, avec la même structure.
8. En cas de doute sur une règle métier (prix, délais, juridique) : **ne pas deviner**. Faire ce qui est
   clair et préparer une liste de questions pour le client.

---

## 2. Architecture

```
Navigateur ── fetch /api/* (jeton Clerk ajouté par src/utils/apiAuth.js)
   │
   ├─ /api/data        → api/data.js : routeur { method, args } avec contrôle d'accès
   │                      → api/_data-service.js (toute la logique base de données)
   ├─ /api/checkout, /api/verify-session, /api/stripe-webhook, /api/change-plan, /api/pay …
   ├─ /api/email       → api/_email-core.js (règles d'accès par type d'email)
   └─ /api/cron/reminders (Vercel Cron, protégé par CRON_SECRET)
```

- **Le navigateur ne parle jamais à la base.** `src/services/adminDataService.js` n'est qu'un proxy
  vers `/api/data` (mêmes noms de méthodes).
- `api/data.js` classe chaque méthode : `PUBLIC_METHODS` (visiteur), `CLIENT_METHODS` (client connecté,
  vérification de propriété), le reste = admin. `NEVER_EXPOSED` : jamais appelables (`init`,
  `confirmDemandePayment`). Une méthode ajoutée au service est **admin par défaut**.
- Fichiers `api/_*.js` = modules internes, jamais exposés comme routes (même en dev : 404).
- `api/_auth.js` : `requireUser`, `requireAdmin`, `getOwnership`. Admin = email vérifié présent dans
  `VITE_ADMIN_EMAILS`, contrôlé **côté serveur**.
- `api/_env.js` : **seule** façon de lire une variable serveur (`readServerEnv`). Ordre : `process.env`,
  puis `.env.local` en dev local uniquement (jamais sur Vercel, jamais pendant les tests).
- `shared/` : code commun front + serveur (`plans.js`, `contract.js`, `paymentGrace.js`…).
- Serveur de dev (`vite.config.js`) : exécute les **vrais** handlers de `api/`, avec les mêmes contrôles
  qu'en production.

---

## 3. Sécurité des données

- `extra_info` (JSON, parfois double-encodé) porte le dossier client. Toujours `parseExtraInfo()`
  (`src/utils/contractLegalFields.js`), jamais un `JSON.parse` isolé.
- Un client ne peut écrire dans son `extra_info` qu'à travers `sanitizeClientExtra` (`api/_client-extra.js`).
  Clés interdites au client : paiement, statut, offre, plan, `grille_tarifaire`, `tarif*`,
  `contract_version`, signature (sauf preuve récente dans `signature_logs`). Toute URL `…Url` doit être
  sûre (`isSafeDocumentUrl`) : React n'empêche pas `javascript:`.
- Montants Stripe **toujours recalculés côté serveur** à partir de la demande / du catalogue. Le nom du
  produit Stripe d'un abonnement vient du catalogue, jamais du navigateur.
- Échappement HTML de toute donnée utilisateur dans les emails (`escapeHtml`).
- **Suppression d'un client** (`deleteClient`) : efface la fiche, les données liées à son id ET toutes les
  traces de son email (demandes, prospect, journal des emails, preuves de signature) + ses comptes Clerk.
  Le compte Clerk d'un **admin** n'est jamais supprimé. Les fichiers Cloudinary et l'historique Stripe
  restent (verrouillé / obligation comptable).

---

## 4. Formules et prix (grille « 2026-11 »)

| id interne | Nom affiché | HT/mois | Numérisation | Réexpédition | Colis ≤ 5 kg |
|---|---|---|---|---|---|
| `essentiel` | Essentiel | 16 € | non | payante | 3 € HT |
| `scan-plus` | Confort | 24 € | 40 plis/mois | payante | 3 € HT |
| `physique` | Premium | 38 € | 100 plis/mois | 2/mois incluses | inclus |

- Annuel = 12 mois − 20 % (`annualHt`, `planAmountTtc`). Frais annexes : `EXTRA_FEES_HT`.
- Les **identifiants internes ne changent jamais** (stockés en base et dans Stripe). `resolvePlanId`
  accepte anciens et nouveaux noms (Scan+ = Confort, Physique+ = Premium).
- **Clients existants : ils gardent leur prix.** Marqueur `extra_info.grille_tarifaire = '2026-11'` posé
  à la création de demande, au paiement Checkout, à la création admin et au changement de formule.
  Sans marqueur → `LEGACY_PLAN_CATALOG` (Essentiel 20 €, annuel = 10 mois). Pour afficher ou facturer le
  prix d'un client : **`clientPlanPricing(plan, extra)`**, jamais `PLAN_CATALOG` directement.
- Quotas et frais annexes : affichés partout, **pas encore facturés automatiquement** (voir section 12).
- Impayés : le site applique **2 mois de grâce** puis résiliation auto (`shared/paymentGrace.js`, cron).
  Décision de l'utilisateur ; les CGV/contrat permettent 15 j / 30 j (« peut »). Ne pas changer sans
  instruction.

---

## 5. Contrat de domiciliation

- Texte actuel : `src/utils/contractBuilderCurrent.js` (contrat de novembre 2026, fourni par le client).
- Ancien texte : `buildLegacyContractContent` dans `src/utils/contractBuilder.js` — **figé**.
- Point d'entrée (appelé par `pdfGenerator.js`, signature inchangée) : `buildContractContent`.
- Règle (`shared/contract.js`) : tout contrat généré prend le texte actuel, **sauf** un contrat déjà signé
  avec l'ancien texte. Raison : beaucoup de contrats « signés » sont **regénérés à chaque téléchargement**
  à partir de l'image de signature (`#local-signature`) ; une signature ne doit jamais apparaître sous un
  texte que le client n'a pas signé. À la première signature, le serveur pose `contract_version`
  (`api/update-client-extra.js`).
- Un ancien client non signé reçoit le texte actuel avec **son** prix et le nom actuel de sa formule.
- Pièges jsPDF : `cleanForPdf` supprime les tirets « – » ; la police mange l'espace après « € » (doubler
  l'espace) ; après un saut de page, réappliquer police/couleur (l'en-tête les modifie).
- Vérifier un changement de contrat en **générant le PDF** et en le relisant (voir section 9).

### Signature Firma (déc. 2026)

- **Interrupteur** : Firma n'est actif que si le serveur a `FIRMA_API_KEY` (`getFirmaConfig().available`, `api/_firma.js`).
  Sans clé : tout reste comme avant (`SignatureModal` dans le navigateur). Le navigateur lit l'état par
  `GET /api/firma-signature?clientId=` (jamais la clé). Clé de test en Production → Firma désactivé (`TEST_KEY_IN_PRODUCTION`).
- **Contrats déjà signés (ancien système)** : intouchés (`#local-signature`, `data:`, liens). Firma ne sert qu'aux contrats
  pas encore signés. Un contrat Firma = `contract_signature_provider: 'firma'` + `contractSignedUrl: '#firma-contract'`.
- **PDF généré par le SERVEUR** (le client ne peut pas le modifier) : `api/_contract-pdf.js` → `buildCurrentContractContent(…,
  { firma: true })` (jsPDF sous Node, logo inline `api/_contract-logo.js` généré par `scripts/generate-contract-logo.mjs`).
  Même texte que le contrat non signé, avec des repères invisibles (blancs, 2 pt) `{{FIRMA_SIG_CLIENT}}` (signature, 2 ou 3 fois)
  et `{{FIRMA_INIT_CLIENT}}` (paraphe, chaque page) ; « Paraphe Domiciliataire » retiré ; sceau placé par coordonnées (champ
  `stamp`). « Fait à Toulouse, le … » : en mode Firma, JAMAIS la date de validation (`since`) — le PDF est figé à la création de la
  demande et le client signe jusqu'à 30 jours plus tard — mais un repère `{{FIRMA_DATE_CLIENT}}` → champ `date` rempli par Firma le
  jour de la signature (`date_signing_default`, `read_only`, `required: false`, `format_rules.dateFormat: 'dd/MM/yyyy'`,
  `font_size: 10`). Sans `{ firma: true }`, le PDF est identique à l'octet près (`tests/firmaBuilderParity.test.js`).
- **Demande** : client en ordre 1 + sceau d'organisation par défaut de l'espace « CASSIN LUDOVIC » en ordre 2 (sans `seal_id`),
  aucun email Firma (`send_*_email: false`), pas d'OTP, jamais de copie (CC), 720 h. Une seule demande active par client :
  réutilisée tant que les données du contrat n'ont pas changé (`firma_data_hash`), sinon annulée et recréée. Clé live sans sceau
  par défaut → 503 `SEAL_MISSING`, aucun appel d'écriture ; clé test sans sceau → client seul + avertissement.
- **Clés `firma_*` et `contract_signature_provider`** : écrites seulement par le serveur (`SERVER_ONLY_EXTRA`). L'identifiant du
  signataire donne accès à la page de signature : table `firma_signers` (JAMAIS `extra_info`, que l'admin, les listes et les exports
  reçoivent), jamais journalisé, renvoyé seulement au titulaire du dossier ; `stripServerSecrets` (`api/_client-extra.js`) retire
  l'ancien `firma_signer_id` des fiches renvoyées par `getClients`/`getClientById`/`getClientByEmail`. `firma_mode` (test/live) :
  Firma ne dit pas si une demande est de test, une demande de l'autre mode est ignorée.
- **Clé de test + base de production partagée** (dev local, Preview) : une signature de test (`isFirmaTestSignature`) n'est honorée
  que par un serveur en clé test ; un serveur live ou sans Firma la retire (`voidForeignTestSignature` : clés du contrat retirées,
  ligne `documents` supprimée, `firma_status: 'voided'`, trace `firma_test_signature`). Un serveur en clé test refuse (409
  `OTHER_MODE_REQUEST`) de toucher une demande live encore utile. Plafond : 3 demandes créées par 24 h depuis l'espace client
  (`firma_creations`, 429 `TOO_MANY_REQUESTS`) ; l'admin n'est pas plafonné. Finalisation par le navigateur : Firma n'est interrogé
  que pour une demande `sent`/`completed`, une interrogation à la fois par dossier (verrou `poll:<id>`, puis 3 s de pause).
  Sceaux illisibles (Firma lent, 429) = `FIRMA_DOWN`, jamais `SEAL_MISSING` ; l'état (GET) lit les sceaux en 3 s sans nouvel essai.
- **Finalisation idempotente** (`finalizeFirmaSignature`, `api/_firma-flow.js`), appelée par le navigateur après `signing.completed`
  (attente ≤ 20 s), par le webhook `api/firma-webhook.js` (HMAC sur le corps BRUT, `X-Firma-Signature-Old` accepté, 5 min de
  tolérance, livraisons dédoublonnées dans `firma_webhook_events`) et par le cron horaire (`processFirmaCatchUp` : Firma ne
  réessaie que 3 fois ; passe EN DERNIER dans le cron, heure limite 50 s après le début, appels de 8 s sans nouvel essai, arrêt au
  premier signe de panne, liste des demandes terminées lue d'abord, brouillons jamais interrogés, rotation par `firma_checked_at`).
  Verrou `firma_locks` ; PDF scellé (contrat + certificat + audit) en base dans `firma_files` (base64 en
  parts de 1 Mo), JAMAIS sur Cloudinary, jamais dans `extra_info` ni dans une liste. Le contrat n'est marqué signé qu'après
  stockage vérifié (sha256) ; puis une ligne `documents` et l'email `post_signature` avec le PDF joint (une fois :
  `firma_email_sent_at` ; le cron réessaie 5 fois).
- **Téléchargement** : `GET /api/firma-signature?clientId=&download=1` (titulaire ou admin) → notre copie (`application/pdf`),
  sinon lien Firma temporaire. Côté écrans : `downloadFirmaSignedContract` (`src/utils/firmaApi.js`), jamais
  `generateSignedContratBlob` ni `openStoredDocument` pour `#firma-contract`.
- **Garde-fou** : Firma actif → `api/update-client-extra.js` et `api/log-signature.js` (aucune preuve orpheline) refusent (409
  `FIRMA_REQUIRED`) une signature de contrat envoyée par le navigateur d'un client ; `Docs.jsx` relit alors l'état et ouvre la
  fenêtre Firma. État Firma illisible côté navigateur (réseau, délai, 5xx : `error` présent) ≠ Firma non configuré (200
  `available: false` sans `error`) : jamais l'ancienne signature dans ce cas, mais « momentanément indisponible » + « Réessayer ».
  Procuration inchangée (signée sur le site, déposée à La Poste).
- **Admin** : `FirmaAdminPanel.jsx` dans le cadre « statut signature » de la fiche : état, « Relancer une nouvelle demande »
  (annule + recrée, 1 crédit), « Relancer l’archivage », « Télécharger le contrat scellé (PDF) ». Pas de file « à contresigner ».
- Coût : 1 crédit (0,049 € HT) par demande envoyée, jamais remboursé. Clés, sceau, webhook, mise en production et dépannage :
  `FIRMA_CLES_ET_MISE_EN_PRODUCTION.md`.
- **Essai réel** (manuel, hors `verify`) : `node scripts/firma-e2e.mjs`. Clé test uniquement ; `api/_db.js` et `nodemailer` remplacés
  par une base SQLite en mémoire et une boîte d'envoi simulée (crochet `module.register`, vérifié avant tout appel). Vrais
  gestionnaires + vrai Firma + Chrome sans interface qui signe ; captures et PDF scellé dans `../captures-ecran/`.

---

## 6. Front, design et UX

- Direction artistique : bleu `#1A56DB` (primaire), fonds `#F8FAFC` / `#EFF6FF`, arrondis 12–14 px,
  vert pour le succès, orange pour l'avertissement, rouge pour le danger. Les encadrés d'information
  sont **bleus** (le jaune est réservé aux alertes).
- **Le CSS est global** (fichiers `.css` importés par page). Toute nouvelle classe doit être préfixée par
  la page ou le composant (`sous-…`, `tarifs-…`, `formule-…`). **Avant d'en créer une, vérifier qu'elle
  n'existe pas déjà** : `grep -rn "\.ma-classe\b" src`.
- Montants affichés au format français : `28,80 €` (virgule, espace avant €). HT en gros, TTC en petit.
- Dialogues : `appAlert` / `showAlert` / `showConfirm` (`AppDialog`), jamais `window.alert`. Options :
  `title`, `isDanger`, `isWarning` (succès partiel : ex. dossier créé mais email non envoyé).
- Mobile obligatoire : vérifier en 390 px de large, **aucun débordement horizontal**.
- Composants asynchrones (suggestions, recherches) : un résultat qui arrive après que l'utilisateur a
  quitté le champ ne doit pas rouvrir de liste (`AddressAutocomplete` vérifie le focus). Échap ferme.
- Routes : espace client `/app/espace-client`, admin `/app/admin`. `/espace-client` et `/admin`
  redirigent en conservant `?query` et `#hash` (`RedirectKeepSearch`) : les retours Stripe en dépendent.
- SEO : chaque page appelle `usePageMeta` (titre unique). Nouvelle page publique → l'ajouter au
  générateur de sitemap (`scripts/generate-sitemap.mjs`), sinon `npm run verify` échoue.
- Le tunnel d'inscription (`src/pages/Souscription/`) ne propose pas « Création d'entreprise » (retiré
  volontairement en sept. 2026, question ouverte au client).
- **Aperçu de l'espace client** (`/app/espace-client?preview=true`) : données de démonstration et **aucune
  écriture vers le serveur** (`setPreviewMode` dans `src/utils/apiAuth.js` bloque tout sauf les lectures).
  Un nouvel écran qui écrit doit fonctionner avec ce verrou (gérer le refus 403 sans planter).
- **États du compte** (aucun dossier, validation, impayé, résilié) : un seul composant,
  `src/pages/EspaceClient/components/AccountStateScreen.jsx` (préfixe CSS `ecs-`). Aperçu de chaque état :
  `/app/espace-client?preview=true&etat=introuvable|validation|impaye|resilie`.
- **Ne jamais afficher un statut inventé** (« Enregistré ✔ », « 100 % », « immédiat ») : un statut affiché
  reflète une donnée réelle, sinon on affiche l'état inconnu ou manquant.
- Tout chargement de données dans un composant est dans un `try/catch` (réseau coupé, session expirée).
- Courriers : bouton « Consulter le scan » seulement si `preview` existe ; sinon dire quoi faire (retrait sur
  rendez-vous). Compteur de numérisation : `scanQuotaFor` + `currentQuotaPeriodStart` (date anniversaire).
- **Coquille de l'espace client (refonte nov. 2026)** : sidebar bleu nuit à navigation groupée (Courrier /
  Mon dossier / Facturation / Services), en-tête avec fil d'Ariane `ec-crumbs` (libellés via
  `SECTION_LABEL_KEY` dans `EspaceClient.jsx` : un nouvel onglet doit y être ajouté), tableau de bord en
  classes `ecd-` (CSS en fin de `EspaceClient.css`, section « REFONTE ESPACE CLIENT »).
  Couleur d'action : `--ec-accent` = `#1A56DB`, redéfinie **sur `.ec-layout`** (pas sur `:root`, pour ne pas
  toucher l'admin). Icônes : toutes en trait (`stroke="currentColor"`), jamais de couleur codée en dur.
- **Avatar du support** : `components/SupportAvatar.jsx` (astérisque de la marque, SVG inline). Il est
  dans l'en-tête de la messagerie et à côté de chaque message de l'admin (test `messagesAvatar.test.jsx`).

---

### Performance (nov. 2026, test `tests/performance.test.jsx`)
- Bundle principal = accueil + /offre (pages Google Ads) seulement. Toute autre page : `lazy()` dans
  `App.jsx` + ajout à `PREFETCH_PAGES` (préchargement quand le navigateur est libre).
- Gros modules (pdfjs, jspdf, xlsx…) : `await import()` au moment de l'action, jamais d'import statique.
- Langues : `fr` dans le bundle, `en` / `ru` via `loadLanguage()` ; `main.jsx` précharge la langue
  initiale avant le rendu. Un test qui affiche en/ru doit faire `await loadLanguage('en')` avant.
- Images : logo = SVG (`DomiciliationPasCher-Logo-11.svg`). Le PNG (1600 px, réduit le 16/12/2026 : à 8434 px il s’affichait pâle dans Chrome et pesait 300 Ko par contrat) ne sert qu’aux PDF. Visuel de l’accueil : `src/pages/Home/HeroBuilding.jsx` (SVG pleine hauteur de la section, classes `hero-bld-`).
- En-têtes de page (16/12/2026) : fond « rue d’immeubles » `src/components/HeroSkyline/HeroSkyline.jsx` — classe `has-skyline` sur la section + `<HeroSkyline />` en premier enfant (`align="right"` si le titre est aligné à gauche). Éléments communs avec l’accueil dans `buildingParts.jsx`.
- FAQ (16/12/2026) : toujours `src/components/FaqAccordion/FaqAccordion.jsx` (`items` = [{ q, a }]). Ne plus écrire de règles `.faq-item` / `.faq-question` / `.faq-answer` dans les CSS des pages : elles se contredisaient (réponses fermées qui dépassaient).
- Polling : jamais quand l'onglet est caché (`document.hidden`).

## 7. Emails

- SMTP Gmail : `SMTP_HOST=smtp.gmail.com`, `SMTP_PORT=465`, `SMTP_USER`/`SMTP_FROM` = l'adresse Gmail,
  `SMTP_PASS` = **mot de passe d'application** Google (16 caractères, sans espaces).
- Nom d'expéditeur affiché : `SENDER_NAME` (`api/_email-kit.js`). Pied de page : adresse + agrément.
- Domaine réel du site : **`https://www.domiciliation-pas-cher.com`** (le `.fr` ne répond pas).
- Tester : `npm run test:smtp` (connexion), `-- --send` (vrai envoi), `-- --send --template`.
- **Contenu des emails** : `api/_email-templates.js` (clients) et `buildTransactionalEmail` (`api/_email-core.js`),
  fonctions pures testables qui n'envoient rien ; `deliverEmail` se charge de l'envoi. Toujours utiliser les
  éléments communs de `api/_email-kit.js` : `greetingText`/`greetingHtml` (« Bonjour, » si le nom manque, jamais
  « Bonjour Client »), `SIGNATURE`, `emailButton`, `formatEuro`, `escapeHtml`/`escapeMultiline` pour toute donnée
  saisie, liens **absolus**. Prix d'un client : `clientPlanPricing` + nom actuel de la formule. Objets sobres
  (pas d'émoji, pas de « ! », pas de majuscules). Délai d'impayé : `PAYMENT_GRACE_MONTHS`, jamais écrit en dur.
- Ne pas envoyer `nom: 'Client'` par défaut depuis le front : laisser vide (le serveur gère la formule d'appel).

---

**Règles d'envoi (nov. 2026, test `tests/emailDelivery.test.js`)** :
- Types d'email : liste fermée `EMAIL_TYPES` dans `api/_email-core.js`. Un type inconnu → 400 (avant : partait
  comme « bienvenue »). Nouveau type = l'ajouter à la liste + au moteur.
- Front : tout passe par `src/utils/emailService.js` (`postEmail` lève une erreur avec le message serveur).
  Un envoi déclenché par l'admin doit TOUJOURS afficher l'échec à l'admin. Pas de `fetch('/api/email')` ailleurs
  (seule exception : accusés client dans `Docs.jsx`).
- Historique : chaque email (envoyé OU en échec, y compris « SMTP manquant ») est écrit dans `email_logs`
  avec son contenu texte, son origine (`source` : auto / manuel / client / interne) et le message-id.
  Nouveau type d'email = l'ajouter aussi dans `shared/emailTypes.js` (libellé de l'historique ; test
  `emailHistory.test.jsx`). Affichage : `src/pages/Admin/components/EmailHistory.jsx` (préfixe CSS `eh-`).
- Souscription : les 3 justificatifs sont vérifiés sur le FICHIER, pas sur le nom restauré
  (`src/pages/Souscription/souscriptionDocuments.js`) ; un échec de téléversement bloque le paiement.
- Automatique : ne marquer « envoyé » (métadonnée Stripe, notified_at, compteur de relances) qu'APRÈS un envoi
  réussi, pour qu'un échec SMTP soit retenté au passage suivant.

## 8. Variables d'environnement

| Variable | Où | Rôle |
|---|---|---|
| `DATABASE_HOST/USERNAME/PASSWORD` | serveur | PlanetScale (repli temporaire sur `VITE_DATABASE_*`, à supprimer) |
| `CLERK_SECRET_KEY`, `VITE_CLERK_PUBLISHABLE_KEY` | serveur / public | Connexion. **En local : clés Development** (`sk_test`/`pk_test`) ; les clés live ne marchent pas sur localhost |
| `STRIPE_SECRET_KEY`, `VITE_STRIPE_PUBLISHABLE_KEY` | serveur / public | **En local : clés de test**, jamais live |
| `STRIPE_WEBHOOK_SECRET` | serveur | Webhook `/api/stripe-webhook` |
| `SMTP_*` | serveur | Emails (section 7) |
| `CRON_SECRET` | serveur | Cron des rappels / impayés |
| `VITE_ADMIN_EMAILS` | public + serveur | Liste des admins |
| `PUBLIC_SITE_URL` | serveur | Liens des emails envoyés sans requête (cron) |
| `FIRMA_API_KEY` | serveur | Signature Firma du contrat. **Local = clé test** de l'espace « CASSIN LUDOVIC » ; Vercel Production = clé **live** de cet espace, Preview/Development = clé test. Absente → signature dans le navigateur comme avant |
| `FIRMA_WEBHOOK_SECRET` | serveur (Production) | Vérification des webhooks `/api/firma-webhook` (écrit dans `.env.local` par `scripts/firma-setup-webhook.mjs`) |
| `FIRMA_WORKSPACE_ID` | serveur (non secret) | Espace Firma « CASSIN LUDOVIC » (contrôle du sceau, script du webhook) |

`.env.local` seulement : `FIRMA_API_KEY_LIVE` (jamais lue par le code ni les scripts : c'est la valeur à copier dans Vercel)
et `FIRMA_ADMIN_API_KEY_TEST` (scripts de configuration uniquement). Procédure : `FIRMA_CLES_ET_MISE_EN_PRODUCTION.md`.

`.env.local` : local uniquement, ignoré par git, **jamais lu par les tests** (`envDir` isolé dans
`vitest.config.js` + `api/_env.js`). Une variable ajoutée dans Vercel ne s'applique qu'au **redéploiement**.

---

## 9. Vérification avant de dire « fini »

`npm run verify` (hook `pre-push` et CI GitHub) — s'arrête au premier échec :

1. `scripts/deploy-check.mjs` — routes, forfaits, prix, config Vercel, routes API.
2. Sitemap à jour (`generate-sitemap.mjs --check`).
3. `scripts/lint-critical.mjs` — règles qui signalent de vrais bugs (`no-undef`, hooks React…).
4. Vitest (`tests/`, `src/**/__tests__/`) — dont `tests/apiModulesLoad.test.js` : chaque fonction de
   `api/` se charge et répond 4xx à une requête anonyme invalide.
5. `scripts/browser-smoke.mjs` — build de production ouvert dans Chrome, 18 pages × ordinateur/mobile :
   page blanche, erreur JavaScript, contenu/titre manquant, débordement mobile, secret dans le JS public.

Checklist :

- [ ] Nouveau comportement → test ajouté. Un test n'a de valeur que s'il **échoue** quand on casse le
      code : le vérifier en cassant volontairement la fonctionnalité, puis restaurer (`git checkout -- fichier`).
- [ ] Changement UI → vérifié dans un vrai navigateur (ordinateur + 390 px), y compris les autres écrans
      qui lisent les mêmes données. Pour parcourir un tunnel sans effets de bord, intercepter `/api/**`.
- [ ] Changement de contrat/PDF → PDF généré et relu.
- [ ] `npm run verify` → « ✅ Tout est vert ».
- [ ] Site déployé : `npm run smoke -- https://www.domiciliation-pas-cher.com` (aucun envoi, aucune écriture).
- [ ] Ce fichier mis à jour + ligne dans le journal si un piège a été découvert.

Mocks : Stripe et jsPDF doivent être des classes constructibles (`new Stripe()`), sinon
`TypeError: … is not a constructor` (imports dynamiques).

---

## 10. Scripts de maintenance

`scripts/maintenance/` (voir son `README.md`) : scripts ponctuels qui agissent sur les **vraies** données.
Ils refusent de démarrer sans `CONFIRM=oui`. Tout nouveau script de ce type : dans ce dossier, avec
`import './_confirm.cjs';` en première ligne, ciblant un `id` précis. Un script terminé et inutile est
supprimé (git le garde). Les scripts du quotidien restent dans `scripts/`.

---

## 11. Méthode de travail

1. Lire le code concerné **avant** de modifier ; chercher tous les appelants (`grep`).
2. Changement localisé, pas de réécriture « pour faire propre ».
3. JSX : ternaires et balises équilibrés (une parenthèse manquante fait tomber Vite).
4. Modifier une signature de fonction → mettre à jour tous les appelants et tests.
5. Après une édition par commande shell (`sed`, script), relire le fichier avant de l'éditer à nouveau.
6. Rendre compte honnêtement : ce qui est vérifié, ce qui ne l'est pas, ce qui reste à faire.
7. **Priorité à la lecture et à la modification directe du code** (demande du propriétaire, 13/11/2026) :
   on lit les fichiers, on raisonne, on édite. Les commandes, requêtes et scripts (shell, Python, SQL, appels
   d'API, navigateur) viennent **en second temps, pour tester et vérifier** ce qui a été modifié, pas pour
   explorer ou transformer le code à l'aveugle. Pas de script jetable là où une lecture et une édition suffisent.

---

## 12. Chantiers en attente (réponses du client nécessaires)

Liste détaillée des questions : historique de la conversation du 06/11/2026 (document « Changements à
faire sur le site »). En attente : code BIENVENUE + bandeau, produits Stripe fixes + SEPA, extras
(table + facturation Stripe automatique), compteurs/procuration/résiliation dans l'espace client, outils
admin (courrier, colis, alerte 80 jours), 8 emails automatiques, calendrier des impayés 15/22/30 j,
réservation de salle (en ligne vs email). Les CGV en ligne (`/cgv`) décrivent déjà ces fonctions.

---

## 13. Carte rapide

| Besoin | Fichier |
|---|---|
| Routes, redirections | `src/App.jsx` |
| Accès base (serveur) | `api/data.js` → `api/_data-service.js` ; connexion `api/_db.js` |
| Accès base (front) | `src/services/adminDataService.js` (proxy) |
| Auth serveur | `api/_auth.js` |
| Variables serveur | `api/_env.js` |
| Formules, prix, quotas, frais | `shared/plans.js` |
| Adresse du siège, agrément | `shared/company.js` |
| Version du contrat | `shared/contract.js` |
| Contrat PDF | `src/utils/contractBuilderCurrent.js` (actuel), `contractBuilder.js` (entrée + ancien) |
| Signature Firma (serveur) | `api/_firma.js` (API), `api/_firma-flow.js` (démarrage, finalisation), `api/_firma-store.js` (PDF scellé, verrous), `api/_firma-catchup.js` (cron), `api/firma-signature.js`, `api/firma-webhook.js`, `api/_contract-pdf.js` |
| Signature Firma (commun, écrans) | `shared/firmaContract.js`, `src/utils/firmaApi.js`, `EspaceClient/components/FirmaSigningModal.jsx`, `Admin/components/FirmaAdminPanel.jsx` |
| Grâce impayés | `shared/paymentGrace.js`, `api/_payment-dunning.js`, `api/cron/reminders.js` |
| Emails | `api/_email-core.js`, `api/_email-kit.js`, `api/_email-templates.js`, `api/_smtp.js` |
| extra_info, adresses | `src/utils/contractLegalFields.js` |
| Tunnel d'inscription | `src/pages/Souscription/` |
| Page de prix | `src/pages/Tarifs/` + `src/i18n/*.js` (`tarifs`) |
| CGV | `src/pages/CGV/CGV.jsx` (texte du client, 06/11/2026) |
| Espace client / Admin | `src/pages/EspaceClient/`, `src/pages/Admin/` |
| Vérification | `scripts/verify.mjs` et les scripts qu'il lance |

Trois adresses distinctes : siège (fixe, Vauquelin), personnelle (`clients.address` +
`extra_info.adressePerso`, `resolvePersonalAddress`), réexpédition (`extra_info.adresseReexp`,
`resolveForwardingAddress`). Ne jamais préremplir la réexpédition avec le domicile.

---

## Journal des leçons

Une ligne par piège découvert : date, ce qui s'est passé, la règle qui en découle. Ne jamais effacer.

- **2026-11-05** — Les identifiants de la base étaient dans le JavaScript public (`VITE_DATABASE_*`) :
  toute la base était lisible et modifiable par n'importe qui. → Règle 1.5, accès base uniquement serveur.
- **2026-11-05** — Un paquet listé dans `optimizeDeps.exclude` a été retiré de `package.json` : page
  blanche en dev. → Ces paquets restent des dépendances directes (test dédié).
- **2026-11-06** — Dès que `.env.local` a existé, Vitest a injecté les `VITE_DATABASE_*` et les tests
  ont tenté de joindre la vraie base. → `envDir` isolé + `api/_env.js` ignore les fichiers en test.
- **2026-11-06** — Les liens des emails envoyés par le cron pointaient vers `domiciliation-pas-cher.fr`,
  domaine mort. → Domaine de repli `www.domiciliation-pas-cher.com`.
- **2026-11-06** — Redéployer l'ancienne version avec le SMTP configuré aurait ouvert un relais d'emails
  (l'ancien `/api/email` acceptait tout sans connexion). → Vérifier la sécurité d'un endpoint avant de
  lui donner des identifiants.
- **2026-11-06** — Le contrôle `pre-push` exigeait une règle Vercel écrite à l'identique ; une
  amélioration l'a cassé. → Les contrôles vérifient le **but** (pages servies, API non réécrites), pas
  le texte exact.
- **2026-11-06** — Les contrats signés sont regénérés à la demande avec l'image de signature. → Ne jamais
  changer le texte d'un contrat déjà signé (section 5).
- **2026-11-06** — Classe `cc-badge` créée alors qu'elle existait déjà (section Création d'entreprise) :
  badge positionné hors écran. → Préfixer et vérifier l'unicité des classes CSS.
- **2026-11-06** — La liste de suggestions d'adresse se rouvrait après la sortie du champ et masquait le
  bouton « Suivant ». → Un résultat asynchrone n'ouvre une liste que si le champ a le focus.
- **2026-11-06** — `scripts/dbSetup.js` faisait `DROP TABLE` sur toutes les tables de production, et
  `reset-docs.js` effaçait signatures et documents du **premier client trouvé** (pas forcément le compte
  de test). → Supprimés ; scripts sensibles dans `scripts/maintenance/` derrière `CONFIRM=oui` ; un
  script qui supprime des données vérifie lui-même qu'il vise le compte de test.
- **2026-11-06** — Le texte du tunnel annonçait des choses fausses (« adresse confidentielle »,
  « fichiers jamais partagés », « scan inclus » en Essentiel). → Toute promesse affichée doit
  correspondre au contrat, aux CGV et au fonctionnement réel.
- **2026-11-06** — L'adresse du siège était écrite à 11 endroits en 3 versions (sans « Bâtiment B, Lot 308 »
  dans l'espace client, « 3ème étage » dans les traductions). Le bouton « Copier » donnait une adresse
  incomplète, alors que les CGV imposent l'adresse complète. → `shared/company.js` + test anti-réécriture.
- **2026-11-06** — L'onglet Aide affichait `contact@domiciliation-pas-cher.fr` (domaine mort). → Test qui
  interdit ce domaine dans le code.
- **2026-11-06** — En aperçu, un admin pouvait déclencher de vraies écritures (messages, documents) pour un faux
  client. → Verrou `setPreviewMode` dans l'intercepteur `/api/`.
- **2026-11-06** — « Moyen de paiement : Enregistré & Sécurisé ✔ » s'affichait même sans carte. → Règle :
  jamais de statut inventé.
- **2026-11-06 — William R. ne pouvait pas se connecter après son paiement** : le paiement ne crée pas de compte de
  connexion, mais les emails renvoyaient vers « Se connecter » (compte introuvable) et /inscription exigeait « le même
  navigateur ». → Bienvenue/validation pointent vers `/inscription?email=…` (vérifié côté serveur). Ne jamais supposer
  qu'un client payeur a déjà un compte Clerk.
- **2026-11-06 — Le connecteur Stripe de l'assistant n'est pas forcément le compte du site** : une session introuvable
  ne prouve rien. Ne pas écrire « paiement vérifié » sans l'avoir retrouvé ; demander un contrôle au tableau de bord Stripe.
- **2026-11-06 — Erreurs silencieuses** : un `try { await … } finally {}` sans `catch` dans un clic/formulaire laisse le
  client sans message (bouton « Payer » : dossier non créé, aucune alerte). Toujours un `catch` qui affiche l'erreur.
  Le parcours de souscription est testé de bout en bout dans `scripts/browser-smoke.mjs` (justificatifs → paiement).
- **2026-11-06 — Audit croisé (4 analyses parallèles) : motifs à ne plus écrire** :
  - Propriété d'une ressource Stripe : lire la CLÉ `extra_info.stripe_customer_id` (`stripeCustomerIdOf`), jamais une regex
    sur le texte entier (un client pouvait écrire `cus_…` d'un autre dans un champ libre → accès à son portail Stripe).
  - Données saisies par un visiteur ou un client : toujours `sanitizeClientExtra` (même liste noire partout, y compris
    `addDemande` publique), jamais un filtre local plus faible.
  - Écrire `extra_info` : si le JSON existant est illisible, REFUSER (500), ne jamais repartir de `{}` (efface Stripe, signature, grille).
  - Un paiement encaissé mais non activé (`ok:false` dans `fulfillCheckoutSession`) alerte l'admin (`admin_payment_problem`) ;
    marquer « traité/envoyé » seulement après réussite (bienvenue : marqueur `welcome_pending` retenté au rejeu).
  - Impayés : la date de départ du délai de grâce et le statut « résilié » viennent de l'impayé EN COURS (abonnement/facture
    ouverte), pas d'anciennes factures irrécouvrables.
  - Lien de paiement admin (`/api/pay`) : jamais de 2e session si un abonnement actif existe ; le webhook rattrape un paiement
    dont le client n'est pas revenu sur le site (`meta.admin_client_id`).
  - Le centre de domiciliation est TOUJOURS Toulouse (`DOMICILIATION_ADDRESS.city`) : `clientData.city` est la ville du client.
  - Date « Fait à Toulouse, le … » d'un contrat signé = date de SIGNATURE (`contractSignedAt`), pas celle du téléchargement.
  - Lien « Choisir <formule> » : toujours `?plan=<id>` ; l'URL prime sur un ancien brouillon localStorage.
  - Admin e-mails : `isAdminEmail` (trim + minuscules), identique au serveur.
  - Un `useEffect`/`useCallback` dont la dépendance est l'onglet actif ne doit pas recharger toutes les données : lire l'onglet via une ref.
  - Sous-agents d'audit : leurs rapports sont des hypothèses. Vérifier chaque bug dans le code avant de corriger.
- **2026-11-06 — 2e vague d'audit** :
  - Cron : l'heure de Paris vient de `getParisHour()` (format `en-GB` + `formatToParts`). `Number("09 h")` = NaN avait empêché
    pendant des semaines tout email « nouveau courrier » et toute relance d'inscription (la colonne `mail.notified_at` n'existait
    même pas en production). Quand un automatisme semble marcher, vérifier qu'il a laissé une trace réelle (`email_logs`, colonne créée).
  - Le cron relit `extra_info` juste avant d'écrire (`mergeClientExtra`) et ne modifie que ses clés ; il vérifie l'état frais avant d'envoyer une relance.
  - Signature : preuve du BON document (`contract_ref`), date posée par le serveur, jamais écrasée ; signature = PNG ; document = hébergeur de confiance.
  - Email public : UNE adresse valide (`isSingleEmail`), champs libres plafonnés, objet sans saut de ligne.
  - Liste admin légère (`lightenExtraInfo`) : les gros fichiers se chargent à l'ouverture de la fiche. Vercel refuse > 4,5 Mo de réponse.
  - Écran du compte : une ERREUR (serveur, session, email non vérifié) n'est jamais présentée comme « Aucun dossier trouvé ».
  - En local, la base est CELLE DE PRODUCTION : se connecter avec l'email d'un vrai client lie le compte Clerk de test à sa fiche.
    Tester uniquement avec le compte de test dédié.
- **2026-11-06 — Pièces d'inscription** : à la validation d'un dossier (`traiterDemande`), les pièces du formulaire (identité recto/verso,
  justificatif de domicile) sont ajoutées à `documents` (`addSignupDocuments`) : elles apparaissent dans « Mes documents » (client)
  et dans la fiche (admin). Les clients validés AVANT cette date ne les ont pas dans `documents` (elles restent dans `extra_info`).
- **2026-11-06 — 3e vague (relecture de mes propres changements)** :
  - Une valeur « de remplacement » (marqueur de la liste allégée) ne doit JAMAIS pouvoir être réécrite en base : toute écriture passe par
    `dropPlaceholders`. Quand on allège une donnée pour l'affichage, bloquer aussi le chemin d'écriture inverse.
  - Un `@keyframes` utilisé par plusieurs pages va dans `src/index.css` (global). Dans le CSS d'une page chargée à la demande
    (admin), il n'existe pas ailleurs : ronds figés. Préfixer les animations (`dpc-…`).
  - Pages en `lazyWithRetry` (jamais `lazy` brut) + `ErrorBoundary` : un chunk introuvable après déploiement ne doit pas donner une page blanche.
  - Paiement : verrou (`payLockRef`) tant que la redirection n'est pas faite ; l'URL reflète toujours la formule choisie.
  - Toute lecture d'`extra_info` passe par `parseExtraInfo` (double encodage) : `grep "JSON.parse(.*extra" src` doit rester vide hors de cette fonction.
  - Un effet qui dépend d'un objet recréé à chaque rendu (`client`) relance tout : mémoïser (`useMemo`) ou dépendre de l'id.
  - Sous-agents : les trouvailles de « relecture » sont à vérifier ; un test qui ne lit que le source (regex) ne prouve pas le comportement.
- **2026-11-08 — Balayage visuel (19 pages × 4 largeurs × 3 langues)** :
  - Toute page qui utilise la classe `animate-in` (cachée par défaut, opacité 0) DOIT appeler `useScrollReveal()` (ou avoir son
    IntersectionObserver) : sinon la page est BLANCHE. « À propos » l'était pour tous les visiteurs. Un test parcourt `src/` pour le garantir.
  - Une capture « pleine page » ne défile pas : les sections `animate-in` y paraissent vides. Faire défiler avant de capturer, ou mesurer l'opacité.
  - Cibles tactiles mobiles ≥ 40 px (`hamburger`, boutons de pied de page, « Voir le détail »). Texte secondaire : contraste ≥ 4,5:1 (#64748B sur blanc au minimum).
  - Une page = un `h1` (le tunnel `/souscription` et « Accès réservé » n'en avaient pas).
  - Script de balayage réutilisable : débordement horizontal, erreurs JS, images cassées, boutons < 32 px, liens internes, numéros et emails affichés.
- **2026-12-16 — Signature Firma du contrat (section 5)** :
  - Firma ignore EN SILENCE les clés inconnues (une faute dans `settings` = réglage par défaut, par ex. emails Firma envoyés).
    → Simulateur strict `tests/helpers/firmaMock.js` (refuse toute clé hors schéma) + contrôle des réglages renvoyés avant l'envoi.
  - `GET /download` répond 200 AVANT la fin (PDF partiel). → Archiver seulement si `status: 'finished'` et `is_partial: false`.
  - Un sceau ne se place pas par repère : champ `stamp` par coordonnées, sur la page du bloc « Pour le Domiciliataire ».
  - Repères = jetons uniques et invisibles, placés sous le nom : le décalage de 3 % de la démo posait la signature sur la ligne du nom.
  - Imports sans extension : acceptés par Vitest, cassés sous Node ESM (Vercel). → Tests qui importent les modules `api/` avec un vrai `node`.
  - `src/utils/pdfGenerator.js` (verrouillé) réexporte `cleanForPdf` depuis `shared/pdfText.js` : le propriétaire doit approuver
    le fichier (`node scripts/check-protected-files.mjs --approve src/utils/pdfGenerator.js`) ; d'ici là `tests/protectedFiles.test.js` échoue.
  - `tests/emailHistory.test.jsx` lit tout littéral `type: '<mot>'` de `api/` comme un type d'email. → Types de champs Firma
    (`signature`, `initial`, `stamp`) en constantes dans `api/_firma.js`.
  - Ne pas écrire d'attente sur l'état d'un service réel sans le relire : le sceau a été créé pendant l'intégration, l'essai réel
    l'a révélé. `scripts/firma-e2e.mjs` lit l'état du sceau et vérifie l'un ou l'autre cas.
- **2026-12-16 — Relecture de l'intégration Firma (11 constats)** :
  - Le poste de développement et Preview utilisent la base de PRODUCTION avec une clé de TEST : une signature de test marquait le
    dossier « signé » pour la Production (D5 bloquait ensuite toute vraie signature) et un serveur de test pouvait écraser une
    demande live. → Signature de test retirée par tout serveur non-test ; serveur de test interdit de toucher une demande live.
  - `firma_signer_id` dans `extra_info` partait vers l'admin (`getClients`, `getClientById`) : n'importe quelle session admin
    pouvait signer à la place du client. → Table `firma_signers` ; un secret ne va jamais dans `extra_info`.
  - « Fait à Toulouse, le » portait `since` (date de validation) alors que le PDF est figé et signé plus tard : contrat antidaté.
    → Champ `date` Firma. Un champ `date` obligatoire ET `read_only` fait refuser l'envoi (400 « missing required information ») :
    `required: false`. `format_rules` n'est pas dans l'OpenAPI des repères mais Firma l'enregistre (sinon AAAA-MM-JJ).
  - Le rattrapage Firma tournait EN PREMIER dans le cron (60 s) avec des GET de 15 s + 1 s + 15 s : une panne de Firma tuait les
    relances, impayés et contrôle de santé. → En dernier, heure limite, appels courts sans nouvel essai, coupe-circuit.
  - Brouillons et demandes jamais signées prenaient les 8 places du cron : une signature dont le webhook s'était perdu n'était jamais
    archivée. → `GET /signing-requests?status=finished&sort_by=finished_on&sort_order=desc` (vérifié) + rotation `firma_checked_at`.
  - État Firma illisible dans le navigateur = ancienne signature proposée, que le serveur refusait ensuite (409) avec une preuve
    orpheline. → Distinguer « illisible » de « non configuré ».

### Tests de parcours sur base SQL réelle (2026-11-08)
- `tests/e2e/parcours.test.js` + `cas-limites.test.js` (60 tests) font tourner les VRAIS gestionnaires `api/*` sur une base SQL en mémoire (`tests/helpers/sqlJsConn.js`, sql.js) avec nodemailer, Stripe et Clerk simulés : inscription → paiement → validation admin → connexion → documents → messages → emails → cron, plus pannes SMTP, webhook seul, ancien client, lien de paiement admin, réservation de salle et matrice anti-fuite entre clients.
- Pièges du harnais : `ensureEmailLogTable` est mémorisé au niveau du module, donc le schéma de test d'`email_logs` doit déjà contenir les colonnes migrées ; les relances J+N utilisent `floor(jours écoulés)`, donc tester à une heure postérieure à la demande.
- Toute nouvelle méthode de `createDataService` est automatiquement couverte par la matrice « intrus » : ne pas l'exclure sans raison.

### Client bloqué par « email non vérifié » (2026-11-10)
- Cause 1 : `_auth.verify` mettait en cache 5 min le résultat « email non vérifié » → « Rafraîchir » restait bloqué même après vérification. Ne JAMAIS mettre en cache un compte non vérifié.
- Cause 2 : seule issue = le code d'email de Clerk (souvent en spam / jamais reçu). Désormais `api/_email-verification.js` : code à 6 chiffres envoyé par NOTRE SMTP (historique visible, type `email_verification`), haché, 10 min, 5 essais, 1 envoi/45 s, 5/heure, puis `emailAddresses.updateEmailAddress(id, {verified:true})`. Les méthodes `sendEmailVerificationCode` / `confirmEmailVerificationCode` sont les SEULES permises sans email vérifié (data.js, avant le 403).
- Admin : `verifyClerkEmail` (proposé après « Relier le compte » si l'email n'est pas vérifié). Ne jamais assouplir la règle « email vérifié obligatoire » côté serveur (usurpation de dossier).
- À contrôler côté tableau de bord Clerk (non accessible d'ici) : Configure → Email, phone, username → Email address → « Verify at sign-up » activé, sinon des comptes s'ouvrent sans vérification.

### Admins en dur, prix de l'ancienne grille, courrier déposé (2026-11-10)
- `shared/adminEmails.js` (BUILT_IN_ADMIN_EMAILS) : admins toujours valables, FUSIONNÉS avec VITE_ADMIN_EMAILS (navigateur ET serveur). Pour ajouter un admin permanent : l'ajouter là.
- Abonnement : la carte de la formule ACTUELLE affiche le prix du client (clientPlanPricing : ancienne grille 20 € HT), les autres formules le tarif en vigueur (un changement passe sur la grille actuelle, cf. api/change-plan.js) + note `switchLegacyNote`. Jamais deux prix pour la même formule.
- Courrier déposé (admin → addClientMail) : le client est prévenu immédiatement (8-20 h Paris, pas si prévenu < 10 min, jamais si résilié) via processMailNotifications({clientId, minGapMs}) ; le cron horaire regroupe le reste. Le cron horaire ne tournait pas avant le correctif getParisHour : tant qu'il n'est pas déployé, aucun récap courrier ne part.

### Cohérence des textes et des chiffres (2026-11-10)
- Quand une carte / un élément est retiré d'une liste, relire l'en-tête de la section : « trois », « fermer »… (cas de la carte Dissolution sur /tarifs). Contrôle rapide : `grep -E "\b(deux|trois|quatre|cinq|[2-9]) (formules|étapes|accompagnements|…)"` dans src/i18n et comparer avec la longueur des tableaux.
- `clients.renewal` vaut la date de souscription (jamais mise à jour) : ne JAMAIS l'afficher comme échéance. Utiliser `shared/renewal.js` → `nextRenewalIso(since, frequence)` (espace client, export Excel).
- Prix dans les textes : 16/24/38 € HT, annuel 153,60/230,40/364,80, scan 0,50 €, réexp 3 €, colis 3 €, stockage 2 €/j après 15 j, salle 25/75/140 € : tous issus de shared/plans.js et src/utils/meetingPrices.js. Vérifié cohérent dans fr/en/ru et les pages le 2026-11-10.

### Contrôle de santé quotidien (nov. 2026)
- `api/_health-check.js`, lancé par le cron quotidien (8 h UTC) : signale aux admins par UN email (seulement s'il y a un problème) les clients actifs bloqués par « email non vérifié » (compte relié ou à l'adresse du client), les dossiers actifs > 3 jours sans compte de connexion, les `stripe_customer_id` introuvables chez Stripe, les emails en échec sur 24 h. Il ne modifie jamais rien.
- Toute nouvelle cause de blocage client découverte en production doit y être ajoutée (avec son test dans `tests/healthCheck.test.js`) : le but est d'être prévenu avant l'appel du client.
- Prix affiché = prix prélevé : le contrôle quotidien compare l'abonnement Stripe actif au prix de `clientPlanPricing` (cas « casin », souscrit le 6 nov. 2026 avant la mise en ligne de 15 h 52 : affiché 20 € car facturé 20 €). Ne JAMAIS forcer l'affichage à 16 € sans changer Stripe : utiliser le bouton admin « Passer au tarif actuel » (`/api/change-plan` avec `alignGrid: true`, admin seulement, nouveau prix à la prochaine échéance sans prorata, pose `grille_tarifaire`).
- Le bouton admin du compte de connexion est toujours visible (« Vérifier son compte de connexion » quand un compte est relié) et la recherche inclut le compte relié par son identifiant : sinon un compte relié mais non vérifié était impossible à débloquer.

### Jamais de blocage après inscription (nov. 2026)
- Règle du propriétaire : quelqu'un qui a payé doit TOUJOURS pouvoir créer son compte et entrer. Le serveur exige toujours un email vérifié (sinon vol de dossier), mais la vérification se fait seule :
  1. lien « Créer mon accès » de nos emails = `signupUrl()` avec `?v=` (HMAC de l'adresse, `api/_signup-proof.js`), gardé par `/inscription` dans `localStorage.dpc_signup_proof` ;
  → `verifyEmailWithProof` valide le compte Clerk sans code.
  2. JAMAIS le paiement Stripe comme preuve : Stripe ne vérifie pas l'adresse saisie. Faille trouvée à l'audit du 10/11/2026 : payer 1 mois avec l'adresse d'un client sans compte suffisait à ouvrir son dossier. Le code par email (`EmailVerifyPanel`) n'est qu'un dernier recours.
- Tout nouveau lien vers `/inscription` dans un email doit passer par `signupUrl(baseUrl, email)` (jamais une URL écrite à la main, elle n'aurait pas la preuve).

### Audit du 10/11/2026 (tests/audit/*, 4 agents) — leçons
- Notifications courrier : réserver les lignes (`notified_at = 'sending:<ms>:<id>'`) AVANT d'envoyer, libérer en cas d'échec ; sinon double email (double clic, cron + dépôt).
- Dates « du jour » : `parisDateIso()` / `parisDaysBetween()` (shared/parisDate.js), jamais `toISOString().split('T')[0]` (veille entre 0 h et 2 h). Relances en jours calendaires de Paris.
- `frequence` n'est modifiable qu'à la souscription (`sanitizeClientExtra(…, { allowFrequence: true })` dans addDemande seulement) : elle fixe le prix.
- Réactivation (traiterDemande) : `since` repart d'aujourd'hui.
- change-plan : JSON illisible → 500 sans toucher Stripe ; alignGrid = même formule uniquement.
- Code de vérification : l'essai est consommé atomiquement AVANT la comparaison (anti-rafale).
- `callDataApi` ne réessaie pas les 429 (refus volontaires à afficher) ; `syncStripePayments` lève une erreur au lieu de renvoyer « aucune facture ».
- Dates affichées au client dans SA langue (`lang` → fr-FR / en-GB / ru-RU), jamais 'fr-FR' en dur ; date AAAA-MM-JJ lue à midi (`T12:00:00`).
- Toute lecture de localStorage dans un chargement critique est entourée de try/catch (stockage bloqué = SecurityError).
- Compte Clerk non vérifié (cas William R., 12/11/2026) : le contrôle du matin envoie TOUT SEUL au client l'email « Activer mon accès » (`buildAccessActivationEmail`, lien `/connexion?email=&v=`), au plus tous les 3 jours (`extra_info.access_activation_sent_at`). La preuve `?v=` est captée sur n'importe quelle page (`src/utils/signupProof.js`, appelé dans main.jsx) puis utilisée par EmailVerifyPanel après connexion. Cause de fond : réglage Clerk « Verify at sign-up » désactivé. NE PAS conseiller de l'activer tant que les liens de nos emails portent la preuve : Clerk redemanderait un code (envoyé par Clerk, déjà « jamais reçu » par des clients) même à ceux qui arrivent par notre lien.
- Tous les liens d'accès des emails (Accéder à mon espace client, Créer mon accès, Se connecter) passent par `withProof()` / `signupUrl()` / `accessActivationUrl()` : n'importe quel clic valide le compte (test : tests/emailProofLinks.test.js).
- Après paiement, le bouton « Créer mon espace client » préremplit l'adresse saisie au formulaire (`pending_emailjs`, lue avant d'être effacée) : le compte est créé avec l'adresse du dossier. verify-session ne renvoie JAMAIS l'email (règle de confidentialité testée).

---

## Ajouts du 12/11/2026 (bandeau promo, BIENVENUE, lien de connexion)

- **Bandeau promo** (`src/components/PromoBanner/`) : fixé en haut, hauteur réelle publiée dans `--promo-h`
  (la navbar, le méga-menu et `body` se décalent d'autant). Masqué sur `/souscription`, `/inscription`,
  `/connexion`, `/app/*` (`promoBannerRules.js`). Croix = fermé pour la visite (sessionStorage).
- **Code BIENVENUE** : accepté UNIQUEMENT sur l'Essentiel mensuel, vérifié côté serveur dans `api/checkout.js`
  (`action: 'checkPromo'` pour le bouton « Appliquer » du tunnel, puis revérifié au paiement). Le code doit
  exister et être actif dans Stripe (désactiver = Stripe → Codes promo). Une seule fois par client (refusé si
  l'email a déjà eu un abonnement). `payment_method_collection: 'always'` : carte enregistrée même à 0 €.
  Code noté dans `extra_info.code_promo` → Annexe 1 du contrat.
- **Lien de connexion** (`api/_login-link.js`, méthode publique `sendLoginLink`) : envoyé par NOTRE SMTP,
  jeton Clerk à usage unique (1 h) + preuve `?v=`. `/connexion?ticket=` connecte sans mot de passe ni code.
  Le contrôle du matin met un jeton de 7 jours dans l'email « Activer mon accès ».
- **Emails Clerk non reçus** : le domaine a `DMARC p=reject` et il manquait les CNAME DKIM de Clerk
  (`clk._domainkey`, `clk2._domainkey`). Tant qu'ils manquent, ne pas compter sur les emails de Clerk.
- **Écarts restants au cahier des charges du 05/11** (non construits) : table et facturation des extras,
  SEPA, résiliation en ligne, photo d'enveloppe séparée du scan, changement de formule au mois suivant,
  outils admin colis/réexpédition/salle, alerte 80 jours, emails 5 et 6, mise en demeure J+22,
  statut « reçue » de la procuration, mentions de pénalités sur les factures Stripe.
- **12/11 (suite)** : demande du propriétaire, PAS de « mois offert » annoncé. Le bandeau affiche seulement
  « -20 % en paiement annuel ». Badge BIENVENUE de Tarifs, indice du tunnel, relance email et 2 questions FAQ
  retirés. Le champ code promo et la restriction serveur (Essentiel mensuel) restent en place.
- **12/11 (documents)** : CGV_domiciliation.pdf et Contrat_domiciliation_modele.pdf (racine, version du 12/11)
  sont publiés dans `public/documents/` (même fichier, test `contractDocuments`). Si le propriétaire les remplace,
  recopier les deux fichiers ET réaligner `/cgv` (CGV.jsx) et `contractBuilderCurrent.js` sur le texte.
  Liens : pied de page (« CGV en PDF »), page /cgv, espace client (onglet Documents + bas du menu).
  Accueil : « dès 12,80 € HT/mois » toujours accompagné de « en paiement annuel ».
- **16/12 (chasse aux bugs, 63 constats)** : règles à respecter désormais :
  - **Contrat signé = données figées** : à la 1re signature, `api/update-client-extra.js` pose `extra_info.contract_snapshot`
    (`buildContractSnapshot`, `shared/contract.js`, clé serveur seule). `buildCurrentContractContent` l'applique (`applyContractSnapshot`)
    pour tout contrat signé et imprime la date `contractSignedAt` (Paris), jamais la date du jour. Tout NOUVEAU champ lu par le
    contrat doit être ajouté à `CONTRACT_SNAPSHOT_EXTRA_KEYS` / `CONTRACT_SNAPSHOT_CLIENT_KEYS`.
  - Texte révisé uniquement (`usesContractRevision`) : ville du greffe seulement si `villeRcs`/`greffe` connus ; sans SIREN :
    création = « en cours d'immatriculation », sinon « déjà immatriculée (numéro SIREN à communiquer) » ; Annexe 1 annuel + code promo
    = « Remise annuelle de 20 % + … ». Contrats signés avant la révision : anciens libellés conservés.
  - Tunnel : « Je crée ma société » (`typeProjet: 'creation'`, pas de SIREN) ; SIREN obligatoire sinon (sauf Association) ;
    qualité préchoisie par `QUALITE_PAR_FORME` tant que `qualiteManuelle` n'est pas posé ; nationalité « Autre (UE) »/« Hors UE »
    → champ `nationalitePrecise`, la valeur enregistrée dans `nationalite` est la nationalité précise.
  - `change-plan` : `payment_behavior: 'error_if_incomplete'` sur une montée en gamme ; refus bancaire → 402, rien ne change.
  - Vérification email : l'envoi AUTOMATIQUE passe `{ onlyIfNone: true }` (réutilise un code encore valable) ; « Renvoyer » crée un code.
  - Erreurs métier pour l'admin : `Object.assign(new Error(msg), { expose: true })` → 409 lisible ; côté admin `approvalAlert`,
    `approvalFailureAlert`, `refusalFailureText` (`demandeMessages.js`).
  - Nouveau type d'email `admin_card_replaced` (catalogue `shared/emailTypes.js` obligatoire pour tout nouveau type).
  - `cleanForPdf` translittère les lettres hors Latin-1 (ł, ș, cyrillique) au lieu de les effacer.
- **15/12 (audit du 10/12, points 1.3, 1.4, 1.6)** : contrat (`contractBuilderCurrent.js`, non verrouillé) : remise du code promo
  en clair (`promoInClear`, libellé gardé dans `code_promo_label` depuis le tunnel, jamais le nom du code), ligne repliée dans son
  cadre, signature du Domiciliataire (`drawProviderSignature`), signature client 85 × 27 mm + preuve sous CHAQUE signature
  (`drawClientSignature`). RÉVISION `CONTRACT_REVISION = '2026-12'` (shared/contract.js, posée à la signature) : article 4.2 sans
  SEPA + Annexe 2 « Attestation sur l'honneur » (réponses R123-168) ; un contrat signé avant garde son texte (`usesContractRevision`).
  Attestation (pdfGenerator.js, contenu) : « CASSIN LUDOVIC, SAS, exerçant sous le nom commercial… », articles L123-11-2 / R123-166-1,
  durée initiale de 3 mois, statut réel + SIREN, « représentant légal », signature de Ludovic CASSIN. Fenêtre de signature du contrat :
  `onRead` / `acceptLabel` (case obligatoire, `contractAcceptedAt` posé par le serveur). Tunnel : `.sous-step .courrier-options`
  (la page Services définit la même classe en grille à 2 colonnes). Rappel : cleanForPdf supprime « — » et « · ». Tests
  `audit13ContratAttestation`.
- **14/12 (audit du 10/12, priorité 2 — carte d'abord, prélèvement à la validation)** : suivi global dans
  `AUDIT_2026-12-10_SUIVI.md`. Le tunnel crée une session Checkout `mode: 'setup'` (`signupSetupSessionParams` : 0 €
  aujourd'hui, montant annoncé dans `custom_text`, pas de line_items ni de codes promo Stripe ; le code du tunnel est
  gardé dans `metadata.promo_code_id`). Retour/webhook : `confirmDemandePayment(..., { session })` pose
  `payment_status: 'card_saved'` (`cardSavedPatch`, sans `paid_at`). Validation (`traiterDemande`) :
  `chargeSignupSubscription` (api/_signup-charge.js) crée d'abord le PRIX (`prices.create` + `product_data` : subscriptions.create
  refuse `price_data.product_data`, seul Checkout l'accepte), puis l'abonnement avec `error_if_incomplete` + clé d'idempotence
  `signup-sub-<demande>-<carte>` ; carte refusée → `SignupPaymentDeclined`, demande inchangée + email `card_declined` ;
  3-D Secure → abonnement incomplet + lien dans l'email de validation. Refus : `refuserDemande` (carte détachée via
  `releaseSavedCard`, email `demande_refusee`, suppression). Justificatifs avant validation : kinds `identite` /
  `justificatif` dans `computeMissingDocuments`, relances `processSignupDocuments` (J+1/3/7/14), alertes du contrôle
  quotidien (`demande_to_validate`, `demande_card_declined`). Les anciennes sessions payées (mode subscription) restent
  traitées comme avant. NE PAS remettre de période d'essai Stripe : la page afficherait « X jours gratuits ».
  Tests : `signupCardFirst`, `signupCardFirstApi`, `auditReview20261215`, `checkout`, `audit/payments`.
  Revue du 15/12 : pas d'abonnement « incomplet » (3-D Secure = refus, le client ré-enregistre sa carte) ; clé d'idempotence
  `signup-sub-<demande>-<carte>-<nb de refus>` ; abonnement actif créé APRÈS `card_saved_at` = repris (jamais doublé) ;
  `SignupPromoInvalid` → `traiterDemande(id, { withoutPromo: true })` ; les erreurs de validation portent `expose: true`
  (api/data.js les renvoie en 409 lisible) ; checkout refuse (503) sans fiche Stripe et exige le titulaire connecté pour
  remplacer une carte ; `SERVER_ONLY_EXTRA` (api/_client-extra.js) bloque `card_*`, `doc_reminders_sent`, `first_payment`,
  `procurationDepositedAt` côté client. Procuration : relances et « à faire » seulement si `procurationData.flow` (nouveau parcours).
- **13/12 (audit du 10/12, point 1.5 — procuration postale)** : la signature sur le site ne suffit pas, La Poste exige
  le dépôt au guichet avec la pièce originale. Nouveau statut `extra_info.procurationDepositedAt` (date posée par le
  serveur dans update-client-extra, client ou admin ; 409 si pas signée). Règles dans `shared/procuration.js`
  (`procurationStatus`, `validateProcurationForm`, `defaultProcurationForm`, `procurationDepositReminderDue`).
  Espace client : après signature, bloc « Dernière étape : imprimez et déposez à La Poste » + bouton « Je l'ai déposée »
  (annulable) ; formulaire prérempli (naissance, SIRET de l'inscription), SIRET 14 chiffres obligatoire, date de
  délivrance ≤ aujourd'hui, adresse de distribution = adresse de domiciliation en lecture seule (plus de SIREN séparé).
  PDF (`generateSignedProcurationBlob`) : cadre « Partie à remplir par La Poste » laissé VIDE (plus de n° de dossier ni
  de pièce), adresse de domiciliation dans la section client, signature 290 × 72 pt (`PROCURATION_SIGNATURE_BOX`),
  preuve sous « Le : » (`PROCURATION_PROOF_POS`). Email `procuration_postale` réécrit (étapes du dépôt) ; relance
  `procuration_depot_reminder` par `processProcurationDeposits` (cron quotidien : J+7 puis toutes les 2 semaines, 3 max,
  historique `dpc_procuration_reminders`). Checklist/coach de l'accueil client et fiche admin (badge « À déposer »,
  bouton « Marquer comme déposée ») suivent ce statut. Tests `procurationDeposit`, `procurationDocs`, `pdfContent`.
  Pour relire le PDF : générer un exemple via vite-node (voir scripts/maintenance/generate-procuration-sample.js).
- **13/12 (audit du 10/12, point 1.1 — erreurs du tunnel)** : dans Souscription.jsx, `set()` efface l'erreur du champ
  modifié (`clearErrors`, correspondance fichier → clé d'erreur via `DOCUMENT_ERROR_KEY`) : plus de « Requis » fantôme
  sous un champ rempli. Email vide → « Requis », mal formé → « Adresse email invalide (ex. : nom@exemple.fr) ».
  Exemples grisés « Duran »/« Camille » remplacés par « Votre nom »/« Votre prénom » (placeholder gris #94A3B8).
  Vérification en direct : `stepErrors(stepId, data)` est pure ; `set()` réévalue seulement le champ modifié et seulement
  s'il portait déjà une erreur (valide → disparaît, invalide → message précisé). Téléphone : 0612345678, 06 12 34 56 78,
  06.12.34.56.78 et +33 6 12 34 56 78 → 0612345678. Test `souscriptionCoordonneesErrors`.
- **12/12 (prix d'appel 12,80 €)** : plus aucun « 16 € » comme prix de départ sur les pages publiques. Accueil (compteur,
  carte hero, bandeau et cartes formules), footer, titres/meta SEO (`index.html`, `seo.home`, `seo.tarifs`), /offre,
  À propos et fiches pratiques annoncent 12,80 € HT/mois (équivalent mensuel du tarif annuel) en fr/en/ru. Les cartes
  de l'accueil affichent 12,80 / 19,20 / 30,40 avec la note « en paiement annuel · soit 153,60 € HT/an » calculée
  depuis `shared/plans.js` (`homeMonthlyEquivalent`, `formatPrice` dans Home.jsx). Test `homePrice1280` : si la grille
  change, les chaînes i18n doivent suivre. Le « 16 € » reste légitime uniquement comme prix mensuel (note, Tarifs en
  mensuel, espace client, admin) — jamais sur l'accueil (demande du client du 12/12 : la note du hero ne cite plus
  « 16 € HT/mois en mensuel », seulement « Tarif en paiement annuel, soit 153,60 € HT/an »).

---

## Audit « zéro bug » du 12/11/2026 (5 agents, ~60 constats, correctifs appliqués)

Leçons à garder :
- **Statut client ≠ statut Stripe brut** : un abonnement `canceled` ne résilie JAMAIS la fiche (Stripe annule ~3 semaines
  après un refus de carte, la grâce est de 2 mois) ; un abonnement sain (`active/trialing`) l'emporte sur un vieil impayé
  (`fetchStripeBilling.hasHealthySubscription`). Seul le cron `_payment-dunning` résilie.
- **Retour Stripe sur l'accueil** : 3 états visibles (`checking` / `unknown` / `unpaid`) + modale « reçu, en cours » si
  `confirmed:false`. Ne jamais laisser l'accueil muet après `?success=true`.
- **Double paiement** : `addDemande` répond 409 si `hasPaidDossier(email)` (demande payée ou client non résilié) ;
  le tunnel affiche « Créer mon accès / Me connecter ».
- **/connexion** : `.auth-right::before` doit rester `pointer-events:none` (il bloquait tous les liens du panneau).
  Bandeau cookies EN HAUT sur /souscription, /connexion, /inscription (il recouvrait « Suivant » et les liens de secours).
- **Clerk non chargé** : `ClerkLoading` → `AuthLoading` (message après 8 s) dans ProtectedRoute, /connexion, /inscription.
  Panne Clerk (5xx/429/réseau) → 503 « service de connexion indisponible », pas 401.
- **Adresse principale Clerk** : `pickPrimaryEmail` (api/_auth.js) partagé avec la vérification d'email (sinon boucle 403/déjà vérifié).
- **Lien `?ticket=`** : PublicOnlyRoute ne redirige pas ; session existante → signOut puis retour sur le lien (une fois).
- **getMyAccount** : répare une session payée non confirmée (fulfill) ; un résilié qui a repayé voit sa demande.
- **traiterDemande** : `since` = date du paiement (`extra.paid_at`) ; email approval avec `displayName` (jamais « - 📞 ») ;
  champs `payment_token/requested_at/reminders_sent` purgés et `payment_status:'paid'` si payé via Checkout.
- **Documents** : règle partagée « Statuts OU Kbis » (`computeMissingDocuments`) ; un dépôt libre du client après la demande
  suspend les relances et alerte l'admin (`client_upload_noticed`).
- **Réservations** : accepter/refuser envoie email `booking_decision` + message client.
- **Espace client** : signature = seulement si le serveur confirme `contractSigned` (sinon 409) ; attestation après contrat
  signé ; client annuel voit le montant annuel ; PDF trop lourd contrôlé AVANT le verrou « Transfert… ».
- **Historique prod** : avant le 06/11/2026, `SMTP_*` et `CRON_SECRET` manquaient sur Vercel → aucun email serveur, aucun cron.
  Les clients inscrits avant cette date n'ont jamais reçu bienvenue/code : c'est l'origine des « inscrits bloqués ».
- Tests : `tests/auditFixes20261112.test.js`. Le smoke navigateur recoche les CGV après restauration du brouillon.

## Onglet admin « Statistiques » (13/11/2026)

- Calculs purs dans `shared/adminStats.js` (`buildDashboard`, mois de Paris, KPI, séries, entonnoir, carte de chaleur, CSV) ;
  données compactes serveur `getStatsDashboard` (admin seulement, jamais d'extra_info ni de fichiers) ; Stripe via
  `/api/stripe-stats?months=N` (historique avec `key` « AAAA-MM »).
- UI : `src/pages/Admin/components/stats/` (StatsTab, charts.jsx en SVG maison, stats.css). Palette validée
  (bleu, orange, vert, jaune) ; une seule teinte pour la carte de chaleur ; légende dès 2 séries ; vue « Tableau »
  sur chaque carte ; export CSV ; période 6 / 12 / 24 mois.
- Le MRR HT « d'après les dossiers » compte les dossiers actifs + impayés + en attente de validation
  (mensualité réelle : ancien tarif conservé, annuel ramené au mois). Le MRR Stripe est TTC.
- Banc d'essai visuel (sans Clerk ni base) : scratchpad `audit5/statsharness` (alias du service → fausses données).
- Tests : `tests/adminStats.test.js`.
- **13/11 — paiement non rattaché** : un dossier créé par l'admin (`payment_status:'pending'`) peut avoir été payé
  sans que la fiche le sache (client parti avant le retour sur le site, webhook manqué, paiement par le tunnel).
  `api/_payment-reconcile.js` rattache l'abonnement Stripe sain à la fiche (payé, plus de relances) depuis :
  list-payments (Sync Stripe admin / Vérifier mon paiement client), updateClientStatus (chargement de l'espace
  client), relances J+2/J+5 (vérif Stripe AVANT d'envoyer), contrôle du matin (sinon issue `payment_pending`).
  Le bouton de la fiche devient « Renvoyer le lien de paiement » tant que la carte n'est pas enregistrée.
  `hasPaidDossier` ignore les fiches `pending` (le client peut payer via le site).
- **13/11 — demande d'avis Google (J+7)** : `processReviewRequests` (cron quotidien) envoie `review_request` aux clients
  `actif` entre 7 et 30 jours après `since`, une fois (`extra.review_request_sent_at`), jamais si `payment_status:'pending'`.
  Lien : variable serveur `GOOGLE_REVIEW_URL` sinon `GOOGLE_REVIEW_URL` dans shared/company.js (= fiche Google, renseigné le 17/11) ; vide = aucun envoi.
  L'email porte le logo « G » Google + 5 étoiles (`googleReviewBlock`). Côté espace client, la carte « Votre avis compte »
  (`GoogleReviewCard`, i18n `espaceClient.review`) est dans la colonne de l'aperçu (compacte) et dans Aide ; même lien, masquée s'il est vide.
  Les vrais avis recueillis s'affichent en remplissant `home.testimonials.items` (fr/en/ru) : la section n'apparaît que si la liste n'est pas vide.
- **23/11 — règlement reçu hors Stripe (virement annuel…)** : « + Ajouter une facture » dans la fiche demande le mode de
  règlement (`MANUAL_PAYMENT_METHODS`, shared/manualPayment.js) et « client à jour jusqu'au » (12 mois annuel / 1 mois).
  `addPayment` pose `extra.manual_paid_until` (+ `manual_paid_method`, `manual_paid_at`) et repasse une fiche
  echec_paiement/impayé en actif. Tant que la date n'est pas passée : `resolveClientStatusFromStripe` ignore les échecs
  Stripe, le cron impayés saute le client (`coveredOutsideStripe`), fiche admin = Stripe + saisies manuelles fusionnées,
  espace client montre « Règlement reçu — Virement bancaire ». L'abonnement Stripe en échec reste à annuler dans Stripe.
- **04/12 — PANNE codes promo corrigée** : Stripe refuse `allow_promotion_codes` (même `false`) dès que `discounts` est
  envoyé → « Erreur serveur » au paiement avec un code. Règle absolue : `promoSessionParams()` = `discounts` OU
  `allow_promotion_codes: true`, jamais les deux (test dédié). Coupon non développé (id) → `stripe.coupons.retrieve`.
  Refus Stripe à la création de session → 400 lisible (`STRIPE_REJECTED` / `PROMO_INVALID` + `detail`), plus jamais 500 muet.
  Récap du tunnel : ligne « 1er mois avec le code : X € » quand la remise est chiffrable.
- **03/12 — codes promo sur toutes les formules** (mensuel et annuel ; avant : Essentiel mensuel seulement).
  `isPromoEligible` = formule du catalogue + intervalle valide ; la remise, sa durée et la restriction « première
  souscription » (`restrictions.first_time_transaction`) sont celles du code dans Stripe. `promoSummary(code, interval)`
  adapte le libellé (1er mois / 1re année / pendant N mois). Les coupons doivent s'appliquer à tous les produits dans Stripe.
- **01/12 — expéditeur « ne pas répondre »** : toujours Gmail (adresse inchangée, Gmail réécrit toute autre adresse) ;
  seul le NOM change : `Domiciliation Pas Cher (ne pas répondre)` pour les emails automatiques, nom normal pour les
  alertes internes et les types `replyable` (review_request, souscription_reminder, domicile_terminated :
  leur texte dit « répondez à cet email »). `isNoReplyType` (shared/emailTypes.js), `brandedFrom(from, { noReply })`.
  Reply-To = contact@ dans tous les cas. Passage à noreply@ via SMTP Infomaniak : mis de côté (voir mémoire).
- **01/12 — pièces du tunnel** : justificatif de domicile = PLUSIEURS fichiers (`justificatifDomicileFiles`/`Names` dans
  le formulaire ; `justificatifDomicileUrls` + `justificatifDomicileUrl` (= 1er) dans extra_info) ; statuts facultatifs
  (`statutsFile`/`statuts` → `statutsUrl`) avec le message « Besoin d'aide dans l'édition des statuts ? … ».
  `signupDocumentEntries` (data-service) verse tout dans « Mes documents » ; `computeMissingDocuments` tient compte de `statutsUrl`.
- **30/11 — arrêt des prélèvements depuis le poste** : `node scripts/maintenance/stripe-stop-billing.mjs <email|cus_…> [--go]`
  (aperçu sans --go ; `--list` = abonnements facturables). Clé restreinte Stripe dans `.env.stripe-admin.local`
  (`STRIPE_ADMIN_KEY=rk_live_…`, ignoré par git : Customers lecture, Subscriptions écriture, Invoices écriture).
  Le MCP Stripe ne voit pas le compte du site : c'est ce script qu'il faut utiliser.
- **30/11 — bouton « Arrêter les prélèvements Stripe »** (fiche admin, méthode `stopStripeBilling`) : abonnements annulés
  + factures ouvertes annulées (void) pour l'id relié et toute fiche Stripe portant l'email ; la fiche reste. Même helper
  `cancelStripeSubscriptionsFor` que la suppression (qui annule donc aussi les factures ouvertes).
- **23/11 — suppression d'une fiche = abonnement Stripe annulé** : `deleteClient` appelle d'abord
  `cancelStripeSubscriptionsFor` (id relié + fiches Stripe portant l'email) ; si Stripe échoue, rien n'est effacé
  (erreur explicite à l'admin). Avant, un client supprimé de la base continuait d'être prélevé.
- **21/11 — questions légales R123-168 dans le tunnel** : écran « Votre entreprise », après la forme juridique.
  Source unique `shared/companyQuestions.js` (libellés fr/en/ru, `validateCompanyQuestions`, `summarizeCompanyQuestions`,
  `hasCompanyQuestions`). Clés extra_info : `docsComptablesLieu` (expert_comptable|domicile|autre), `docsComptablesCabinet`,
  `docsComptablesAdresse` (= adressePerso recopiée si domicile), `lieuxActivite` (tableau), `lieuActiviteAdresse`.
  Fiche admin : encadré « Contrôle R123-168 » (vert si renseigné, ambre pour les dossiers antérieurs). Ne jamais rendre
  ces champs bloquants côté serveur pour les anciens dossiers.
- **16/11 — conversions améliorées Google Ads** : sur `/?success=true&session_id=…`, Home pousse dans `dataLayer`
  `{ event:'purchase', value (montant réel TTC), currency, transaction_id (session Stripe), user_data:{ email, phone_number } }`
  une seule fois par session (`src/utils/purchaseEvent.js`). Les données viennent de `/api/verify-session` (`order`,
  session PAYÉE uniquement) : email de la session, téléphone de la demande ou de la fiche, normalisé E.164 (`shared/phone.js`).
  Le tag GTM « purchase » doit lire `value`, `currency`, `transaction_id` et la variable « données fournies par l'utilisateur »
  sur `user_data.email` / `user_data.phone_number`.
