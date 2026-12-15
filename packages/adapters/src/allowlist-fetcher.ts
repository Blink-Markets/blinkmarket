import dns from "node:dns/promises";
import https from "node:https";
import type { LookupFunction } from "node:net";
import os from "node:os";
import {
  createGunzip,
  createInflate,
  type Gunzip,
  type Inflate,
} from "node:zlib";
import {
  FetchError,
  MAX_REDIRECTS,
  checkFetchUrl,
  isInAddressRanges,
  isPublicAddress,
  parseAddressRange,
  type FetchPolicy,
  type FetchTransport,
  type SourceFetcher,
} from "@blink/ports";

const MIB = 1024 * 1024;
const TLS_FAILURE = /^(CERT_|ERR_TLS_|UNABLE_TO_|DEPTH_ZERO_|SELF_SIGNED_)/;

export type Resolve = (
  host: string,
  signal?: AbortSignal,
) => Promise<{ address: string; family: 4 | 6 }[]>;

const RESOLUTION_DELAY_MS = 300;
// The default resolver asks the name servers directly (c-ares), never the operating system's
// getaddrinfo (`dns.lookup`): c-ares queries can be cancelled and cannot exhaust the small thread
// pool that getaddrinfo shares with the rest of the process. It reads no /etc/hosts and applies no
// search domains. A and AAAA are asked together; the first non-empty answer starts a short wait
// for the other type (RFC 8305's resolution delay), then the rest is cancelled. A connection only
// goes to a judged, pinned address, so a late answer cannot direct it anywhere.
const defaultResolve: Resolve = async (host, signal) => {
  // One resolver per lookup, so that cancelling it stops this lookup and no other.
  const resolver = new dns.Resolver({ timeout: 2000, tries: 2 });
  if (signal?.aborted) throw signal.reason;
  const cancel = () => resolver.cancel();
  signal?.addEventListener("abort", cancel, { once: true });
  let delay: NodeJS.Timeout | undefined;
  const answer = async (query: Promise<string[]>, family: 4 | 6) => {
    try {
      const found = (await query).map((address) => ({ address, family }));
      if (found.length && delay === undefined)
        delay = setTimeout(cancel, RESOLUTION_DELAY_MS);
      return found;
    } catch (error) {
      // A name with no record of this kind is an empty answer; a failure to ask is a failure.
      const code = (error as { code?: string } | null)?.code;
      if (code === "ENODATA" || code === "ENOTFOUND") return [];
      throw error;
    }
  };
  try {
    // One record type that fails must not fail a name whose other type answered. Every address
    // that comes back is still judged by the caller.
    const [v4, v6] = await Promise.allSettled([
      answer(resolver.resolve4(host), 4),
      answer(resolver.resolve6(host), 6),
    ]);
    if (v4.status === "rejected" && v6.status === "rejected") throw v4.reason;
    return [
      ...(v4.status === "fulfilled" ? v4.value : []),
      ...(v6.status === "fulfilled" ? v6.value : []),
    ];
  } finally {
    clearTimeout(delay);
    signal?.removeEventListener("abort", cancel);
  }
};

/**
 * The subnets of this machine's network interfaces, as CIDR strings. A host on the operator's own
 * network can have a public-looking address. Inside a container these are the container's
 * interfaces, not the host's network. An interface that cannot be read is skipped.
 */
export function localSubnetCidrs(): string[] {
  const cidrs: string[] = [];
  try {
    for (const addresses of Object.values(os.networkInterfaces()))
      for (const entry of addresses ?? [])
        if (typeof entry.cidr === "string") cidrs.push(entry.cidr);
  } catch {
    // No interface list: the address rules still apply.
  }
  return cidrs;
}

