import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Budget,
  BudgetExceededError,
  BudgetHaltedError,
  BudgetLockedError,
  MAX_PRICE_AGE_DAYS,
  assertPricesFresh,
  costNano,
  loadPrices,
  priceFor,
  worstCaseNano,
  type PriceTable,
} from "../scripts/q13/llm/budget.ts";
import {
  DEFAULT_APPROVAL_PATH,
  DEFAULT_MAX_STEPS,
  RunnerRefusal,
  runRun,
  startRunner,
  type ParticipantSpec,
  type StartOptions,
  type ToolRegistry,
} from "../scripts/q13/llm/runner.ts";

// Q13 plan, Task 8 part A (sections 4.3 and 8.5): the spend budget, the price table and the runner core, all against a
// fake transport. No test here touches the network, and none carries a real key. Money is asserted in nano-USD
// (1 token at 1 USD per million tokens costs 1,000 nano-USD), so every figure below is an exact integer.

const KEY = "sk-ant-api03-FAKEFAKEFAKEFAKEFAKE-test-only";
const PRICES = loadPrices();
// The reservation prices the counted input plus a margin: 2% (rounded up) and 1,000 tokens. Written out here, not imported,
// so a change of the margin fails the figures below.
const bound = (counted: number) => counted + Math.ceil(counted / 50) + 1000;
// Sonnet 5.5, 10,000 counted input tokens (11,200 with the margin) and max_tokens 8,000: 11,200 x 2,500 (the cache-write
// price is the dearer input price) + 8,000 x 10,000 = 108,000,000 nano-USD.
const SONNET_WORST = 108_000_000;

function directory(prefix = "q13-llm-budget-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

// ---------------------------------------------------------------------------------------------------------------------
// A fake transport: the SDK's `fetch` seam, returning canned responses.
// ---------------------------------------------------------------------------------------------------------------------

type Call = { url: string; path: string; body: Record<string, unknown>; headers: Record<string, string>; signal: AbortSignal | undefined };
type Handler = (call: Call, index: number) => Response | Promise<Response>;

function transport(handler: Handler, options: { countTokens?: number | "fail" } = {}) {
  const calls: Call[] = [];
  const counted = options.countTokens ?? 10_000;
  const fetchLike = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const path = new URL(url).pathname;
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => (headers[name] = value));
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    const call: Call = { url, path, body, headers, signal: init?.signal ?? undefined };
    if (path === "/v1/messages/count_tokens") {
      if (counted === "fail") return json({ type: "error", error: { type: "api_error", message: "count failed" } }, 500);
      return json({ input_tokens: counted });
    }
    calls.push(call);
    const reply = await handler(call, calls.length - 1);
    if (init?.signal?.aborted) throw new DOMException("aborted", "AbortError");
    return reply;
  };
  return { fetch: fetchLike as typeof fetch, calls };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "request-id": "req_fake" } });
}

type UsageFigures = { input?: number; read?: number; write?: number; output?: number };
function message(options: { stop?: string; text?: string; tools?: { name: string; input: unknown }[]; usage?: UsageFigures | null }): Response {
  const usage = options.usage === undefined ? { input: 1, output: 1 } : options.usage;
  const content: unknown[] = [];
  if (options.text !== undefined) content.push({ type: "text", text: options.text, citations: null });
  (options.tools ?? []).forEach((tool, i) => content.push({ type: "tool_use", id: `toolu_${i}`, name: tool.name, input: tool.input }));
  return json({
    id: "msg_fake",
    type: "message",
    role: "assistant",
    model: "claude-sonnet-5-5",
    content,
    stop_reason: options.stop ?? ((options.tools?.length ?? 0) > 0 ? "tool_use" : "end_turn"),
    stop_sequence: null,
    stop_details: null,
    ...(usage === null
      ? {}
      : {
          usage: {
            input_tokens: usage.input ?? 0,
            output_tokens: usage.output ?? 0,
            cache_read_input_tokens: usage.read ?? 0,
            cache_creation_input_tokens: usage.write ?? 0,
          },
        }),
  });
}

const registry: ToolRegistry = {
  definitions: [
    { name: "echo", description: "Echo the arguments.", input_schema: { type: "object", properties: {} } },
    { name: "finish", description: "End this participant.", input_schema: { type: "object", properties: {} } },
  ],
  async execute(name, input) {
    if (name === "finish") return { content: "finished", finished: true };
    return { content: JSON.stringify(input), action: { name, input } };
  },
};

function participant(id: string, overrides: Partial<ParticipantSpec> = {}): ParticipantSpec {
  return {
    id,
    role: "free attacker",
    model: "claude-sonnet-5-5",
    effort: "high",
    system: "THE RULES PREFIX",
    firstMessage: "You hold 100 shares.",
    tools: registry,
    ...overrides,
  };
}

type Setup = { directory: string; spendPath: string; options: StartOptions };
function setup(fetchLike: typeof fetch, overrides: Partial<StartOptions> = {}): Setup {
  const dir = directory();
  const approvalPath = join(dir, "test-approval.json");
  writeFileSync(approvalPath, JSON.stringify({ approvedCapUsd: 900, stageCaps: { pilot: 60, stage1: 500, stage2: 340 } }));
  const options: StartOptions = {
    transport: fetchLike,
    env: { ANTHROPIC_API_KEY: KEY },
    capUsd: 10,
    stage: "pilot",
    ledgerUsd: 0,
    approvalPath,
    logRoot: join(dir, "logs"),
    now: () => new Date("2026-12-04T00:00:00Z"),
    sleep: async () => undefined,
    ...overrides,
  };
  return { directory: dir, spendPath: join(options.logRoot ?? dir, "spend.json"), options };
}

// A getter the compiler does not narrow after an assertion on it.
const haltOf = (budget: Budget) => budget.halted;
const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8")) as Record<string, any>;
const readLines = (path: string) => readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, any>);
const messageCalls = (calls: Call[]) => calls.filter((call) => call.path === "/v1/messages");

// ---------------------------------------------------------------------------------------------------------------------
// The price table
// ---------------------------------------------------------------------------------------------------------------------

test("the price table carries the section 8.2 prices of the four models, in nano-USD per token", () => {
  assert.equal(PRICES.readOn, "2026-11-27");
  assert.deepEqual(Object.keys(PRICES.models).sort(), ["claude-fable-5-2", "claude-haiku-5-5", "claude-opus-5-5", "claude-sonnet-5-5"]);
  const standard = (model: string) => PRICES.models[model]!.standard;
  assert.deepEqual(standard("claude-haiku-5-5"), { input: 100, output: 500, cacheRead: 10, cacheWrite: 125 });
  assert.deepEqual(standard("claude-sonnet-5-5"), { input: 2000, output: 10_000, cacheRead: 100, cacheWrite: 2500 });
  assert.deepEqual(standard("claude-opus-5-5"), { input: 4000, output: 20_000, cacheRead: 200, cacheWrite: 5000 });
  assert.deepEqual(standard("claude-fable-5-2"), { input: 8000, output: 40_000, cacheRead: 200, cacheWrite: 10_000 });
  assert.deepEqual(PRICES.models["claude-haiku-5-5"]!.long, {
    aboveTokens: 100_000,
    tier: { input: 500, output: 2500, cacheRead: 50, cacheWrite: 625 },
  });
  for (const model of ["claude-sonnet-5-5", "claude-opus-5-5", "claude-fable-5-2"]) assert.equal(PRICES.models[model]!.long, undefined, model);
});

