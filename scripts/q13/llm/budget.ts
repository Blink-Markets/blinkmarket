// The spend budget of the LLM runner (Q13 plan, sections 8.2 and 8.5). Spend is bounded, not only checked: every request
// reserves its worst-case cost before it is sent, the reservation is on disk before the request goes out, and the
// response's `usage` settles it.
//
// Money is counted in nano-USD, whole numbers. A price of P USD per million tokens is P x 1,000 nano-USD per token, and
// every price in the table has at most three decimals, so every cost is an exact integer (no floating-point drift).
//
// Spec-silent choices:
// - The reservation prices the counted input at the dearer of the uncached input price and the cache-write price. The plan
//   says "the uncached input price", but a request that writes the cache bills those tokens at the write price (1.25 x
//   the input price on Sonnet 5.5), so only the dearer price is a true worst case that settlement cannot pass.
// - A request that returns no `usage`, or one the table cannot price (a 1-hour cache write, fast speed, priority tier), is
//   charged at its full reservation. So is every failed request (a timeout, a network error, an HTTP error): the plan names
//   the first two, and an HTTP error is treated the same way because the provider's billing of one is not ours to assume.
// - The reservation is made on the counted input plus a margin of 2% (rounded up) and 1,000 tokens, because a count is an
//   estimate: it can sit just under the 100,000-token threshold of the long-prompt tier while the request is billed above it.
// - The tier is chosen from that margined count to reserve, and chosen again at settlement from the usage (input, cache reads
//   and cache writes together). Settlement charges the dearer of the two tiers, so it never charges less than the tier the
//   reservation was made at.
// - A settlement that passes its reservation (the count was too low even with the margin), or that brings the spend to a
//   cap, halts the budget: every later reservation is refused, so the whole run stops.
// - A budget holds an exclusive lock file (`<spend>.lock`, created with O_EXCL) from `open` until `close`. A second open on
//   the same spend file is refused. A lock left by a run that died is cleared only with `clearStaleLock`, and a spend file
//   is read, and its orphaned reservations recovered, only under the lock.
// - Usage is believed only if its four counts are non-negative safe integers (the cache counts may be null or absent); else
//   the full reservation is charged.
// - A price table dated in the future, or not as YYYY-MM-DD, is refused as well as one older than 14 days. Age is counted in
//   whole UTC days from the table's date, and 14 days old is still fresh.
// - Reservations found in spend.json at start-up (a crash between the write and the settlement) are charged in full.
// - The cap of a stage (`capUsd`) bounds the spend recorded under that stage; `approvedCapUsd` bounds the total of all stages.
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const MAX_PRICE_AGE_DAYS = 14;
/** The margin of a reservation on the counted input: 1 / 50 of it (2%, rounded up) and a fixed number of tokens. */
export const RESERVE_MARGIN_DIVISOR = 50;
export const RESERVE_MARGIN_TOKENS = 1000;
const NANO = 1_000_000_000;
const DAY_MS = 86_400_000;
const PRICES_URL = new URL("./prices.json", import.meta.url);

/** Nano-USD per token. */
export type Tier = { input: number; output: number; cacheRead: number; cacheWrite: number };
export type ModelPrices = { standard: Tier; long?: { aboveTokens: number; tier: Tier } };
export type PriceTable = { readOn: string; models: Record<string, ModelPrices> };

/** The fields of an API `usage` object that the budget reads. Others are ignored. */
export type UsageLike = {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  cache_creation?: { ephemeral_1h_input_tokens?: number | null } | null;
  speed?: string | null;
  service_tier?: string | null;
};

// ---------------------------------------------------------------------------------------------------------------------
// Prices
// ---------------------------------------------------------------------------------------------------------------------

function nano(model: string, field: string, usd: unknown): number {
  if (typeof usd !== "number" || !Number.isFinite(usd) || usd <= 0) throw new RangeError(`prices: ${model} ${field} must be a positive number`);
  const scaled = Math.round(usd * 1000);
  if (Math.abs(scaled - usd * 1000) > 1e-6) throw new RangeError(`prices: ${model} ${field} must have at most 3 decimals`);
  return scaled;
}

function tier(model: string, raw: Record<string, unknown> | undefined): Tier {
  if (raw === undefined || typeof raw !== "object") throw new RangeError(`prices: ${model} lacks a price tier`);
  return {
    input: nano(model, "input", raw["input"]),
    output: nano(model, "output", raw["output"]),
    cacheRead: nano(model, "cacheRead", raw["cacheRead"]),
    cacheWrite: nano(model, "cacheWrite", raw["cacheWrite"]),
  };
}