// The URL is checked before DNS, every resolved address before connecting, and the connection is
// pinned to the address that was checked. Document bytes are never parsed or executed here.
// An address is refused if it is not public, lies in a subnet of one of this machine's interfaces,
// or lies in `extraBlockedRanges` (CIDR strings; a range of the IPv4 space also covers the
// IPv4-mapped, NAT64 and IPv4-compatible forms, and `::ffff:a.b.c.d/n` is read as the IPv4 range).
// On an IPv6-only network whose NAT64 uses a network-specific prefix, list that prefix's forms of
// the private ranges here, for example `<prefix>::10.0.0.0/104` for 10.0.0.0/8 under a /96 prefix.
// The default resolver is c-ares (see above); `resolve` replaces it for tests.
export function allowlistFetcher(options: {
  resolve?: Resolve;
  transport?: FetchTransport;
  extraBlockedRanges?: readonly string[];
  limits?: {
    maxRedirects?: number;
    requestTimeoutMs?: number;
    totalTimeoutMs?: number;
    maxBytes?: number;
  };
}): SourceFetcher {
  const resolve = options.resolve ?? defaultResolve;
  const extra = (options.extraBlockedRanges ?? []).map((cidr) => {
    const range = parseAddressRange(cidr);
    if (!range) throw new RangeError(`INVALID_RANGE: ${cidr}`);
    return range;
  });
  // The one rule for every address: public, outside the extra ranges and outside the subnets of
  // this machine's interfaces. The interface list is read per call: the machine's networks can
  // change while it runs.
  const refused = (address: string) => {
    if (!isPublicAddress(address)) return true;
    const blocked = [
      ...extra,
      ...localSubnetCidrs().flatMap((cidr) => parseAddressRange(cidr) ?? []),
    ];
    return blocked.length > 0 && isInAddressRanges(address, blocked);
  };
  // The default transport checks the connected socket with the same rule, as a backstop.
  const transport = options.transport ?? httpsTransport({ refuse: refused });
  const limits = {
    maxRedirects: MAX_REDIRECTS,
    requestTimeoutMs: 15_000,
    totalTimeoutMs: 60_000,
    maxBytes: 10 * MIB,
    ...options.limits,
  };

  async function resolveAll(host: string, signal: AbortSignal) {
    try {
      return await resolve(host, signal);
    } catch {
      throw new FetchError("DNS_FAILED", true);
    }
  }
  // One request: DNS, connect, headers and body share the per-request deadline.
  async function hop(
    target: URL,
    policy: FetchPolicy,
    overall: AbortSignal,
  ): Promise<{ redirect: string } | { bytes: Buffer; mime: string }> {
    const request = new AbortController();
    const relay = () => request.abort(overall.reason);
    if (overall.aborted) relay();
    else overall.addEventListener("abort", relay, { once: true });
    const timer = setTimeout(
      () => request.abort(new FetchError("TIMEOUT", true)),
      limits.requestTimeoutMs,
    );
    const { signal } = request;
    try {
      const addresses = await abortable(resolveAll(target.hostname, signal), signal);
      if (!addresses.length) throw new FetchError("DNS_FAILED", true);
      // One private answer poisons the name: never pick the public one and hope.
      if (addresses.some(({ address }) => refused(address)))
        throw new FetchError("PRIVATE_ADDRESS", false);
      // Every address is judged above, so the connection may use any of them. They are tried in the
      // order the resolver gave them (A answers, then AAAA), one at a time, inside this request's
      // deadline. Only a failure to connect moves on to the next one: once a response has begun, or
      // for any other failure (TLS, reset, refused socket, timeout), the request ends with this
      // address, so one request never reaches two servers.
      let response: Awaited<ReturnType<FetchTransport["request"]>> | undefined;
      for (const [index, { address, family }] of addresses.entries()) {
        try {
          response = await abortable(
            transport.request({
              ip: address,
              family,
              url: target,
              signal,
              timeoutMs: limits.requestTimeoutMs,
            }),
            signal,
          );
          break;
        } catch (error) {
          if (index === addresses.length - 1 || signal.aborted || !connectFailed(error))
            throw error;
        }
      }
      if (!response) throw new FetchError("NETWORK_ERROR", true);
      const headers = Object.fromEntries(
        Object.entries(response.headers).map(([name, value]) => [
          name.toLowerCase(),
          value,
        ]),
      );
      const { status } = response;
      if (status >= 300 && status < 400 && headers["location"] !== undefined) {
        try {
          return { redirect: new URL(headers["location"], target).href };
        } catch {
          throw new FetchError("BAD_REDIRECT", false);
        }
      }
      if (status !== 200)
        throw new FetchError(`HTTP_${status}`, status >= 500 || status === 429);
      const mime = (headers["content-type"] ?? "")
        .split(";")[0]!
        .trim()
        .toLowerCase();
      if (!policy.allowedMime.some((allowed) => allowed.toLowerCase() === mime))
        throw new FetchError("MIME_NOT_ALLOWED", false);
      if (Number(headers["content-length"]) > limits.maxBytes)
        throw new FetchError("TOO_LARGE", false);
      const bytes = await readBody(
        response.body,
        decoderFor(headers["content-encoding"]),
        limits.maxBytes,
        signal,
      );
      if (!bytes.length) throw new FetchError("EMPTY_BODY", false);
      return { bytes, mime };
    } catch (error) {
      throw failure(error, signal);
    } finally {
      clearTimeout(timer);
      overall.removeEventListener("abort", relay);
      // Releases the socket, including after a redirect whose body was never read.
      request.abort();
    }
  }

  return {
    async fetch(policy, signal) {
      const overall = new AbortController();
      const relay = () => overall.abort(signal.reason);
      if (signal.aborted) relay();
      else signal.addEventListener("abort", relay, { once: true });
      const timer = setTimeout(
        () => overall.abort(new FetchError("TIMEOUT", true)),
        limits.totalTimeoutMs,
      );
      try {
        let url = policy.exactUrl;
        for (let redirects = 0; ; redirects++) {
          if (redirects > limits.maxRedirects)
            throw new FetchError("TOO_MANY_REDIRECTS", false);
          const checked = checkFetchUrl(url, policy, redirects);
          if (!checked.ok) throw new FetchError(checked.code, false);
          if (overall.signal.aborted) throw overall.signal.reason;
          const result = await hop(new URL(url), policy, overall.signal);
          if ("redirect" in result) {
            url = result.redirect;
            continue;
          }
          return {
            bytes: result.bytes,
            finalUrl: new URL(url).href,
            mime: result.mime,
            observedAt: new Date(),
          };
        }
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", relay);
      }
    },
  };
}

