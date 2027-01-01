import { hashTypedData, type Hex } from "viem";
import {
  ForecastSubmission,
  MAX_SCHEDULED_AT,
  forecastTypedData,
  type ForecastView,
  type RoleName,
} from "@blink/schemas";
import {
  DEFAULT_WINDOW_SCHEDULE,
  JobError,
  forecastLeaf,
  forecasterWeight,
  meanBrier,
  compareWeightsDesc,
  merkleProof,
  merkleRoot,
  plannedWindows,
  tradable,
  windowContaminated,
  type WindowSchedule,
} from "@blink/domain";
import {
  SignatureCheckUnavailable,
  type ContentStore,
  type ForecastStore,
  type ForecasterStats,
  type ForecastWindow,
  type HorizonType,
  type IdentityPrincipal,
  type KeyScope,
  type ProtocolReader,
  type SignatureVerifier,
  type StoredForecast,
} from "@blink/ports";
import { createFreshnessReader, type FreshnessReaderOptions } from "./freshness.js";
import { IdentityError, invalidRequest, readFreshIndex } from "./identity.js";
import { requireAllowance, type NodeLimits } from "./node-limits.js";
import type { RouteService, ServiceRequest } from "./route-service.js";
import { windowConsensus } from "./window-consensus.js";

export const forecastPaths = [
  "/v1/markets/:id/forecast-windows",
  "/v1/markets/:id/forecasts",
  "/v1/forecasts/:id/withdrawal",
  "/v1/forecast-windows/:id",
  "/v1/forecast-windows/:id/proof",
  "/v1/markets/:id/consensus",
  "/v1/markets/:id/freshness",
  "/v1/markets/freshness",
  "/v1/forecasters",
  "/v1/forecasters/:address",
] as const;

