import "server-only";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { getEnclaveTlsIdentity, initEnclave } from "@/lib/tee/dstack";
import { AppError } from "@/lib/app-error";
import { RunnerFinalityPending } from "@/lib/runner/failure-policy";
import {
  preflightRunnerCapability,
  runnerCapabilityMatchesScope,
  type RunnerOperation,
} from "@/lib/runner/capability";
import { checkRunnerReplay, consumeRunnerReplay } from "@/lib/runner/replay";
import { runnerSettlementAddress } from "@/lib/evm/escrow";
import { datasetIngressKeyFingerprint, datasetIngressMlkemFingerprint } from "@/lib/tee/ingress";
import type { RunnerRaTlsEvidence } from "@/lib/tee/types";
import { handleRunnerOp, scopeForRunnerOp } from "./handler";
import { validateRunnerConfiguration } from "./config";
import { runnerBudget } from "@/lib/runner/budget";
import { verifyRunnerDeployment } from "@/lib/runner/deployment";
import { monitoringAuthorized, runnerBudgetReport } from "@/lib/runner/monitoring";
import { demoControl, demoControlAuthorized, demoEnabled, recoverDemoAfterRestart } from "@/lib/phala-demo/runner-session";
import { ApiOpsGuard, apiOpsPolicy, FreeOpsGuard, freeOpsPolicyFromEnv } from "./free-ops-guard";
import { API_OPS, UNCHARGED_OPS } from "./handler";
import { sweepExpiredLoanModels } from "@/lib/tee/served-models";

const RENTAL_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

/** Purge des locations closes (D-29) ; un échec est signalé sans arrêter le runner. */
function sweepRentals(): void {
  try {
    const deleted = sweepExpiredLoanModels();
    if (deleted > 0) console.log(`[runner] purge des locations closes : ${deleted} modèle(s) supprimé(s)`);
  } catch {
    console.warn("[runner] purge des locations closes impossible : nouvel essai dans une heure");
  }
}

function boundedSetting(name: string, fallback: number, maximum: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new Error(`${name} doit être un entier entre 1 et ${maximum}`);
  }
  return value;
}

const PORT = boundedSetting("RUNNER_PORT", 4100, 65_535);
const MAX_BODY_BYTES = boundedSetting("RUNNER_MAX_BODY_MB", 24, 24) * 1024 * 1024;
const MAX_CONTROL_BODY_BYTES = 256 * 1024;
const MAX_CONCURRENT_REQUESTS = boundedSetting("RUNNER_MAX_CONCURRENT_REQUESTS", 8, 32);
const MAX_CONCURRENT_UPLOADS = boundedSetting("RUNNER_MAX_CONCURRENT_UPLOADS", 1, 2);
const MAX_CONCURRENT_JOBS = boundedSetting("RUNNER_MAX_CONCURRENT_JOBS", 1, 2);
const MAX_CONNECTIONS = boundedSetting("RUNNER_MAX_CONNECTIONS", 32, 128);
/**
 * Délais HTTP du runner. Next garde ses connexions ouvertes (keep-alive) et ferme lui-même une
 * connexion inactive après `RUNNER_CLIENT_IDLE_MS` (4 s, ra-tls-client.ts) : le runner doit attendre
 * nettement plus longtemps, sinon une requête part sur une connexion qu'il est en train de fermer
 * (ECONNRESET, puis 503 « Runner confidentiel indisponible » côté Next : audit ROB-10).
 * `headersTimeout` reste au-dessus de `keepAliveTimeout` et sous `requestTimeout`. Les deux restent
 * courts : ils bornent aussi le temps qu'une connexion muette garde une des `RUNNER_MAX_CONNECTIONS`
 * places (5 s auparavant, 11 s maintenant).
 */
export const RUNNER_KEEP_ALIVE_TIMEOUT_MS = 10_000;
export const RUNNER_HEADERS_TIMEOUT_MS = 11_000;
export const RUNNER_REQUEST_TIMEOUT_MS = 30_000;
const freeOps = new FreeOpsGuard(freeOpsPolicyFromEnv());
const apiOps = new ApiOpsGuard(apiOpsPolicy(MAX_CONCURRENT_REQUESTS));
/**
 * Plafond effectif des requêtes payantes simultanées. Chaque requête réserve dans le registre de
 * budget sa propre ligne et, au plus, celle d'un job imbriqué (scellement, entraînement,
 * transaction) : au-delà de `maxActive / 2` requêtes, un job légitime trouverait le registre plein
 * (audit ROB-09). Le runner réduit donc son admission HTTP à la politique lue au démarrage.
 */
