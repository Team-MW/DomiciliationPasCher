# Audit du 10 décembre 2026 : suivi tâche par tâche

Source : « Modifications à apporter au site domiciliation-pas-cher.com » (David, 17 pages).
Règle de travail : une tâche à la fois, dans l'ordre ci-dessous. Pour chaque tâche : lire toute la chaîne
concernée, couvrir chaque case « À faire », écrire un test qui rejoue le « Comment vérifier »,
`npm run verify` vert, commit. La mise en production se fait par `git push` (fait par le propriétaire du dépôt).

Légende : ✅ fait et commité · 🟡 codé, en attente (voir « Blocages ») · 🔵 en cours · ⬜ à faire · ⛔ exclu

## Blocages actuels

1. **Push** : le commit `b6eac0f` (procuration + paiement « carte d'abord ») attend `git push`.
2. **Essai réel Stripe** à faire après mise en ligne (inscription avec le code test, validation, contrôle du Dashboard).

## Exclus sur demande (14/12/2026)

- ✅ **1.2** Email Clerk en spam : réglé le 14/12/2026 hors code. Les deux CNAME DKIM existaient mais étaient masqués par la sous-zone
  `_domainkey` créée par Infomaniak le 13/08 ; ajoutés dans cette sous-zone, Clerk indique « mail : complete ». Reste le test Gmail / mail-tester.
- 🟦 **1.3 / Question 2** Service de signature électronique : passage à Firma.dev **préparé, non codé** (plan, décisions à prendre et
  points à vérifier dans `PLAN_FIRMA_SIGNATURE.md`). En attente du feu vert.
- ⛔ **4.6** Expéditeur `contact@` au lieu de no-reply (dépend du même chantier d'envoi d'emails ; décision
  du 01/12/2026 : on reste sur Gmail).

## Priorité 1 : ce qui bloque les clients ou le greffe

| # | Point | Tâche | État |
|---|---|---|---|
| T01 | 1.1 | Tunnel : erreurs effacées en direct, email vide « Requis », 4 formats de téléphone, exemples pâles | ✅ `801ffbe`, `09a0ee2` |
| T02 | 1.3 | Attestation : « CASSIN LUDOVIC, SAS, exerçant sous le nom commercial Domiciliation Pas Cher » | ⬜ |
| T03 | 1.3 | Attestation : « durée initiale de 3 mois, renouvelable par tacite reconduction » ; statut réel de la société + SIREN ; « représentant légal » ; vraie civilité ; articles L123-11-2 et R123-166-1 | ⬜ |
| T04 | 1.3 | Contrat : signature du domiciliataire (nom, qualité) sur contrat et attestation ; encart de preuve du client déjà imprimé à vérifier | ⬜ |
| T05 | 1.3 | Contrat : annexe « Attestation sur l'honneur : documents comptables et lieux d'activité » remplie depuis le formulaire | ⬜ |
| T06 | 1.3 | Contrat p. 9 : remise du code promo en clair (« 1er mois offert »), mise en page ; art. 4.2 : retirer SEPA | ⬜ |
| T07 | 1.4 | Fenêtre de signature : lien « Lire mon contrat », case obligatoire « J'ai lu et j'accepte », horodatage enregistré | ⬜ |
| T08 | 1.5 | Procuration : étape « déposer à La Poste », statut « Déposée », relance, PDF (cadre La Poste vide, adresse, signature), formulaire prérempli et validé | ✅ `b6eac0f` |
| T09 | 1.6 | Écran « Choisissez votre formule » : cartes empilées sous ~900 px, vérif à 800 et 375 px | ⬜ |

## Priorité 2 : inscription en 4 étapes, carte sans débit

| # | Tâche | État |
|---|---|---|
| T10 | Stripe : carte enregistrée sans débit (session `setup`), prix annoncé sur la page Stripe | ✅ `b6eac0f` |
| T11 | Validation admin = création de l'abonnement et 1er prélèvement ; carte refusée = dossier en attente + email ; 3-D Secure géré | ✅ `b6eac0f` (36 tests de bout en bout) |
| T12 | Refus admin = carte détachée, 0 € débité, email au client, demande supprimée | ✅ `b6eac0f` |
| T13 | Relances « déposez vos justificatifs » (J+1, J+3, J+7, J+14) + alerte admin « dossier complet à valider » | ✅ `b6eac0f` |
| T14 | Tunnel en 4 écrans : Projet (avec « Je crée ma société », liste des documents, case « J'ai ces documents ») · Coordonnées (nom, prénom, email, téléphone) · Offre (formules + mensuel/annuel, `plan=` conservé) · Paiement | ⬜ |
| T15 | Supprimer l'écran « Adresse » et les fenêtres « C'est compris » | ⬜ (avec T14) |
| T16 | Espace client « Compléter mon dossier » après paiement : naissance, nationalité, adresse, qualité, société, R123-168, justificatifs | ⬜ |
| T17 | Société existante : SIREN obligatoire + Kbis demandé ; création : projet de statuts, pas de SIREN | ⬜ |
| T18 | Qualité préchoisie selon la forme juridique (Président SAS/SASU, Gérant SARL/EURL/SCI) | ⬜ |
| T19 | Relances d'inscription abandonnée à 1 h puis 24 h, reprise à l'étape exacte, désinscription | ⬜ (vérifier l'existant) |
| T20 | Création du compte après paiement : prénom et nom préremplis | ⬜ |
| T21 | Client connecté : bouton « Domicilier une autre société » | ⬜ |
| T22 | Question documents comptables : texte d'aide, jamais « chez Domiciliation Pas Cher », domicile prérempli | ⬜ |
| T23 | Textes du tunnel, de l'accueil (retour Stripe), de l'espace client en attente et de l'admin alignés sur « carte enregistrée, prélèvement à la validation » | ✅ `b6eac0f` (bouton « Enregistrer ma carte · 0 € aujourd'hui ») ; bouton « Enregistrer une autre carte » ajouté dans l'onglet Paiement de l'espace client (contrôle du 14/12) |

## Priorité 3 : espace client

| # | Point | Tâche | État |
|---|---|---|---|
| T24 | 3.1 | Statut unique calculé (paiement en attente, dossier incomplet, en validation, active, action requise) affiché partout | ⬜ |
| T25 | 3.1 | Tableau de bord : étape en cours + un bouton « Continuer » ; écran final « domiciliation active » | ⬜ |
| T26 | 3.1 | Griser « Signer » et « Attestation » avant validation ; statuts/Kbis cohérents ; une seule fenêtre d'info ; pastilles du menu | ⬜ |
| T27 | 3.2 | Mes documents en 3 blocs ; « Reçu, en cours de vérification » ; plusieurs fichiers par document ; documents selon le projet | ⬜ |
| T28 | 3.2 | Retirer doublons (contrat non signé, carte procuration, modèle), « deux étapes », rubrique « MW CREA » | ⬜ |
| T29 | 3.2 | Lieu des documents comptables / lieux d'activité visibles et modifiables (attestation datée, historique, alerte admin, rappel annuel) | ⬜ |
| T30 | 3.3 | « 1er mois offert » sur facture 0 € et page Abonnement ; Essentiel : masquer « Consulter le scan » ; affichage immédiat puis chargement | ⬜ |
| T31 | 3.4 | Salles : bouton désactivé sans date, retirer « Coworking » ; Aide : numéro cliquable ; avis Google après 1er courrier ; titre d'onglet ; accessibilité du menu | ⬜ |
| T32 | 3.5 | Règles de présentation ; mobile : bouton « Menu » + barre fixe 4 pages | ⬜ |

## Priorité 4 : emails automatiques

| # | Point | Tâche | État |
|---|---|---|---|
| T33 | 4.1 | Bienvenue : récapitulatif (formule, prix), pas de redemande de pièces déjà envoyées, pas de « Créer mon accès » si le compte existe | 🟡 texte « carte enregistrée » fait ; récapitulatif ⬜ |
| T34 | 4.2 | Dossier validé : ce qu'il reste à faire, bouton « Signer mon contrat » | ⬜ (montant prélevé déjà ajouté) |
| T35 | 4.3 | Contrat signé : PDF joint, attestation disponible, procuration = étape suivante | ⬜ |
| T36 | 4.4 | Procuration : étapes du dépôt + relance | 🟡 fait avec T08 (PDF joint ⬜) |
| T37 | 4.5 | Nouveau courrier : date sous le type sur mobile | ⬜ |
| T38 | 4.6 | Pied de page : agrément AG/DOM/2026/06, téléphone, adresse | ⬜ (vérifier l'existant) |

## Priorité 5 : site public et référencement

| # | Point | Tâche | État |
|---|---|---|---|
| T39 | 5.1 | Pré-rendu des pages publiques ; titre, description, canonical par page dans le HTML serveur | ⬜ |
| T40 | 5.2 | Vraie page 404 (code 404) | ⬜ |
| T41 | 5.2 | Données structurées LocalBusiness, FAQPage, offres | ⬜ |
| T42 | 5.2 | `/llms.txt` | ⬜ |
| T43 | 5.2 | `/villes` → `/domiciliation-toulouse` + redirection + contenu local | ⬜ |
| T44 | 5.3 | Compteurs écrits en dur, H2 vides, FAQ coupée, contrastes, espace vide, logo | ⬜ |
| T45 | 5.3 | Prix d'appel cohérent | ✅ `b50ef6d`, `d4abbb3` (12,80 € « en paiement annuel » partout) |

## Priorité 6 : espace administrateur

| # | Point | Tâche | État |
|---|---|---|---|
| T46 | 6.1 | Exports impôts / URSSAF (trimestriel, annuel au 1er janvier) | ⬜ |
| T47 | 6.1 | Tâche « Informer le greffe » à la fin de contrat ; alerte courrier non relevé depuis 3 mois | ⬜ |
| T48 | 6.1 | Justificatifs : « Archiver / Remplacer » au lieu de « Supprimer », historique | ⬜ |
| T49 | 6.2 | Documents « Conforme / À refaire » avec motif par email ; « Approuver » seulement si tout est conforme ; dates des pièces ; prix des cartes de demande | ⬜ (badge « justificatifs manquants » déjà renvoyé par le serveur) |
| T50 | 6.3 | Liste « À relancer » (contrats, procurations non signées / non déposées) ; contrôle suspension 15 j + mise en demeure 8 j | ⬜ (statut « déposée » fait avec T08) |
| T51 | 6.4 | Dossier « Test » exclu des statistiques ; mêmes calculs partout ; comparaison de revenu ; anciens noms d'offres ; filtres | ⬜ |
| T52 | 6.5 | Page « Courrier du jour », colis à retirer ; calendrier des salles ; fiche client (doublons, zone dangereuse, libellés) ; rubrique MW CREA et destinataires des alertes | ⬜ |

## Questions de la dernière partie

1. **Attestation avant validation** (question 1) : ⬜ vérifier le blocage côté serveur pour tout compte, y compris créé par l'admin (tâche T53).
2. **Signature électronique** : ⛔ exclu (voir plus haut).
3. **Paiement sans débit** : réponse donnée le 14/12 : enregistrement de carte (SetupIntent), abonnement créé à la validation ; la capture manuelle n'existe pas pour un abonnement. En cours (T10 à T13).
4. **Délais** : à confirmer une fois les blocages levés ; ordre de traitement = ordre de ce fichier.

## Journal

- 12/12 : T45. 13/12 : T01, T08 (codé). 14/12 : T10 à T13 + T23, ce fichier. Vérification : 1 321 tests verts, test navigateur vert ;
  seul le verrou du générateur PDF échoue (blocage 1).
- **Prochaine tâche** : T14/T15 (tunnel en 4 écrans), puis T16 (« Compléter mon dossier » dans l'espace client). Le tunnel garde pour l'instant
  l'écran « Justificatifs » : il sera retiré avec T14 quand l'espace client saura collecter le reste du dossier (T16).
- 14/12 (contrôle complet) : 3 manques trouvés et corrigés (carte de remplacement impossible à enregistrer, alerte d'un 1er paiement
  jamais confirmé, ancien client réactivé marqué « payé » à tort). Nouveau test par les vrais points d'entrée HTTP (`signupCardFirstApi`).
  État : 1 329 tests verts, test navigateur vert, build de production vert ; seul échec = verrou du générateur PDF (blocage 1).
- 14/12 (2e contrôle, conformité API Stripe vérifiée dans les types du SDK) : défaut bloquant corrigé — l'abonnement était créé avec un
  produit « à la volée », refusé par la vraie API ; le prix Stripe est maintenant créé d'abord (comme le changement de formule). Le Stripe
  simulé des tests refuse désormais cette forme. **À faire après mise en ligne : un essai réel avec le code test** (inscription, validation,
  contrôle du prélèvement dans le Dashboard Stripe), car aucun test automatique ne parle au vrai Stripe.
- 14/12 : verrou PDF approuvé par le propriétaire, vérification complète verte, commit `b6eac0f`.
