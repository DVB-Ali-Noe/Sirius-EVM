import "server-only";
import { createDecipheriv, createECDH, createHash, hkdfSync } from "node:crypto";
import { AppError } from "@/lib/app-error";
import { deriveKey, getMasterKey } from "@/lib/crypto/encryption";
import { MLKEM768_CIPHERTEXT_BYTES, hybridSecretInput, mlkemDecapsulate, mlkemKeyPair } from "@/lib/crypto/hybrid-kem";
import {
  API_KEY_ID_PATTERN,
  API_KEY_INGRESS_INFO_PREFIX,
  API_KEY_SECRET_BYTES,
  DATASET_INGRESS_INFO_PREFIX,
  MAX_DATASET_BYTES,
  exactIngressEnvelope,
  type ApiKeySecretEnvelope,
  type DatasetIngressEnvelope,
  type DatasetIngressKey,
} from "./contract";
import { UPLOAD_KEY_INFO_PREFIX, type UploadKeyEnvelope } from "@/lib/upload/chunked";

const P256_ORDER = BigInt("0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551");
const ONE = BigInt(1);
const AUTH_TAG_BYTES = 16;
const MAX_CIPHERTEXT_BYTES = MAX_DATASET_BYTES + AUTH_TAG_BYTES;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

function ingressEcdh() {
  const seed = deriveKey(getMasterKey(), "dataset-ingress:ecdh-p256:v1");
  const scalar = (BigInt(`0x${seed.toString("hex")}`) % (P256_ORDER - ONE)) + ONE;
  const privateKey = Buffer.from(scalar.toString(16).padStart(64, "0"), "hex");
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(privateKey);
  return ecdh;
}

/** Paire ML-KEM-768 d'ingestion : contextes propres, la clé P-256 et son empreinte épinglée ne changent pas. */
function ingressMlkem() {
  const masterKey = getMasterKey();
  const seed = Buffer.concat([
    deriveKey(masterKey, "dataset-ingress:ml-kem-768:d:v1"),
    deriveKey(masterKey, "dataset-ingress:ml-kem-768:z:v1"),
  ]);
  try {
    return mlkemKeyPair(seed);
  } finally {
    seed.fill(0);
  }
}

/**
 * Secret de 32 octets passé au HKDF : ECDH P-256 seul (version 1, `mlkemCiphertext` absent) ou
 * hybride (version 2). Lève si la clé éphémère est invalide.
 */
function ingressSharedSecret(ephemeralPublicKey: Buffer, mlkemCiphertext: Buffer | null): Buffer {
  const ecdh = ingressEcdh();
  const p256SharedSecret = ecdh.computeSecret(ephemeralPublicKey);
  if (!mlkemCiphertext) return p256SharedSecret;
  const { publicKey, secretKey } = ingressMlkem();
  const mlkemSharedSecret = mlkemDecapsulate(mlkemCiphertext, secretKey);
  const input = hybridSecretInput({
    mlkemSharedSecret, p256SharedSecret, mlkemCiphertext, mlkemPublicKey: publicKey,
    ephemeralPublicKey, p256PublicKey: ecdh.getPublicKey(undefined, "uncompressed"),
  });
  const sharedSecret = createHash("sha256").update(input).digest();
  for (const secret of [secretKey, mlkemSharedSecret, p256SharedSecret, input]) secret.fill(0);
  return sharedSecret;
}

function decodeMlkemCiphertext(envelope: { version: 1 } | { version: 2; mlkemCiphertext: string }): Buffer | null {
  return envelope.version === 2
    ? decodeField(envelope.mlkemCiphertext, "Chiffré ML-KEM", MLKEM768_CIPHERTEXT_BYTES, MLKEM768_CIPHERTEXT_BYTES)
    : null;
}

function decodeField(value: unknown, name: string, maxBytes: number, exactBytes?: number): Buffer {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > Math.ceil((maxBytes * 4) / 3) + 4 ||
    !BASE64URL_RE.test(value)
  ) {
    throw new AppError(`${name} invalide`, 400);
  }
  const decoded = Buffer.from(value, "base64url");
  if (decoded.length > maxBytes || (exactBytes !== undefined && decoded.length !== exactBytes)) {
    throw new AppError(`${name} invalide`, 400);
  }
  return decoded;
}