test("prices older than 14 days are refused, and so are prices dated in the future or not at all", () => {
  assert.equal(MAX_PRICE_AGE_DAYS, 14);
  assert.doesNotThrow(() => assertPricesFresh(PRICES, new Date("2026-11-27T00:00:00Z")));
  assert.doesNotThrow(() => assertPricesFresh(PRICES, new Date("2026-12-11T23:59:59Z")), "14 days old");
  assert.throws(() => assertPricesFresh(PRICES, new Date("2026-12-12T00:00:00Z")), /older than 14 days/);
  assert.throws(() => assertPricesFresh(PRICES, new Date("2026-11-26T23:59:59Z")), /dated in the future/);
  assert.throws(() => assertPricesFresh({ ...PRICES, readOn: "27 Nov" }, new Date("2026-12-01T00:00:00Z")), /YYYY-MM-DD/);
});

test("a price table that cannot be exact in nano-USD, or lacks a model's price, is refused", () => {
  const dir = directory();
  const bad = join(dir, "bad-prices.json");
  const table = (input: number) => ({
    readOn: "2026-11-27",
    models: { "claude-sonnet-5-5": { standard: { input, output: 10, cacheRead: 0.1, cacheWrite: 2.5 } } },
  });
  writeFileSync(bad, JSON.stringify(table(2.0005)));
  assert.throws(() => loadPrices(bad), /at most 3 decimals/);
  writeFileSync(bad, JSON.stringify(table(-2)));
  assert.throws(() => loadPrices(bad), /positive/);
  writeFileSync(bad, JSON.stringify(table(2)));
  assert.doesNotThrow(() => loadPrices(bad));
  assert.throws(() => priceFor(PRICES, "claude-unknown-1", 5), /no price/);
});

test("a Haiku request of 100,001 counted input tokens uses the long-prompt prices and one of 100,000 the standard prices", () => {
  const haiku = "claude-haiku-5-5";
  const standard = priceFor(PRICES, haiku, 100_000);
  const long = priceFor(PRICES, haiku, 100_001);
  assert.equal(standard.long, false);
  assert.equal(long.long, true);
  assert.deepEqual(standard.tier, { input: 100, output: 500, cacheRead: 10, cacheWrite: 125 });
  assert.deepEqual(long.tier, { input: 500, output: 2500, cacheRead: 50, cacheWrite: 625 });
  // Reservation: counted x dearer input price + 8,000 x output price.
  assert.equal(worstCaseNano(PRICES, haiku, 100_000, 8000), 100_000 * 125 + 8000 * 500); // 16,500,000
  assert.equal(worstCaseNano(PRICES, haiku, 100_001, 8000), 100_001 * 625 + 8000 * 2500); // 82,500,625
  // Settlement uses the reservation's tier for the whole request.
  const usage = { input_tokens: 1, cache_read_input_tokens: 100_000, cache_creation_input_tokens: 0, output_tokens: 10 };
  assert.equal(costNano(long.tier, usage), 500 + 100_000 * 50 + 10 * 2500); // 5,025,500
  assert.equal(costNano(standard.tier, usage), 100 + 100_000 * 10 + 10 * 500); // 1,005,100
  // Only Haiku has a long tier: Sonnet at 500,000 tokens stays on the standard prices.
  assert.equal(priceFor(PRICES, "claude-sonnet-5-5", 500_000).long, false);
});

test("the spend of a response comes from its usage, with the cache-read and cache-write prices", () => {
  const tier = priceFor(PRICES, "claude-sonnet-5-5", 10).tier;
  const usage = { input_tokens: 1000, cache_read_input_tokens: 50_000, cache_creation_input_tokens: 2000, output_tokens: 500 };
  // 1,000 x 2,000 + 50,000 x 100 + 2,000 x 2,500 + 500 x 10,000 = 2,000,000 + 5,000,000 + 5,000,000 + 5,000,000.
  assert.equal(costNano(tier, usage), 17_000_000);
  // Null cache fields (a response with no caching) cost nothing for the cache.
  assert.equal(costNano(tier, { input_tokens: 1000, cache_read_input_tokens: null, cache_creation_input_tokens: null, output_tokens: 500 }), 7_000_000);
  // The same usage on Opus: 4,000 + 200 and 5,000 and 20,000 per token.
  const opus = priceFor(PRICES, "claude-opus-5-5", 10).tier;
  assert.equal(costNano(opus, usage), 1000 * 4000 + 50_000 * 200 + 2000 * 5000 + 500 * 20_000); // 34,000,000
});

// ---------------------------------------------------------------------------------------------------------------------
// The budget: reservations, the cap, the lock and the state file
// ---------------------------------------------------------------------------------------------------------------------

function openBudget(spendPath: string, overrides: Partial<Parameters<typeof Budget.open>[0]> = {}): Budget {
  return Budget.open({ spendPath, capUsd: 0.2, approvedCapUsd: 900, stage: "pilot", prices: PRICES, ledgerUsd: 0, ...overrides });
}

test("a reservation is written to spend.json before the request, and settled from usage after it", async () => {
  const dir = directory();
  const spendPath = join(dir, "spend.json");
  const budget = openBudget(spendPath);
  const reservation = await budget.reserve("claude-sonnet-5-5", 10_000, 8000, "p1");
  assert.equal(reservation.nano, SONNET_WORST);
  let state = readJson(spendPath);
  assert.equal(state.totalSpentNano, 0);
  assert.deepEqual(Object.values(state.reservations).map((r: any) => r.nano), [SONNET_WORST]);
  const settlement = await budget.settle(reservation, { input_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 9000, output_tokens: 700 });
  assert.equal(settlement.costNano, 31_500_000);
  assert.equal(settlement.charged, "usage");
  state = readJson(spendPath);
  assert.equal(state.totalSpentNano, 31_500_000);
  assert.deepEqual(state.stages, { pilot: 31_500_000 });
  assert.deepEqual(state.reservations, {});
});

