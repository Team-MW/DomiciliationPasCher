# Signature électronique avec Firma.dev : plan de passage

Préparé le 14/12/2026 d'après la documentation publique de Firma (docs.firma.dev, firma.dev/pricing, firma.dev/security).
Répond au point 1.3 et à la question 2 de l'audit du 10/12/2026 : contrat refusé par l'INPI, besoin de prouver qui a
signé quoi, signature des deux parties, PDF scellé hors du navigateur du client.

**Statut : codé le 16/12/2026 (F1–F6, F8–F10). Non fait : F7 rappel J+3. Sceau « CASSIN LUDOVIC » créé par le propriétaire le
16/12 (image importée, par défaut) ; essai réel en clé test réussi le 16/12 (`node scripts/firma-e2e.mjs` : signature client,
sceau appliqué automatiquement, PDF scellé archivé, email avec pièce jointe). En attente : approbation de `pdfGenerator.js`,
webhook + variables Vercel, essai sur Preview puis Production (Safari, iPhone). Relecture du 16/12 (11 constats) corrigée :
base partagée test/production, identifiant du signataire hors d'`extra_info`, date de signature posée par Firma, rattrapage du
cron borné et placé en dernier, plafond de demandes ; essai réel en clé test refait avec le sceau (vert).** L'email « contrat signé » avec le PDF scellé joint (première moitié
de F7) est fait. Fonctionnement : `AI_INSTRUCTIONS.md` section 5 (« Signature Firma ») ; mise en service :
`FIRMA_CLES_ET_MISE_EN_PRODUCTION.md`. Les sections 1 à 7 ci-dessous sont l'étude préalable du 14/12, gardée pour mémoire.

## 1. Ce que Firma apporte, et ses limites

| Besoin de l'audit | Réponse de Firma |
|---|---|
| Prouver qui a signé, quand, quoi | Journal d'audit (identité, email, IP, horodatage de chaque action, empreinte du document, consentement) et certificat de fin joint au PDF |
| PDF scellé hors du navigateur | PDF final scellé par Firma (PAdES B-LTA), téléchargé par notre serveur |
| Signature des deux parties | Plusieurs signataires ordonnés ; côté domiciliataire : signature manuelle ou « sceau d'organisation » |
| Niveau juridique | Signature simple et avancée au sens eIDAS. **Pas de signature qualifiée.** |
| Hébergement | Données stockées uniquement dans l'Union européenne (AWS Paris) |
| Langue | Français disponible (`language: "fr"`) |
| Coût | 0,049 € HT par document envoyé, sans abonnement ni minimum ; clé de test gratuite |

Limites à connaître avant de s'engager :
- Pas d'engagement de disponibilité (pas de SLA). Si Firma est en panne, la signature du contrat est bloquée : il faut un message clair et une reprise possible.
- Firma indique ne pas être encore certifié SOC 2 (seule l'infrastructure AWS l'est).
- Ce n'est pas un avis juridique : la signature avancée est le niveau habituellement accepté pour un contrat de domiciliation, mais c'est au client de le confirmer s'il a un doute pour l'INPI.

## 2. Parcours cible

1. Le client clique sur « Signer mon contrat » dans l'espace client (dossier validé uniquement).
2. **Notre serveur** génère le PDF du contrat (même contenu qu'aujourd'hui, via `contractBuilderCurrent`), annexes comprises.
3. Notre serveur crée la demande de signature chez Firma : document, deux signataires (1 le client, 2 le domiciliataire), emplacements des signatures.
4. Le client signe dans une fenêtre intégrée à l'espace client (page de signature Firma en iframe), sans quitter le site.
5. Le domiciliataire signe (voir décision D2).
6. Firma nous prévient par webhook. Notre serveur télécharge le PDF scellé et son certificat, les range dans les documents du client, marque le contrat signé et envoie l'email « contrat signé » avec le PDF en pièce jointe (point 4.3 de l'audit).

