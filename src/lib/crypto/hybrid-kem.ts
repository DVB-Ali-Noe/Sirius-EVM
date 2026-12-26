/**
 * Échange de clé hybride P-256 + ML-KEM-768 (FIPS 203) vers la clé d'ingestion de l'enclave.
 *
 * Il faut casser les deux pour retrouver le secret : une copie des données chiffrées gardée
 * aujourd'hui ne s'ouvre pas demain avec un ordinateur quantique qui casserait P-256 seul, et un
 * défaut de ML-KEM ou de sa bibliothèque laisse la protection P-256 d'origine.
 *
 * Même code dans le navigateur, la CLI et l'enclave. La bibliothèque n'a pas d'audit indépendant et
 * ne garantit pas un temps constant : elle ne remplace jamais P-256, elle s'y ajoute.
 */
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";

export const P256_PUBLIC_KEY_BYTES = 65;
export const MLKEM768_PUBLIC_KEY_BYTES = 1184;
export const MLKEM768_CIPHERTEXT_BYTES = 1088;
export const MLKEM768_SEED_BYTES = 64;
const SHARED_SECRET_BYTES = 32;
const LABEL = new TextEncoder().encode("sirius-hybrid-p256-mlkem768-v1");

/** Clés publiques de l'enclave. `mlkem768` absente : enclave antérieure à l'échange hybride. */
export interface IngressRecipient {
  p256: Uint8Array<ArrayBuffer>;
  mlkem768: Uint8Array<ArrayBuffer> | null;
}

export interface HybridTranscript {
  mlkemSharedSecret: Uint8Array;
  p256SharedSecret: Uint8Array;
  mlkemCiphertext: Uint8Array;
  mlkemPublicKey: Uint8Array;
  ephemeralPublicKey: Uint8Array;
  p256PublicKey: Uint8Array;
}

/**
 * Entrée du SHA-256 qui donne le secret hybride de 32 octets, ensuite passé au HKDF existant. Les
 * clés publiques et le chiffré ML-KEM y sont liés : changer l'un d'eux change la clé. Tous les
 * champs ont une longueur fixe, vérifiée ici : aucun autre découpage ne donne les mêmes octets.
 */
export function hybridSecretInput(transcript: HybridTranscript): Uint8Array<ArrayBuffer> {
  const parts: [Uint8Array, number][] = [
    [LABEL, LABEL.length],
    [transcript.mlkemSharedSecret, SHARED_SECRET_BYTES],
    [transcript.p256SharedSecret, SHARED_SECRET_BYTES],
    [transcript.mlkemCiphertext, MLKEM768_CIPHERTEXT_BYTES],
    [transcript.mlkemPublicKey, MLKEM768_PUBLIC_KEY_BYTES],
    [transcript.ephemeralPublicKey, P256_PUBLIC_KEY_BYTES],
    [transcript.p256PublicKey, P256_PUBLIC_KEY_BYTES],
  ];
  const joined = new Uint8Array(parts.reduce((sum, [, length]) => sum + length, 0));
  let offset = 0;
  for (const [bytes, length] of parts) {
    if (bytes.length !== length) throw new Error("Échange de clé hybride invalide");
    joined.set(bytes, offset);
    offset += length;
  }
  return joined;
}

/** Paire ML-KEM-768 déterministe : la graine de 64 octets (d ‖ z) vient de la master key de l'enclave. */
export function mlkemKeyPair(seed: Uint8Array): { publicKey: Uint8Array<ArrayBuffer>; secretKey: Uint8Array<ArrayBuffer> } {
  if (seed.length !== MLKEM768_SEED_BYTES) throw new Error("Graine ML-KEM invalide");
  return ml_kem768.keygen(seed);
}

/** Un chiffré qui ne vise pas cette clé donne un autre secret, sans erreur : AES-GCM le refuse ensuite. */
export function mlkemDecapsulate(ciphertext: Uint8Array, secretKey: Uint8Array): Uint8Array<ArrayBuffer> {
  return ml_kem768.decapsulate(ciphertext, secretKey);
}

/**
 * Côté expéditeur (Web Crypto) : secret partagé de 32 octets pour le HKDF, et ce qu'il faut
 * transmettre. Sans clé ML-KEM, c'est l'ECDH P-256 seul d'origine (`mlkemCiphertext` absent) ; décider
 * si ce repli est permis revient à `verifyIngressKey`, qui le refuse dès que la clé est épinglée.
 */
export async function encapsulateToIngress(recipient: IngressRecipient): Promise<{
  sharedSecret: Uint8Array<ArrayBuffer>;
  ephemeralPublicKey: Uint8Array<ArrayBuffer>;
  mlkemCiphertext: Uint8Array<ArrayBuffer> | null;
}> {
  if (recipient.p256.length !== P256_PUBLIC_KEY_BYTES || recipient.p256[0] !== 4) throw new Error("Clé d'ingestion invalide");
  const curve = { name: "ECDH", namedCurve: "P-256" } as const;
  const publicKey = await crypto.subtle.importKey("raw", recipient.p256, curve, false, []);
  const ephemeral = await crypto.subtle.generateKey(curve, false, ["deriveBits"]);
  const p256SharedSecret = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: publicKey }, ephemeral.privateKey, 256));
  const ephemeralPublicKey = new Uint8Array(await crypto.subtle.exportKey("raw", ephemeral.publicKey));
  if (!recipient.mlkem768) return { sharedSecret: p256SharedSecret, ephemeralPublicKey, mlkemCiphertext: null };

  const { cipherText, sharedSecret: mlkemSharedSecret } = ml_kem768.encapsulate(recipient.mlkem768);
  const input = hybridSecretInput({
    mlkemSharedSecret, p256SharedSecret, mlkemCiphertext: cipherText, mlkemPublicKey: recipient.mlkem768,
    ephemeralPublicKey, p256PublicKey: recipient.p256,
  });
  const sharedSecret = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
  for (const secret of [input, mlkemSharedSecret, p256SharedSecret]) secret.fill(0);
  return { sharedSecret, ephemeralPublicKey, mlkemCiphertext: cipherText };
}
