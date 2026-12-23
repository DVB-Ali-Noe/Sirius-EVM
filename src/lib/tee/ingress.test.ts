import assert from "node:assert/strict";
import { before, test } from "node:test";
import { mlkemKeyPair } from "@/lib/crypto/hybrid-kem";
import { encryptDatasetForRunner, quantumSafeUploads } from "./ingress-client";
import { datasetIngressKeyFingerprint, datasetIngressMlkemFingerprint, datasetIngressPublicKey, decryptDatasetIngress } from "./ingress";
import { sealDatasetEnvelope } from "./core";
import { MAX_DATASET_BYTES } from "./contract";
import { trainingClockSource } from "./train";
import { AppError } from "@/lib/app-error";
import { MAX_CSV_COLUMNS, MAX_CSV_ROWS } from "@/lib/sirius/metrics";

before(() => {
  process.env.TEE_MODE = "stub";
  process.env.SIRIUS_MASTER_KEY = Buffer.alloc(32, 7).toString("base64");
});

test("le dataset est chiffré dans le navigateur et ouvert uniquement par le runner", async () => {
  const plaintext = Buffer.from("feature,target\n1,2\n2,4\n");
  const envelope = await encryptDatasetForRunner(
    plaintext.buffer.slice(plaintext.byteOffset, plaintext.byteOffset + plaintext.byteLength),
    "dataset-1",
    datasetIngressPublicKey(),
  );

  assert.equal(envelope.ciphertext.includes(plaintext.toString()), false);
  assert.deepEqual(decryptDatasetIngress("dataset-1", envelope), plaintext);
});

test("l’enveloppe est liée à l’identifiant du dataset", async () => {
  const content = new TextEncoder().encode("a,b\n1,2\n").buffer;
  const envelope = await encryptDatasetForRunner(content, "dataset-1", datasetIngressPublicKey());

  assert.throws(() => decryptDatasetIngress("dataset-2", envelope), /Enveloppe dataset invalide/);
});

test("toute altération du ciphertext est rejetée", async () => {
  const content = new TextEncoder().encode("a,b\n1,2\n").buffer;
  const envelope = await encryptDatasetForRunner(content, "dataset-1", datasetIngressPublicKey());
  const last = envelope.ciphertext.at(-1);
  const tampered = { ...envelope, ciphertext: `${envelope.ciphertext.slice(0, -1)}${last === "A" ? "B" : "A"}` };

  assert.throws(() => decryptDatasetIngress("dataset-1", tampered), /Enveloppe dataset invalide/);
});

test("refuse une taille déclarée différente avant tout upload IPFS", async () => {
  const content = new TextEncoder().encode("a,b\n1,2\n");
  const envelope = await encryptDatasetForRunner(content.buffer, "dataset-1", datasetIngressPublicKey());
  await assert.rejects(
    () => sealDatasetEnvelope("dataset-1", envelope, content.byteLength + 1, { modelId: "linear_regression", modelVersion: "1.0.0" }),
    /taille du fichier ne correspond pas/,
  );
});

for (const { name, csv } of [
  {
    name: "colonnes",
    csv: `${Array.from({ length: MAX_CSV_COLUMNS + 1 }, (_, index) => `column${index}`).join(",")}\n`,
  },
  {
    name: "lignes",
    csv: `feature,target\n${"1,2\n".repeat(MAX_CSV_ROWS)}`,
  },
  {
    name: "cellule",
    csv: `feature,target\n${"1".repeat(10_001)},2\n`,
  },
]) {
  test(`une limite CSV de ${name} dans une enveloppe chiffrée renvoie 400 avant IPFS`, async (t) => {
    const upload = t.mock.method(globalThis, "fetch", async () => {
      throw new Error("aucun upload IPFS attendu");
    });
    const content = new TextEncoder().encode(csv);
    const datasetId = `dataset-limit-${name}`;
    const envelope = await encryptDatasetForRunner(content.buffer, datasetId, datasetIngressPublicKey());

    await assert.rejects(
      () => sealDatasetEnvelope(datasetId, envelope, content.byteLength, { modelId: "linear_regression", modelVersion: "1.0.0" }),
      (error: unknown) => {
        assert.ok(error instanceof AppError);
        assert.equal(error.status, 400);
        return true;
      },
    );
    assert.equal(upload.mock.callCount(), 0);
  });
}

