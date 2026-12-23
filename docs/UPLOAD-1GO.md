# Upload jusqu'à 1 Go, contrats sans perte de datasets, KMS on-chain (conception)

Document de travail de la branche `feat/upload-1go`, 2 novembre 2026. Rien de ce qui suit n'est en production.
Les choix marqués **Décidé** viennent d'Ali ; le reste est **proposé** et attend la relecture de Noé.

## 1. Objectif et décisions

Cible : samedi 7 novembre, sur le mainnet.

| Sujet | Décision |
|---|---|
| Taille visée | **Décidé** : 1 Go par dataset |
| Stockage des morceaux chiffrés | **Décidé** : Cloudflare R2 |
| Outil d'envoi | **Décidé** : le site (glisser-déposer, voie principale pour tous) **et** une CLI (équipes techniques, automatisation), tous deux pour le 7, sur le même code de découpage et de chiffrement |
| Répartition | **Décidé** : Ali porte l'upload, les contrats et la migration ; Noé porte l'API de prédiction (D-28), ses tests et l'expiration de la location |
| Branches | **Décidé** : tout l'upload se fait dans `feat/upload-1go`, testé dans la branche, fusionné dans `staging` seulement quand personne ne l'utilise ; pas de PR pour l'instant |
| Migration | Proposé : une seule migration mainnet le 7, conçue pour être la dernière qui fait perdre des datasets |

## 2. Point de départ (code de `staging`, 727f54b)

