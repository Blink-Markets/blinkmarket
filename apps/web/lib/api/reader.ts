import {
  AccountFillsPage,
  AccountResponse,
  FORECAST_NOTE_MAX_BYTES,
  ForecasterView,
  ForecastView,
  ForecastWindowView,
  MarketDetail,
  MarketFreshness,
  MarketFreshnessBatch,
  MarketsPage,
  PositionsPage,
  Uint256,
} from "@blink/schemas";
import { isAddress, type Asset } from "../../content/agent-view.ts";
import { API_BASE } from "./config.ts";

// The browser's reader of the public API: GET requests only, no key, no cookie, no custom header (so
// a request is "simple" for CORS and is never preflighted), and every body of a route is checked with
// the shared schema before a component sees it. The one exception is uploaded content (getContentJson),
// which is whatever its uploader wrote: the mapper checks what it uses. There is no retry: a page offers
// "Try again". It carries no visible copy; the components turn an error kind into words. It must not import @blink/client or a
// chain library (tests/web-api-reader.test.ts and tests/web-no-wallet.test.ts pin it).

/** A request that takes longer than this is aborted (the limit covers reading the body). */
export const FETCH_TIMEOUT_MS = 10_000;
/** A body larger than this is refused before it is parsed. */
export const MAX_BODY_BYTES = 1024 * 1024;
/** The most pages of forecast windows one read follows, at 100 windows to a page. */
export const MAX_WINDOW_PAGES = 10;
/** The most pages of markets, or of an account's positions or fills, one read follows, at 100 to a page. */
export const MAX_LIST_PAGES = 10;
/** The answers of a window that one read returns. */
export const ANSWERS_PER_PAGE = 20;

export type ReaderErrorKind =
  /** A network failure, a timeout or a CORS refusal: the browser reports all three alike. */
  | "UNREACHABLE"
  | "RATE_LIMITED"
  | "NOT_FOUND"
  /** A 5xx, or any other status that is not a success. */
  | "SERVER"
  /** A body that is too large, is not JSON or fails the schema. */
  | "INVALID";

