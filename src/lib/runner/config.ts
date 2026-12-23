import "server-only";
import { isDemoDeployment } from "@/lib/deployment-mode";
import { billingEnabled } from "@/lib/billing/config";

export function requiresPhalaRunner(): boolean {
  const demo = process.env.SIRIUS_PHALA_DEMO;
  if (demo && demo !== "true" && demo !== "false") throw new Error("SIRIUS_PHALA_DEMO doit valoir true ou false");
  if (demo === "true" && process.env.EVM_NETWORK !== "testnet") throw new Error("La démonstration Phala exige le testnet");
  const flag = process.env.SIRIUS_REQUIRE_PHALA;
  if (flag && flag !== "true" && flag !== "false") {
    throw new Error("SIRIUS_REQUIRE_PHALA doit valoir true ou false");
  }
  return demo === "true" || flag === "true" || (process.env.NODE_ENV === "production" && !isDemoDeployment());
}

export function runnerEndpoint(): string | null {
  const configured = process.env.RUNNER_URL?.trim();
  const strict = requiresPhalaRunner();
  if (!configured) {
    if (strict) throw new Error("RUNNER_URL obligatoire : Phala est requis pour cet environnement");
    return null;
  }
  const url = new URL(configured);
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new Error("RUNNER_URL doit cibler l’origine racine du runner");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("Protocole RUNNER_URL invalide");
  if ((strict || process.env.NODE_ENV === "production") &&
    (url.protocol !== "https:" || process.env.TEE_MODE !== "phala" || process.env.DSTACK_SIMULATOR_ENDPOINT)) {
    throw new Error("Runner distant : HTTPS et Phala sans simulateur obligatoires");
  }
  return url.origin;
}

/**
 * Pins d'identité du runner Phala (mesures TDX, Compose, chaîne KMS, clé d'ingestion) : présents et
 * au bon format, sinon l'attestation RA-TLS serait refusée à chaque appel. Partagé par Next et le
 * contrôleur de disponibilité (`scripts/operations/api-availability.ts`).
 */
export function assertRunnerPins(env: Readonly<Record<string, string | undefined>> = process.env): void {
  for (const [name, length] of [
    ["SIRIUS_EXPECTED_MRTD", 96],
    ["SIRIUS_EXPECTED_RTMR0", 96],
    ["SIRIUS_EXPECTED_RTMR1", 96],
    ["SIRIUS_EXPECTED_RTMR2", 96],
    ["SIRIUS_EXPECTED_OS_IMAGE_HASH", 64],
    ["SIRIUS_EXPECTED_APP_ID", 40],
    ["SIRIUS_EXPECTED_COMPOSE_HASH", 64],
    ["SIRIUS_EXPECTED_MASTER_KEY_CHAIN_SHA256", 64],
    ["NEXT_PUBLIC_SIRIUS_INGRESS_KEY_SHA256", 64],
  ] as const) {
    if (!new RegExp(`^[0-9a-f]{${length}}$`, "i").test(env[name]?.trim() ?? "")) {
      throw new Error(`${name} obligatoire et valide pour le runner Phala`);
    }
  }
  // Facultative : elle n'est posée qu'une fois l'enclave hybride déployée. Mal écrite, elle bloquerait les envois.
  const mlkem = env.NEXT_PUBLIC_SIRIUS_INGRESS_MLKEM_SHA256?.trim();
  if (mlkem && !/^[0-9a-f]{64}$/i.test(mlkem)) throw new Error("NEXT_PUBLIC_SIRIUS_INGRESS_MLKEM_SHA256 invalide");
}

export function assertApplicationRunnerConfiguration(): void {
  const endpoint = runnerEndpoint();
  if (!endpoint || (process.env.NODE_ENV !== "production" && !requiresPhalaRunner())) return;
  if (process.env.SIRIUS_MASTER_KEY) throw new Error("Retirer SIRIUS_MASTER_KEY de Next avant la bascule Phala");
  assertRunnerPins();
  if (!process.env.RUNNER_TRANSPORT_SECRET) throw new Error("RUNNER_TRANSPORT_SECRET obligatoire pour le runner Phala");
}

export function assertReaperRunnerConfiguration(): void {
  if (!billingEnabled()) return;
  if (!runnerEndpoint()) throw new Error("Runner distant obligatoire pour le reaper v7");
  assertApplicationRunnerConfiguration();
}
