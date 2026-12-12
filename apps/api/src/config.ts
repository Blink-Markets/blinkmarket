import { isIP } from "node:net";
import { assertNoRoleKeys } from "@blink/runtime";

// Each mode serves, and needs, everything the previous one does.
const modes = ["scaffold", "identity", "markets"] as const;
export type ApiMode = (typeof modes)[number];
export const modeAtLeast = (mode: ApiMode, minimum: ApiMode) =>
  modes.indexOf(mode) >= modes.indexOf(minimum);

// Only these proxies may supply X-Forwarded-For: each entry is one address or an address/prefix.
// Wildcards, "true", hostnames and whole-internet ranges are refused so a client cannot pick its own key.
export function parseTrustedProxies(raw: string | undefined): string[] {
  const invalid = () => new Error("INVALID_API_TRUSTED_PROXIES");
  if (raw === undefined || raw.trim() === "") return [];
  return raw.split(",").map((part) => {
    const entry = part.trim();
    const [address, prefix, ...extra] = entry.split("/");
    const family = isIP(address ?? "");
    if (!family || extra.length) throw invalid();
    if (prefix !== undefined) {
      const bits = Number(prefix);
      if (!/^\d+$/.test(prefix) || bits < 1 || bits > (family === 4 ? 32 : 128))
        throw invalid();
    }
    return entry;
  });
}

// The public origin written into content URIs: canonical (no path or trailing slash), https, or
// http only for a loopback host. Anything else would put an unusable or spoofable link in a URI.
export function parseSpecPublicOrigin(raw: string): string {
  const origin = canonicalOrigin(raw);
  if (origin === null) throw new Error("INVALID_SPEC_PUBLIC_ORIGIN");
  return origin;
}

// The origin itself, spelled exactly as a browser sends it, or null: https, or http on a loopback
// host; no path, query, credentials, trailing slash or wildcard.
function canonicalOrigin(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (
    raw !== url.origin ||
    raw.includes("*") ||
    !(
      url.protocol === "https:" ||
      (url.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    )
  )
    return null;
  return url.origin;
}

export const DEFAULT_CORS_ORIGINS: readonly string[] = ["https://blinkmarket.xyz"];

// The browser origins allowed to read the public routes (API_CORS_ORIGINS, comma-separated): unset
// means the production site, an empty value turns CORS off. Each entry is one exact origin; an
// empty entry or a duplicate is refused, as is anything that is not a canonical origin.
export function parseCorsOrigins(raw: string | undefined): string[] {
  if (raw === undefined) return [...DEFAULT_CORS_ORIGINS];
  if (raw.trim() === "") return [];
  const origins: string[] = [];
  for (const part of raw.split(",")) {
    const origin = canonicalOrigin(part.trim());
    if (origin === null || origins.includes(origin))
      throw new Error("INVALID_API_CORS_ORIGINS");
    origins.push(origin);
  }
  return origins;
}

function parsePublicReadLimit(raw: string | undefined) {
  if (raw === undefined) return undefined;
  const match = /^(\d+),(\d+)$/.exec(raw);
  const capacity = Number(match?.[1]);
  const refillPerSecond = Number(match?.[2]);
  if (
    !match ||
    !Number.isSafeInteger(capacity) || capacity < 1 ||
    !Number.isSafeInteger(refillPerSecond) || refillPerSecond < 1
  )
    throw new Error("INVALID_API_PUBLIC_READ_LIMIT");
  return { capacity, refillPerSecond };
}

export function apiConfig(env: NodeJS.ProcessEnv) {
  // The platform holds no role key: a key in the environment stops the process.
  assertNoRoleKeys(env);
  const mode = (env.BLINK_API_MODE ?? "scaffold") as ApiMode;
  if (!modes.includes(mode)) throw new Error("INVALID_API_MODE");
  const atLeast = (minimum: ApiMode) => modeAtLeast(mode, minimum);
  const host = env.API_HOST ?? "127.0.0.1";
  const port = Number(env.API_PORT ?? "3001");
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("INVALID_API_PORT");
  if (
    mode !== "scaffold" &&
    (!env.API_DATABASE_URL || !env.WALLET_BINDING_ORIGIN)
  ) {
    throw new Error("IDENTITY_CONFIGURATION_REQUIRED");
  }
  if (
    atLeast("markets") &&
    (!env.BLINK_DEPLOYMENT_ID ||
      !env.SPEC_OBJECT_DIRECTORY ||
      !env.SPEC_PUBLIC_ORIGIN)
  )
    throw new Error("MARKETS_CONFIGURATION_REQUIRED");
  return {
    mode,
    host,
    port,
    databaseUrl: env.API_DATABASE_URL,
    walletOrigin: env.WALLET_BINDING_ORIGIN,
    specDirectory: env.SPEC_OBJECT_DIRECTORY,
    specPublicOrigin: atLeast("markets")
      ? parseSpecPublicOrigin(env.SPEC_PUBLIC_ORIGIN!)
      : undefined,
    deploymentId: env.BLINK_DEPLOYMENT_ID,
    rpcUrl: env.BASE_SEPOLIA_RPC_URL,
    trustedProxies: parseTrustedProxies(env.API_TRUSTED_PROXIES),
    publicReadLimit: parsePublicReadLimit(env.API_PUBLIC_READ_LIMIT),
    corsOrigins: parseCorsOrigins(env.API_CORS_ORIGINS),
  };
}