export class ReaderError extends Error {
  readonly kind: ReaderErrorKind;
  /** Only for RATE_LIMITED, and only when the response carried a Retry-After in whole seconds. */
  readonly retryAfterSeconds?: number | undefined;
  constructor(kind: ReaderErrorKind, options: { retryAfterSeconds?: number | undefined; cause?: unknown } = {}) {
    super(kind, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "ReaderError";
    this.kind = kind;
    if (options.retryAfterSeconds !== undefined) this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

/** A market id as the contracts number them: a positive integer below 2^256 (at most 78 digits). */
export function isMarketId(value: string): boolean {
  return /^[1-9][0-9]{0,77}$/.test(value) && BigInt(value) < 2n ** 256n;
}

function retryAfter(response: Response): number | undefined {
  const value = response.headers.get("retry-after");
  return value !== null && /^[0-9]{1,6}$/.test(value) ? Number(value) : undefined;
}

/** Reads the body as text, refusing more than `maxBytes` without reading the rest. */
async function readBody(response: Response, maxBytes: number): Promise<string> {
  const declared = response.headers.get("content-length");
  if (declared !== null && /^[0-9]+$/.test(declared) && Number(declared) > maxBytes) {
    void response.body?.cancel().catch(() => undefined);
    throw new ReaderError("INVALID");
  }
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      void reader.cancel().catch(() => undefined);
      throw new ReaderError("INVALID");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/** What readJson needs of a schema (every zod schema fits; the website does not depend on zod itself). */
type Schema<T> = { safeParse(value: unknown): { success: true; data: T } | { success: false; error: unknown } };

/** GET `path` on the API and return the body parsed with `schema`, or throw a ReaderError. */
export async function readJson<T>(path: string, schema: Schema<T>, maxBytes: number = MAX_BODY_BYTES): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    let text: string;
    try {
      const response = await fetch(`${API_BASE}${path}`, {
        method: "GET",
        credentials: "omit",
        redirect: "error",
        signal: controller.signal,
      });
      if (response.status === 404 || response.status === 429 || !response.ok) {
        // The body is never read, so release the connection before the error is thrown.
        const error =
          response.status === 404
            ? new ReaderError("NOT_FOUND")
            : response.status === 429
              ? new ReaderError("RATE_LIMITED", { retryAfterSeconds: retryAfter(response) })
              : new ReaderError("SERVER");
        await response.body?.cancel().catch(() => undefined);
        throw error;
      }
      text = await readBody(response, maxBytes);
    } catch (error) {
      if (error instanceof ReaderError) throw error;
      throw new ReaderError("UNREACHABLE", { cause: error });
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch (error) {
      throw new ReaderError("INVALID", { cause: error });
    }
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw new ReaderError("INVALID", { cause: parsed.error });
    return parsed.data;
  } finally {
    clearTimeout(timer);
  }
}

/** A list route's answer with every item checked: @blink/schemas does not export the list schemas. */
export function pageOf<T>(item: Schema<T>): Schema<{ items: T[]; nextCursor: string | null }> {
  return {
    safeParse(value) {
      const refused = { success: false as const, error: "not a page of the expected items" };
      if (typeof value !== "object" || value === null) return refused;
      const { items, nextCursor, ...rest } = value as Record<string, unknown>;
      if (!Array.isArray(items) || (nextCursor !== null && typeof nextCursor !== "string") || Object.keys(rest).length > 0)
        return refused;
      const data: T[] = [];
      for (const entry of items) {
        const parsed = item.safeParse(entry);
        if (!parsed.success) return parsed;
        data.push(parsed.data);
      }
      return { success: true, data: { items: data, nextCursor } };
    },
  };
}

const ForecastWindowPage = pageOf(ForecastWindowView);
const ForecastPage = pageOf(ForecastView);
/** Any JSON value. */
const Content: Schema<unknown> = { safeParse: (value) => ({ success: true, data: value }) };

function query(params: Record<string, string | number | undefined>): string {
  const parts = Object.entries(params).flatMap(([key, value]) =>
    value === undefined ? [] : [`${key}=${encodeURIComponent(String(value))}`],
  );
  return parts.length === 0 ? "" : `?${parts.join("&")}`;
}

/** An id that cannot be a market id names no market: the page shows it as not found, with no request. */
function marketPath(id: string, suffix = ""): string {
  if (!isMarketId(id)) throw new ReaderError("NOT_FOUND");
  return `/v1/markets/${encodeURIComponent(id)}${suffix}`;
}

// The functions are async so that a refused argument rejects the returned promise, as a failed read does.

/** One page of GET /v1/markets (by id, oldest first unless `order` is "desc"; `after` is the previous page's `next`). */
export async function listMarkets(options: { order?: "desc"; limit?: number; after?: string } = {}) {
  const { order, limit, after } = options;
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100))
    throw new RangeError("limit must be an integer from 1 to 100");
  return readJson(`/v1/markets${query({ order, limit, after })}`, MarketsPage);
}

/**
 * Follows a list from its start, up to MAX_LIST_PAGES; `more` says that it goes on after that, and `stale` that the index
 * was behind the chain for at least one page.
 */
async function everyPage<T>(read: (after: string | undefined) => Promise<{ items: T[]; next: string | null; index: { stale: boolean } }>) {
  const items: T[] = [];
  let stale = false;
  let after: string | undefined;
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const body = await read(after);
    items.push(...body.items);
    stale ||= body.index.stale;
    if (body.next === null) return { items, more: false, stale };
    after = body.next;
  }
  return { items, more: true, stale };
}

/** Every page of GET /v1/markets (oldest first), up to MAX_LIST_PAGES. */
export async function listEveryMarket() {
  return everyPage((after) => listMarkets({ limit: 100, ...(after === undefined ? {} : { after }) }));
}

/** A text that is not an address names no account: it is not found, with no request. */
function addressOf(address: string): string {
  if (!isAddress(address)) throw new ReaderError("NOT_FOUND");
  return address.toLowerCase();
}

/** GET /v1/accounts/:address; an address that never registered is NOT_FOUND. */
export async function getAccount(address: string) {
  return readJson(`/v1/accounts/${addressOf(address)}`, AccountResponse);
}

/**
 * What the dashboard needs of the manifest of GET /v1/deployment. The amounts are in 6-decimal bUSD, or in the
 * 18-decimal share of the testnet vault, as collateralOf reads it: any other collateral is refused rather than counted
 * in the wrong unit. Jurors stake that share too, or BlinkToken where there is no vault. The exit cooldown is how long
 * a role's stake stays locked after the request to leave, and the least role stake, in base units of the asset, is what
 * a role needs to be used. The rest of the manifest is not checked, as nothing here uses it. GET /v1/config names the
 * asset too, but it is no route a browser on another origin may read.
 */