test("une exception technique de validation ne devient pas une erreur client", async (t) => {
  const content = new TextEncoder().encode("feature,target\n1,2\n");
  const envelope = await encryptDatasetForRunner(content.buffer, "dataset-technical", datasetIngressPublicKey());
  const failure = new Error("horloge indisponible");
  // Panne injectée dans l'horloge du délai d'entraînement (temps CPU, EXA-05), première lecture
  // de la validation : rien d'autre que cette source n'est modifié.
  const previous = trainingClockSource.threadCpuUsage;
  trainingClockSource.threadCpuUsage = () => { throw failure; };
  t.after(() => { trainingClockSource.threadCpuUsage = previous; });

  await assert.rejects(
    () => sealDatasetEnvelope("dataset-technical", envelope, content.byteLength, { modelId: "linear_regression", modelVersion: "1.0.0" }),
    (error: unknown) => {
      assert.equal(error, failure);
      assert.equal(error instanceof AppError, false);
      return true;
    },
  );
});

test("une clé d’ingestion qui ne correspond pas à l’empreinte épinglée est rejetée", async () => {
  process.env.NEXT_PUBLIC_SIRIUS_INGRESS_KEY_SHA256 = "00".repeat(32);
  try {
    await assert.rejects(
      () => encryptDatasetForRunner(new TextEncoder().encode("a,b\n1,2\n").buffer, "dataset-1", datasetIngressPublicKey()),
      /Clé d’ingestion non authentifiée/,
    );
  } finally {
    delete process.env.NEXT_PUBLIC_SIRIUS_INGRESS_KEY_SHA256;
  }
});

test("un dataset à la limite reste sous 4,5 MB après chiffrement et encodage JSON", async () => {
  const content = new ArrayBuffer(MAX_DATASET_BYTES);
  const envelope = await encryptDatasetForRunner(content, "dataset-max", datasetIngressPublicKey());
  const body = JSON.stringify({ envelope, sizeBytes: MAX_DATASET_BYTES, name: "x".repeat(160),
    modelId: "logistic_regression", modelVersion: "1.0.0", visibility: "PRIVATE" });
  assert.ok(Buffer.byteLength(body) < 4_500_000);
  assert.equal(decryptDatasetIngress("dataset-max", envelope).length, MAX_DATASET_BYTES);
  await assert.rejects(() => encryptDatasetForRunner(new ArrayBuffer(MAX_DATASET_BYTES + 1), "dataset-max", datasetIngressPublicKey()), /Taille/);
});

test("un alias utilise la clé du domaine canonique de son build, jamais celle de l'autre branche", async () => {
  const previousOrigin = process.env.NEXT_PUBLIC_SIRIUS_APP_ORIGIN;
  const previousLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
  process.env.NEXT_PUBLIC_SIRIUS_APP_ORIGIN = "https://sirius-data.tech";
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "https://sirius-evm.vercel.app" } });
  const content = new TextEncoder().encode("a,b\n1,2\n").buffer;
  const key = { ...datasetIngressPublicKey(), origin: "https://sirius-data.tech" };

  try {
    const envelope = await encryptDatasetForRunner(content, "dataset-alias", key);
    assert.deepEqual(decryptDatasetIngress("dataset-alias", envelope), Buffer.from(content));
    await assert.rejects(
      encryptDatasetForRunner(content, "dataset-alias", { ...key, origin: "https://sirius-evm-staging.vercel.app" }),
      /liée à cette origine/,
    );

    delete process.env.NEXT_PUBLIC_SIRIUS_APP_ORIGIN;
    await assert.rejects(encryptDatasetForRunner(content, "dataset-local", key), /liée à cette origine/);
    await encryptDatasetForRunner(content, "dataset-local", { ...key, origin: "https://sirius-evm.vercel.app" });
  } finally {
    if (previousOrigin === undefined) delete process.env.NEXT_PUBLIC_SIRIUS_APP_ORIGIN;
    else process.env.NEXT_PUBLIC_SIRIUS_APP_ORIGIN = previousOrigin;
    if (previousLocation) Object.defineProperty(globalThis, "location", previousLocation);
    else Reflect.deleteProperty(globalThis, "location");
  }
});