// Brotli is not offered and a brotli body is refused: its window costs memory that the byte cap
// does not count, and the request does not ask for it.
type Decoder = Gunzip | Inflate;
function decoderFor(encoding: string | undefined): Decoder | undefined {
  switch ((encoding ?? "identity").trim().toLowerCase()) {
    case "":
    case "identity":
      return undefined;
    case "gzip":
    case "x-gzip":
      return createGunzip();
    case "deflate":
      return createInflate();
    default:
      throw new FetchError("UNSUPPORTED_ENCODING", false);
  }
}
// Both the raw and the decoded size are capped, and decoding stops at the cap, so a few KiB of
// compressed zeros cannot expand into memory.
async function readBody(
  body: AsyncIterable<Uint8Array>,
  decoder: Decoder | undefined,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Buffer> {
  const output: Buffer[] = [];
  let decoded = 0;
  const keep = (chunk: Uint8Array) => {
    decoded += chunk.length;
    if (decoded > maxBytes) throw new FetchError("TOO_LARGE", false);
    output.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
  };
  let raw = 0;
  const pump = async (take: (chunk: Uint8Array) => void) => {
    const iterator = body[Symbol.asyncIterator]();
    try {
      for (;;) {
        const next = await abortable(iterator.next(), signal);
        if (next.done) return;
        raw += next.value.length;
        if (raw > maxBytes) throw new FetchError("TOO_LARGE", false);
        take(next.value);
      }
    } finally {
      // A stalled body never settles return(); the request abort tears it down instead.
      void Promise.resolve(iterator.return?.()).catch(() => {});
    }
  };
  if (!decoder) await pump(keep);
  else {
    // Errors surface through the iterator below; this only keeps a late one from being fatal.
    decoder.on("error", () => {});
    const decoding = (async () => {
      try {
        for await (const chunk of decoder) keep(chunk);
      } catch (error) {
        throw error instanceof FetchError
          ? error
          : new FetchError("DECODE_FAILED", false);
      }
    })();
    const feeding = pump((chunk) => {
      decoder.write(chunk);
    }).then(() => {
      decoder.end();
    });
    try {
      await Promise.all([feeding, decoding]);
    } finally {
      decoder.destroy();
    }
  }
  return Buffer.concat(output);
}
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", abort);
    });
  });
}
// The system errors of a connection that never reached the server. ECONNRESET and the like can
// follow a handshake that did, so they are not in the list.
const CONNECT_FAILURE = new Set([
  "ECONNREFUSED",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "EADDRNOTAVAIL",
  "EAFNOSUPPORT",
  "ETIMEDOUT",
]);
function connectFailed(error: unknown): boolean {
  if (error instanceof FetchError) return false;
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && CONNECT_FAILURE.has(code);
}
function failure(error: unknown, signal: AbortSignal) {
  if (error instanceof FetchError) return error;
  // An abort carries its own reason: a deadline (FetchError) or the caller's cancellation.
  if (signal.aborted) return signal.reason;
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && TLS_FAILURE.test(code)
    ? new FetchError("TLS_FAILED", false)
    : new FetchError("NETWORK_ERROR", true);
}