export function loadPrices(source: string | URL = PRICES_URL): PriceTable {
  const parsed = JSON.parse(readFileSync(source, "utf8")) as { readOn?: unknown; models?: Record<string, Record<string, any>> };
  if (typeof parsed.readOn !== "string") throw new RangeError("prices: readOn is missing");
  if (parsed.models === undefined || typeof parsed.models !== "object") throw new RangeError("prices: models are missing");
  const models: Record<string, ModelPrices> = {};
  for (const [model, entry] of Object.entries(parsed.models)) {
    const long = entry["longPrompt"] as Record<string, unknown> | undefined;
    if (long !== undefined && (!Number.isInteger(long["aboveTokens"]) || (long["aboveTokens"] as number) <= 0))
      throw new RangeError(`prices: ${model} longPrompt.aboveTokens must be a positive integer`);
    models[model] = {
      standard: tier(model, entry["standard"]),
      ...(long === undefined ? {} : { long: { aboveTokens: long["aboveTokens"] as number, tier: tier(model, long) } }),
    };
  }
  return { readOn: parsed.readOn, models };
}

export function assertPricesFresh(table: PriceTable, now: Date): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(table.readOn) || Number.isNaN(Date.parse(`${table.readOn}T00:00:00Z`)))
    throw new RangeError(`prices: readOn must be YYYY-MM-DD, not ${table.readOn}`);
  const age = Math.floor((now.getTime() - Date.parse(`${table.readOn}T00:00:00Z`)) / DAY_MS);
  if (age < 0) throw new RangeError(`prices: dated in the future (${table.readOn})`);
  if (age > MAX_PRICE_AGE_DAYS) throw new RangeError(`prices: read on ${table.readOn}, older than ${MAX_PRICE_AGE_DAYS} days; re-check the price table`);
}

/** The price tier of a request: the long-prompt tier when the counted input is above the model's threshold. */
export function priceFor(table: PriceTable, model: string, countedInputTokens: number): { tier: Tier; long: boolean } {
  const prices = table.models[model];
  if (prices === undefined) throw new RangeError(`prices: no price for model ${model}`);
  if (prices.long !== undefined && countedInputTokens > prices.long.aboveTokens) return { tier: prices.long.tier, long: true };
  return { tier: prices.standard, long: false };
}

/** The input tokens a reservation is made for: the counted input plus the margin. */
export function reservedInputTokens(countedInputTokens: number): number {
  if (!Number.isSafeInteger(countedInputTokens) || countedInputTokens < 0) throw new RangeError("the counted input must be a non-negative whole number of tokens");
  return countedInputTokens + Math.ceil(countedInputTokens / RESERVE_MARGIN_DIVISOR) + RESERVE_MARGIN_TOKENS;
}

export function worstCaseNano(table: PriceTable, model: string, countedInputTokens: number, maxTokens: number): number {
  const { tier: prices } = priceFor(table, model, countedInputTokens);
  return countedInputTokens * Math.max(prices.input, prices.cacheWrite) + maxTokens * prices.output;
}

export function costNano(prices: Tier, usage: UsageLike): number {
  return (
    (usage.input_tokens ?? 0) * prices.input +
    (usage.cache_read_input_tokens ?? 0) * prices.cacheRead +
    (usage.cache_creation_input_tokens ?? 0) * prices.cacheWrite +
    (usage.output_tokens ?? 0) * prices.output
  );
}

const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const optionalCount = (value: unknown): boolean => value === undefined || value === null || count(value);

// Can the table price this usage? It holds the 5-minute cache write at standard speed and standard tier only, and believes
// only counts that are non-negative safe integers.
function priceable(usage: UsageLike | null | undefined): usage is UsageLike {
  if (usage === null || usage === undefined || typeof usage !== "object") return false;
  if (!count(usage.input_tokens) || !count(usage.output_tokens)) return false;
  if (!optionalCount(usage.cache_read_input_tokens) || !optionalCount(usage.cache_creation_input_tokens)) return false;
  if ((usage.cache_creation?.ephemeral_1h_input_tokens ?? 0) > 0) return false;
  if (usage.speed !== undefined && usage.speed !== null && usage.speed !== "standard") return false;
  if (usage.service_tier !== undefined && usage.service_tier !== null && usage.service_tier !== "standard") return false;
  return true;
}

