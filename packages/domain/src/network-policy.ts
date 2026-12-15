// Pure network policy for fetching official sources. No DNS, sockets or node: imports;
// the adapter resolves and connects, this module only judges addresses and URLs.

/** Stable failure for a fetch; `code` is safe to store, `retryable` drives job retries. */
export class FetchError extends Error {
  constructor(
    readonly code: string,
    readonly retryable: boolean,
  ) {
    super(code);
    this.name = "FetchError";
  }
}

export const MAX_REDIRECTS = 3;

const blockedV4 = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.88.99.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/4",
  "240.0.0.0/4",
].map((cidr) => {
  const [address, length] = cidr.split("/") as [string, string];
  const mask = (0xffffffff << (32 - Number(length))) >>> 0;
  return { network: (toInt(parseIPv4(address)!) & mask) >>> 0, mask };
});

function toInt(octets: number[]) {
  return (
    ((octets[0]! << 24) |
      (octets[1]! << 16) |
      (octets[2]! << 8) |
      octets[3]!) >>>
    0
  );
}
// Canonical dotted quad only: leading zeros are ambiguous (octal) and never valid here.
function parseIPv4(text: string): number[] | null {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  const octets = parts.map((part) =>
    /^(0|[1-9]\d{0,2})$/.test(part) ? Number(part) : NaN,
  );
  return octets.every((octet) => octet <= 255) ? octets : null;
}
function parseIPv6(text: string): number[] | null {
  if (!/^[0-9a-fA-F:.]+$/.test(text)) return null;
  let rest = text;
  if (rest.includes(".")) {
    const split = rest.lastIndexOf(":");
    const tail = parseIPv4(rest.slice(split + 1));
    if (!tail) return null;
    rest =
      rest.slice(0, split + 1) +
      ((tail[0]! << 8) | tail[1]!).toString(16) +
      ":" +
      ((tail[2]! << 8) | tail[3]!).toString(16);
  }
  const halves = rest.split("::");
  if (halves.length > 2) return null;
  const groups = (part: string) =>
    part === ""
      ? []
      : part
          .split(":")
          .map((group) =>
            /^[0-9a-fA-F]{1,4}$/.test(group) ? parseInt(group, 16) : NaN,
          );
  const head = groups(halves[0]!);
  const tail = halves.length === 2 ? groups(halves[1]!) : [];
  const fill = 8 - head.length - tail.length;
  if (halves.length === 1 ? fill !== 0 : fill < 1) return null;
  const all = [...head, ...new Array<number>(fill).fill(0), ...tail];
  return all.some(Number.isNaN) ? null : all;
}
const publicV4 = (octets: number[]) => {
  const address = toInt(octets);
  return !blockedV4.some(
    ({ network, mask }) => (address & mask) >>> 0 === network,
  );
};

/** True only for a canonical IPv4/IPv6 address outside every non-public range; fails closed otherwise. */
export function isPublicAddress(ip: string): boolean {
  const v4 = parseIPv4(ip);
  if (v4) return publicV4(v4);
  const g = parseIPv6(ip);
  if (!g) return false;
  const embedded = [g[6]! >> 8, g[6]! & 255, g[7]! >> 8, g[7]! & 255];
  const zeros = (from: number, to: number) =>
    g.slice(from, to).every((group) => group === 0);
  // ::ffff:0:0/96 (mapped), 64:ff9b::/96 (NAT64) and ::/96 (IPv4-compatible, covers ::/128
  // and ::1/128) are judged by the IPv4 address they carry.
  if (zeros(0, 5) && g[5] === 0xffff) return publicV4(embedded);
  if (g[0] === 0x64 && g[1] === 0xff9b && zeros(2, 6))
    return publicV4(embedded);
  if (zeros(0, 6)) return publicV4(embedded);
  // Everything else must be global unicast, 2000::/3. That leaves out 100::/64, the SIIT and
  // 64:ff9b:1::/48 transition ranges, fc00::/7, fe80::/10, fec0::/10, ff00::/8, 5f00::/16 and the
  // reserved and unallocated space.
  if ((g[0]! & 0xe000) !== 0x2000) return false;
  // 2001::/23 is the IETF protocol assignments block, mostly not reachable (Teredo, ORCHID,
  // benchmarking). The registry marks these parts globally reachable: 2001:1::1 to 2001:1::3,
  // 2001:3::/32 (AMT), 2001:4:112::/48 (AS112), 2001:20::/28 and 2001:30::/28.
  if (g[0] === 0x2001 && g[1]! < 0x200)
    return (
      (g[1] === 1 && zeros(2, 7) && g[7]! >= 1 && g[7]! <= 3) ||
      g[1] === 3 ||
      (g[1] === 4 && g[2] === 0x112) ||
      (g[1]! & 0xfff0) === 0x20 ||
      (g[1]! & 0xfff0) === 0x30
    );
  if (g[0] === 0x2001 && g[1] === 0xdb8) return false; // 2001:db8::/32 (documentation)
  if (g[0] === 0x2002) return false; // 2002::/16 (6to4)
  if (g[0] === 0x3fff && g[1]! < 0x1000) return false; // 3fff::/20 (documentation)
  return true;
}