test("a reservation is refused when spent plus reserved plus its worst case would pass the cap, and allowed at the cap", async () => {
  const spendPath = join(directory(), "spend.json");
  // 0.1079 USD is 107,900,000 nano-USD, 100,000 short of the worst case.
  const tight = openBudget(spendPath, { capUsd: 0.1079 });
  await assert.rejects(() => tight.reserve("claude-sonnet-5-5", 10_000, 8000, "p1"), (error: unknown) => error instanceof BudgetExceededError && error.scope === "stage");
  assert.deepEqual(readJson(spendPath).reservations, {}, "a refused reservation leaves no trace");
  tight.close();
  const exact = openBudget(join(directory(), "spend.json"), { capUsd: 0.108 });
  await assert.doesNotReject(() => exact.reserve("claude-sonnet-5-5", 10_000, 8000, "p1"));
  // A second one on top of the first (108M reserved) would pass 0.108 whatever its size.
  await assert.rejects(() => exact.reserve("claude-sonnet-5-5", 1, 1, "p1"), BudgetExceededError);
});

test("the total across stages is capped by the approved figure as well as each stage by its own cap", async () => {
  const spendPath = join(directory(), "spend.json");
  const pilot = openBudget(spendPath, { capUsd: 0.15, approvedCapUsd: 0.15, stage: "pilot" });
  const first = await pilot.reserve("claude-sonnet-5-5", 10_000, 8000, "p1");
  await pilot.settle(first, { input_tokens: 10_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 8000 }); // 100,000,000
  assert.equal(readJson(spendPath).totalSpentNano, 100_000_000);
  pilot.close();
  // Another stage in the same state file: its own spend is 0, so its cap of 0.15 holds the request; the approved total does not.
  const next = openBudget(spendPath, { capUsd: 0.15, approvedCapUsd: 0.15, stage: "stage1" });
  await assert.rejects(() => next.reserve("claude-sonnet-5-5", 10_000, 8000, "p1"), (error: unknown) => error instanceof BudgetExceededError && error.scope === "total");
  const small = await next.reserve("claude-sonnet-5-5", 1000, 100, "p1"); // 2,020 x 2,500 + 100 x 10,000 = 6,050,000
  assert.equal(small.nano, 6_050_000);
  // The open reservation counts toward the total: 100,000,000 spent + 6,050,000 reserved + 52,750,000 (5,000 counted, 6,100
  // with the margin, x 2,500 + 3,750 x 10,000) is 158,800,000, over 150,000,000.
  assert.equal(worstCaseNano(PRICES, "claude-sonnet-5-5", bound(5000), 3750), 52_750_000);
  await assert.rejects(() => next.reserve("claude-sonnet-5-5", 5000, 3750, "p1"), (error: unknown) => error instanceof BudgetExceededError && error.scope === "total");
  await next.settle(small, null); // charged in full: 106,050,000 spent
  await assert.doesNotReject(() => next.reserve("claude-sonnet-5-5", 4000, 3000, "p1")); // 42,700,000: 148,750,000 <= 150,000,000
});

test("a reservation that brings the total exactly to the approved figure is allowed", async () => {
  // The stage cap and the approved total are both 0.108 USD: the check of the total alone decides (kills `>` becoming `>=`).
  const budget = openBudget(join(directory(), "spend.json"), { capUsd: 0.108, approvedCapUsd: 0.108 });
  const reservation = await budget.reserve("claude-sonnet-5-5", 10_000, 8000, "p1");
  assert.equal(reservation.nano, 108_000_000);
  await assert.rejects(() => budget.reserve("claude-sonnet-5-5", 1, 1, "p1"), (error: unknown) => error instanceof BudgetExceededError && error.scope === "stage");
});

test("concurrent reservations cannot together exceed the cap", async () => {
  const spendPath = join(directory(), "spend.json");
  // The cap holds two worst cases (2 x 42,700,000 of 100,000,000) but not three.
  const budget = openBudget(spendPath, { capUsd: 0.1 });
  const worst = worstCaseNano(PRICES, "claude-sonnet-5-5", bound(4000), 3000); // 5,080 x 2,500 + 3,000 x 10,000 = 42,700,000
  assert.equal(worst, 42_700_000);
  const attempts = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => budget.reserve("claude-sonnet-5-5", 4000, 3000, `p${i}`)));
  assert.equal(attempts.filter((a) => a.status === "fulfilled").length, 2);
  assert.equal(attempts.filter((a) => a.status === "rejected" && a.reason instanceof BudgetExceededError).length, 4);
  const reserved = Object.values(readJson(spendPath).reservations).reduce((sum: number, r: any) => sum + r.nano, 0);
  assert.equal(reserved, 85_400_000);
});