let admittedRequests = MAX_CONCURRENT_REQUESTS;
let activeRequests = 0;
let activeUploads = 0;
let activeJobs = 0;

interface StartRunnerOptions {
  port?: number;
  log?: boolean;
}

/**
 * Service runner confidentiel isolé (inc.3d-B, D-25). Seul process détenteur de la master key
 * enclave ; Next l'appelle via HTTP en dev et RA-TLS en production avec des inputs explicites. Le secret partagé protège
 * seulement le transport ; l'autorisation métier vient des grants wallet vérifiés ici.
 */

function maxBodyBytes(op: string): number {
  return op === "seal-dataset" ? MAX_BODY_BYTES : MAX_CONTROL_BODY_BYTES;
}

function declaredBodyLength(req: IncomingMessage, maximum: number): number {
  if (req.headers["transfer-encoding"] !== undefined) {
    throw new AppError("Transfer-Encoding non autorisé", 400);
  }
  const header = req.headers["content-length"];
  if (typeof header !== "string" || !/^[0-9]{1,12}$/.test(header)) {
    throw new AppError("Content-Length requis", 411);
  }
  const length = Number(header);
  if (!Number.isSafeInteger(length) || length > maximum) throw new AppError("Body trop volumineux", 413);
  return length;
}

async function readBody(req: IncomingMessage, expectedLength: number, maximum: number): Promise<Record<string, unknown>> {
  const raw = Buffer.allocUnsafe(expectedLength);
  let size = 0;
  for await (const c of req) {
    const chunk = Buffer.isBuffer(c) ? c : Buffer.from(c);
    size += chunk.length;
    if (size > maximum || size > expectedLength) throw new AppError("Body trop volumineux", 413);
    chunk.copy(raw, size - chunk.length);
  }
  if (size !== expectedLength) throw new AppError("Content-Length incohérent", 400);
  const text = raw.toString();
  try {
    const body = text ? (JSON.parse(text) as unknown) : {};
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
    return body as Record<string, unknown>;
  } catch {
    throw new AppError("JSON runner invalide", 400);
  }
}

