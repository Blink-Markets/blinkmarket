import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isIP } from "node:net";
import { fileURLToPath } from "node:url";
import { assertNoRoleKeys } from "../packages/runtime/src/index.js";
import { apiConfig, parseCorsOrigins } from "../apps/api/src/config.js";
import {
  alertConfig,
  alertEvaluateConfig,
  workerConfig,
} from "../apps/worker/src/config.js";
import {
  chainIndexerConfig,
  indexerConfig,
} from "../apps/indexer/src/config.js";

type Env = Map<string, string>;

/** A rule that the environment breaks. The message names the rule and the variable, never its value. */
export class PreflightFailure extends Error {
  constructor(code: string, variable?: string) {
    super(`${code}${variable ? `: ${variable}` : ""}`);
  }
}

function fail(code: string, variable?: string): never {
  throw new PreflightFailure(code, variable);
}

function parseEnv(text: string): Env {
  const env = new Map<string, string>();
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(trimmed);
    if (!match) fail("PREFLIGHT_ENV_SYNTAX", `line ${index + 1}`);
    let value = match[2]!.trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    )
      value = value.slice(1, -1);
    env.set(match[1]!, value);
  }
  return env;
}

function isLoopback(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (isIP(host) === 4) return Number(host.split(".")[0]) === 127;
  if (isIP(host) === 6) return host === "::1";
  return false;
}

/** The prefix length of the loopback or private block holding an IP address, or null. */
function privateBlockPrefix(address: string): number | null {
  if (isIP(address) === 4) {
    const [a, b] = address.split(".").map(Number);
    if (a === 127 || a === 10) return 8;
    if (a === 172 && b! >= 16 && b! <= 31) return 12;
    if (a === 192 && b === 168) return 16;
    return null;
  }
  if (isIP(address) === 6) {
    if (address === "::1") return 128;
    if (/^f[cd]/i.test(address)) return 7;
  }
  return null;
}