Ce qui ne change pas : le texte du contrat, les règles d'accès (pas de signature avant validation), la procuration postale (elle se signe au guichet de La Poste, Firma n'y apporte rien).

## 3. Éléments techniques relevés dans la documentation

- Adresse de l'API : `https://api.firma.dev/functions/v1/signing-request-api`. Clé envoyée telle quelle dans l'en-tête `Authorization`.
- Création et envoi en un appel : `POST /signing-requests/create-and-send`. Réponse : identifiant de la demande et lien de signature du premier signataire.
- Document : PDF en base64 dans `document` (moins de 6 Mo), ou dépôt préalable via `POST /documents`.
- Signataires : `recipients[]` avec `first_name`, `last_name`, `email`, `designation: "Signer"`, `order`.
- Emplacements : `fields[]` en pourcentages de page, ou `anchor_tags` (un texte repère dans le PDF, remplacé par le champ). Les repères sont plus robustes : le contrat change de longueur selon les annexes.
- Signature intégrée : page `https://app.firma.dev/signing/{identifiant du signataire}`, à traiter comme un secret. Expiration par défaut 7 jours (`expiration_hours`).
- Webhooks : `signing_request.recipient.signed`, `signing_request.completed`, `signing_request.recipient.declined`, `signing_request.expired`. Signature `X-Firma-Signature: t=…,v1=…` = HMAC-SHA256 de « t.corps brut ». 3 tentatives seulement, sans rejeu : prévoir une vérification de rattrapage.
- Téléchargement : `GET /signing-requests/{id}/download` (PDF scellé et certificat, lien temporaire).
- Limites : 120 écritures et 200 lectures par minute.

## 4. Travaux à prévoir, dans l'ordre