export async function handleRunnerRequest(
  req: IncomingMessage,
  res: ServerResponse,
  raTlsEvidence?: RunnerRaTlsEvidence,
  bootstrapOnly = false,
): Promise<void> {
  const send = (status: number, obj: unknown, extraHeaders: Record<string, string> = {}) => {
    res.writeHead(status, {
      "cache-control": "no-store",
      "content-type": "application/json",
      "x-content-type-options": "nosniff",
      ...extraHeaders,
    });
    res.end(JSON.stringify(obj));
  };
  try {
    const path = new URL(req.url ?? "/", "http://runner").pathname;
    if (req.method === "GET" && path === "/health") return send(200, { status: bootstrapOnly ? "bootstrap" : "ok" });
    if (req.method === "GET" && path === "/ra-tls") {
      return raTlsEvidence ? send(200, raTlsEvidence) : send(404, { error: "RA-TLS indisponible" });
    }
    if (path === "/operations/demo") {
      if (!demoControlAuthorized(req.headers.authorization)) return send(401, { error: "Commande non autorisée" });
      if (bootstrapOnly) return send(503, { error: "Runner en amorçage" });
      if (req.method === "GET") return send(200, demoControl());
      if (req.method !== "POST") return send(405, { error: "GET ou POST attendu" });
      const length = declaredBodyLength(req, 4096);
      return send(200, demoControl(await readBody(req, length, 4096)));
    }
    if (path === "/operations/budget") {
      if (!monitoringAuthorized(req.headers.authorization)) return send(401, { error: "Supervision non autorisée" });
      if (req.method !== "GET") return send(405, { error: "GET attendu" });
      if (bootstrapOnly) return send(503, { error: "Budget indisponible en amorçage" });
      return send(200, runnerBudgetReport());
    }
    if (req.method !== "POST") return send(405, { error: "POST attendu" });
    if (bootstrapOnly) return send(503, { error: "Runner en amorçage : opérations métier désactivées" });
    const op = path.replace(/^\/+/, "");
    const capability = req.headers["x-sirius-runner-capability"];
    const token = Array.isArray(capability) ? undefined : capability;
    const verifiedCapability = preflightRunnerCapability(token, op);
    if (!verifiedCapability) {
      return send(401, { error: "Runner : capability invalide" });
    }
    const expectedLength = declaredBodyLength(req, maxBodyBytes(op));
    const isFree = UNCHARGED_OPS.has(verifiedCapability.op);
    const isApi = API_OPS.has(verifiedCapability.op);
    const isUpload = op === "seal-dataset";
    const isJob = op === "run-training" || op === "run-loan-job";
    let releaseOwn: (() => void) | undefined;
    if (isFree || isApi) {
      // Débit, concurrence (et coupe-circuit pour les gratuites) propres à ces opérations, vérifiés
      // avant de lire le corps et avant toute écriture dans l'anti-rejeu : un refus ne coûte qu'une
      // vérification HMAC, et elles ne prennent jamais la place d'une opération payante.
      const decision = isFree
        ? freeOps.admit(verifiedCapability.op)
        : apiOps.admit(verifiedCapability.op, verifiedCapability.loanId ?? "");
      if (!decision.admitted) {
        const code = "code" in decision && decision.code ? { code: decision.code } : {};
        return send(decision.status, { error: decision.error, ...code }, { "retry-after": String(decision.retryAfterSeconds) });
      }
      releaseOwn = decision.release;
    } else if (
      activeRequests >= admittedRequests ||
      (isUpload && activeUploads >= MAX_CONCURRENT_UPLOADS) ||
      (isJob && activeJobs >= MAX_CONCURRENT_JOBS)
    ) {
      return send(503, { error: "Runner saturé" });
    }

    if (!releaseOwn) activeRequests += 1;
    if (isUpload) activeUploads += 1;
    if (isJob) activeJobs += 1;
    try {
      const body = await readBody(req, expectedLength, maxBodyBytes(op));
      const target = scopeForRunnerOp(op, body);
      if (
        verifiedCapability.op !== target.op ||
        !runnerCapabilityMatchesScope(verifiedCapability, target.scope)
      ) {
        return send(401, { error: "Runner : capability hors scope" });
      }
      if (!consumeRunnerReplay("capability", verifiedCapability.nonce, verifiedCapability.exp)) {
        return send(409, { error: "Runner : capability déjà utilisée" });
      }
      send(200, await handleRunnerOp(target.op as RunnerOperation, body));
    } finally {
      if (releaseOwn) releaseOwn();
      else activeRequests -= 1;
      if (isUpload) activeUploads -= 1;
      if (isJob) activeJobs -= 1;
    }
  } catch (err) {
    if (err instanceof RunnerFinalityPending) {
      return send(202, { state: "pending-finality", transactionHash: err.transactionHash, error: err.message });
    }
    if (err instanceof AppError) return send(err.status, { error: err.message, ...(err.code === undefined ? {} : { code: err.code }) });
    console.error("[runner] erreur interne");
    return send(500, { error: "Erreur runner" });
  }
}

/**
 * Requêtes payantes admises en même temps pour un registre dont la politique autorise `maxActive`
 * réservations ouvertes : au plus `maxActive / 2`, jamais plus que `RUNNER_MAX_CONCURRENT_REQUESTS`.
 */
export function admittedRequestLimit(configured: number, maxActive: number | undefined): number {
  if (maxActive === undefined) return configured;
  const limit = Math.max(1, Math.min(configured, Math.floor(maxActive / 2)));
  if (limit < configured) {
    console.warn(
      `[runner] politique de budget : maxActive = ${maxActive} ne couvre pas ${configured} requêtes et leurs jobs ; ` +
        `admission réduite à ${limit} requête(s) simultanée(s) (prévoir maxActive ≥ ${2 * configured})`,
    );
  }
  return limit;
}