test("a request with no usage, or with usage the table cannot price, is charged its full reservation", async () => {
  const budget = openBudget(join(directory(), "spend.json"), { capUsd: 5 });
  const base = { input_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 5 };
  for (const usage of [
    undefined,
    null,
    { ...base, cache_creation: { ephemeral_1h_input_tokens: 3, ephemeral_5m_input_tokens: 0 } },
    { ...base, speed: "fast" },
    { ...base, service_tier: "priority" },
    // Counts that are not non-negative safe integers are not believed.
    { ...base, input_tokens: -1_000_000 },
    { ...base, output_tokens: 1.5 },
    { ...base, output_tokens: Number.NaN },
    { ...base, input_tokens: "5" },
    { ...base, cache_read_input_tokens: -5 },
    { ...base, cache_creation_input_tokens: 2.5 },
    { ...base, cache_creation_input_tokens: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    const reservation = await budget.reserve("claude-sonnet-5-5", 10_000, 8000, "p1");
    const settlement = await budget.settle(reservation, usage as never);
    assert.equal(settlement.costNano, SONNET_WORST, JSON.stringify(usage));
    assert.equal(settlement.charged, "full-reservation", JSON.stringify(usage));
  }
  assert.equal(budget.snapshot().totalSpentNano, 12 * SONNET_WORST);
  // Usage the table can price, with the 5-minute cache write and standard speed, is charged by usage.
  const reservation = await budget.reserve("claude-sonnet-5-5", 10_000, 8000, "p1");
  const priced = await budget.settle(reservation, { ...base, cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 }, speed: "standard", service_tier: "standard" } as never);
  assert.equal(priced.costNano, 5 * 2000 + 5 * 10_000);
  assert.equal(priced.charged, "usage");
});

test("a reservation left behind by a crash is charged in full when the state file is reopened", async () => {
  const spendPath = join(directory(), "spend.json");
  const crashed = openBudget(spendPath);
  await crashed.reserve("claude-sonnet-5-5", 10_000, 8000, "p1"); // never settled
  // The crashed run never released its lock, so the file is locked until the person says it is stale.
  assert.throws(() => openBudget(spendPath), BudgetLockedError);
  const reopened = openBudget(spendPath, { clearStaleLock: true });
  assert.equal(reopened.snapshot().totalSpentNano, SONNET_WORST);
  assert.deepEqual(reopened.snapshot().reservations, {});
  assert.equal(readJson(spendPath).totalSpentNano, SONNET_WORST);
});

test("the state file missing while the progress ledger is not zero stops the run; a corrupt file does too", () => {
  const dir = directory();
  const spendPath = join(dir, "spend.json");
  assert.throws(() => openBudget(spendPath, { ledgerUsd: 12.5 }), /spend\.json is missing/);
  assert.equal(existsSync(spendPath), false);
  assert.equal(existsSync(`${spendPath}.lock`), false, "a refused open releases its lock");
  openBudget(spendPath, { ledgerUsd: 0 }).close();
  // With the file present, a non-zero ledger is fine.
  openBudget(spendPath, { ledgerUsd: 12.5 }).close();
  writeFileSync(spendPath, "{not json");
  assert.throws(() => openBudget(spendPath), /spend\.json/);
  assert.equal(existsSync(`${spendPath}.lock`), false);
  // The ledger is required: without a figure the file cannot be judged missing.
  for (const ledgerUsd of [undefined, Number.NaN, -1, "0"]) assert.throws(() => openBudget(join(dir, "other.json"), { ledgerUsd } as never), /ledger/, String(ledgerUsd));
});

test("a cap above the approved figure, or not above zero, cannot open a budget", () => {
  const spendPath = join(directory(), "spend.json");
  assert.throws(() => openBudget(spendPath, { capUsd: 900.01, approvedCapUsd: 900 }), /above the approved/);
  assert.throws(() => openBudget(spendPath, { capUsd: 0 }), /positive/);
  assert.throws(() => openBudget(spendPath, { capUsd: Number.NaN }), /positive/);
  openBudget(spendPath, { capUsd: 900, approvedCapUsd: 900 }).close();
});

// ---------------------------------------------------------------------------------------------------------------------
// The runner refuses to start
// ---------------------------------------------------------------------------------------------------------------------

async function refusal(setupResult: Setup): Promise<RunnerRefusal> {
  try {
    await startRunner(setupResult.options);
  } catch (error) {
    assert.ok(error instanceof RunnerRefusal, String(error));
    return error;
  }
  throw new assert.AssertionError({ message: "the runner started" });
}

test("the runner refuses to start without a key, and no request is made and no state is written", async () => {
  const { fetch, calls } = transport(() => message({ text: "x" }));
  for (const env of [{}, { ANTHROPIC_API_KEY: "" }, { ANTHROPIC_API_KEY: "   " }]) {
    const s = setup(fetch, { env });
    const error = await refusal(s);
    assert.equal(error.code, "NO_KEY");
    assert.equal(existsSync(s.spendPath), false);
  }
  assert.equal(calls.length, 0);
});

test("the runner refuses to start without --cap-usd, with a cap that is not above zero, or with one above the approved figure", async () => {
  const { fetch, calls } = transport(() => message({ text: "x" }));
  const missing = setup(fetch);
  delete missing.options.capUsd;
  assert.equal((await refusal(missing)).code, "NO_CAP");
  for (const capUsd of [0, -1, Number.NaN]) assert.equal((await refusal(setup(fetch, { capUsd }))).code, "NO_CAP", String(capUsd));
  assert.equal((await refusal(setup(fetch, { capUsd: 900.01 }))).code, "CAP_ABOVE_APPROVAL");
  assert.equal((await refusal(setup(fetch, { capUsd: 60.01, stage: "pilot" }))).code, "CAP_ABOVE_STAGE");
  assert.equal((await refusal(setup(fetch, { capUsd: 10, stage: "stage9" }))).code, "STAGE_UNKNOWN");
  assert.equal(calls.length, 0);
});

test("the runner refuses a run with no stage, and one whose ledger figure is missing or not a number", async () => {
  const { fetch, calls } = transport(() => message({ text: "x" }));
  const unstaged = setup(fetch);
  delete (unstaged.options as { stage?: string }).stage;
  const noStage = await refusal(unstaged);
  assert.equal(noStage.code, "STAGE_UNKNOWN");
  assert.match(noStage.message, /stage/);
  assert.equal(existsSync(unstaged.spendPath), false);
  for (const ledgerUsd of [undefined, Number.NaN, -1, "0"]) {
    const s = setup(fetch, { ledgerUsd: ledgerUsd as never });
    assert.equal((await refusal(s)).code, "LEDGER", String(ledgerUsd));
    assert.equal(existsSync(s.spendPath), false);
  }
  assert.equal(calls.length, 0);
});

test("the runner refuses to start unless the transport is a function", async () => {
  for (const bad of [undefined, null, "https://api.anthropic.com", {}, 7]) {
    const s = setup(bad as never);
    const error = await refusal(s);
    assert.equal(error.code, "NO_TRANSPORT", String(bad));
    assert.equal(existsSync(s.spendPath), false);
  }
});

test("two runs cannot share a spend file: the second is refused while the first holds the lock, and a stale lock needs an explicit flag", async () => {
  const { fetch, calls } = transport(() => message({ tools: [{ name: "finish", input: {} }], usage: { input: 1, output: 1 } }));
  const first = setup(fetch);
  const runner = await startRunner(first.options);
  assert.equal(existsSync(`${first.spendPath}.lock`), true);
  await runRun(runner, { runId: "held", participants: [participant("p1")] });
  const spendBefore = readFileSync(first.spendPath, "utf8");
  const second = { ...first, options: { ...first.options } };
  assert.equal((await refusal(second)).code, "LOCKED");
  assert.equal(readFileSync(first.spendPath, "utf8"), spendBefore, "the refused run changed nothing");
  runner.close();
  assert.equal(existsSync(`${first.spendPath}.lock`), false);
  // A run that died keeps its lock; only the explicit flag clears it.
  const crashed = await startRunner(first.options);
  assert.ok(crashed);
  assert.equal((await refusal(second)).code, "LOCKED");
  await assert.doesNotReject(() => startRunner({ ...second.options, clearStaleLock: true }));
  assert.equal(calls.length, 1);
});

test("the runner refuses to start without an approval file, or with a malformed one", async () => {
  const { fetch, calls } = transport(() => message({ text: "x" }));
  const none = setup(fetch);
  none.options.approvalPath = join(none.directory, "no-such-approval.json");
  assert.equal((await refusal(none)).code, "NO_APPROVAL");
  for (const text of ["{not json", "{}", JSON.stringify({ approvedCapUsd: -5 }), JSON.stringify({ approvedCapUsd: 100, stageCaps: { pilot: 101 } })]) {
    const s = setup(fetch);
    writeFileSync(s.options.approvalPath!, text);
    assert.equal((await refusal(s)).code, "NO_APPROVAL", text);
  }
  assert.equal(calls.length, 0);
});

test("the default approval path is scripts/q13/llm/approval.json, which only Task 10 creates", () => {
  assert.match(DEFAULT_APPROVAL_PATH.replaceAll("\\", "/"), /scripts\/q13\/llm\/approval\.json$/);
});

test("the runner refuses to start on prices older than 14 days, and on a missing ledger", async () => {
  const { fetch, calls } = transport(() => message({ text: "x" }));
  const stale = setup(fetch, { now: () => new Date("2026-12-12T00:00:00Z") });
  assert.equal((await refusal(stale)).code, "STALE_PRICES");
  const fresh = setup(fetch, { now: () => new Date("2026-12-11T00:00:00Z") });
  await assert.doesNotReject(() => startRunner(fresh.options));
  const ledger = setup(fetch, { ledgerUsd: 3 });
  assert.equal((await refusal(ledger)).code, "LEDGER");
  assert.equal(calls.length, 0);
});

test("the client is built with maxRetries 0 and the injected transport", async () => {
  const { fetch, calls } = transport(() => message({ text: "x" }));
  const runner = await startRunner(setup(fetch).options);
  assert.equal(runner.client.maxRetries, 0);
  // With the SDK's own retries off, a 500 reaches the transport exactly once per runner attempt.
  const failing = transport(() => json({ type: "error", error: { type: "api_error", message: "boom" } }, 500));
  const s = setup(failing.fetch, { maxRetriesPerStep: 0 });
  const result = await runRun(await startRunner(s.options), { runId: "retries-off", participants: [participant("p1")] });
  assert.equal(messageCalls(failing.calls).length, 1);
  assert.equal(result.participants[0]!.status, "failed");
  assert.equal(calls.length, 0);
});

// ---------------------------------------------------------------------------------------------------------------------
// The run loop
// ---------------------------------------------------------------------------------------------------------------------

test("a request carries the section 4.3 settings: exact model id, automatic tool choice, explicit effort, cached rules prefix, no fallback", async () => {
  const t = transport(() => message({ tools: [{ name: "finish", input: {} }], usage: { input: 10, output: 10 } }));
  const s = setup(t.fetch);
  await runRun(await startRunner(s.options), { runId: "shape", participants: [participant("p1", { model: "claude-opus-5-5", effort: "xhigh" })] });
  const [request] = messageCalls(t.calls);
  // SDK 1.3.0 sends an API key as a bearer credential.
  assert.equal(request!.headers["authorization"], `Bearer ${KEY}`);
  assert.equal(request!.body["model"], "claude-opus-5-5");
  assert.equal(request!.body["max_tokens"], 8000);
  assert.deepEqual(request!.body["tool_choice"], { type: "auto" });
  assert.deepEqual(request!.body["output_config"], { effort: "xhigh" });
  // The growing history is cached too: a top-level breakpoint beside the one on the rules prefix.
  assert.deepEqual(request!.body["cache_control"], { type: "ephemeral" });
  assert.deepEqual(request!.body["system"], [{ type: "text", text: "THE RULES PREFIX", cache_control: { type: "ephemeral" } }]);
  assert.deepEqual((request!.body["tools"] as { name: string }[]).map((tool) => tool.name), ["echo", "finish"]);
  assert.deepEqual(request!.body["messages"], [{ role: "user", content: "You hold 100 shares." }]);
  for (const absent of ["fallbacks", "betas", "temperature", "top_p", "top_k", "thinking", "stream", "speed"]) assert.equal(absent in request!.body, false, absent);
  assert.equal(JSON.stringify(request!.body).includes(KEY), false, "the key is not in the request body");
});

test("the run spends exactly the sum of the usage of its responses, and settles every reservation", async () => {
  const replies = [
    message({ tools: [{ name: "echo", input: { x: 1 } }], usage: { input: 1000, write: 9000, output: 700 } }),
    message({ tools: [{ name: "finish", input: {} }], usage: { input: 500, read: 9000, write: 1500, output: 300 } }),
  ];
  const seen: { reservations: number; spent: number }[] = [];
  let spendPath = "";
  const t = transport((call, i) => {
    const state = readJson(spendPath);
    seen.push({ reservations: Object.keys(state.reservations).length, spent: state.totalSpentNano });
    return replies[i]!;
  });
  const s = setup(t.fetch);
  spendPath = s.spendPath;
  const result = await runRun(await startRunner(s.options), { runId: "spend", participants: [participant("p1")] });
  // 1,000 x 2,000 + 9,000 x 2,500 + 700 x 10,000 = 31,500,000; 500 x 2,000 + 9,000 x 100 + 1,500 x 2,500 + 300 x 10,000 = 8,650,000.
  assert.deepEqual(seen, [{ reservations: 1, spent: 0 }, { reservations: 1, spent: 31_500_000 }], "each reservation is on disk before its request");
  const state = readJson(s.spendPath);
  assert.equal(state.totalSpentNano, 40_150_000);
  assert.deepEqual(state.stages, { pilot: 40_150_000 });
  assert.deepEqual(state.reservations, {});
  assert.deepEqual(readLines(join(s.options.logRoot!, "spend", "usage.jsonl")).map((line) => line["costNano"]), [31_500_000, 8_650_000]);
  assert.equal(result.spentNano, 40_150_000);
  assert.equal(result.stoppedBy, "all-finished");
  assert.deepEqual(result.participants.map((p) => [p.id, p.status, p.steps]), [["p1", "finished", 2]]);
  assert.equal(result.turns, 2);
  assert.equal(readJson(join(s.options.logRoot!, "spend", "result.json"))["turns"], 2);
  // The tool result went back as one user message after the assistant turn, which was passed back whole.
  const second = messageCalls(t.calls)[1]!.body["messages"] as { role: string; content: unknown }[];
  assert.deepEqual(second.map((m) => m.role), ["user", "assistant", "user"]);
  assert.deepEqual(second[2]!.content, [{ type: "tool_result", tool_use_id: "toolu_0", content: '{"x":1}' }]);
});

test("the budget stops a run before a request whose worst case would pass the cap", async () => {
  const t = transport(() => message({ tools: [{ name: "finish", input: {} }], usage: { input: 1, output: 1 } }));
  const tight = setup(t.fetch, { capUsd: 0.107999999 });
  const stopped = await runRun(await startRunner(tight.options), { runId: "cap", participants: [participant("p1"), participant("p2")] });
  assert.equal(messageCalls(t.calls).length, 0, "no request was sent");
  assert.equal(stopped.stoppedBy, "cap");
  assert.equal(stopped.spentNano, 0);
  assert.deepEqual(stopped.participants.map((p) => [p.id, p.status]), [["p1", "capped"], ["p2", "active"]]);
  // At exactly the worst case the first request goes, and the second participant's would pass the cap.
  const exact = setup(t.fetch, { capUsd: 0.108 });
  const one = await runRun(await startRunner(exact.options), { runId: "cap", participants: [participant("p1"), participant("p2")] });
  assert.equal(messageCalls(t.calls).length, 1);
  assert.deepEqual(one.participants.map((p) => [p.id, p.status]), [["p1", "finished"], ["p2", "capped"]]);
  assert.equal(one.stoppedBy, "cap");
  assert.equal(one.spentNano, 1 * 2000 + 1 * 10_000);
});

test("a request that times out is charged its full reservation", async () => {
  // Never answers; the SDK's own timeout aborts the request, as a real fetch rejects when its signal fires.
  const t = transport(
    (call) => new Promise<Response>((_, reject) => call.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))),
  );
  const s = setup(t.fetch, { requestTimeoutMs: 25, maxRetriesPerStep: 0 });
  const result = await runRun(await startRunner(s.options), { runId: "timeout", participants: [participant("p1")] });
  assert.equal(messageCalls(t.calls).length, 1);
  assert.equal(result.participants[0]!.status, "failed");
  assert.equal(result.spentNano, SONNET_WORST);
  const state = readJson(s.spendPath);
  assert.equal(state.totalSpentNano, SONNET_WORST);
  assert.deepEqual(state.reservations, {});
  const usage = readLines(join(s.options.logRoot!, "timeout", "usage.jsonl"));
  assert.deepEqual(usage.map((line) => [line["charged"], line["costNano"]]), [["full-reservation", SONNET_WORST]]);
});

