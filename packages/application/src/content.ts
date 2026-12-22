import { keccak256 } from "viem";
import {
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
    if (!mediaType) throw new IdentityError(415, "UNSUPPORTED_MEDIA_TYPE");
    const bytes = req.body;
    if (!(bytes instanceof Uint8Array) || bytes.length === 0)
      throw new IdentityError(400, "INVALID_REQUEST", {
        details: {
          issues: [{ path: "body", message: "Expected a non-empty body" }],
        },
      });
    if (bytes.length > CONTENT_MAX_BYTES)
      throw new IdentityError(413, "PAYLOAD_TOO_LARGE");
    // An upload acts for an identity, so it needs the indexed registration of the key's wallet.
    if (!principal.address) throw new IdentityError(403, "NOT_REGISTERED");
    await requireRegisteredAddress(deps.reader, principal.address);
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