export function datasetIngressPublicKey(): DatasetIngressKey {
  const origin = process.env.SIRIUS_APP_ORIGIN?.trim();
  if (process.env.NODE_ENV === "production" && !origin) {
    throw new Error("SIRIUS_APP_ORIGIN obligatoire en production");
  }
  return {
    version: 1,
    publicKey: cachedIngressPublicKeys().publicKey,
    mlkemPublicKey: cachedIngressPublicKeys().mlkemPublicKey,
    origin: origin ?? "http://localhost:3000",
  };
}

/**
 * Les clés publiques d'ingestion ne dépendent que de la master key : elles sont dérivées une fois
 * (HKDF, multiplication scalaire P-256, génération ML-KEM) puis resservies, au lieu d'être recalculée à
 * chaque appel gratuit `dataset-ingress-key` (audit ROB-08). Le cache est indexé par l'empreinte de
 * la master key, jamais par la clé elle-même : une autre master key (tests, simulateur) le renouvelle.
 */
let ingressPublicKeyCache: { masterKeySha256: string; publicKey: string; mlkemPublicKey: string } | null = null;

function cachedIngressPublicKeys(): { publicKey: string; mlkemPublicKey: string } {
  const masterKeySha256 = createHash("sha256").update(getMasterKey()).digest("hex");
  if (ingressPublicKeyCache?.masterKeySha256 !== masterKeySha256) {
    const mlkem = ingressMlkem();
    mlkem.secretKey.fill(0);
    ingressPublicKeyCache = {
      masterKeySha256,
      publicKey: ingressEcdh().getPublicKey(undefined, "uncompressed").toString("base64url"),
      mlkemPublicKey: Buffer.from(mlkem.publicKey).toString("base64url"),
    };
  }
  return ingressPublicKeyCache;
}

export function datasetIngressKeyFingerprint(): string {
  const publicKey = Buffer.from(datasetIngressPublicKey().publicKey, "base64url");
  return createHash("sha256").update(publicKey).digest("hex");
}

/** Empreinte de la clé ML-KEM d'ingestion, annoncée dans l'évidence RA-TLS puis épinglée dans le site. */
export function datasetIngressMlkemFingerprint(): string {
  return createHash("sha256").update(Buffer.from(cachedIngressPublicKeys().mlkemPublicKey, "base64url")).digest("hex");
}

export function decryptDatasetIngress(datasetId: string, envelope: DatasetIngressEnvelope): Buffer {
  if (!envelope || (envelope.version !== 1 && envelope.version !== 2)) throw new AppError("Enveloppe dataset incompatible", 400);

  const ephemeralPublicKey = decodeField(envelope.ephemeralPublicKey, "Clé éphémère", 65, 65);
  const salt = decodeField(envelope.salt, "Sel", 16, 16);
  const iv = decodeField(envelope.iv, "IV", 12, 12);
  const sealed = decodeField(envelope.ciphertext, "Dataset chiffré", MAX_CIPHERTEXT_BYTES);
  const mlkemCiphertext = decodeMlkemCiphertext(envelope);
  if (sealed.length <= AUTH_TAG_BYTES) throw new AppError("Dataset chiffré vide", 400);

  try {
    return openIngressCiphertext(ephemeralPublicKey, mlkemCiphertext, salt, iv, sealed, `${DATASET_INGRESS_INFO_PREFIX}${datasetId}`, datasetId);
  } catch {
    throw new AppError("Enveloppe dataset invalide", 400);
  }
}