const Deployment: Schema<{ asset: Asset; jurorAsset: Asset; roleExitCooldown: number; minRoleStake: string }> = {
  safeParse(value) {
    const manifest = (value as { deployment?: { schema?: unknown; collateral?: { decimals?: unknown }; params?: { roleExitCooldown?: unknown; minRoleStake?: unknown } } } | null)?.deployment;
    const roleExitCooldown = manifest?.params?.roleExitCooldown;
    const minRoleStake = Uint256.safeParse(manifest?.params?.minRoleStake);
    if (manifest?.schema === "blink.deployment/2" && typeof roleExitCooldown === "number" && Number.isSafeInteger(roleExitCooldown) && roleExitCooldown >= 0 && minRoleStake.success) {
      const params = { roleExitCooldown, minRoleStake: minRoleStake.data };
      if (manifest.collateral === undefined) return { success: true, data: { asset: { symbol: "bUSD", decimals: 6 }, jurorAsset: { symbol: "BlinkToken", decimals: 18 }, ...params } };
      const share = { symbol: "tvUSDC", decimals: 18 };
      if (manifest.collateral?.decimals === 18) return { success: true, data: { asset: share, jurorAsset: share, ...params } };
    }
    return { success: false, error: "not a deployment with a known collateral, exit cooldown and least role stake" };
  },
};

/** The symbol and decimals of the collateral and of the juror stake in the deployment the API serves, its role exit cooldown and least role stake. */
export async function getDeployment() {
  return readJson("/v1/deployment", Deployment);
}

/** Every page of GET /v1/accounts/:address/positions (in market order), up to MAX_LIST_PAGES. */
export async function listPositions(address: string) {
  const path = `/v1/accounts/${addressOf(address)}/positions`;
  return everyPage((after) => readJson(`${path}${query({ limit: 100, after })}`, PositionsPage));
}

/** Every page of GET /v1/accounts/:address/fills (newest block first), up to MAX_LIST_PAGES. */
export async function listFills(address: string) {
  const path = `/v1/accounts/${addressOf(address)}/fills`;
  return everyPage((after) => readJson(`${path}${query({ limit: 100, after })}`, AccountFillsPage));
}

/** GET /v1/forecasters/:address, or null for an address with no scored forecast. */
export async function getForecaster(address: string) {
  try {
    return await readJson(`/v1/forecasters/${addressOf(address)}`, ForecasterView);
  } catch (error) {
    if (error instanceof ReaderError && error.kind === "NOT_FOUND") return null;
    throw error;
  }
}

/** GET /v1/markets/:id. */
export async function getMarket(id: string) {
  return readJson(marketPath(id), MarketDetail);
}

/** GET /v1/markets/:id/freshness; `windows` is 1 to 60 (the server's default is 30). */
export async function getFreshness(id: string, options: { windows?: number } = {}) {
  const { windows } = options;
  if (windows !== undefined && (!Number.isInteger(windows) || windows < 1 || windows > 60))
    throw new RangeError("windows must be an integer from 1 to 60");
  return readJson(`${marketPath(id, "/freshness")}${query({ windows })}`, MarketFreshness);
}

/** GET /v1/markets/freshness for 1 to 20 distinct ids; `windows` is 4 or 10 (the server's default is 4). */
export async function getFreshnessBatch(ids: readonly string[], options: { windows?: 4 | 10 } = {}) {
  const { windows } = options;
  if (ids.length < 1 || ids.length > 20 || new Set(ids).size !== ids.length || !ids.every(isMarketId))
    throw new RangeError("ids must be 1 to 20 distinct positive integers");
  if (windows !== undefined && windows !== 4 && windows !== 10) throw new RangeError("windows must be 4 or 10");
  return readJson(`/v1/markets/freshness${query({ ids: ids.join(","), windows })}`, MarketFreshnessBatch);
}

/** Every page of GET /v1/markets/:id/forecast-windows (oldest first), up to MAX_WINDOW_PAGES. */
export async function listForecastWindows(id: string) {
  const path = marketPath(id, "/forecast-windows");
  const windows: ReturnType<typeof ForecastWindowView.parse>[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_WINDOW_PAGES; page++) {
    const body = await readJson(`${path}${query({ limit: 100, cursor })}`, ForecastWindowPage);
    windows.push(...body.items);
    if (body.nextCursor === null) break;
    cursor = body.nextCursor;
  }
  return windows;
}

/** The first page of one window's answers, and whether there are more. */
export async function listForecasts(id: string, windowId: string) {
  const path = marketPath(id, "/forecasts");
  const body = await readJson(`${path}${query({ limit: ANSWERS_PER_PAGE, windowId })}`, ForecastPage);
  return { items: body.items, more: body.nextCursor !== null };
}

/** GET /v1/content/:hash as JSON, at most the size of a forecast note. */
export async function getContentJson(hash: string) {
  // A text that is not a hash names no content.
  if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new ReaderError("NOT_FOUND");
  return readJson(`/v1/content/${hash}`, Content, FORECAST_NOTE_MAX_BYTES);
}