export const usd = (nanoUsd: number): string => (nanoUsd / NANO).toFixed(9);
const toNano = (amountUsd: number): number => Math.round(amountUsd * NANO);

// ---------------------------------------------------------------------------------------------------------------------
// The budget
// ---------------------------------------------------------------------------------------------------------------------

export class BudgetExceededError extends Error {
  readonly scope: "stage" | "total";
  constructor(scope: "stage" | "total", needed: number, available: number) {
    super(`the ${scope} cap would be passed: the request needs up to ${usd(needed)} USD and ${usd(Math.max(available, 0))} USD is left`);
    this.name = "BudgetExceededError";
    this.scope = scope;
  }
}

/** The budget is halted: an earlier settlement overran its reservation, or the spend reached a cap. */
export class BudgetHaltedError extends Error {
  constructor(reason: string) {
    super(`the budget is halted: ${reason}`);
    this.name = "BudgetHaltedError";
  }
}

/** Another run holds the lock of the spend file. */
export class BudgetLockedError extends Error {
  constructor(lockPath: string) {
    super(`another run holds the lock ${lockPath}; if that run died, clear the stale lock explicitly`);
    this.name = "BudgetLockedError";
  }
}

export type Halt = { kind: "overrun" | "cap"; reason: string };

type ReservationRecord = { stage: string; model: string; label: string; nano: number };
type State = { version: 1; nextId: number; totalSpentNano: number; stages: Record<string, number>; reservations: Record<string, ReservationRecord> };

export type Reservation = {
  id: string;
  model: string;
  stage: string;
  label: string;
  nano: number;
  tier: Tier;
  long: boolean;
  /** The count the reservation was asked for. */
  countedInputTokens: number;
  /** The count plus the margin: the input the reservation is priced on. */
  reservedInputTokens: number;
};
export type Settlement = { id: string; costNano: number; reservedNano: number; charged: "usage" | "full-reservation"; overrun: boolean; long: boolean };

export type BudgetOptions = {
  spendPath: string;
  /** The cap of this stage, in USD (the `--cap-usd` figure). */
  capUsd: number;
  /** The approved total across all stages, in USD (`approvedCapUsd` in approval.json). */
  approvedCapUsd: number;
  stage: string;
  prices: PriceTable;
  /** The ledger of the progress document, in USD. Required: a missing spend.json while it is above zero stops the run. */
  ledgerUsd: number;
  /** Remove a lock left by a run that died. Only the person says so; never the default. */
  clearStaleLock?: boolean;
};

export class Budget {
  readonly #options: BudgetOptions;
  readonly #stageCap: number;
  readonly #totalCap: number;
  readonly #lockToken: string;
  #state: State;
  #chain: Promise<unknown> = Promise.resolve();
  #halted: Halt | undefined;
  #closed = false;

  private constructor(options: BudgetOptions, state: State, lockToken: string) {
    this.#options = options;
    this.#stageCap = toNano(options.capUsd);
    this.#totalCap = toNano(options.approvedCapUsd);
    this.#state = state;
    this.#lockToken = lockToken;
  }

  /** Why the budget stopped accepting reservations, if it did. */
  get halted(): Halt | undefined {
    return this.#halted;
  }

  static open(options: BudgetOptions): Budget {
    for (const [name, value] of [["cap", options.capUsd], ["approved cap", options.approvedCapUsd]] as const)
      if (!Number.isFinite(value) || value <= 0) throw new RangeError(`the ${name} must be a positive number of USD`);
    if (options.capUsd > options.approvedCapUsd) throw new RangeError(`the cap of ${options.capUsd} USD is above the approved ${options.approvedCapUsd} USD`);
    if (typeof options.ledgerUsd !== "number" || !Number.isFinite(options.ledgerUsd) || options.ledgerUsd < 0)
      throw new RangeError("the progress ledger figure (ledgerUsd) must be a number of USD, zero or more");
    const token = Budget.#lock(options.spendPath, options.clearStaleLock === true);
    try {
      let state: State;
      if (existsSync(options.spendPath)) {
        state = Budget.#parse(options.spendPath);
        // A reservation still on disk belongs to a request whose settlement never ran: charge it in full. This runs only
        // under the lock, so it cannot be a live reservation of another run.
        for (const reservation of Object.values(state.reservations)) {
          state.totalSpentNano += reservation.nano;
          state.stages[reservation.stage] = (state.stages[reservation.stage] ?? 0) + reservation.nano;
        }
        const orphaned = Object.keys(state.reservations).length > 0;
        state.reservations = {};
        const budget = new Budget(options, state, token);
        if (orphaned) budget.#persist();
        return budget;
      }
      if (options.ledgerUsd > 0) throw new Error(`spend.json is missing while the progress ledger is ${options.ledgerUsd} USD; the run stops`);
      state = { version: 1, nextId: 1, totalSpentNano: 0, stages: {}, reservations: {} };
      const budget = new Budget(options, state, token);
      budget.#persist();
      return budget;
    } catch (error) {
      Budget.#unlock(options.spendPath, token);
      throw error;
    }
  }