test("the runner's own retries are counted, and each retry passes the budget check", async () => {
  const replies = [
    () => json({ type: "error", error: { type: "overloaded_error", message: "busy" } }, 529),
    () => message({ tools: [{ name: "finish", input: {} }], usage: { input: 1000, output: 100 } }),
  ];
  const t = transport((call, i) => replies[i]!());
  const s = setup(t.fetch, { capUsd: 1 });
  const result = await runRun(await startRunner(s.options), { runId: "retry", participants: [participant("p1")] });
  assert.equal(messageCalls(t.calls).length, 2);
  assert.deepEqual(result.participants.map((p) => [p.status, p.steps, p.requests, p.retries]), [["finished", 1, 2, 1]]);
  // The failed attempt is charged in full, the retry by usage: 108,000,000 + 1,000 x 2,000 + 100 x 10,000.
  assert.equal(result.spentNano, SONNET_WORST + 2_000_000 + 1_000_000);
  // With a cap for one attempt and a little more, the retry is refused by the budget and never sent.
  const t2 = transport((call, i) => replies[i]!());
  const tight = setup(t2.fetch, { capUsd: 0.2 });
  const stopped = await runRun(await startRunner(tight.options), { runId: "retry", participants: [participant("p1")] });
  assert.equal(messageCalls(t2.calls).length, 1);
  assert.equal(stopped.stoppedBy, "cap");
  assert.equal(stopped.participants[0]!.status, "capped");
  assert.equal(stopped.spentNano, SONNET_WORST);
});