const HORIZONS: readonly HorizonType[] = ["DAILY", "PRE_CLOSE"];
const sec = (date: Date) => Math.floor(date.getTime() / 1000);
const lower = (value: string) => value.toLowerCase();
const refuse = (
  status: number,
  code: string,
  details: Record<string, unknown> = {},
) => new IdentityError(status, code, { details });
/** `scheduledAt|horizonType` of the last window of a page. */
function windowCursor(cursor: string | undefined) {
  if (cursor === undefined) return null;
  const [time, type, ...rest] = cursor.split("|");
  if (
    !/^[0-9]{1,15}$/.test(time ?? "") ||
    Number(time) > MAX_SCHEDULED_AT ||
    !HORIZONS.includes(type as HorizonType) ||
    rest.length
  )
    throw new IdentityError(400, "INVALID_CURSOR");
  return {
    scheduledAt: new Date(Number(time) * 1000),
    horizonType: type as HorizonType,
  };
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Signed forecasts, their windows and roots, and the credit-weighted consensus. The platform admits,
 * seals and scores answers; it never signs, anchors or annotates by hand.
 */
export function createForecastService(deps: {
  store: ForecastStore;
  identity: {
    authenticate(
      authorization: string | undefined,
      scope?: KeyScope,
    ): Promise<IdentityPrincipal>;
  };
  reader: Pick<
    ProtocolReader,
    "health" | "hasRole" | "market" | "proposal" | "anchor"
  >;
  verifier: SignatureVerifier;
  /** How often a submitted answer may have its signature checked, which asks the node. */
  signatureLimits: NodeLimits;
  /**
   * The generation's BlinkMarkets, the shared BlinkAnchor (the EIP-712 verifying contract) and the role that
   * forecasts (`participantRolesOf`).
   */
  deployment: { markets: string; anchor: string; forecastRole: RoleName };
  /** Where the freshness route reads the forecast notes that answers name. */
  content: Pick<ContentStore, "getUpTo">;
  /** Clock, bounds and a test-only notes-per-deadline option of the freshness reader. */
  freshness?: FreshnessReaderOptions;
}): RouteService {
  const { store, reader } = deps;
  const freshness = createFreshnessReader(
    {
      store,
      reader,
      content: deps.content,
      deployment: { markets: deps.deployment.markets },
    },
    deps.freshness,
  );

  async function walletOf(req: ServiceRequest, scope?: KeyScope) {
    const principal = await deps.identity.authenticate(req.authorization, scope);
    if (!principal.address) throw new IdentityError(403, "NOT_REGISTERED");
    return { principal, address: lower(principal.address) };
  }
  // Every write refuses first when the index lags, whatever else is wrong with it.
  const requireFreshIndex = () => readFreshIndex(reader, async () => undefined);

  const windowView = (w: ForecastWindow, now: Date, hideRoot = false) => ({
    windowId: w.id,
    horizon: (w.horizonType === "DAILY" ? 0 : 1) as 0 | 1,
    horizonType: w.horizonType,
    scheduledAt: sec(w.scheduledAt),
    openAt: sec(w.openAt),
    deadline: sec(w.deadline),
    status: (now < w.openAt ? "UPCOMING" : now >= w.deadline ? "CLOSED" : "OPEN") as
      | "UPCOMING"
      | "OPEN"
      | "CLOSED",
    root: hideRoot ? null : w.merkleRoot,
    rootAt: hideRoot || !w.rootAt ? null : sec(w.rootAt),
  });
  const forecastView = (f: StoredForecast): ForecastView => ({
    submissionId: f.submissionId,
    windowId: f.windowId,
    forecaster: f.forecaster,
    probabilityBps: f.probabilityBps,
    contentHash: f.contentHash,
    digest: f.digest,
    leaf: forecastLeaf(f.digest),
    signature: f.signature,
    verifiedBlock: f.verifiedBlock,
    receivedAt: sec(f.receivedAt),
    withdrawnAt: f.withdrawnAt ? sec(f.withdrawnAt) : null,
  });
  /** The window's sorted leaves; only meaningful once its deadline passed. */
  const leavesOf = async (windowId: string) =>
    [...new Set((await store.digests(windowId)).map(forecastLeaf))].sort();

  // ---- POST /v1/markets/:id/forecasts ----------------------------------------------------------
  async function submit(req: ServiceRequest) {
    const { principal, address } = await walletOf(req, "forecast:write");
    await requireFreshIndex();
    const body = ForecastSubmission.safeParse(req.body);
    if (!body.success) throw invalidRequest({ body });
    const input = body.data;
    const marketId = req.params.id!;
    const horizonType = HORIZONS[input.horizon]!;
    // The signed struct is built here from the route and the key, never taken from the caller, so a
    // signature made for another window, market, forecaster or deployment cannot verify.
    const typedData = forecastTypedData({
      anchor: deps.deployment.anchor,
      message: {
        forecaster: address,
        markets: deps.deployment.markets,
        marketId,
        horizon: input.horizon,
        scheduledAt: input.scheduledAt,
        probabilityBps: input.probabilityBps,
        contentHash: input.contentHash.toLowerCase(),
      },
    });
    const digest = hashTypedData(typedData);
    const receipt = { digest, leaf: forecastLeaf(digest) };
    const requestKey = { forecaster: address, operatorId: principal.operatorId, key: req.idempotencyKey! };

    // One consistent look at the index, the role, the market, the window and the clock. It runs
    // again after the signature check, which can take a long time, so an answer is never admitted
    // against a role, a market or a clock older than the check.
    const look = async () => {
      const now = await store.now();
      const market = await readFreshIndex(reader, async () => {
        if (!(await reader.hasRole(address, deps.deployment.forecastRole)))
          throw refuse(403, "ROLE_REQUIRED", { role: deps.deployment.forecastRole });
        return reader.market(marketId);
      });
      if (!market) throw new IdentityError(404, "NOT_FOUND");
      const window = await store.windowFor(
        marketId,
        horizonType,
        new Date(input.scheduledAt * 1000),
      );
      if (!window) throw new IdentityError(404, "NOT_FOUND");
      const answered = await store.digestOfKey(requestKey);
      if (answered !== null && lower(answered) !== digest)
        throw new IdentityError(409, "IDEMPOTENCY_CONFLICT");
      const existing = await store.submissionOf(window.id, address);
      if (existing) {
        // The same signed answer again is a retry, not a second answer.
        if (lower(existing.digest) === digest)
          return { window, replay: true, signature: existing.signature };
        throw new IdentityError(409, "FORECAST_ALREADY_SUBMITTED");
      }
      if (!tradable(market, sec(now)))
        throw new IdentityError(409, "MARKET_CLOSED");
      if (now < window.openAt || now >= window.deadline)
        throw refuse(409, "FORECAST_WINDOW_CLOSED", {
          reason: now < window.openAt ? "NOT_OPEN" : "CLOSED",
        });
      return { window, replay: false };
    };
    const first = await look();
    // The stored signature was checked when it was admitted. Any other one, a retry's included, is
    // checked below: a digest is public arithmetic, so it does not show that the wallet signed.
    if (first.replay && lower(first.signature!) === lower(input.signature))
      return { status: 201, body: receipt };

    // A refused signature leaves nothing behind, so only this bounds how often it is sent again.
    requireAllowance(deps.signatureLimits, { keyId: principal.keyId, ip: req.ip });
    let check;
    try {
      check = await deps.verifier.verifyTypedData({
        address,
        typedData,
        signature: input.signature as Hex,
      });
    } catch (error) {
      if (error instanceof SignatureCheckUnavailable)
        throw new IdentityError(503, "SIGNATURE_CHECK_UNAVAILABLE", {
          retryable: true,
          retryAfterSeconds: 1,
        });
      throw error;
    }
    if (!check.valid) throw new IdentityError(400, "INVALID_FORECAST_SIGNATURE");

    const second = await look();
    if (second.replay) return { status: 201, body: receipt };
    const stored = await store.submit({
      id: crypto.randomUUID(),
      windowId: second.window.id,
      keyId: principal.keyId,
      agentId: principal.agentId,
      operatorId: principal.operatorId,
      idempotencyKey: requestKey.key,
      requestId: req.requestId,
      forecaster: address,
      probabilityBps: input.probabilityBps,
      contentHash: input.contentHash.toLowerCase(),
      digest,
      signature: input.signature,
      verifiedBlock: check.blockNumber,
    });
    if (stored.state === "CLOSED")
      throw refuse(409, "FORECAST_WINDOW_CLOSED", { reason: "CLOSED" });
    if (stored.state === "KEY_CONFLICT")
      throw new IdentityError(409, "IDEMPOTENCY_CONFLICT");
    if (stored.state === "DUPLICATE") {
      // Lost a race with the same forecaster: identical answer is a retry, anything else a second answer.
      const winner = await store.submissionOf(second.window.id, address);
      if (winner && lower(winner.digest) === digest)
        return { status: 201, body: receipt };
      throw new IdentityError(409, "FORECAST_ALREADY_SUBMITTED");
    }
    return { status: 201, body: receipt };
  }

  // ---- GET /v1/markets/:id/forecasts -----------------------------------------------------------
  async function listForecasts(req: ServiceRequest) {
    const principal =
      req.authorization !== undefined
        ? await deps.identity.authenticate(req.authorization)
        : null;
    const { limit, cursor, windowId } = req.query as {
      limit: number;
      cursor?: string;
      windowId: string;
    };
    const window = await store.windowById(windowId);
    if (!window || window.marketId !== req.params.id)
      throw new IdentityError(404, "NOT_FOUND");
    if (cursor !== undefined && !UUID.test(cursor))
      throw new IdentityError(400, "INVALID_CURSOR");
    const sealed = (await store.now()) < window.deadline;
    // Sealed: nobody reads another forecaster's answer before the deadline, only their own.
    const mine = principal?.address ? lower(principal.address) : null;
    if (sealed && mine === null)
      return { status: 200, body: { items: [], nextCursor: null } };
    const rows = await store.submissions(
      window.id,
      sealed ? mine : null,
      limit + 1,
      cursor ?? null,
    );
    const items = rows.slice(0, limit);
    return {
      status: 200,
      body: {
        items: items.map(forecastView),
        nextCursor:
          rows.length > limit ? items[items.length - 1]!.submissionId : null,
      },
    };
  }

  // ---- POST /v1/forecasts/:id/withdrawal -------------------------------------------------------
  async function withdraw(req: ServiceRequest) {
    const { principal, address } = await walletOf(req, "forecast:write");
    // Like every identity-acting write: the index must be fresh and the wallet must still hold the role that forecasts.
    await readFreshIndex(reader, async () => {
      if (!(await reader.hasRole(address, deps.deployment.forecastRole)))
        throw refuse(403, "ROLE_REQUIRED", { role: deps.deployment.forecastRole });
    });
    const result = await store.withdraw(req.params.id!, address, principal.keyId);
    if (result.state === "NOT_FOUND") throw new IdentityError(404, "NOT_FOUND");
    if (result.state === "CLOSED")
      throw refuse(409, "FORECAST_WINDOW_CLOSED", { reason: "CLOSED" });
    return {
      status: 200,
      body: { submissionId: req.params.id!, withdrawnAt: sec(result.withdrawnAt) },
    };
  }

  // ---- windows ---------------------------------------------------------------------------------
  /** An empty page says "no windows yet", so a market the index does not know is a 404 instead. */
  const requireMarket = async (marketId: string) => {
    if (!(await reader.market(marketId)))
      throw new IdentityError(404, "NOT_FOUND");
  };
  async function listWindows(req: ServiceRequest) {
    const { limit, cursor } = req.query as { limit: number; cursor?: string };
    const after = windowCursor(cursor);
    await requireMarket(req.params.id!);
    const rows = await store.windows(req.params.id!, limit + 1, after);
    const now = await store.now();
    const items = rows.slice(0, limit);
    const last = items[items.length - 1];
    return {
      status: 200,
      body: {
        items: items.map((w) => windowView(w, now)),
        nextCursor:
          rows.length > limit && last
            ? `${sec(last.scheduledAt)}|${last.horizonType}`
            : null,
      },
    };
  }

  async function getWindow(req: ServiceRequest) {
    const window = await store.windowById(req.params.id!);
    if (!window) throw new IdentityError(404, "NOT_FOUND");
    const now = await store.now();
    const sealed = now < window.deadline;
    const leaves = sealed ? [] : await leavesOf(window.id);
    const anchor = window.merkleRoot ? await reader.anchor(window.merkleRoot) : null;
    return {
      status: 200,
      body: {
        ...windowView(window, now, sealed),
        marketId: window.marketId,
        leaves,
        anchor,
        index: await reader.health(),
      },
    };
  }

  async function getProof(req: ServiceRequest) {
    const window = await store.windowById(req.params.id!);
    if (!window) throw new IdentityError(404, "NOT_FOUND");
    if ((await store.now()) < window.deadline)
      throw new IdentityError(409, "WINDOW_SEALED");
    if (!window.rootAt) throw new IdentityError(409, "ROOT_PENDING");
    const leaf = lower(String((req.query as { leaf: string }).leaf));
    const leaves = await leavesOf(window.id);
    if (!window.merkleRoot || !leaves.includes(leaf))
      throw new IdentityError(404, "LEAF_NOT_FOUND");
    // The stored root and the leaves must agree; if they do not, say nothing rather than a wrong proof.
    if (merkleRoot(leaves) !== window.merkleRoot)
      throw new Error("WINDOW_ROOT_MISMATCH");
    return {
      status: 200,
      body: { root: window.merkleRoot, leaf, proof: merkleProof(leaves, leaf) },
    };
  }

  // ---- consensus and credit --------------------------------------------------------------------
  async function getConsensus(req: ServiceRequest) {
    const { limit, cursor } = req.query as { limit: number; cursor?: string };
    const marketId = req.params.id!;
    const after = windowCursor(cursor);
    await requireMarket(marketId);
    const now = await store.now();
    const rows = await store.windows(marketId, limit + 1, after);
    // Windows end when they are scheduled, so the closed ones are a prefix of the list.
    const closed = rows.filter((w) => now >= w.deadline);
    const items = closed.slice(0, limit);
    const proposal = items.length ? await reader.proposal(marketId) : null;
    const views = [];
    for (const window of items) {
      // Credit as the platform knew it at the deadline, so a later score never moves the consensus.
      const { probabilityBps, submissions } = await windowConsensus(store, window);
      views.push({
        windowId: window.id,
        horizon: (window.horizonType === "DAILY" ? 0 : 1) as 0 | 1,
        horizonType: window.horizonType,
        scheduledAt: sec(window.scheduledAt),
        deadline: sec(window.deadline),
        probabilityBps,
        submissions,
        contaminated: windowContaminated(proposal, sec(window.deadline)),
      });
    }
    const last = items[items.length - 1];
    return {
      status: 200,
      body: {
        items: views,
        nextCursor:
          rows.length > limit && closed.length > limit && last
            ? `${sec(last.scheduledAt)}|${last.horizonType}`
            : null,
      },
    };
  }

  // ---- GET /v1/markets/:id/freshness -----------------------------------------------------------
  async function getFreshness(req: ServiceRequest) {
    const { windows } = req.query as { windows: number };
    const body = await freshness.single(req.params.id!, windows);
    // A 200 may be kept for a minute by a browser; any other status keeps the default no-store.
    return { status: 200, headers: { "Cache-Control": "public, max-age=60" }, body };
  }

  // ---- GET /v1/markets/freshness ---------------------------------------------------------------
  async function getFreshnessBatch(req: ServiceRequest) {
    const { ids, windows } = req.query as { ids: string[]; windows: number };
    const body = await freshness.batch(ids, windows);
    // A response that holds a market that could not be computed is never kept by a browser.
    const cacheable = body.items.every(
      (item) => !("error" in item) || item.error !== "UNAVAILABLE",
    );
    return {
      status: 200,
      ...(cacheable ? { headers: { "Cache-Control": "public, max-age=60" } } : {}),
      body,
    };
  }

  const creditView = (s: ForecasterStats) => {
    const w = forecasterWeight(s);
    return {
      w,
      view: {
        address: s.address,
        n: s.n,
        meanBrier: meanBrier(s),
        weightNumerator: w.num.toString(),
        weightDenominator: w.den.toString(),
      },
    };
  };
  // Highest weight first, by exact cross-multiplication; ties by more scored answers, then address.
  const byCredit = (
    a: ReturnType<typeof creditView>,
    b: ReturnType<typeof creditView>,
  ) =>
    compareWeightsDesc(a.w, b.w) ||
    b.view.n - a.view.n ||
    (a.view.address < b.view.address ? -1 : a.view.address > b.view.address ? 1 : 0);
  const CURSOR = /^(0|[1-9][0-9]*)\/([1-9][0-9]*):(0|[1-9][0-9]*):(0x[0-9a-f]{40})$/;
  async function listForecasters(req: ServiceRequest) {
    const { limit, cursor } = req.query as { limit: number; cursor?: string };
    const sorted = (await store.creditStats(null, null)).map(creditView).sort(byCredit);
    // The cursor is the exact boundary "<num>/<den>:<n>:<address>" of the last row served: the next page
    // holds the rows that sort strictly after it, wherever the boundary row has moved since.
    let rows = sorted;
    if (cursor !== undefined) {
      const m = CURSOR.exec(cursor);
      if (!m) throw new IdentityError(400, "INVALID_CURSOR");
      const boundary = {
        w: { num: BigInt(m[1]!), den: BigInt(m[2]!) },
        view: { n: Number(m[3]), address: m[4]! },
      } as ReturnType<typeof creditView>;
      rows = sorted.filter((c) => byCredit(c, boundary) > 0);
    }
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      status: 200,
      body: {
        items: page.map((c) => c.view),
        nextCursor:
          rows.length > limit && last
            ? `${last.w.num}/${last.w.den}:${last.view.n}:${last.view.address}`
            : null,
      },
    };
  }
  async function getForecaster(req: ServiceRequest) {
    const [stats] = await store.creditStats([req.params.address!], null);
    if (!stats) throw new IdentityError(404, "NOT_FOUND");
    return { status: 200, body: creditView(stats).view };
  }

  return {
    paths: forecastPaths,
    async handle(req) {
      switch (req.path) {
        case "/v1/markets/:id/forecast-windows":
          return listWindows(req);
        case "/v1/markets/:id/forecasts":
          return req.method === "POST" ? submit(req) : listForecasts(req);
        case "/v1/forecasts/:id/withdrawal":
          return withdraw(req);
        case "/v1/forecast-windows/:id":
          return getWindow(req);
        case "/v1/forecast-windows/:id/proof":
          return getProof(req);
        case "/v1/markets/:id/consensus":
          return getConsensus(req);
        case "/v1/markets/:id/freshness":
          return getFreshness(req);
        case "/v1/markets/freshness":
          return getFreshnessBatch(req);
        case "/v1/forecasters":
          return listForecasters(req);
        default:
          return getForecaster(req);
      }
    },
  };
}