export async function startRunner(
  { port = PORT, log = true }: StartRunnerOptions = {},
): Promise<HttpServer | HttpsServer> {
  const { bootstrapOnly, tlsEnabled } = validateRunnerConfiguration();
  if (!bootstrapOnly && process.env.RUNNER_REPLAY_DIR?.trim()) checkRunnerReplay(process.env.RUNNER_REPLAY_DIR.trim());
  const enclaveIdentity = process.env.TEE_MODE === "phala" ? await initEnclave() : null;
  if (!bootstrapOnly) admittedRequests = admittedRequestLimit(MAX_CONCURRENT_REQUESTS, runnerBudget()?.policy.maxActive);
  if (!bootstrapOnly && demoEnabled()) recoverDemoAfterRestart();
  if (!bootstrapOnly) sweepRentals();
  if (process.env.NODE_ENV === "production" && !bootstrapOnly) {
    await verifyRunnerDeployment(runnerSettlementAddress());
  }

  const tlsIdentity = tlsEnabled ? await getEnclaveTlsIdentity() : null;
  const raTlsEvidence = tlsIdentity && enclaveIdentity
    ? {
        ...tlsIdentity.evidence,
        ingressKeySha256: datasetIngressKeyFingerprint(),
        ingressMlkemSha256: datasetIngressMlkemFingerprint(),
        masterKeyChainSha256: enclaveIdentity.masterKeyChainSha256,
        settlementAddress: runnerSettlementAddress(),
        bootstrapOnly,
      }
    : undefined;
  const requestHandler = (req: IncomingMessage, res: ServerResponse) => {
    void handleRunnerRequest(req, res, raTlsEvidence, bootstrapOnly);
  };

  const server = tlsIdentity
    ? createHttpsServer(
        {
          cert: tlsIdentity.certificateChain.join("\n"),
          key: tlsIdentity.key,
          maxHeaderSize: 8 * 1024,
          minVersion: "TLSv1.3",
        },
        requestHandler,
      )
    : createHttpServer({ maxHeaderSize: 8 * 1024 }, requestHandler);
  server.on("checkContinue", (_req, res) => {
    res.writeHead(417, { connection: "close" });
    res.end();
  });
  server.headersTimeout = RUNNER_HEADERS_TIMEOUT_MS;
  server.requestTimeout = RUNNER_REQUEST_TIMEOUT_MS;
  server.keepAliveTimeout = RUNNER_KEEP_ALIVE_TIMEOUT_MS;
  server.maxRequestsPerSocket = 20;
  server.maxConnections = MAX_CONNECTIONS;
  server.setTimeout(65_000, (socket) => socket.destroy());
  if (!bootstrapOnly) {
    const sweep = setInterval(sweepRentals, RENTAL_SWEEP_INTERVAL_MS);
    sweep.unref();
    server.once("close", () => clearInterval(sweep));
  }

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once("error", onError);
    server.listen(port, "0.0.0.0", () => {
      server.off("error", onError);
      resolve();
    });
  });

  if (log) {
    const address = server.address();
    const listeningPort = address && typeof address === "object" ? address.port : port;
    console.log(
      `[runner] écoute ${tlsIdentity ? "en RA-TLS" : "en HTTP dev"} :${listeningPort} ` +
        `(TEE_MODE=${process.env.TEE_MODE ?? "stub"})`,
    );
    if (tlsIdentity) {
      console.log(`[runner] certificat RA-TLS SHA-256 : ${tlsIdentity.evidence.certificateSha256}`);
    }
    if (enclaveIdentity) {
      console.log(`[runner] empreinte SHA-256 de la chaîne KMS : ${enclaveIdentity.masterKeyChainSha256}`);
    }
    console.log(`[runner] empreinte SHA-256 de la clé d’ingestion : ${datasetIngressKeyFingerprint()}`);
    try {
      console.log(`[runner] compte de règlement EVM : ${runnerSettlementAddress()}`);
    } catch {
      console.warn("[runner] compte de règlement EVM non configuré");
    }
  }
  return server;
}

if (require.main === module) {
  void startRunner().catch(() => {
    console.error("[runner] démarrage impossible : vérifier la configuration et l'identité TEE");
    process.exitCode = 1;
  });
}