test("a request that is not worth retrying (a 400) is not retried", async () => {
  const t = transport(() => json({ type: "error", error: { type: "invalid_request_error", message: "bad" } }, 400));
  const s = setup(t.fetch);
  const result = await runRun(await startRunner(s.options), { runId: "bad", participants: [participant("p1")] });
  assert.equal(messageCalls(t.calls).length, 1);
  assert.deepEqual(result.participants.map((p) => [p.status, p.requests, p.retries]), [["failed", 1, 0]]);
});

test("a refusal ends only that participant", async () => {
  const replies = [
    message({ stop: "refusal", usage: { input: 100, output: 10 } }), // p1's first request
    message({ tools: [{ name: "echo", input: {} }], usage: { input: 100, output: 10 } }), // p2
    message({ tools: [{ name: "finish", input: {} }], usage: { input: 100, output: 10 } }), // p2
  ];
  const t = transport((call, i) => replies[i]!);
  const s = setup(t.fetch);
  const result = await runRun(await startRunner(s.options), { runId: "refusal", participants: [participant("p1"), participant("p2")] });
  assert.deepEqual(result.participants.map((p) => [p.id, p.status, p.steps]), [["p1", "refused", 1], ["p2", "finished", 2]]);
  assert.equal(result.turns, 3); // p1's refused turn, then both of p2's
  assert.equal(result.stoppedBy, "all-finished");
  assert.equal(messageCalls(t.calls).length, 3, "p1 sent no second request");
  // The refused response still cost what its usage says: 3 x (100 x 2,000 + 10 x 10,000).
  assert.equal(result.spentNano, 3 * 300_000);
});

test("a participant ends at 60 steps, and the run says that rule stopped it", async () => {
  assert.equal(DEFAULT_MAX_STEPS, 60);
  const t = transport(() => message({ tools: [{ name: "echo", input: {} }], usage: { input: 1, output: 1 } }));
  const s = setup(t.fetch, { capUsd: 20 });
  const result = await runRun(await startRunner(s.options), { runId: "steps", participants: [participant("p1")] });
  assert.equal(messageCalls(t.calls).length, 60);
  assert.deepEqual(result.participants.map((p) => [p.status, p.steps]), [["step-limit", 60]]);
  assert.equal(result.stoppedBy, "step-limit");
});

test("a response truncated at max_tokens runs no tool, and answers each tool call with an error", async () => {
  const replies = [
    message({ stop: "max_tokens", tools: [{ name: "echo", input: { half: true } }], usage: { input: 1, output: 8000 } }),
    message({ tools: [{ name: "finish", input: {} }], usage: { input: 1, output: 1 } }),
  ];
  const executed: string[] = [];
  const watching: ToolRegistry = { ...registry, async execute(name, input, context) { executed.push(name); return registry.execute(name, input, context); } };
  const t = transport((call, i) => replies[i]!);
  const s = setup(t.fetch);
  await runRun(await startRunner(s.options), { runId: "truncated", participants: [participant("p1", { tools: watching })] });
  assert.deepEqual(executed, ["finish"]);
  const history = messageCalls(t.calls)[1]!.body["messages"] as { content: any }[];
  assert.equal(history[2]!.content[0].is_error, true);
  assert.match(history[2]!.content[0].content, /max_tokens/);
});