/** Enveloppe d'un site qui ne connaît que P-256 : la clé ML-KEM n'est pas transmise. */
const classicalKey = () => {
  const { mlkemPublicKey: _omitted, ...key } = datasetIngressPublicKey();
  void _omitted;
  return key;
};

test("l'enclave hybride produit une enveloppe v2 et ouvre encore la v1", async () => {
  const content = new TextEncoder().encode("a,b\n1,2\n");
  const hybrid = await encryptDatasetForRunner(content.buffer, "dataset-1", datasetIngressPublicKey());
  assert.equal(hybrid.version, 2);
  assert.deepEqual(decryptDatasetIngress("dataset-1", hybrid), Buffer.from(content));
  const classical = await encryptDatasetForRunner(content.buffer, "dataset-1", classicalKey());
  assert.equal(classical.version, 1);
  assert.deepEqual(decryptDatasetIngress("dataset-1", classical), Buffer.from(content));
});

test("les deux secrets comptent : changer ou retirer la part ML-KEM ferme l'enveloppe", async () => {
  const content = new TextEncoder().encode("a,b\n1,2\n").buffer;
  const envelope = await encryptDatasetForRunner(content, "dataset-1", datasetIngressPublicKey());
  const other = await encryptDatasetForRunner(content, "dataset-1", datasetIngressPublicKey());
  assert.ok(envelope.version === 2 && other.version === 2);
  const { mlkemCiphertext, ...classical } = envelope;
  for (const bad of [
    { ...envelope, mlkemCiphertext: other.mlkemCiphertext },
    { ...envelope, ephemeralPublicKey: other.ephemeralPublicKey },
    { ...envelope, mlkemCiphertext: mlkemCiphertext.slice(4) },
    { ...classical, version: 1 as const },
    { ...classical, version: 2 } as unknown as typeof envelope,
    { ...envelope, version: 3 } as unknown as typeof envelope,
  ]) assert.throws(() => decryptDatasetIngress("dataset-1", bad), AppError);
});

test("clé ML-KEM épinglée : exigée et comparée, jamais de retour silencieux à P-256 seul", async () => {
  const content = new TextEncoder().encode("a,b\n1,2\n").buffer;
  const seal = (key: ReturnType<typeof datasetIngressPublicKey>) => encryptDatasetForRunner(content, "dataset-1", key);
  assert.equal(quantumSafeUploads(), false);
  try {
    process.env.NEXT_PUBLIC_SIRIUS_INGRESS_MLKEM_SHA256 = datasetIngressMlkemFingerprint();
    assert.equal(quantumSafeUploads(), true);
    assert.equal((await seal(datasetIngressPublicKey())).version, 2);
    await assert.rejects(seal(classicalKey()), /ne propose pas la clé ML-KEM/);
    const foreign = Buffer.from(mlkemKeyPair(new Uint8Array(64).fill(9)).publicKey).toString("base64url");
    await assert.rejects(seal({ ...datasetIngressPublicKey(), mlkemPublicKey: foreign }), /non authentifiée/);
    process.env.NEXT_PUBLIC_SIRIUS_INGRESS_MLKEM_SHA256 = "abc";
    await assert.rejects(seal(datasetIngressPublicKey()), /Empreinte de clé ML-KEM invalide/);
  } finally {
    delete process.env.NEXT_PUBLIC_SIRIUS_INGRESS_MLKEM_SHA256;
  }
  await assert.rejects(seal({ ...datasetIngressPublicKey(), mlkemPublicKey: "AAAA" }), /Clé ML-KEM invalide/);
});

test("la clé P-256 d'ingestion, déjà épinglée en production, ne change pas avec l'ajout de ML-KEM", () => {
  assert.equal(datasetIngressKeyFingerprint(), "586a00a211a12b3612f59b313a3b4120377159f6b2e1d1d07eb9625706408402");
});
