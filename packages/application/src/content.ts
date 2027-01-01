import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { keccak256 } from "viem";
import {
  CONTENT_MAX_BODY_BYTES,
  CONTENT_MAX_BYTES,
  CONTENT_MEDIA_TYPES,
  parseMarketSpec,
} from "@blink/schemas";
import type {
  ContentMediaType,
  ContentStore,
  IdentityPrincipal,
  KeyScope,
  ProtocolReader,
} from "@blink/ports";
import { IdentityError, requireRegisteredAddress } from "./identity.js";
import type { RouteService } from "./route-service.js";

export const contentPaths = ["/v1/content", "/v1/content/:hash"] as const;

// Stored bytes are immutable. nosniff and the sandbox CSP (every /v1/content response, errors too)
// are added by the API server; HTML is never rendered inline.
const SERVE_HEADERS = {
  "Cache-Control": "public, max-age=31536000, immutable",
} as const;

/** The response for stored bytes: exact bytes, stored media type, immutable, HTML as an attachment. */
export function storedContentResponse(found: {
  object: { hash: string; mediaType: string };
  bytes: Uint8Array;
}) {
  const { object, bytes } = found;
  return {
    status: 200,
    body: bytes,
    contentType: object.mediaType,
    headers: {
      ...SERVE_HEADERS,
      ETag: '"' + object.hash + '"',
      ...(object.mediaType === "text/html"
        ? { "Content-Disposition": "attachment" }
        : {}),
    },
  };
}

/** The media type of a Content-Type header, without parameters, or null if it is not allowed. */
export function allowedMediaType(header: string | undefined) {
  const type = header?.split(";")[0]?.trim().toLowerCase();
  return (CONTENT_MEDIA_TYPES as readonly string[]).includes(type ?? "")
    ? (type as ContentMediaType)
    : null;
}

const invalidBody = (message: string) =>
  new IdentityError(400, "INVALID_REQUEST", {
    details: { issues: [{ path: "body", message }] },
  });
const tooLarge = (limit: "body" | "decompressed", maxBytes: number) =>
  new IdentityError(413, "PAYLOAD_TOO_LARGE", { details: { limit, maxBytes } });

const gunzipAsync = promisify(gunzip);
/**
 * The bytes an upload stands for: the body itself, or what its gzip holds. Decompression stops at
 * the limit, so a few KiB of compressed zeros cannot fill the memory.
 */
async function decoded(body: Uint8Array, contentEncoding: string | undefined): Promise<Uint8Array> {
  const encoding = contentEncoding?.trim().toLowerCase() || "identity";
  if (encoding === "identity") return body;
  if (encoding !== "gzip")
    throw new IdentityError(415, "INVALID_REQUEST", {
      details: {
        issues: [{ path: "headers.content-encoding", message: "Expected gzip, or no encoding" }],
      },
    });
  try {
    return await gunzipAsync(body, { maxOutputLength: CONTENT_MAX_BYTES });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE")
      throw tooLarge("decompressed", CONTENT_MAX_BYTES);
    throw invalidBody("Expected a complete gzip body, as Content-Encoding says");
  }
}
const ENVELOPE_KEYS = new Set(["hash", "size", "mediaType", "content", "uri"]);
const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
/**
 * A market spec inside an upload envelope such as `{ mediaType, content }`, the content as an object
 * or as a JSON string. Stored as sent, the envelope would become the document and the market would
 * have no readable spec. Any other JSON that happens to have a `content` field is left alone.
 */
function isWrappedSpec(json: unknown): boolean {
  if (!isObject(json) || !Object.keys(json).every((key) => ENVELOPE_KEYS.has(key)))
    return false;
  const inner =
    typeof json.content === "string" ? parseJson(json.content) : json.content;
  return (
    isObject(inner) &&
    typeof inner.schema === "string" &&
    inner.schema.startsWith("blink.market-spec/")
  );
}
/** An application/json upload must be JSON, and a spec must be the document itself. */
function checkJson(bytes: Uint8Array) {
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw invalidBody("Expected valid JSON in UTF-8 for application/json");
  }
  if (isWrappedSpec(json))
    throw invalidBody("Expected the market spec itself, without an envelope around it");
}

export function createContentService(deps: {
  store: ContentStore;
  identity: {
    authenticate(
      authorization: string | undefined,
      scope?: KeyScope,
    ): Promise<IdentityPrincipal>;
  };
  reader: Pick<ProtocolReader, "health" | "account">;
  /** SPEC_PUBLIC_ORIGIN: the canonical origin this API is served from, without a trailing slash. */
  publicOrigin: string;
}): RouteService {
  async function upload(req: Parameters<RouteService["handle"]>[0]) {
    const principal = await deps.identity.authenticate(
      req.authorization,
      "content:write",
    );
    const mediaType = allowedMediaType(req.contentType);
    if (!mediaType) throw new IdentityError(415, "INVALID_REQUEST");
    const sent = req.body;
    if (!(sent instanceof Uint8Array) || sent.length === 0)
      throw invalidBody("Expected a non-empty body");
    if (sent.length > CONTENT_MAX_BODY_BYTES)
      throw tooLarge("body", CONTENT_MAX_BODY_BYTES);
    // An upload acts for an identity, so it needs the indexed registration of the key's wallet. This
    // comes before the work on the body: a few KiB of gzip can hold 4 MiB to decompress and parse.
    if (!principal.address) throw new IdentityError(403, "NOT_REGISTERED");
    await requireRegisteredAddress(deps.reader, principal.address);
    // From here on only the decompressed bytes count: they are checked, hashed and stored.
    const bytes = await decoded(sent, req.contentEncoding);
    if (bytes.length === 0) throw invalidBody("Expected a non-empty body");
    if (mediaType === "application/json") checkJson(bytes);
    const hash = keccak256(bytes);
    // A spec is JSON: only an application/json upload that parses as a spec and names a suggestion
    // asks for a link (the store also requires the uploader's claim). Bytes of any other type, such
    // as a fetched page archived as text, are stored as they are and never linked.
    const parsed =
      mediaType === "application/json" ? parseMarketSpec(bytes) : null;
    const stored = await deps.store.put({
      hash,
      bytes,
      mediaType,
      uploader: principal.address.toLowerCase(),
      suggestionId: parsed?.ok ? (parsed.spec.suggestionId ?? null) : null,
    });
    return {
      status: 201,
      body: {
        hash: stored.hash,
        size: stored.size,
        mediaType: stored.mediaType,
        uri: deps.publicOrigin + "/v1/content/" + stored.hash,
      },
    };
  }

  async function download(hash: string) {
    let found;
    try {
      found = await deps.store.get(hash);
    } catch {
      // Damaged or missing bytes are never served.
      throw new IdentityError(503, "CONTENT_UNAVAILABLE", { retryable: false });
    }
    if (!found) throw new IdentityError(404, "NOT_FOUND");
    return storedContentResponse(found);
  }

  return {
    paths: contentPaths,
    handle: (req) =>
      req.method === "POST" ? upload(req) : download(req.params.hash!),
  };
}