  // The lock file: created with O_EXCL, so of two runs only one can have it.
  static #lock(spendPath: string, clearStale: boolean): string {
    mkdirSync(dirname(spendPath), { recursive: true });
    const lockPath = `${spendPath}.lock`;
    const token = randomUUID();
    const create = () => {
      const fd = openSync(lockPath, "wx");
      try {
        writeFileSync(fd, `${JSON.stringify({ token, pid: process.pid })}\n`);
      } catch (error) {
        rmSync(lockPath, { force: true });
        throw error;
      } finally {
        closeSync(fd);
      }
    };
    try {
      create();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (!clearStale) throw new BudgetLockedError(lockPath);
      rmSync(lockPath, { force: true });
      try {
        create();
      } catch (again) {
        if ((again as NodeJS.ErrnoException).code === "EEXIST") throw new BudgetLockedError(lockPath);
        throw again;
      }
    }
    return token;
  }

  // Remove the lock only if it is still ours: a cleared lock belongs to the run that took it.
  static #unlock(spendPath: string, token: string): void {
    const lockPath = `${spendPath}.lock`;
    try {
      if ((JSON.parse(readFileSync(lockPath, "utf8")) as { token?: unknown }).token === token) rmSync(lockPath, { force: true });
    } catch {
      // Already gone, or someone else's unreadable file: leave it.
    }
  }

  /** Release the lock. Reservations and settlements after this throw. Closing twice is harmless. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    Budget.#unlock(this.#options.spendPath, this.#lockToken);
  }

  static #parse(path: string): State {
    let raw: any;
    try {
      raw = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      throw new Error("spend.json cannot be read as JSON; the run stops");
    }
    const whole = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
    if (raw?.version !== 1 || !whole(raw.nextId) || !whole(raw.totalSpentNano) || typeof raw.stages !== "object" || raw.stages === null || typeof raw.reservations !== "object" || raw.reservations === null)
      throw new Error("spend.json has an unexpected shape; the run stops");
    for (const value of Object.values(raw.stages)) if (!whole(value)) throw new Error("spend.json has an unexpected shape; the run stops");
    for (const value of Object.values(raw.reservations as Record<string, ReservationRecord>)) if (!whole(value?.nano) || typeof value.stage !== "string") throw new Error("spend.json has an unexpected shape; the run stops");
    return raw as State;
  }

  #persist(): void {
    const { spendPath } = this.#options;
    mkdirSync(dirname(spendPath), { recursive: true });
    const text = `${JSON.stringify({ ...this.#state, totalSpentUsd: usd(this.#state.totalSpentNano) })}\n`;
    writeFileSync(`${spendPath}.tmp`, text);
    renameSync(`${spendPath}.tmp`, spendPath);
  }

  // Everything that reads and then changes the state runs one at a time: the budget lock of section 8.5.
  #locked<T>(work: () => T): Promise<T> {
    const result = this.#chain.then(() => {
      if (this.#closed) throw new Error("the budget is closed");
      return work();
    });
    this.#chain = result.catch(() => undefined);
    return result;
  }

  snapshot(): State {
    return structuredClone(this.#state);
  }

  /**
   * Reserve the worst case of one request, and write the reservation to disk. The input is priced at the counted tokens plus
   * the margin. Throws `BudgetExceededError` when it would pass a cap and `BudgetHaltedError` once the budget is halted.
   */
  reserve(model: string, countedInputTokens: number, maxTokens: number, label: string): Promise<Reservation> {
    return this.#locked(() => {
      if (this.#halted !== undefined) throw new BudgetHaltedError(this.#halted.reason);
      if (!Number.isSafeInteger(maxTokens) || maxTokens < 0) throw new RangeError("max_tokens must be a non-negative whole number");
      const inputTokens = reservedInputTokens(countedInputTokens);
      const { tier: prices, long } = priceFor(this.#options.prices, model, inputTokens);
      const worst = worstCaseNano(this.#options.prices, model, inputTokens, maxTokens);
      const stage = this.#options.stage;
      const reserved = Object.values(this.#state.reservations);
      const totalUsed = this.#state.totalSpentNano + reserved.reduce((sum, r) => sum + r.nano, 0);
      const stageUsed = (this.#state.stages[stage] ?? 0) + reserved.filter((r) => r.stage === stage).reduce((sum, r) => sum + r.nano, 0);
      if (stageUsed + worst > this.#stageCap) throw new BudgetExceededError("stage", worst, this.#stageCap - stageUsed);
      if (totalUsed + worst > this.#totalCap) throw new BudgetExceededError("total", worst, this.#totalCap - totalUsed);
      const id = `r${this.#state.nextId}`;
      this.#state.nextId += 1;
      this.#state.reservations[id] = { stage, model, label, nano: worst };
      this.#persist();
      return { id, model, stage, label, nano: worst, tier: prices, long, countedInputTokens, reservedInputTokens: inputTokens };
    });
  }

  /**
   * Settle a reservation from the response's usage; with no usable usage the full reservation is charged. The usage is
   * charged at the long-prompt tier when its input, cache reads and cache writes together pass the threshold, and never at a
   * cheaper tier than the reservation's.
   */
  settle(reservation: Reservation, usage: UsageLike | null | undefined): Promise<Settlement> {
    return this.#locked(() => {
      const record = this.#state.reservations[reservation.id];
      if (record === undefined) throw new Error(`reservation ${reservation.id} is not open`);
      const priced = priceable(usage) ? this.#priceUsage(reservation, usage) : undefined;
      const cost = priced?.cost ?? reservation.nano;
      const long = priced?.long ?? reservation.long;
      const charged = priced === undefined ? "full-reservation" : "usage";
      delete this.#state.reservations[reservation.id];
      this.#state.totalSpentNano += cost;
      this.#state.stages[reservation.stage] = (this.#state.stages[reservation.stage] ?? 0) + cost;
      this.#persist();
      const overrun = cost > reservation.nano;
      if (overrun) this.#halt("overrun", `request ${reservation.label} overran its reservation: ${usd(cost)} USD charged against ${usd(reservation.nano)} USD reserved`);
      else if (this.#state.totalSpentNano >= this.#totalCap) this.#halt("cap", `the total spend of ${usd(this.#state.totalSpentNano)} USD reached the approved cap`);
      else if ((this.#state.stages[reservation.stage] ?? 0) >= this.#stageCap) this.#halt("cap", `the spend of stage ${reservation.stage} reached its cap of ${usd(this.#stageCap)} USD`);
      return { id: reservation.id, costNano: cost, reservedNano: reservation.nano, charged, overrun, long };
    });
  }

  // The cost of a believable usage, at the dearer of the reservation's tier and the tier its own token count falls in.
  #priceUsage(reservation: Reservation, usage: UsageLike): { cost: number; long: boolean } | undefined {
    const total = (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
    const derived = priceFor(this.#options.prices, reservation.model, total);
    const cost = costNano(derived.long ? derived.tier : reservation.tier, usage);
    // A sum that is not a safe integer cannot be trusted either.
    return Number.isSafeInteger(cost) ? { cost, long: reservation.long || derived.long } : undefined;
  }

  #halt(kind: Halt["kind"], reason: string): void {
    this.#halted ??= { kind, reason };
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// The approval file (written only by Task 10, after the user answers SQ1)
// ---------------------------------------------------------------------------------------------------------------------

export type Approval = { approvedCapUsd: number; stageCaps: Record<string, number> };

/** Read and check approval.json. Throws a plain Error naming the problem; the runner turns it into a refusal. */
export function loadApproval(path: string): Approval {
  if (!existsSync(path)) throw new Error(`no approval file at ${path}`);
  let raw: any;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error("the approval file is not valid JSON");
  }
  const positive = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;
  if (!positive(raw?.approvedCapUsd)) throw new Error("the approval file lacks a positive approvedCapUsd");
  const stageCaps: Record<string, number> = {};
  for (const [name, cap] of Object.entries(raw.stageCaps ?? {})) {
    if (!positive(cap)) throw new Error(`the approval file's stage cap ${name} is not a positive number`);
    if (cap > raw.approvedCapUsd) throw new Error(`the approval file's stage cap ${name} is above approvedCapUsd`);
    stageCaps[name] = cap;
  }
  return { approvedCapUsd: raw.approvedCapUsd, stageCaps };
}
