import {
  MARKET_SPEC_MAX_BYTES,
  parseMarketSpec,
  RoleName,
  specTooLarge,
  type ProtocolDeployment,
  type IndexHealth,
  type ProtocolMarket,
  type SpecResult,
} from "@blink/schemas";
import type {
  ContentStore,
  MarketReadStore,
  ProtocolReader,
  TimedFill,
} from "@blink/ports";
import type { RouteService, ServiceRequest } from "./route-service.js";
import { IdentityError } from "./identity.js";
import { storedContentResponse } from "./content.js";

const readPaths = [
  "/v1/deployment",
  "/v1/markets",
  "/v1/markets/:id",
  "/v1/markets/:id/spec",
  "/v1/markets/:id/disputes",
  "/v1/disputes/:id",
  "/v1/markets/:id/fees",
  "/v1/accounts/:address",
  "/v1/accounts/:address/positions",
  "/v1/accounts/:address/fills",
  "/v1/templates",
] as const;
/**
 * The most a `specUri` may take in a list, as JSON. The contract puts no limit on it, and a page of 100 markets with
 * the largest readable specs (MARKET_SPEC_MAX_BYTES) must stay under the 1 MiB the website reads.
 */
const LISTED_SPEC_URI_MAX_BYTES = 512;
/** The market as a list shows it: a longer `specUri` is left empty, which the contract never allows, so it cannot be taken for one. */
const listed = (market: ProtocolMarket): ProtocolMarket =>
  Buffer.byteLength(JSON.stringify(market.specUri)) > LISTED_SPEC_URI_MAX_BYTES
    ? { ...market, specUri: "" }
    : market;
const SPEC_UNAVAILABLE: SpecResult = { ok: false, error: "SPEC_UNAVAILABLE" };

// --- tracked transactions: hints are written by the tx-tracking service; this only reads them ---
const transactionPaths = ["/v1/transactions/:txHash"];
type TransactionDeps = { store: Pick<MarketReadStore, "transaction"> };
async function handleTransaction(deps: TransactionDeps, req: ServiceRequest) {
  const deployment = req.query.deploymentId as string;
  const t = await deps.store.transaction(deployment, req.params.txHash!);
  if (!t) throw new IdentityError(404, "NOT_FOUND");
  return {
    status: 200,
    body: {
      deploymentId: t.deploymentId,
      txHash: t.txHash,
      status: t.status,
      replacementOf: null,
      chainCursor: t.chainCursor,
      rejectReason: t.rejectReason,
    },
  };
}
// --- end of the tracked-transaction group ---

// BlinkMarkets.redeem: a winning share pays one unit of the deployment's collateral. INVALID refunds what the
// position cost; a p2-alpha-1 position carries no cost and gets half a unit a share.
const payout = (
  m: ProtocolMarket,
  yes: bigint,
  no: bigint,
  unit: bigint,
  cost?: string,
) =>
  m.state !== "FINAL"
    ? null
    : (m.finalOutcome === "YES"
        ? yes * unit
        : m.finalOutcome === "NO"
          ? no * unit
          : cost === undefined
            ? (yes + no) * (unit / 2n)
            : BigInt(cost)
      ).toString();

/** The fill as `address` (lowercase, as every service gets it), its taker or its maker, sees it. */
function fillOf(
  f: TimedFill,
  address: string,
  { feeBps, makerFeeShareBps = 0 }: ProtocolDeployment["params"],
  unit: bigint,
) {
  const { marketId, digest, txHash, blockNumber, filledAt, quantity } = f;
  const base = { marketId, digest, txHash, blockNumber, filledAt, quantity };
  if (f.taker === address)
    return {
      ...base,
      role: "TAKER",
      counterparty: f.maker,
      side: f.side,
      priceBps: Number(f.priceBps),
      costMicros: f.takerCost,
      feeMicros: f.fee,
    };
  return {
    ...base,
    role: "MAKER",
    counterparty: f.taker,
    side: f.side === "YES" ? "NO" : "YES",
    priceBps: 10_000 - Number(f.priceBps),
    costMicros: f.makerCost,
    // BlinkMarkets.fillQuote: notional * feeBps * makerFeeShareBps / 1e8, rounded down.
    feeMicros: (
      (BigInt(quantity) * unit * BigInt(feeBps) * BigInt(makerFeeShareBps)) /
      100_000_000n
    ).toString(),
  };
}