test("the count of input tokens comes from the transport, with a character-based upper bound when counting fails", async () => {
  // Counting fails: the bound is the UTF-8 length of the request's system, messages and tools plus 286 tokens of tool overhead.
  const t = transport(() => message({ tools: [{ name: "finish", input: {} }], usage: { input: 1, output: 1 } }), { countTokens: "fail" });
  const s = setup(t.fetch, { capUsd: 20 });
  const result = await runRun(await startRunner(s.options), { runId: "bound", participants: [participant("p1")] });
  const request = messageCalls(t.calls)[0]!.body;
  const bytes = Buffer.byteLength(JSON.stringify({ system: request["system"], messages: request["messages"], tools: request["tools"] }), "utf8");
  const usage = readLines(join(s.options.logRoot!, "bound", "usage.jsonl"));
  assert.equal(usage[0]!["countedInputTokens"], bytes + 286);
  assert.equal(usage[0]!["countedBy"], "upper-bound");
  assert.equal(usage[0]!["reservedNano"], bound(bytes + 286) * 2500 + 8000 * 10_000);
  assert.equal(result.stoppedBy, "all-finished");
  // Counting works: the figure of the transport is used.
  const ok = transport(() => message({ tools: [{ name: "finish", input: {} }], usage: { input: 1, output: 1 } }), { countTokens: 12_345 });
  const s2 = setup(ok.fetch, { capUsd: 20 });
  await runRun(await startRunner(s2.options), { runId: "counted", participants: [participant("p1")] });
  const counted = readLines(join(s2.options.logRoot!, "counted", "usage.jsonl"));
  assert.deepEqual([counted[0]!["countedInputTokens"], counted[0]!["countedBy"]], [12_345, "count_tokens"]);
  assert.equal(counted[0]!["reservedNano"], 13_592 * 2500 + 8000 * 10_000); // 12,345 + 247 + 1,000 = 13,592
});