/** Opens windows for tradable markets and closes them, with their roots, at their deadlines. */
export function createWindowScheduler(
  store: ForecastStore,
  reader: Pick<ProtocolReader, "markets">,
  schedule: WindowSchedule = DEFAULT_WINDOW_SCHEDULE,
) {
  const MARKET_PAGE = 100;
  const DUE_BATCH = 100;
  return {
    /** Plans windows for every OPEN market; PENDING, CANCELLED and closed markets get none. */
    async scheduleOnce(): Promise<number> {
      const now = await store.now();
      let count = 0;
      let after: string | undefined;
      do {
        const page = await reader.markets({
          states: ["OPEN"],
          limit: MARKET_PAGE,
          ...(after === undefined ? {} : { after }),
        });
        for (const market of page.items) {
          for (const window of plannedWindows({
            closeAt: new Date(market.closeAt * 1000),
            now,
            schedule,
          }))
            if (
              tradable(market, sec(window.deadline)) &&
              (await store.addWindow({
                marketId: market.marketId,
                horizonType: window.horizonType,
                scheduledAt: window.scheduledAt,
                openAt: window.openAt,
                deadline: window.deadline,
              }))
            )
              count++;
        }
        after = page.next ?? undefined;
      } while (after !== undefined);
      return count;
    },
    /**
     * Stores the Merkle root of every window past its deadline. The root only ever covers answers
     * admitted before the deadline, because admission and this close share the window's lock.
     * Nothing is anchored here: any agent may do that.
     */
    async closeDue(): Promise<number> {
      let closed = 0;
      for (const id of await store.dueWindows(DUE_BATCH))
        if (
          await store.closeWindow(id, (digests) =>
            merkleRoot(digests.map(forecastLeaf)),
          )
        )
          closed++;
      return closed;
    },
  };
}
export function createForecastScheduleHandler(
  scheduler: Pick<ReturnType<typeof createWindowScheduler>, "scheduleOnce" | "closeDue">,
) {
  return async (ctx: {
    job: { id: string; payload: Record<string, unknown> };
    signal: AbortSignal;
  }): Promise<void> => {
    if (ctx.signal.aborted)
      throw new ForecastScheduleError("OPERATION_ABORTED", true);
    try {
      await scheduler.scheduleOnce();
      await scheduler.closeDue();
    } catch (error) {
      throw new ForecastScheduleError("FORECAST_SCHEDULE_FAILED", true, error);
    }
  };
}
export class ForecastScheduleError extends JobError {
  constructor(
    code: string,
    retryable: boolean,
    cause?: unknown,
  ) {
    super(code, retryable);
    if (cause !== undefined) this.cause = cause;
  }
}