export function createMarketReadService(
  deps: TransactionDeps & {
    reader: ProtocolReader;
    content: Pick<ContentStore, "get" | "getUpTo">;
    /** The registered manifest of the one deployment this API serves. */
    deployment: () => Promise<ProtocolDeployment | null>;
    /**
     * The base units of one whole collateral token of that deployment (`collateralOf(...).unit`),
     * given once at startup. Positions use it and never read the deployment per request.
     */
    unit: bigint;
    /** Unix seconds; credit is decayed to this. */
    now?: () => number;
  },
): RouteService {
  const { reader } = deps;
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const found = async <T>(value: Promise<T | null>) => {
    const v = await value;
    if (v === null) throw new IdentityError(404, "NOT_FOUND");
    return v;
  };
  // Never throws: a market whose spec cannot be read is still a market. The hash of a market may name
  // any stored object, so one too large to be a spec is refused by its size and its bytes are not read.
  async function specOf(m: ProtocolMarket): Promise<SpecResult> {
    try {
      const stored = await deps.content.getUpTo(m.specHash, MARKET_SPEC_MAX_BYTES);
      if (!stored) return SPEC_UNAVAILABLE;
      if (!stored.bytes) return { ok: false, error: specTooLarge(stored.object.size) };
      const parsed = parseMarketSpec(stored.bytes);
      return parsed.ok ? { ok: true, spec: parsed.spec } : { ok: false, error: parsed.reason };
    } catch {
      return SPEC_UNAVAILABLE;
    }
  }
  const page = (req: ServiceRequest) => ({
    limit: req.query.limit as number,
    ...(req.query.after === undefined
      ? {}
      : { after: req.query.after as string }),
  });
  async function read(req: ServiceRequest) {
    const id = req.params.id,
      address = req.params.address;
    switch (req.path) {
      case "/v1/deployment":
        return {
          deployment: await found(deps.deployment()),
          index: await reader.health(),
        };
      case "/v1/markets": {
        const state = req.query.state as ProtocolMarket["state"] | undefined;
        const order = req.query.order as "asc" | "desc" | undefined;
        const { items, next } = await reader.markets({
          ...page(req),
          ...(state ? { states: [state] } : {}),
          ...(order === undefined ? {} : { order }),
        });
        return {
          items: await Promise.all(
            items.map(async (market) => ({
              market: listed(market),
              spec: await specOf(market),
            })),
          ),
          next,
          index: await reader.health(),
        };
      }
      case "/v1/markets/:id": {
        const market = await found(reader.market(id!));
        return {
          market,
          spec: await specOf(market),
          proposal: await reader.proposal(market.marketId),
          index: await reader.health(),
        };
      }
      case "/v1/markets/:id/disputes": {
        await found(reader.market(id!));
        return {
          ...(await reader.disputes(id!, page(req))),
          index: await reader.health(),
        };
      }
      case "/v1/disputes/:id": {
        const dispute = await found(reader.dispute(id!)),
          votes = await reader.votes(dispute.disputeId, {
            ...page(req),
            ...(req.query.round === undefined
              ? {}
              : { round: req.query.round as number }),
          });
        return {
          dispute,
          rounds: await reader.rounds(dispute.disputeId),
          // Defence in depth: whatever the reader returned, an unrevealed vote shows no choice.
          votes: votes.items.map((v) => (v.revealed ? v : { ...v, choice: null })),
          next: votes.next,
          index: await reader.health(),
        };
      }
      case "/v1/markets/:id/fees": {
        const market = await found(reader.market(id!));
        return {
          marketId: market.marketId,
          fees: await reader.fees(market.marketId),
          index: await reader.health(),
        };
      }
      case "/v1/accounts/:address": {
        const account = await found(reader.account(address!));
        // The chain clock can run ahead of this host's; never decay to a time before a stored credit.
        const at = Math.max(
          now(),
          ...Object.values(account.credit).map((c) => c.updatedAt),
        );
        const roles = Object.fromEntries(
          await Promise.all(
            RoleName.options.filter((role) => account.roles[role]).map(async (role) => [
              role,
              {
                hasRole: await reader.hasRole(account.address, role),
                ...account.roles[role]!,
                credit: await reader.creditAt(account.address, role, at),
              },
            ]),
          ),
        );
        return {
          address: account.address.toLowerCase(),
          registered: account.registered,
          creditAt: at,
          roles,
          juror: await reader.juror(account.address),
          index: await reader.health(),
        };
      }
      case "/v1/accounts/:address/positions": {
        const { items, next } = await reader.positions(address!, page(req));
        return {
          items: await Promise.all(
            items.map(async (p) => {
              const market = (await reader.market(p.marketId))!;
              return {
                ...p,
                marketState: market.state,
                finalOutcome: market.finalOutcome,
                payoutMicros: payout(
                  market,
                  BigInt(p.yesShares),
                  BigInt(p.noShares),
                  deps.unit,
                  p.costMicros,
                ),
              };
            }),
          ),
          next,
          index: await reader.health(),
        };
      }
      case "/v1/accounts/:address/fills": {
        const { items, next } = await reader.fills(address!, page(req));
        const { params } = await found(deps.deployment());
        return {
          items: items.map((f) => fillOf(f, address!, params, deps.unit)),
          next,
          index: await reader.health(),
        };
      }
      default:
        return { ...(await reader.templates(page(req))), index: await reader.health() };
    }
  }
  // The raw body cannot carry IndexHealth, so every answer of this route sets it in headers. The bytes
  // are immutable but the health is not: no-cache lets a cache keep the bytes yet revalidate.
  const healthHeaders = (h: IndexHealth) => ({
    "Blink-Index-Stale": String(h.stale),
    "Blink-Index-Indexed-Block": String(h.indexedBlock),
    "Blink-Index-Head-Block": String(h.headBlock),
    "Blink-Index-Lag-Seconds": String(h.lagSeconds),
  });
  async function spec(id: string) {
    const headers = healthHeaders(await reader.health());
    const refusal = (status: number, code: string) => ({
      status,
      headers,
      body: { code, message: code, retryable: false, details: {} },
    });
    const market = await reader.market(id);
    if (!market) return refusal(404, "NOT_FOUND");
    // This route serves the stored bytes, whatever they are; damaged ones are as good as missing.
    const stored = await deps.content.get(market.specHash).catch(() => null);
    if (!stored) return refusal(503, "SPEC_UNAVAILABLE");
    const response = storedContentResponse(stored);
    return {
      ...response,
      headers: { ...response.headers, "Cache-Control": "no-cache", ...headers },
    };
  }
  return {
    paths: [...readPaths, ...transactionPaths],
    async handle(req) {
      try {
        if (transactionPaths.includes(req.path))
          return await handleTransaction(deps, req);
        if (req.path === "/v1/markets/:id/spec") return await spec(req.params.id!);
        return { status: 200, body: (await read(req)) as Record<string, unknown> };
      } catch (error) {
        if (error instanceof IdentityError) throw error;
        const code = error instanceof Error ? error.message : "";
        const status: Record<string, number> = {
          INVALID_PAGE: 400,
          INVALID_MARKET_PAGE: 400,
          UNAUTHORIZED: 401,
          IDEMPOTENCY_CONFLICT: 409,
          REQUEST_IN_PROGRESS: 409,
        };
        if (status[code])
          throw new IdentityError(
            status[code]!,
            code.startsWith("INVALID_") && status[code] === 400 ? "INVALID_CURSOR" : code,
          );
        throw error;
      }
    },
  };
}
