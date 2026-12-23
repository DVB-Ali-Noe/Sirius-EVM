import { createHash, generateKeyPairSync } from "node:crypto";
import { mlkemKeyPair } from "../../src/lib/crypto/hybrid-kem";

const mlkemPublicKey = Buffer.from(mlkemKeyPair(new Uint8Array(64).fill(5)).publicKey);

/** Empreinte épinglée par `playwright.config.ts`, comme en production : l'envoi est hybride ou refusé. */
export const MLKEM_PIN = createHash("sha256").update(mlkemPublicKey).digest("hex");

/** Clés d'ingestion d'une enclave simulée : point P-256 non compressé (65 octets) et clé ML-KEM-768 épinglée. */
export function mockIngressKey(origin: string) {
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return {
    version: 1,
    publicKey: publicKey.export({ type: "spki", format: "der" }).subarray(-65).toString("base64url"),
    mlkemPublicKey: mlkemPublicKey.toString("base64url"),
    origin,
  };
}