/** Échange de clé avec la clé d'ingestion, HKDF-SHA256 (`info`), puis AES-256-GCM authentifié sur `aad`. Lève si invalide. */
function openIngressCiphertext(ephemeralPublicKey: Buffer, mlkemCiphertext: Buffer | null, salt: Buffer, iv: Buffer, sealed: Buffer, info: string, aad: string): Buffer {
  const sharedSecret = ingressSharedSecret(ephemeralPublicKey, mlkemCiphertext);
  const key = Buffer.from(hkdfSync("sha256", sharedSecret, salt, Buffer.from(info), 32));
  const ciphertext = sealed.subarray(0, -AUTH_TAG_BYTES);
  const tag = sealed.subarray(-AUTH_TAG_BYTES);
  const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: AUTH_TAG_BYTES });
  decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

/**
 * Empreinte SHA-256 hexadécimale du JSON canonique de l'enveloppe (clés dans l'ordre
 * d'`INGRESS_ENVELOPE_FIELDS`), signée par le wallet dans le grant
 * `register-api-key` : même calcul que `apiKeyEnvelopeSha256` côté navigateur.
 */
export function apiKeyEnvelopeDigest(envelope: ApiKeySecretEnvelope): string {
  return createHash("sha256").update(JSON.stringify(parseApiKeyEnvelope(envelope))).digest("hex");
}

/** Enveloppe reçue du navigateur : champs exacts de sa version, rien d'autre (empreinte signée dans le grant). */
export function parseApiKeyEnvelope(value: unknown): ApiKeySecretEnvelope {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new AppError("Enveloppe de clé API manquante", 400);
  const envelope = exactIngressEnvelope(value);
  if (!envelope) throw new AppError("Enveloppe de clé API incompatible", 400);
  return envelope;
}

/**
 * Secret d'une clé API (32 octets bruts), chiffré par le navigateur pour l'enclave avec la clé
 * d'ingestion : HKDF info `sirius-api-key-v1:<keyId>`, AAD = `keyId`. Il ne quitte le runner que
 * scellé sous la master key (api-keys.ts).
 */
export function decryptApiKeySecret(keyId: string, envelope: ApiKeySecretEnvelope): Buffer {
  if (!API_KEY_ID_PATTERN.test(keyId)) throw new AppError("Identifiant de clé API invalide", 400);
  const parsed = parseApiKeyEnvelope(envelope);
  const ephemeralPublicKey = decodeField(parsed.ephemeralPublicKey, "Clé éphémère", 65, 65);
  const salt = decodeField(parsed.salt, "Sel", 16, 16);
  const iv = decodeField(parsed.iv, "IV", 12, 12);
  const sealed = decodeField(parsed.ciphertext, "Secret chiffré", API_KEY_SECRET_BYTES + AUTH_TAG_BYTES, API_KEY_SECRET_BYTES + AUTH_TAG_BYTES);
  const mlkemCiphertext = decodeMlkemCiphertext(parsed);
  try {
    return openIngressCiphertext(ephemeralPublicKey, mlkemCiphertext, salt, iv, sealed, `${API_KEY_INGRESS_INFO_PREFIX}${keyId}`, keyId);
  } catch {
    throw new AppError("Enveloppe de clé API invalide", 400);
  }
}

/**
 * Clé d'un envoi en morceaux (`@/lib/upload/chunked`), recalculée dans l'enclave : même échange
 * de clé que l'enveloppe de même version, puis le HKDF de `uploadKeyFromSharedSecret`. Renvoyée
 * brute pour être enveloppée par la master key au scellement ; elle ne quitte jamais le runner.
 */
export function deriveUploadKey(
  ids: { datasetId: string; uploadId: string },
  key: UploadKeyEnvelope,
): Buffer {
  const ephemeralPublicKey = decodeField(key.ephemeralPublicKey, "Clé éphémère", 65, 65);
  const salt = decodeField(key.salt, "Sel", 16, 16);
  const mlkemCiphertext = decodeMlkemCiphertext(key);
  let sharedSecret: Buffer;
  try {
    sharedSecret = ingressSharedSecret(ephemeralPublicKey, mlkemCiphertext);
  } catch {
    throw new AppError("Clé d'envoi invalide", 400);
  }
  return Buffer.from(
    hkdfSync("sha256", sharedSecret, salt, Buffer.from(`${UPLOAD_KEY_INFO_PREFIX}${ids.datasetId}:${ids.uploadId}`), 32),
  );
}