// -- Address ranges: what an operator adds, and the subnets of the machine's own interfaces ----

type Net = { family: 4 | 6; value: bigint };
/** A CIDR range, as `parseAddressRange` reads it. Opaque to callers. */
export type AddressRange = Net & { bits: number; prefix: number };
const netOf = (address: string): Net | null => {
  const v4 = parseIPv4(address);
  if (v4) return { family: 4, value: BigInt(toInt(v4)) };
  const g = parseIPv6(address);
  return g
    ? { family: 6, value: g.reduce((acc, group) => (acc << 16n) | BigInt(group), 0n) }
    : null;
};
/**
 * Reads a CIDR string, or returns null. A range written as `::ffff:a.b.c.d/n` (n of 96 or more) is
 * the IPv4 range it maps to, so that it also covers an A answer. NAT64 (`64:ff9b::/96`) and
 * IPv4-compatible (`::/96`) ranges stay IPv6, since reading either as IPv4 would cover every
 * address.
 */
export function parseAddressRange(cidr: string): AddressRange | null {
  const [address, length, ...rest] = cidr.split("/");
  if (
    address === undefined ||
    length === undefined ||
    rest.length ||
    !/^\d{1,3}$/.test(length)
  )
    return null;
  const net = netOf(address);
  const bits = net?.family === 4 ? 32 : 128;
  const prefix = Number(length);
  if (!net || prefix > bits) return null;
  if (net.family === 6 && prefix >= 96 && net.value >> 32n === 0xffffn) {
    const shift = BigInt(128 - prefix);
    return {
      family: 4,
      value: ((net.value & 0xffffffffn) >> shift) << shift,
      bits: 32,
      prefix: prefix - 96,
    };
  }
  const shift = BigInt(bits - prefix);
  return { ...net, value: (net.value >> shift) << shift, bits, prefix };
}
const inRange = (net: Net, range: AddressRange) => {
  const shift = BigInt(range.bits - range.prefix);
  return net.family === range.family && (net.value >> shift) << shift === range.value;
};
/**
 * True if the address, in any form it can be checked in, lies inside one of the ranges. An IPv6
 * address that carries an IPv4 address (mapped, NAT64 64:ff9b::/96 or IPv4-compatible ::/96) is
 * checked as itself and as that IPv4 address. An address that cannot be read counts as inside,
 * so the caller fails closed.
 */
export function isInAddressRanges(
  address: string,
  ranges: readonly AddressRange[],
): boolean {
  const net = netOf(address);
  if (!net) return true;
  const high = net.value >> 32n;
  const forms: Net[] =
    net.family === 6 &&
    (high === 0xffffn || high === 0x64ff9b0000000000000000n || high === 0n)
      ? [net, { family: 4, value: net.value & 0xffffffffn }]
      : [net];
  return forms.some((form) => ranges.some((range) => inRange(form, range)));
}

export type FetchUrlCode =
  | "NOT_HTTPS"
  | "CREDENTIALS"
  | "PORT"
  | "FRAGMENT"
  | "NOT_ALLOWLISTED"
  | "IP_LITERAL"
  | "TOO_MANY_REDIRECTS";
// A prefix is a directory: it must end with "/" and carry no query, so that
// ".../files/" can never admit ".../filesystem". Anything else admits nothing.
function underPrefix(url: URL, prefix: string) {
  try {
    const base = new URL(prefix);
    return (
      base.pathname.endsWith("/") &&
      !base.search &&
      url.origin === base.origin &&
      url.pathname.startsWith(base.pathname)
    );
  } catch {
    return false;
  }
}

/** Judges one request URL; `hop` is 0 for the first request and counts redirects followed. */
export function checkFetchUrl(
  raw: string,
  policy: { exactUrl: string; redirectPrefixes: readonly string[] },
  hop: number,
): { ok: true } | { ok: false; code: FetchUrlCode } {
  const fail = (code: FetchUrlCode) => ({ ok: false, code }) as const;
  if (hop > MAX_REDIRECTS) return fail("TOO_MANY_REDIRECTS");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return fail("NOT_ALLOWLISTED");
  }
  if (url.protocol !== "https:") return fail("NOT_HTTPS");
  if (url.username || url.password) return fail("CREDENTIALS");
  // The parser drops the default port, so any remaining port is a non-443 one.
  if (url.port) return fail("PORT");
  // An empty fragment ("...#") is not reflected in url.hash.
  if (raw.includes("#")) return fail("FRAGMENT");
  // The parser has already folded decimal, hex and octal IPv4 hosts into dotted quads.
  if (url.hostname.startsWith("[") || /^\d+\.\d+\.\d+\.\d+$/.test(url.hostname))
    return fail("IP_LITERAL");
  if (hop === 0) {
    try {
      return url.href === new URL(policy.exactUrl).href
        ? { ok: true }
        : fail("NOT_ALLOWLISTED");
    } catch {
      return fail("NOT_ALLOWLISTED");
    }
  }
  return policy.redirectPrefixes.some((prefix) => underPrefix(url, prefix))
    ? { ok: true }
    : fail("NOT_ALLOWLISTED");
}