function secretLooking(value: string): boolean {
  const privateKey = /(?:0x)?[0-9a-f]{64}\b/i.test(value);
  const mnemonic =
    value.trim().split(/\s+/).length >= 12 && /^[a-z ]+$/i.test(value.trim());
  const credentialUrl = /https?:\/\/[^\s/@:]+:[^\s/@]+@/i.test(value);
  const jwt = /\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/.test(
    value,
  );
  const awsAccessKey = /\bAKIA[0-9A-Z]{16}\b/.test(value);
  const opaqueToken =
    /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{32,}(?![A-Za-z0-9_-])/.test(value);
  const keyLikeUrlValue =
    /https?:\/\/[^\s?#]+(?:\?[^\s#]*)?/i.test(value) &&
    /(?:[?&])(?:api[_-]?key|key|token|access[_-]?token|secret|auth|signature)=([^&#]{8,})/i.test(
      value,
    );
  const keyToken =
    /(?:api[_-]?key|access[_-]?token|secret|password|bearer)\s*[:=]\s*[^\s]{6,}/i.test(
      value,
    );
  const providerToken =
    /\b(?:sk_live_|sk_test_|sk-|ghp_|github_pat_|xox[baprs]-|AIza|eyJ)[A-Za-z0-9_.-]{12,}/.test(
      value,
    );
  return (
    privateKey ||
    mnemonic ||
    credentialUrl ||
    jwt ||
    awsAccessKey ||
    opaqueToken ||
    keyLikeUrlValue ||
    keyToken ||
    providerToken
  );
}

/** Checks the text of an environment file, and throws a PreflightFailure on the first rule it breaks. */
export function preflight(source: string): void {
  const env = parseEnv(source);

  for (const [name, value] of env)
    if (value.includes("<TO BE PROVIDED")) fail("PREFLIGHT_PLACEHOLDER", name);
  const chain = env.get("BLINK_CHAIN_ID");
  if (chain === "8453") fail("MAINNET_REFUSED", "BLINK_CHAIN_ID");
  if (chain !== "84532") fail("PREFLIGHT_CHAIN_ID", "BLINK_CHAIN_ID");
  if (env.has("BLINK_ALLOW_TEST_CLOCK"))
    fail("PREFLIGHT_TEST_CLOCK_FORBIDDEN", "BLINK_ALLOW_TEST_CLOCK");
  if (env.has("DEPLOYER_PRIVATE_KEY"))
    fail("PREFLIGHT_DEPLOYER_KEY_FORBIDDEN", "DEPLOYER_PRIVATE_KEY");
  for (const [name, value] of env)
    if (
      name.startsWith("NEXT_PUBLIC_") &&
      (secretLooking(value) ||
        /(?:^|_)(?:API_?)?KEY|TOKEN|SECRET|PASSWORD|PRIVATE(?:_|$)/i.test(name))
    )
      fail("PREFLIGHT_PUBLIC_SECRET", name);
  // The same file configures the API, the worker and the indexer, and none of them holds a role key.
  try {
    assertNoRoleKeys(Object.fromEntries(env));
  } catch (error) {
    fail(
      "PREFLIGHT_PLATFORM_ROLE_KEY_FORBIDDEN",
      (error as { variable?: string }).variable,
    );
  }

  const sink = env.get("ALERT_SINK");
  if (!sink || sink === "stdout") fail("PREFLIGHT_ALERT_SINK", "ALERT_SINK");
  if (sink === "file" && !env.get("ALERT_FILE_PATH"))
    fail("PREFLIGHT_ALERT_SINK", "ALERT_FILE_PATH");
  if (sink === "webhook") {
    const raw = env.get("ALERT_WEBHOOK_URL");
    let parsed: URL;
    try {
      parsed = new URL(raw ?? "");
    } catch {
      fail("PREFLIGHT_ALERT_SINK", "ALERT_WEBHOOK_URL");
    }
    if (
      parsed!.username ||
      parsed!.password ||
      parsed!.hash ||
      (parsed!.protocol !== "https:" &&
        !(parsed!.protocol === "http:" && isLoopback(parsed!.hostname)))
    )
      fail("PREFLIGHT_WEBHOOK_HTTPS", "ALERT_WEBHOOK_URL");
  }
  if (sink !== "file" && sink !== "webhook")
    fail("PREFLIGHT_ALERT_SINK", "ALERT_SINK");

  // The API sits behind a private TLS proxy; only that proxy may supply X-Forwarded-For.
  const proxies = env.get("API_TRUSTED_PROXIES")?.trim();
  if (!proxies) fail("PREFLIGHT_API_TRUSTED_PROXIES", "API_TRUSTED_PROXIES");
  for (const entry of proxies!.split(",")) {
    // A range must lie wholly inside one loopback or private block: 10.0.0.0/1 is not private.
    const [address, prefix] = entry.trim().split("/");
    const floor = privateBlockPrefix(address!);
    if (floor === null || (prefix !== undefined && Number(prefix) < floor))
      fail("PREFLIGHT_API_TRUSTED_PROXIES", "API_TRUSTED_PROXIES");
  }

  // Reuse the production parsers; they are pure config checks and perform no I/O.
  const values = Object.fromEntries(env) as NodeJS.ProcessEnv;
  // Optional: absent means the default site origin, empty means CORS off.
  try {
    parseCorsOrigins(values.API_CORS_ORIGINS);
  } catch {
    fail("PREFLIGHT_API_CORS_ORIGINS", "API_CORS_ORIGINS");
  }
  if (
    values.BLINK_API_MODE !== "markets" ||
    values.WORKER_ENABLED !== "true" ||
    values.CHAIN_INDEXER_ENABLED !== "true"
  )
    fail("PREFLIGHT_SERVICE_CONFIGURATION");
  try {
    apiConfig(values);
    workerConfig(values);
    alertConfig(values);
    alertEvaluateConfig(values);
    indexerConfig(values);
    chainIndexerConfig(values);
  } catch {
    fail("PREFLIGHT_SERVICE_CONFIGURATION");
  }
}

async function main() {
  const file = process.argv[2];
  if (!file) fail("PREFLIGHT_USAGE");
  let source: string;
  try {
    source = await readFile(file!, "utf8");
  } catch {
    fail("PREFLIGHT_ENV_FILE", "<env-file>");
  }
  preflight(source!);
  console.log(
    "DEPLOY PREFLIGHT ok: Base Sepolia profile, environment rules passed (offline)",
  );
}

// The real path: started through a symbolic link, the command would otherwise check nothing and exit 0.
if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
)
  main().catch((error: unknown) => {
    console.error(
      error instanceof PreflightFailure
        ? error.message
        : "PREFLIGHT_INTERNAL_ERROR",
    );
    process.exitCode = 1;
  });