| Élément | État | Où |
|---|---|---|
| Envoi | Le navigateur chiffre tout le fichier (ECDH P-256 + AES-GCM vers la clé d'ingestion) et l'envoie en un seul JSON | `src/lib/tee/ingress-client.ts`, `src/app/api/datasets/[id]/upload/route.ts` (délai 30 s) |
| Scellement | L'enclave déchiffre, valide, calcule la racine Merkle du clair (feuilles de 64 Kio), tire une DEK, chiffre en AES-256-GCM, envoie sur IPFS (Pinata), enveloppe la DEK avec la clé maître | `sealDataset` / `sealDatasetEnvelope`, `src/lib/tee/core.ts` |
| Lecture pour entraîner | Tout le fichier rechargé depuis IPFS en mémoire, déchiffré, racine vérifiée | `decryptDataset`, `src/lib/tee/core.ts` |
| Taille max (application) | 3 Mio (limite des 4,5 Mo de Vercel pour le JSON en base64) | `MAX_DATASET_BYTES`, `src/lib/tee/contract.ts` |
| Taille max (contrat) | **16 Mio, constante gravée** | `MAX_SIZE_BYTES`, `contracts/src/SiriusDatasetRegistry.sol` |
| Lignes max | 50 000 | `MAX_CSV_ROWS`, `src/lib/sirius/metrics.ts` |
| Calcul | 200 M d'opérations, 15 s de temps CPU | `src/lib/tee/train.ts` |
| Modèles | Scellés dans le runner et servis par prédiction signée (D-28) | `src/lib/tee/served-models.ts`, `src/runner/handler.ts` |

### Pourquoi chaque migration fait perdre les datasets aujourd'hui

1. **Registre figé** : la limite de taille est une constante ; `mint` n'accepte que le fournisseur (`msg.sender`) ; aucune fonction d'import. Nouveau registre = datasets restés dans l'ancien.
2. **Escrow soudé** : dans `SiriusEscrowV7.sol`, `datasets` (le registre) et `lockAuthorizer` (la clé de l'enclave) sont `immutable`. Nouveau registre ou nouvelle enclave = nouvel escrow.
3. **Clés liées à l'app Phala** : la DEK de chaque dataset (et chaque modèle servi) est enveloppée par la clé maître de l'app. Nouvelle app (KMS on-chain) = l'enclave ne sait plus les lire.

## 3. Architecture visée

```text
Fournisseur (site ou CLI)        Site Sirius (Next)            Cloudflare R2           Enclave (runner Phala)
1. lit la clé d'ingestion  ────────────────────────────────────────────────────────>  publie sa clé, signée KMS
   vérifie la chaîne KMS
2. découpe + chiffre        3. ouvre l'envoi (KYB, quota)
   calcule 2 racines           donne des URL d'envoi
4. envoie les morceaux ──────────────────────────────────> stocke du chiffré
5. clôt l'envoi (manifeste) ──> enregistre, demande le scellement ─────────────────>  relit, déchiffre en flux,
                                                                                       vérifie les 2 racines,
                                                                                       range en colonnes,
                                                                                       ré-enveloppe la clé
6. le fournisseur publie le titre on-chain (2 racines, taille, profil)
7. prêt payé ──> tâche en arrière-plan sur une CVM 8 Go (même app, même clé) ──> modèle scellé (D-28)
```

## 4. Format des morceaux (proposé)

- **Clé d'envoi** : le CLI fait un ECDH P-256 éphémère avec la clé d'ingestion de l'enclave (même schéma que `DatasetIngressEnvelope` v1 : `ephemeralPublicKey`, `salt`), puis HKDF-SHA256 avec l'info `sirius-dataset-upload-v1:<datasetId>:<uploadId>` → clé AES-256 `K`.
- **Version 2, hybride (D-34)** : `K` vient de P-256 **et** ML-KEM-768 ; le manifeste et son enveloppe passent en `version: 2` et portent `mlkemCiphertext`. La version 1 reste lue, son JSON canonique ne change pas.
- **Morceau `i`** : 8 Mio de clair (le dernier plus petit), chiffré AES-256-GCM avec `K`, IV aléatoire de 12 octets, et en données associées (AAD) : `sirius-chunk-v1`, `datasetId`, `uploadId`, `i`, `nombreDeMorceaux`, `tailleClaireDuMorceau`. Un morceau déplacé, retiré ou dupliqué ne se déchiffre pas.
- **Racine du clair** : la même construction qu'aujourd'hui (`buildMerkleTree`, feuilles de 64 Kio) sur tout le fichier. Elle reste le `merkleRoot` du titre ; seule l'enclave peut la recalculer.
- **Racine du chiffré** : Merkle sur le SHA-256 de chaque objet morceau tel que stocké dans R2. Tout le monde peut la vérifier en retéléchargeant les morceaux.
- **Manifeste** (JSON, stocké dans R2 à côté des morceaux) : version, `datasetId`, `uploadId`, enveloppe ECDH, taille claire totale, nombre et taille des morceaux, SHA-256 de chaque morceau, les deux racines. Son SHA-256 remplace le CID IPFS dans `cidHash`.
- **Pas de rechiffrement dans l'enclave** : après vérification, l'enclave enveloppe `K` avec sa clé maître (`wrapKey(K, datasetKeyContext(datasetId))`) ; les morceaux restent tels quels dans R2. Rien de 1 Go n'est renvoyé.

## 5. Stockage R2 (proposé)

- Un bucket privé, aucun accès public. Clé `datasets/<datasetId>/<uploadId>/manifest.json` et `.../chunks/<i>`.
- Envoi en **multipart** R2 via des URL pré-signées courtes (quelques minutes, un morceau chacune), données par le site. Reprise : le CLI demande la liste des morceaux déjà reçus.
- Le site et Cloudflare ne voient que du chiffré. Les identifiants R2 sont des secrets serveur (Vercel) ; le runner lit avec un jeton en lecture seule passé dans sa configuration chiffrée.
- Garde-fous : envoi réservé aux fournisseurs KYB, quota d'octets par fournisseur et par jour, expiration des envois non clos (nettoyage), taille annoncée vérifiée à la clôture.

## 6. Côté fournisseur : site et CLI (décidé : les deux pour le 7)

Un seul module partagé (TypeScript, Web Crypto, utilisable dans le navigateur et dans Node) fait tout le travail : vérification de la clé, découpage, chiffrement, racines, manifeste, envoi et reprise. Le site et la CLI n'en sont que deux interfaces.

Étapes communes :
1. récupérer la clé d'ingestion et **vérifier sa chaîne de signature KMS** (guest-api-v1 de dstack, « Verifying a chain ») ;
2. lire le CSV en flux, morceau par morceau, contrôler le format avec le lecteur strict partagé, calculer la racine du clair ;
3. chiffrer et envoyer chaque morceau vers R2, en parallèle limité ;
4. clore l'envoi et publier le titre.

**Site (voie principale, pour tout le monde)** :
- glisser-déposer du fichier, barre de progression, message « ne fermez pas cette page » ;
- lecture par `File.slice`, quelques morceaux en mémoire à la fois, quelle que soit la taille du fichier ;
- reprise : si la page se ferme, le fournisseur resélectionne le même fichier ; le site vérifie qu'il s'agit du même (taille et empreinte du premier morceau) et n'envoie que les morceaux manquants ;
- sous 3 Mio, le parcours actuel en une seule enveloppe reste disponible.

**CLI (équipes techniques, automatisation)** :
- `sirius upload <fichier.csv> --model <profil>`, connexion par jeton du fournisseur ;
- même reprise, sans page à garder ouverte ; utilisable depuis un serveur ou une tâche planifiée.

## 7. Côté site : routes (proposé)

| Route | Rôle |
|---|---|
| `POST /api/datasets/[id]/uploads` | ouvre un envoi : KYB, quota, taille annoncée, profil ; renvoie `uploadId` |
| `POST /api/datasets/[id]/uploads/[uploadId]/parts` | URL pré-signées pour une liste de morceaux |
| `POST /api/datasets/[id]/uploads/[uploadId]/complete` | vérifie le manifeste et la présence de tous les morceaux, demande le scellement au runner |

Aucune route ne lit de clair ni de clé. Les tables Prisma ajoutées sont additives (envois, morceaux reçus).

## 8. Côté enclave (proposé)

- Nouvelles opérations du runner, **ajoutées** dans `handler.ts` à côté de celles de Noé : `seal-chunked-dataset`, `train-job-start`, `train-job-status`.
- Lecture en flux depuis R2, déchiffrement morceau par morceau, recalcul des deux racines, validation CSV en flux.
- **Stockage en colonnes** : chaque colonne numérique en `Float32Array`, la cible en `Uint8Array` (classification) ou `Float32Array` (régression). Ordre de grandeur : 10 M lignes × 15 colonnes ≈ 600 Mo.
- Les arbres boostés travaillent déjà par histogrammes ; la logistique passe en descente par mini-lots sur les colonnes.

## 9. Entraînement en arrière-plan (proposé)

- Un prêt réglé lance une **tâche** ; l'API renvoie l'état (`queued`, `running`, `done`, `failed`), le site l'affiche.
- Les gros entraînements tournent sur une **CVM `tdx.large` (8 Go) allumée à la demande** sous la même app, donc avec la même clé (testé le 30–31 oct. sur Base KMS) ; elle s'éteint à la fin. Facturation à la minute.
- Limites par taille : 3 Mio et 15 s restent la voie rapide ; au-delà, budget d'opérations et délai relevés pour la voie lourde.
- À la fin, le modèle passe par le scellement de D-28 (`served-models.ts`) : **point de branchement avec Noé**.

## 10. Contrats qui ne perdent plus les datasets (proposé)

### Décision du 4 novembre
Pour le 7 : **registre v6 seul**, et l'escrow v7 actuel redéployé tel quel (même code), lié au v6. L'escrow v8 (registre et autorisateur modifiables par le Safe) ajoute un administrateur à un contrat qui garde l'argent et touche le code de l'escrow côté application : il passe à la semaine suivante, avec la relecture de Noé.

### Registre v6 (fait)
- `maxSizeBytes` réglable par l'admin (le Safe), 16 Mio au déploiement, plafond gravé `MAX_SIZE_CEILING` = 1 Gio ; seuls les mints suivants sont concernés.
- `importTitles(ids)` (admin, lots de 100) recopie à l'identique les titres vivants du registre v5 fixé au constructeur (`previousRegistry`, version vérifiée) : même identifiant, même fournisseur, mêmes empreintes, même date de mint. L'admin déplace des titres, il n'en crée ni n'en modifie aucun. Événement `DatasetImported`, pas `DatasetMinted`.
- Pas de champ `ciphertextRoot` : le `cidHash` d'un envoi en morceaux s'engage sur le manifeste, qui s'engage sur chaque morceau.
- Déploiement : `SIRIUS_PREVIOUS_DATASET_REGISTRY=<v5>` pour `pnpm contracts:deploy:testnet` ; puis `pnpm contracts:dataset-admin prepare-max-size` (`SIRIUS_DATASET_MAX_SIZE_BYTES`) et `prepare-import` (`SIRIUS_DATASET_IMPORT_IDS`) impriment les lots Safe, vérifiés avant signature. Ensuite `SIRIUS_CHUNKED_MAX_BYTES` du site suit `maxSizeBytes`.
- À traiter à la migration (étape 9) : rattacher en base les datasets importés au nouveau registre (pas de transaction de mint propre) ; prêts en cours sur l'ancien escrow à clore avant la bascule ; un titre importé n'est plus protégé par les prêts actifs de l'ancien escrow au moment d'une destruction.

### Plan initial (v6)
- `maxSizeBytes` devient un réglage modifiable par l'admin (le Safe), sous un plafond gravé (par exemple 10 Gio).
- Nouveau champ `ciphertextRoot` à côté de `merkleRoot`.
- `importTitle(...)`, **réservé au Safe**, recopie un titre de l'ancien registre (même fournisseur, mêmes empreintes) ; un événement par import.

### Escrow v8
- `datasets` et `lockAuthorizer` ne sont plus `immutable` : changement **proposé par le Safe, exécutable après 48 h**, avec événements `…Proposed` et `…Changed`.
- À vérifier : qu'un prêt verrouillé garde l'autorisateur et le registre de son verrouillage (stockés dans le prêt), pour qu'un changement n'affecte pas les prêts en cours.

Ces changements touchent des contrats qui tiennent de l'argent : tests Hardhat complets, déploiement testnet, relecture de Noé avant le mainnet.

## 11. KMS on-chain sur Base et passage de clés (proposé)

- Nouvelle app Phala en KMS on-chain **Base**, propriétaire = un Safe sur Base avec les mêmes signataires que le Safe Robinhood.
- **Passage de clés** : une opération de l'ancien runner rechiffre, pour la nouvelle enclave, la DEK de chaque dataset et la clé de chaque modèle servi.
  - L'ancien runner ne répond que si la cible prouve son identité : quote TDX valide, compose hash égal à celui épinglé dans sa configuration, clé signée par le KMS on-chain de l'app attendue.
  - Les fichiers (IPFS, R2) ne bougent pas.
- Les paiements et les titres restent sur Robinhood Chain ; seul le contrôle des mises à jour de l'enclave vit sur Base.

## 12. API de prédiction (Noé)

- Déjà sur `staging` : PR #129, décision D-28.
- À ajouter pour le 7 : **expiration de la location** (fin d'accès à la date louée) et **sauvegarde chiffrée des modèles** hors du disque de la CVM.
- Point commun avec l'upload : scellement du modèle à la fin d'une tâche en arrière-plan.

## 13. Règles anti-conflit

- Ali travaille seulement dans `feat/upload-1go` ; `staging` y est fusionné chaque matin.
- `src/runner/handler.ts` est le seul fichier partagé : on **ajoute** des opérations, on ne modifie pas celles de Noé.
- Les contrats ne sont touchés que dans cette branche.
- Fusion dans `staging` quand personne ne l'utilise ; tests sur la CVM de staging (testnet).

## 14. Planning

| Jour | Ali (+ Claude) | Noé | Actions manuelles d'Ali |
|---|---|---|---|
| Lun. 2 | Ce document ; format des morceaux | Relit ce document ; expiration | Compte Cloudflare + bucket R2 ; Safe sur Base |
| Mar. 3 | Module partagé + routes du site + envoi par le site + CLI | Expiration + sauvegarde des modèles | Secrets R2 dans Vercel staging |
| Mer. 4 | Lecture en flux, vérification, colonnes | Tests API | — |
| Jeu. 5 | Tâches en arrière-plan + CVM 8 Go ; registre v6 et escrow v8 avec tests | Branchement avec l'upload | Rallumer la CVM de staging |
| Ven. 6 | Test de bout en bout sur staging avec un fichier de 1 Go ; passage de clés testé | Tests de bout en bout | **Go / no-go mainnet** |
| Sam. 7 | Migration mainnet : contrats, nouvelle app KMS, passage de clés, import | API en production | Signatures Safe, variables Vercel, annonces |

## 15. Risques et plan B

- Environ 12 à 14 jours de travail sur 6 jours : tout doit s'enchaîner.
- La migration mainnet ne se fait que si tout a marché sur staging le vendredi.
- **Plan B** : le 7, seule l'API de Noé passe en production ; l'upload et la migration suivent la semaine d'après.

## 16. Avancement (branche `feat/upload-1go`)

| Étape | État | Où |
|---|---|---|
| Format des morceaux, manifeste, racines | Fait, testé | `src/lib/upload/chunked.ts` |
| Lecteur CSV en flux, validation identique aux petits fichiers | Fait, testé | `src/lib/upload/csv-stream.ts`, `src/lib/tee/chunked-validation.ts` |
| Scellement dans l'enclave depuis R2 | Fait, testé en réel (25 Mio, 700 000 lignes, 5,2 s) | `sealChunkedDataset` (`src/lib/tee/core.ts`), `src/lib/storage/r2.ts` |
| Routes du site, table `DatasetUpload`, opérations du runner | Fait, testé | ci-dessous |
| Envoi par le site et CLI | Fait, **testé en réel les 6-7 nov.** sur un environnement séparé : 1 Go en 4 min 08 s (site), environ 5 min (CLI) ; la CSP bloquait l'envoi navigateur vers R2, corrigé (`aad68d8`) | `src/lib/upload/chunked-transfer.ts`, formulaire `datasets/new`, `scripts/sirius-upload.ts`, `src/lib/storage/r2-origin.ts` |
| Parcours complet sur le gros dataset | Testé en réel : prêt, entraînement sur échantillon, prédictions, prolongations, retrait, redémarrage de la CVM ; détails dans `docs/STAGING-1GO.md` (répétition des 6 et 7 nov.) | — |
| Reaper : lecture des événements d'escrow | Corrigé (`157d62a`) : par fenêtres de 10 000 blocs, sinon refusée par Alchemy et prêts réglés tard jamais clos ; bug aussi présent sur `main` | `src/lib/evm/log-window.ts`, `src/lib/evm/escrow.ts` |
| Entraînement des gros fichiers | **Décidé (4 nov.)** : sur un échantillon pour le 7, testé en réel (R2) ; entraînement complet en arrière-plan la semaine suivante, avec Noé | `src/lib/tee/chunked-sample.ts` |
| Registre v6 | Fait, testé (Hardhat + scripts sur nœud local) ; **escrow v8 reporté** (décidé le 4 nov.) | `contracts/src/SiriusDatasetRegistry.sol`, `contracts:dataset-admin` |

**Routes** (toutes authentifiées, réservées au fournisseur du brouillon) :

| Route | Rôle |
|---|---|
| `POST /api/datasets` avec `transfer: "chunked"` | brouillon d'un gros fichier (jusqu'à `SIRIUS_CHUNKED_MAX_BYTES`, 16 Mio par défaut tant que le registre v5 reste en place, 1 Gio au plus) |
| `POST /api/datasets/[id]/uploads` | ouvre ou reprend l'envoi : `uploadId`, découpage, clé d'ingestion |
| `POST …/uploads/[uploadId]/parts` | URL d'envoi de 15 min, **taille du morceau signée** (R2 refuse un autre corps : vérifié en réel) |
| `GET …/uploads/[uploadId]` | morceaux déjà reçus (reprise), puis suivi du scellement ; pose la référence, la clé et le reçu sur le brouillon |
| `POST …/uploads/[uploadId]/complete` | grant du fournisseur + manifeste ; vérifie chaque morceau, écrit le manifeste, lance le scellement (202) |
| `DELETE …/uploads/[uploadId]` | abandon, morceaux supprimés |

**Runner** (opérations ajoutées, rien de modifié dans les autres) :
- `seal-chunked-dataset` : grant `seal-chunked-dataset` dont l'intention porte l'empreinte du manifeste ; le scellement tourne **en arrière-plan** (relire 1 Gio dépasse les 65 s d'une requête du runner), un seul à la fois ; budget par tentative, un stockage injoignable rend la réservation.
- `seal-chunked-status` : lecture de l'état, gratuite (comme la clé d'ingestion).
- Le runner lit R2 avec ses propres variables `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET` (jeton en lecture seule) : à ajouter à la configuration de la CVM avant le test sur staging.
- L'instance de démonstration Phala refuse ces opérations.

**Site** : au-delà de 3 Mo, et si l'instance l'autorise (R2 configuré, `SIRIUS_CHUNKED_MAX_BYTES`), le formulaire lit le fichier par tranches (mêmes refus que pour un petit fichier, sauf le budget de calcul et les classes des arbres, vérifiés à l'entraînement), affiche la racine de Merkle comme empreinte, puis chiffre et envoie les morceaux (3 en parallèle, reprises sur erreur, avancement en %). Le navigateur demande confirmation avant de fermer la page pendant l'envoi. Une page rechargée renvoie tout : la clé d'envoi ne quitte pas la mémoire. Un envoi interrompu pendant l'envoi des morceaux est abandonné (place d'envoi libérée, morceaux supprimés ; ses octets restent comptés dans le quota du jour). À la clôture et pendant le suivi (site et CLI, même module), une panne passagère — autre scellement en cours, runner saturé, 5xx, coupure réseau, scellement rouvert par le site — relance la clôture avec un grant neuf et le manifeste gardé en mémoire, sans renvoyer de morceau : 8 essais au plus, attente doublée de 5 s à 1 min (environ 4 min). Seul un refus (4xx, fichier refusé par l'enclave) abandonne l'envoi ; essais épuisés, l'envoi reste ouvert et le reaper le nettoie à son échéance.

**CLI** : `SIRIUS_URL=… SIRIUS_PRIVATE_KEY=0x… SIRIUS_INGRESS_KEY_SHA256=… pnpm upload:cli data.csv --name "…" --category Finance --price 10 [--model …]`. Même code que le site ; connexion par signature du wallet (clé de session déléguée, comme le navigateur) ; l'empreinte de la clé d'ingestion est obligatoire hors localhost ; `SIRIUS_INGRESS_MLKEM_SHA256` épingle en plus la clé ML-KEM (envoi hybride ou refusé). Le titre on-chain se publie ensuite depuis le site.

**Entraînement (échantillon)** : relire 1 Gio dépasse les 65 s d'une requête du runner. En attendant l'entraînement complet en arrière-plan, un gros dataset s'entraîne dans le parcours actuel (prêt et self-train, mêmes limites que les petits fichiers : 3 Mio, 49 999 lignes) sur un échantillon déterministe : des lignes entières prises dans des morceaux répartis sur tout le fichier (8 morceaux de 8 Mio), le fichier entier s'il tient dans les limites, le début du fichier s'il contient des retours à la ligne entre guillemets. Chaque morceau lu est vérifié contre le manifeste scellé (empreinte, puis AES-GCM). Le nombre de lignes utilisées figure dans les métriques du modèle (`n`) ; la fiche marketplace l'annonce. Les 3 Mio se comptent en octets UTF-8, en-tête et retours à la ligne compris (corrigé le 8 nov. : compté en caractères, l'échantillon d'un CSV accentué dépassait 3 Mio et chaque entraînement échouait en 413). **Code du runner : nouvelle image requise avant d'ouvrir le 1 Go sur un environnement.**

**Restes connus** : un scellement n'est finalisé que si quelqu'un suit l'envoi (page ouverte ou CLI) ; un runner redémarré oublie ses scellements en cours (le fournisseur relance la clôture, sans renvoyer ses morceaux) ; la CLI ne reprend pas un envoi interrompu. Corrigé le 7 nov. (`5ca865e`) : les envois expirés (onglet fermé, CLI coupée) sont nettoyés par le reaper s'il a `R2_*` dans son environnement ; le formulaire annonce la vraie taille maximale.

**Nettoyage de R2 (audit du 8 nov., migration `20261109000000_dataset_upload_purge`)** : un envoi ne disparaît plus avec son brouillon (clé étrangère RESTRICT au lieu de CASCADE). Le reaper supprime les morceaux de tout envoi ouvert échu, de tout scellement bloqué (plus de 45 min, délai de suivi du module d'envoi compris : un scellement en cours garde ses morceaux) et de tout envoi abandonné ou refusé — même déjà nettoyé, pour reprendre une suppression ratée ou effacer un `PUT` arrivé après —, toujours 15 min après l'expiration des dernières URL signées. Il passe d'abord l'envoi en ABORTED s'il n'a pas changé entre-temps (un scellement fini ensuite ne pose plus rien sur le brouillon), supprime ses morceaux, puis le marque `purgedAt` ; un échec est repris à une passe suivante. Un brouillon abandonné n'est supprimé qu'une fois ses envois purgés et sortis de la fenêtre de 24 h du quota : boucler « ouvrir, envoyer, abandonner » ne remet plus le quota journalier à zéro. Supprimer un dataset envoyé en morceaux efface ses morceaux et son manifeste de R2 au lieu d'un unpin IPFS sans effet : sans le manifeste (clé éphémère, sel), la clé d'envoi ne se recalcule plus, la clé enveloppée effacée suffit de nouveau ; le reaper reprend un échec. Les quotas d'ouverture (2 envois en cours, 5 Gio par jour) sont contrôlés dans une transaction sérialisable.

**Fusionné dans `staging` le 7 nov. 2026 (PR #143).** Sur staging, la démo Phala refuse encore les gros envois et `R2_*` ne sont qu'en Preview : l'activation du 1 Go se fera avec la migration mainnet (nouveaux contrats) ou après une décision sur la démo. Bilan et relais : `docs/STAGING-1GO.md` (répétition des 6 et 7 novembre).

## 17. Questions ouvertes

1. Phala (mail à Wenfeng du 2 nov.) : migration d'une app de Cloud KMS vers Onchain KMS ; récupération du volume si le nœud tombe ; taille et délai maximum d'une requête via la passerelle.
2. Taille de morceau définitive (8 Mio proposés) selon la réponse sur la passerelle.
3. Prix de location et durée par défaut de l'expiration (Noé).
4. Faut-il garder IPFS en copie des morceaux chiffrés, en plus de R2 ?
