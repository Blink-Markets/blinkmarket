// Where the browser reads the public API from. NEXT_PUBLIC_BLINK_API_URL is inlined by Next at build
// time, so pointing the site at another API needs a rebuild. `pnpm build:pages` sets nothing and gets
// the default.

export const DEFAULT_API_BASE = "https://api.blinkmarket.xyz";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * The API origin for a configured value: the default when it is unset or empty, otherwise an origin
 * (scheme, host and optional port; no credentials, path, query or fragment; one trailing slash is
 * dropped). The scheme is https, or http on a loopback host for local development. Anything else
 * throws, so a mistyped value fails the build instead of reading from the wrong place.
 */
export function resolveApiBase(value: string | undefined): string {
  if (value === undefined || value === "") return DEFAULT_API_BASE;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("NEXT_PUBLIC_BLINK_API_URL must be an origin such as https://api.blinkmarket.xyz");
  }
  const origin = value.endsWith("/") ? value.slice(0, -1) : value;
  const isOrigin = url.origin !== "null" && url.origin === origin;
  const secure = url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname));
  if (!isOrigin || !secure)
    throw new Error("NEXT_PUBLIC_BLINK_API_URL must be an https origin (http only on localhost) with no path, query or credentials");
  return origin;
}

// The literal `process.env.NEXT_PUBLIC_...` is what Next replaces at build time.
export const API_BASE = resolveApiBase(process.env.NEXT_PUBLIC_BLINK_API_URL);