| # | Lot | Contenu | Risque |
|---|---|---|---|
| F1 | Génération du contrat côté serveur | Faire tourner le générateur du contrat sur le serveur (aujourd'hui dans le navigateur). Touche au fichier verrouillé `pdfGenerator.js` : approbation du propriétaire nécessaire. | Élevé : c'est le plus gros lot |
| F2 | Client Firma | Module serveur `api/_firma.js` : création, lecture, téléchargement, vérification de signature des webhooks. Clé dans une variable serveur (jamais `VITE_`). | Faible |
| F3 | Démarrage d'une signature | Point d'entrée serveur protégé (client connecté, dossier validé, contrat pas déjà signé) ; une seule demande active par client. | Moyen |
| F4 | Fenêtre de signature | Remplace la fenêtre actuelle : lien « Lire mon contrat », page Firma intégrée, état « en attente de la seconde signature ». Couvre aussi le point 1.4 de l'audit. | Moyen |
| F5 | Webhook et rattrapage | `api/firma-webhook.js` + contrôle quotidien des demandes non terminées (Firma ne rejoue pas les événements). | Moyen |
| F6 | Archivage | PDF scellé et certificat stockés chez nous, liés à la fiche ; l'ancien bouton de téléchargement sert le PDF scellé. | Faible |
| F7 | Emails | « Contrat signé » avec le PDF joint ; rappel si le client n'a pas signé sous 3 jours. | Faible |
| F8 | Admin | Statut de signature dans la fiche (envoyée, signée par le client, complète, refusée, expirée) ; relance ; file « à contresigner » si D2 = manuel. | Moyen |
| F9 | Anciens contrats | Les contrats déjà signés restent valables et téléchargeables tels quels ; aucun client n'est forcé de resigner (sauf décision D5). | Faible |
| F10 | Tests | Firma simulé strict (refuse les paramètres invalides), parcours complet, webhook falsifié rejeté, double clic, panne de Firma, expiration. Puis essai réel avec la clé de test. | Obligatoire |

Estimation : 4 à 6 jours de travail, dont la moitié pour F1.

## Décisions D1–D6 tranchées (16/12/2026)

- **D1. Niveau** : pas de code par email (OTP) ; `require_otp_verification: false` posé explicitement.
- **D2. Domiciliataire** : sceau d'organisation de l'espace Firma « CASSIN LUDOVIC », en ordre 2 (après le client), appliqué
  automatiquement (sceau par défaut de l'espace, aucun `seal_id`). Clé live sans sceau par défaut : le site refuse de lancer une
  signature (message clair pour l'admin) ; clé test sans sceau : le client signe seul (essais locaux). Le sceau est créé par le
  propriétaire dans le tableau de bord. Pas de file « à contresigner ».
- **D3. Emails de Firma** : tous coupés (`send_signing_email`, `send_finish_email`, `send_expiration_email`,
  `send_cancellation_email` à `false`), jamais de destinataire en copie. Nos emails prennent le relais (« contrat signé » avec
  le PDF scellé joint).
- **D4. Documents** : un seul PDF par signature (contrat + annexes) = 1 crédit.
- **D5. Clients existants** : seuls les clients qui n'ont pas encore signé passent par Firma ; les contrats déjà signés gardent
  leur téléchargement et leur régénération actuels.
- **D6. Compte** : espace dédié « CASSIN LUDOVIC » (français, Europe/Paris, logo). `.env.local` : `FIRMA_API_KEY` = clé test de
  cet espace, `FIRMA_API_KEY_LIVE` (jamais lue par le code), `FIRMA_ADMIN_API_KEY_TEST` (scripts de configuration),
  `FIRMA_WORKSPACE_ID`. Production (Vercel) : `FIRMA_API_KEY` (live), `FIRMA_WEBHOOK_SECRET`, `FIRMA_WORKSPACE_ID`.

## 5. Décisions à prendre avant de commencer (étude du 14/12, tranchées ci-dessus)

- **D1. Niveau** : signature simple avec preuve (suffisant pour la plupart des contrats) ou avancée avec vérification du signataire par code envoyé par email ? La seconde ajoute une étape pour le client.
- **D2. Signature du domiciliataire** : (a) M. Cassin signe chaque contrat à la main (délai, mais vraie signature), ou (b) sceau d'organisation appliqué automatiquement après la signature du client (à confirmer avec Firma : option à activer, et vérifier qu'aucune action manuelle n'est requise).
- **D3. Emails de Firma** : le client signe dans l'espace client ; faut-il en plus l'email d'invitation de Firma ? Recommandation : non, pour ne pas doubler nos emails. À vérifier : la documentation ne dit pas clairement si l'envoi peut être coupé.
- **D4. Documents concernés** : contrat seul, ou contrat et attestation sur l'honneur R123-168 dans le même envoi (un seul document facturé) ? Recommandation : un seul PDF, contrat et annexes.
- **D5. Clients existants** : faire resigner ceux dont le contrat a été signé avec l'ancien système, ou seulement les nouveaux ?
- **D6. Compte Firma** : au nom de qui (société du client), quel email d'expéditeur, logo et nom affichés sur la page de signature.

## 6. Ce qu'il faudra fournir le moment venu

- Une clé API de **test** Firma, déposée dans `.env.local` (jamais dans la conversation), puis la clé de production dans Vercel.
- Le secret de signature des webhooks, dans Vercel.
- L'approbation du fichier verrouillé après F1.
- Les réponses aux décisions D1 à D6.

## 7. Points à vérifier avec Firma avant de coder

Non confirmés par la documentation lue :
1. Le sceau d'organisation s'applique-t-il sans action humaine ?
2. Peut-on créer une demande sans que Firma envoie d'email au signataire ?
3. Origine des coordonnées des champs (haut ou bas de page) et nom exact du champ « paraphe ».
4. Existence d'un point d'accès dédié au journal d'audit, en plus du certificat joint au PDF.
5. Comment distinguer clé de test et clé de production.
6. La page de signature accepte-t-elle l'intégration en iframe depuis notre domaine ?