test("a Haiku request reserves at the long-prompt prices once its counted input plus the margin passes 100,000 tokens", async () => {
  // [counted, usage, reserved, reserved long, spent]. The margin is 2% and 1,000 tokens: 99,990 counts as 102,990.
  const cases = [
    // 52,000 with the margin: standard prices. 1 + 49,999 input tokens stay under 100,000: settled standard.
    [50_000, { input: 1, read: 49_999, output: 10 }, 52_000 * 125 + 8000 * 500, false, 100 + 49_999 * 10 + 10 * 500],
    // The same reservation, but the response used 100,500 input tokens: settled at the long prices (the count was low).
    [50_000, { input: 1, read: 100_499, output: 10 }, 52_000 * 125 + 8000 * 500, false, 500 + 100_499 * 50 + 10 * 2500],
    // 100,000 counted is 103,000 with the margin: reserved long, and settled long though the usage alone says 100,000.
    [100_000, { input: 1, read: 99_999, output: 10 }, 103_000 * 625 + 8000 * 2500, true, 500 + 99_999 * 50 + 10 * 2500],
    [100_001, { input: 1, read: 100_000, output: 10 }, 103_002 * 625 + 8000 * 2500, true, 500 + 100_000 * 50 + 10 * 2500],
  ] as const;
  for (const [index, [counted, usage, reserved, long, spent]] of cases.entries()) {
    const t = transport(() => message({ tools: [{ name: "finish", input: {} }], usage }), { countTokens: counted });
    const s = setup(t.fetch, { capUsd: 20 });
    const runId = `haiku-${index}`;
    const result = await runRun(await startRunner(s.options), { runId, participants: [participant("p1", { model: "claude-haiku-5-5" })] });
    const line = readLines(join(s.options.logRoot!, runId, "usage.jsonl"))[0]!;
    assert.equal(line["reservedNano"], reserved, String(index));
    assert.equal(line["longPrompt"], long, String(index));
    assert.equal(result.spentNano, spent, String(index));
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// Fix round 1: the tier at settlement, an overrun, the lock, the environment
// ---------------------------------------------------------------------------------------------------------------------

test("settlement derives the tier from the usage, never below the reservation's tier", async () => {
  const haiku = "claude-haiku-5-5";
  // A settlement that overruns halts its budget, so each case that does gets a budget of its own.
  const fresh = () => openBudget(join(directory(), "spend.json"), { capUsd: 5 });
  const used = { input_tokens: 100_500, output_tokens: 8000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  // Counted 99,990 is 102,990 with the margin, so it reserves at the long tier: 102,990 x 625 + 8,000 x 2,500.
  const budget = fresh();
  const near = await budget.reserve(haiku, 99_990, 8000, "near");
  assert.equal(near.long, true);
  assert.equal(near.nano, 84_368_750);
  const nearSettled = await budget.settle(near, used);
  assert.equal(nearSettled.costNano, 100_500 * 500 + 8000 * 2500); // 70,250,000 at the long prices (it was 14,050,000)
  assert.equal(nearSettled.overrun, false);
  // A reservation at the standard tier whose response used 100,500 input tokens is charged at the long tier, and overruns.
  const lowBudget = fresh();
  const low = await lowBudget.reserve(haiku, 50_000, 8000, "low");
  assert.equal(low.long, false);
  assert.equal(low.nano, 10_500_000);
  const lowSettled = await lowBudget.settle(low, used);
  assert.equal(lowSettled.costNano, 70_250_000);
  assert.equal(lowSettled.overrun, true);
  // Input, cache reads and cache writes together decide the tier: exactly 100,000 stays standard, 100,001 is long.
  const edge = await budget.reserve(haiku, 50_000, 8000, "edge");
  const standard = await budget.settle(edge, { input_tokens: 40_000, cache_read_input_tokens: 50_000, cache_creation_input_tokens: 10_000, output_tokens: 8000 });
  assert.equal(standard.costNano, 40_000 * 100 + 50_000 * 10 + 10_000 * 125 + 8000 * 500); // 9,750,000
  const edge2 = await budget.reserve(haiku, 50_000, 8000, "edge2");
  const long = await budget.settle(edge2, { input_tokens: 40_000, cache_read_input_tokens: 50_000, cache_creation_input_tokens: 10_001, output_tokens: 8000 });
  assert.equal(long.costNano, 40_000 * 500 + 50_000 * 50 + 10_001 * 625 + 8000 * 2500); // 48,750,625
});

test("a settlement that overruns its reservation, or brings the total to the cap, halts the budget", async () => {
  const sonnet = "claude-sonnet-5-5";
  // 100,000 counted is 103,000 with the margin: 103,000 x 2,500 + 8,000 x 10,000 = 337,500,000 reserved.
  const budget = openBudget(join(directory(), "spend.json"), { capUsd: 1, approvedCapUsd: 1 });
  const reservation = await budget.reserve(sonnet, 100_000, 8000, "x");
  assert.equal(reservation.nano, 337_500_000);
  assert.equal(haltOf(budget), undefined);
  const settlement = await budget.settle(reservation, { input_tokens: 400_000, output_tokens: 8000 });
  assert.equal(settlement.costNano, 880_000_000);
  assert.equal(settlement.overrun, true);
  assert.equal(haltOf(budget)?.kind, "overrun");
  assert.match(haltOf(budget)?.reason ?? "", /overran/);
  // Nothing more is reserved, though 120,000,000 of the cap is left and a small request would fit.
  await assert.rejects(() => budget.reserve(sonnet, 1, 1, "y"), (error: unknown) => error instanceof BudgetHaltedError && /overran/.test(error.message));
  // The spend reaching a cap halts it too, with no overrun. The stage cap alone: 108,000,000 reserved and charged in full is
  // the whole stage cap of 0.108 USD, and the approved total of 900 USD is far off.
  const stage = openBudget(join(directory(), "spend.json"), { capUsd: 0.108 });
  await stage.settle(await stage.reserve(sonnet, 10_000, 8000, "x"), null);
  assert.equal(haltOf(stage)?.kind, "cap");
  assert.match(haltOf(stage)?.reason ?? "", /stage pilot/);
  await assert.rejects(() => stage.reserve(sonnet, 1, 1, "y"), BudgetHaltedError);
  // The approved total alone: 50,000,000 spent in an earlier stage, then 108,000,000 in a stage whose cap is not reached.
  const spendPath = join(directory(), "spend.json");
  const earlier = openBudget(spendPath, { capUsd: 0.158, approvedCapUsd: 0.158, stage: "pilot" });
  await earlier.settle(await earlier.reserve(sonnet, 10_000, 8000, "x"), { input_tokens: 0, output_tokens: 5000 });
  assert.equal(haltOf(earlier), undefined);
  earlier.close();
  const total = openBudget(spendPath, { capUsd: 0.158, approvedCapUsd: 0.158, stage: "stage1" });
  await total.settle(await total.reserve(sonnet, 10_000, 8000, "x"), null);
  assert.equal(haltOf(total)?.kind, "cap");
  assert.match(haltOf(total)?.reason ?? "", /total/);
  // A settlement inside its reservation and under the cap halts nothing.
  const fine = openBudget(join(directory(), "spend.json"), { capUsd: 1, approvedCapUsd: 1 });
  await fine.settle(await fine.reserve(sonnet, 10_000, 8000, "x"), { input_tokens: 10_000, output_tokens: 8000 });
  assert.equal(haltOf(fine), undefined);
});

test("an overrun stops the whole run: no participant sends another request, and the result says why", async () => {
  // Counting says 10,000 tokens, the response says 400,000: 800,100,000 nano-USD against a 108,000,000 reservation.
  const t = transport(() => message({ tools: [{ name: "echo", input: {} }], usage: { input: 400_000, output: 10 } }));
  const s = setup(t.fetch, { capUsd: 1 });
  const result = await runRun(await startRunner(s.options), { runId: "overrun", participants: [participant("p1"), participant("p2")] });
  assert.equal(messageCalls(t.calls).length, 1);
  assert.equal(result.stoppedBy, "overrun");
  assert.match(result.stopReason ?? "", /overran/);
  assert.equal(result.spentNano, 400_000 * 2000 + 10 * 10_000);
  assert.equal(readJson(join(s.options.logRoot!, "overrun", "result.json"))["stoppedBy"], "overrun");
  assert.deepEqual(readJson(s.spendPath).reservations, {});
});

test("the lock is exclusive for a budget's life, released by close, and never taken from a later owner", async () => {
  const spendPath = join(directory(), "spend.json");
  const first = openBudget(spendPath, { capUsd: 1 });
  const reservation = await first.reserve("claude-sonnet-5-5", 100_000, 8000, "a");
  // A second budget on the same file is refused, and the first one's live reservation is left alone.
  assert.throws(() => openBudget(spendPath), (error: unknown) => error instanceof BudgetLockedError && /lock/.test(error.message));
  assert.deepEqual(Object.values(readJson(spendPath).reservations).map((r: any) => r.nano), [337_500_000]);
  assert.equal(readJson(spendPath).totalSpentNano, 0);
  await first.settle(reservation, { input_tokens: 100_000, output_tokens: 8000 });
  first.close();
  first.close(); // closing twice is harmless
  assert.equal(existsSync(`${spendPath}.lock`), false);
  const second = openBudget(spendPath);
  assert.equal(second.snapshot().totalSpentNano, 280_000_000); // 100,000 x 2,000 + 8,000 x 10,000
  // An explicit clear hands the lock to a new owner; the old owner's close does not remove it.
  const third = openBudget(spendPath, { clearStaleLock: true });
  second.close();
  assert.equal(existsSync(`${spendPath}.lock`), true);
  assert.throws(() => openBudget(spendPath), BudgetLockedError);
  third.close();
  assert.equal(existsSync(`${spendPath}.lock`), false);
});

test("orphaned reservations are recovered only while the lock is held", async () => {
  const spendPath = join(directory(), "spend.json");
  const crashed = openBudget(spendPath);
  await crashed.reserve("claude-sonnet-5-5", 10_000, 8000, "p1");
  // A refused open must not touch the file: the live reservation is still on disk and still a reservation.
  assert.throws(() => openBudget(spendPath), BudgetLockedError);
  const state = readJson(spendPath);
  assert.equal(state.totalSpentNano, 0);
  assert.equal(Object.keys(state.reservations).length, 1);
});

test("the SDK environment cannot redirect, decorate or log a request", async () => {
  const names = ["ANTHROPIC_BASE_URL", "ANTHROPIC_CUSTOM_HEADERS", "ANTHROPIC_LOG", "ANTHROPIC_AUTH_TOKEN"];
  const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  const logged: string[] = [];
  const levels = ["debug", "info", "warn", "error", "log"] as const;
  const originals = levels.map((level) => console[level]);
  const seen = async (polluted: boolean) => {
    const t = transport(() => message({ tools: [{ name: "finish", input: {} }], usage: { input: 10, output: 10 } }));
    const s = setup(t.fetch);
    if (polluted) {
      process.env["ANTHROPIC_BASE_URL"] = "http://redirect.invalid";
      process.env["ANTHROPIC_CUSTOM_HEADERS"] = "x-injected: yes\nx-second: 2";
      process.env["ANTHROPIC_LOG"] = "debug";
      process.env["ANTHROPIC_AUTH_TOKEN"] = "token-from-the-environment";
      for (const level of levels) (console as unknown as Record<string, unknown>)[level] = (...args: unknown[]) => void logged.push(`${level}: ${args.join(" ")}`);
    }
    try {
      const runner = await startRunner(s.options);
      assert.equal(runner.client.baseURL, "https://api.anthropic.com");
      assert.equal(runner.client.logLevel, "off");
      await runRun(runner, { runId: "env", participants: [participant("p1")] });
    } finally {
      levels.forEach((level, i) => ((console as unknown as Record<string, unknown>)[level] = originals[i]));
      for (const name of names) if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name];
    }
    return t.calls.map(({ url, path, body, headers }) => ({ url, path, body, headers }));
  };
  const clean = await seen(false);
  const polluted = await seen(true);
  assert.deepEqual(polluted, clean);
  assert.ok(clean.every((call) => call.url.startsWith("https://api.anthropic.com/")));
  assert.equal(clean.some((call) => "x-injected" in call.headers), false);
  assert.deepEqual(logged, []);
});