/** Exported for the pinning unit test. */
export function httpsRequestOptions(input: {
  ip: string;
  family: 4 | 6;
  url: URL;
}): https.RequestOptions {
  const { ip, family, url } = input;
  const pinned: LookupFunction = (_host, lookupOptions, callback) => {
    if (lookupOptions.all) callback(null, [{ address: ip, family }]);
    else callback(null, ip, family);
  };
  return {
    protocol: "https:",
    hostname: url.hostname,
    port: 443,
    method: "GET",
    path: url.pathname + url.search,
    headers: {
      Host: url.host,
      Accept: "*/*",
      "Accept-Encoding": "gzip, deflate",
      "User-Agent": "BlinkMarketEvidenceFetcher/0.1",
    },
    // A shared agent would reuse sockets across validated addresses.
    agent: false,
    lookup: pinned,
    servername: url.hostname,
    // Explicit, so NODE_TLS_REJECT_UNAUTHORIZED=0 cannot switch verification off.
    rejectUnauthorized: true,
  };
}
// `request` is injectable so tests can drive the socket without a network.
// `refuse` is the address rule (default: not public); the connected socket's address must pass it.
export function httpsTransport(
  deps: {
    request?: typeof https.request;
    refuse?: (address: string) => boolean;
  } = {},
): FetchTransport {
  const open = deps.request ?? https.request;
  const refuse = deps.refuse ?? ((address: string) => !isPublicAddress(address));
  return {
    request: ({ ip, family, url, signal, timeoutMs }) =>
      new Promise((resolve, reject) => {
        // An idle socket destroys the request; the error that follows is a timeout, whatever its shape.
        let idle = false;
        const timeout = () => new FetchError("TIMEOUT", true);
        const request = open(
          { ...httpsRequestOptions({ ip, family, url }), signal },
          (response) => {
            // Read through the async iterator; this listener only prevents an unhandled error event.
            response.on("error", () => {});
            const headers: Record<string, string> = {};
            for (const [name, value] of Object.entries(response.headers))
              if (value !== undefined)
                headers[name] = Array.isArray(value) ? value.join(", ") : value;
            resolve({
              status: response.statusCode ?? 0,
              headers,
              body: (async function* () {
                try {
                  yield* response;
                } catch (error) {
                  throw idle ? timeout() : error;
                }
              })(),
            });
          },
        );
        // The socket must end at the address that was judged, and that address must still pass the
        // rule. The pinned lookup makes the first so; this checks that it is, whatever sits between
        // (a proxy, a changed agent default).
        request.once("socket", (socket) => {
          const verify = () => {
            const remote = socket.remoteAddress;
            if (
              remote === undefined ||
              !sameAddress(remote, ip, family) ||
              refuse(remote) ||
              refuse(ip)
            )
              request.destroy(new FetchError("PRIVATE_ADDRESS", false));
          };
          if (socket.connecting) socket.once("connect", verify);
          else verify();
        });
        request.setTimeout(timeoutMs, () => {
          idle = true;
          request.destroy(timeout());
        });
        request.on("error", (error) => reject(idle ? timeout() : error));
        request.end();
      }),
  };
}

// The same address in the same family, whatever its spelling (IPv6 has several; `::ffff:8.8.8.8` and
// `::ffff:808:808` are one address). The two must contain each other as exact addresses, which
// holds only for equal values: a range check alone would also accept another address that merely
// embeds the same IPv4 address (a NAT64 or IPv4-compatible form) for a mapped pin. An IPv4 pin
// matches only an IPv4 peer: a socket opened for an IPv4 address reports it unmapped.
function sameAddress(remote: string, ip: string, family: 4 | 6): boolean {
  if (remote.includes(":") !== (family === 6)) return false;
  const suffix = family === 4 ? "/32" : "/128";
  const exactIp = parseAddressRange(`${ip}${suffix}`);
  const exactRemote = parseAddressRange(`${remote}${suffix}`);
  return (
    exactIp !== null &&
    exactRemote !== null &&
    isInAddressRanges(remote, [exactIp]) &&
    isInAddressRanges(ip, [exactRemote])
  );
}
