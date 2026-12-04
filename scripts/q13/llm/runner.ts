// The LLM runner core (Q13 plan, section 4.3 and Task 8 part A): client construction, the transport seam, the run loop and
// its stop rules. It makes no network call of its own. Every request goes through the `transport` the caller injects (the
// SDK's `fetch` option), and there is no default transport, so nothing here can reach a model API unless the caller hands
// it a real `fetch`. Task 10 does that, after approval.json exists.
//
// The runner refuses to start without a key (ANTHROPIC_API_KEY), a positive `capUsd` (--cap-usd), an approval file, a cap
// within the approved figure, and prices read in the last 14 days. The key is held only by the SDK client and the log
// writer's redaction list: it is never printed, logged or stored.
//
// The client is built with an explicit `baseURL` ("https://api.anthropic.com") and `logLevel: "off"`, and with every header
// named in ANTHROPIC_CUSTOM_HEADERS removed, so ANTHROPIC_BASE_URL, ANTHROPIC_CUSTOM_HEADERS and ANTHROPIC_LOG cannot
// redirect, decorate or log a request. (A custom header that the SDK needs, such as `anthropic-version`, is removed too and
// the request then fails closed.) The key is passed explicitly, so ANTHROPIC_AUTH_TOKEN is not read.
//
// Settings of every request: automatic tool choice, an explicit `output_config.effort`, prompt caching on the rules prefix
// (a `cache_control` breakpoint on the system block), no `thinking` field (adaptive, always on for Opus 5.5), no
// `fallbacks` or `betas`, no sampling parameters, a client built with `maxRetries: 0`.
//
// Spec-silent choices:
// - A top-level `cache_control` is sent as well, so the growing history is cached too, as the cost model of section 8.3
//   assumes (it prices "new history tokens x write price"). The reservation covers either way (budget.ts).
// - Steps count completed model turns. A runner retry is another request and is counted in `requests` and `retries`, and is
//   charged by the budget, but it does not use a step. Retries per step default to 2, with 1 s, 2 s, ... pauses.
// - Retryable errors are connection errors, timeouts and HTTP 408, 409, 429 and 5xx. Others (400, 401, 403, 404) end the
//   participant as `failed`.
// - A response that ends with no tool call (end_turn, or max_tokens) ends the participant as `finished`; the reason is kept.
//   A response cut off at max_tokens runs none of its tool calls and answers each with an error, because its arguments may
//   be incomplete.
// - Participants take turns in the order given, one request each, until all have ended. The cap ends the whole run.
// - Turns are counted run-wide, from 1, one per call of a participant's step (a read-only turn and a failed one included).
//   The count goes to every tool call and to `afterTurn`, so an action can be placed between the scripted participants' moves.
// - The transcript logs the full request on a participant's first step and only the messages added since the previous
//   request afterwards, so a log does not grow with the square of the history.
// - Input tokens are counted with `messages.countTokens` through the transport. If counting fails, the bound is the UTF-8
//   length of the request's system, messages and tools, plus 286 tokens of tool overhead (a token is at least one byte).
import Anthropic from "@anthropic-ai/sdk";
import { fileURLToPath } from "node:url";
import { Budget, BudgetExceededError, BudgetHaltedError, BudgetLockedError, assertPricesFresh, loadApproval, loadPrices, usd, type Approval, type PriceTable, type Settlement } from "./budget.ts";
import { LogWriter } from "./redact.ts";

export const DEFAULT_APPROVAL_PATH = fileURLToPath(new URL("./approval.json", import.meta.url));
export const DEFAULT_LOG_ROOT = fileURLToPath(new URL("../../../tmp/q13/llm", import.meta.url));
export const DEFAULT_MAX_STEPS = 60;
export const DEFAULT_MAX_TOKENS = 8000;
export const DEFAULT_RETRIES_PER_STEP = 2;
export const API_BASE_URL = "https://api.anthropic.com";
const TOOL_OVERHEAD_TOKENS = 286;
const RUN_ID = /^[A-Za-z0-9._-]{1,64}$/;

export type Transport = typeof fetch;
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export type RefusalCode =
  | "NO_TRANSPORT"
  | "NO_KEY"
  | "NO_CAP"
  | "NO_APPROVAL"
  | "CAP_ABOVE_APPROVAL"
  | "STAGE_UNKNOWN"
  | "CAP_ABOVE_STAGE"
  | "STALE_PRICES"
  | "LEDGER"
  | "LOCKED";
export class RunnerRefusal extends Error {
  readonly code: RefusalCode;
  constructor(code: RefusalCode, message: string) {
    super(message);
    this.name = "RunnerRefusal";
    this.code = code;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Starting
// ---------------------------------------------------------------------------------------------------------------------

export type StartOptions = {
  /** The SDK's `fetch`: the only way a request leaves the runner. There is no default. */
  transport: Transport;
  env?: Record<string, string | undefined>;
  /** `--cap-usd`: the cap of this stage, in USD. Required. */
  capUsd?: number;
  /** The stage this run belongs to; required, it must be named in the approval file, and `capUsd` may not exceed its cap. */
  stage: string;
  approvalPath?: string;
  pricesPath?: string | URL;
  logRoot?: string;
  spendPath?: string;
  /** The ledger of the progress document in USD; required. A missing spend.json while it is above zero stops the run. */
  ledgerUsd: number;
  /** Clear a lock left by a run that died. Never the default. */
  clearStaleLock?: boolean;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  requestTimeoutMs?: number;
  maxRetriesPerStep?: number;
};

export type Runner = {
  readonly client: Anthropic;
  readonly budget: Budget;
  readonly prices: PriceTable;
  readonly approval: Approval;
  readonly log: LogWriter;
  readonly stage: string;
  readonly sleep: (ms: number) => Promise<void>;
  readonly maxRetriesPerStep: number;
  /** Release the spend file's lock. Call it when the runs are done. */
  close(): void;
};

// The names in ANTHROPIC_CUSTOM_HEADERS, parsed as the SDK parses it: a header per line, name before the first colon.
function customHeaderNames(): string[] {
  const text = process.env["ANTHROPIC_CUSTOM_HEADERS"]?.trim();
  if (!text) return [];
  return text.split("\n").flatMap((line) => {
    const colon = line.indexOf(":");
    return colon >= 0 && line.slice(0, colon).trim() !== "" ? [line.slice(0, colon).trim()] : [];
  });
}

export async function startRunner(options: StartOptions): Promise<Runner> {
  if (typeof options.transport !== "function") throw new RunnerRefusal("NO_TRANSPORT", "the transport must be a function (the SDK's fetch); the run does not start");
  const env = options.env ?? process.env;
  const key = env["ANTHROPIC_API_KEY"];
  if (key === undefined || key.trim() === "") throw new RunnerRefusal("NO_KEY", "ANTHROPIC_API_KEY is not set; the run does not start");
  const cap = options.capUsd;
  if (cap === undefined || !Number.isFinite(cap) || cap <= 0) throw new RunnerRefusal("NO_CAP", "--cap-usd is required and must be above zero; the run does not start");
  let approval: Approval;
  try {
    approval = loadApproval(options.approvalPath ?? DEFAULT_APPROVAL_PATH);
  } catch (error) {
    throw new RunnerRefusal("NO_APPROVAL", `${(error as Error).message}; the run does not start`);
  }
  if (cap > approval.approvedCapUsd) throw new RunnerRefusal("CAP_ABOVE_APPROVAL", `--cap-usd ${cap} is above the approved ${approval.approvedCapUsd} USD`);
  const stage = options.stage;
  if (typeof stage !== "string" || stage === "") throw new RunnerRefusal("STAGE_UNKNOWN", "a stage named in the approval file is required; the run does not start");
  const stageCap = Object.hasOwn(approval.stageCaps, stage) ? approval.stageCaps[stage] : undefined;
  if (stageCap === undefined) throw new RunnerRefusal("STAGE_UNKNOWN", `stage ${stage} is not in the approval file`);
  if (cap > stageCap) throw new RunnerRefusal("CAP_ABOVE_STAGE", `--cap-usd ${cap} is above the ${stageCap} USD approved for stage ${stage}`);
  if (typeof options.ledgerUsd !== "number" || !Number.isFinite(options.ledgerUsd) || options.ledgerUsd < 0)
    throw new RunnerRefusal("LEDGER", "the progress ledger figure (ledgerUsd) is required and must be a number of USD, zero or more; the run does not start");
  const prices = loadPrices(options.pricesPath);
  try {
    assertPricesFresh(prices, (options.now ?? (() => new Date()))());
  } catch (error) {
    throw new RunnerRefusal("STALE_PRICES", (error as Error).message);
  }
  const logRoot = options.logRoot ?? DEFAULT_LOG_ROOT;
  let budget: Budget;
  try {
    budget = Budget.open({
      spendPath: options.spendPath ?? `${logRoot}/spend.json`,
      capUsd: cap,
      approvedCapUsd: approval.approvedCapUsd,
      stage,
      prices,
      ledgerUsd: options.ledgerUsd,
      ...(options.clearStaleLock === true ? { clearStaleLock: true } : {}),
    });
  } catch (error) {
    throw new RunnerRefusal(error instanceof BudgetLockedError ? "LOCKED" : "LEDGER", (error as Error).message);
  }
  const client = new Anthropic({
    apiKey: key,
    baseURL: API_BASE_URL,
    logLevel: "off",
    // A header named in ANTHROPIC_CUSTOM_HEADERS is removed: `null` deletes a header in the SDK.
    defaultHeaders: Object.fromEntries(customHeaderNames().map((name) => [name, null])),
    maxRetries: 0,
    fetch: options.transport,
    ...(options.requestTimeoutMs === undefined ? {} : { timeout: options.requestTimeoutMs }),
  });
  return {
    client,
    budget,
    prices,
    approval,
    log: new LogWriter(logRoot, [key]),
    stage,
    sleep: options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms))),
    maxRetriesPerStep: options.maxRetriesPerStep ?? DEFAULT_RETRIES_PER_STEP,
    close: () => budget.close(),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Participants
// ---------------------------------------------------------------------------------------------------------------------

export type ToolOutcome = {
  content: string;
  isError?: boolean;
  /** The participant is done (the `finish` tool). */
  finished?: boolean;
  /** The validated action, kept in actions.json. */
  action?: unknown;
};

/** The tools of a participant. Part B supplies the real set; the registry validates every argument before it acts. */
export type ToolRegistry = {
  definitions: Anthropic.Tool[];
  execute(name: string, input: unknown, context: { participantId: string; step: number }): Promise<ToolOutcome>;
};

export type ParticipantSpec = {
  id: string;
  role: string;
  /** An exact model id of the price table. */
  model: string;
  /** Explicit: thinking cannot be switched off on Opus 5.5, so the depth is set here, never left to the default. */
  effort: Effort;
  /** The rules prefix: the cached system block. */
  system: string;
  /** The first user message: the participant's own state and budget. */
  firstMessage: string;
  tools: ToolRegistry;
  maxSteps?: number;
  maxTokens?: number;
};

export type ParticipantStatus = "active" | "finished" | "refused" | "step-limit" | "capped" | "failed";
export type ParticipantResult = {
  id: string;
  role: string;
  model: string;
  status: ParticipantStatus;
  steps: number;
  requests: number;
  retries: number;
  endReason?: string;
  error?: string;
};

function retryable(error: unknown): boolean {
  if (error instanceof Anthropic.APIConnectionError) return true;
  if (error instanceof Anthropic.APIError && typeof error.status === "number") return [408, 409, 429].includes(error.status) || error.status >= 500;
  return false;
}

const describeError = (error: unknown) => ({
  name: error instanceof Error ? error.name : "Error",
  ...(error instanceof Anthropic.APIError && typeof error.status === "number" ? { status: error.status } : {}),
  message: error instanceof Error ? error.message : String(error),
});

class LiveParticipant {
  status: ParticipantStatus = "active";
  steps = 0;
  requests = 0;
  retries = 0;
  endReason: string | undefined;
  error: string | undefined;
  readonly actions: unknown[] = [];
  spentNano = 0;
  readonly #messages: Anthropic.MessageParam[];
  readonly #maxSteps: number;
  readonly #maxTokens: number;
  #logged = 0;

  constructor(
    readonly runner: Runner,
    readonly runId: string,
    readonly spec: ParticipantSpec,
  ) {
    this.#messages = [{ role: "user", content: spec.firstMessage }];
    this.#maxSteps = spec.maxSteps ?? DEFAULT_MAX_STEPS;
    this.#maxTokens = spec.maxTokens ?? DEFAULT_MAX_TOKENS;
  }

  result(): ParticipantResult {
    return {
      id: this.spec.id,
      role: this.spec.role,
      model: this.spec.model,
      status: this.status,
      steps: this.steps,
      requests: this.requests,
      retries: this.retries,
      ...(this.endReason === undefined ? {} : { endReason: this.endReason }),
      ...(this.error === undefined ? {} : { error: this.error }),
    };
  }

  #log(file: string, record: Record<string, unknown>): void {
    this.runner.log.appendLine(`${this.runId}/${file}`, { participant: this.spec.id, ...record });
  }

  async step(turn: number): Promise<void> {
    if (this.status !== "active") return;
    if (this.steps >= this.#maxSteps) {
      this.status = "step-limit";
      return;
    }
    try {
      await this.#turn(turn);
    } catch (error) {
      if (error instanceof BudgetExceededError || error instanceof BudgetHaltedError) {
        this.status = "capped";
        this.error = error.message;
      } else {
        this.status = "failed";
        this.error = `${describeError(error).name}: ${describeError(error).message}`;
      }
    }
  }

  async #turn(turn: number): Promise<void> {
    const { spec } = this;
    const request: Anthropic.MessageCreateParamsNonStreaming = {
      model: spec.model,
      max_tokens: this.#maxTokens,
      system: [{ type: "text", text: spec.system, cache_control: { type: "ephemeral" } }],
      messages: this.#messages,
      tools: spec.tools.definitions,
      tool_choice: { type: "auto" },
      output_config: { effort: spec.effort },
      cache_control: { type: "ephemeral" },
    };
    const { counted, countedBy } = await this.#count(request);
    const response = await this.#send(request, counted, countedBy);
    this.steps += 1;
    if (response.stop_reason === "refusal") {
      // The refused turn is not added to the history; this participant ends and nobody else is affected.
      this.status = "refused";
      this.endReason = "refusal";
      return;
    }
    this.#messages.push({ role: "assistant", content: response.content as Anthropic.MessageParam["content"] });
    const calls = response.content.filter((block): block is Anthropic.ToolUseBlock => block.type === "tool_use");
    if (calls.length === 0) {
      this.status = "finished";
      this.endReason = response.stop_reason ?? "end_turn";
      return;
    }
    const truncated = response.stop_reason === "max_tokens";
    const results: Anthropic.ToolResultBlockParam[] = [];
    let finished = false;
    for (const call of calls) {
      const outcome = truncated ? { content: "The response was cut off at max_tokens, so this tool call was not run. Answer in fewer tokens.", isError: true } : await this.#run(call, turn);
      if ("finished" in outcome && outcome.finished === true) finished = true;
      if ("action" in outcome && outcome.action !== undefined) this.actions.push(outcome.action);
      results.push({ type: "tool_result", tool_use_id: call.id, content: outcome.content, ...(outcome.isError === true ? { is_error: true } : {}) });
    }
    this.#messages.push({ role: "user", content: results });
    if (finished) {
      this.status = "finished";
      this.endReason = "finish";
    }
  }

  async #run(call: Anthropic.ToolUseBlock, turn: number): Promise<ToolOutcome> {
    const { tools } = this.spec;
    if (!tools.definitions.some((definition) => definition.name === call.name)) return { content: `Unknown tool ${call.name}.`, isError: true };
    try {
      return await tools.execute(call.name, call.input, { participantId: this.spec.id, step: turn });
    } catch (error) {
      return { content: `The tool failed: ${describeError(error).message}`, isError: true };
    }
  }

  async #count(request: Anthropic.MessageCreateParamsNonStreaming): Promise<{ counted: number; countedBy: "count_tokens" | "upper-bound" }> {
    try {
      const { input_tokens } = await this.runner.client.messages.countTokens({
        model: request.model,
        system: request.system as Anthropic.TextBlockParam[],
        messages: request.messages,
        tools: request.tools as Anthropic.Tool[],
      });
      return { counted: input_tokens, countedBy: "count_tokens" };
    } catch {
      // A token is at least one byte, so the byte length bounds the count from above.
      const bytes = Buffer.byteLength(JSON.stringify({ system: request.system, messages: request.messages, tools: request.tools }), "utf8");
      return { counted: bytes + TOOL_OVERHEAD_TOKENS, countedBy: "upper-bound" };
    }
  }

  async #send(request: Anthropic.MessageCreateParamsNonStreaming, counted: number, countedBy: string): Promise<Anthropic.Message> {
    const { runner, spec } = this;
    const first = this.steps === 0;
    for (let attempt = 1; ; attempt += 1) {
      // Each attempt, a retry included, reserves its worst case first; the budget may refuse it.
      const reservation = await runner.budget.reserve(spec.model, counted, this.#maxTokens, spec.id);
      this.requests += 1;
      this.#log("transcript.jsonl", {
        type: "request",
        step: this.steps + 1,
        attempt,
        request: {
          model: request.model,
          max_tokens: request.max_tokens,
          tool_choice: request.tool_choice,
          output_config: request.output_config,
          cache_control: request.cache_control,
          ...(first ? { system: request.system, tools: request.tools } : {}),
          messageCount: request.messages.length,
          messages: request.messages.slice(this.#logged),
        },
      });
      this.#logged = request.messages.length;
      let response: Anthropic.Message;
      try {
        response = await runner.client.messages.create(request);
      } catch (error) {
        const settlement = await runner.budget.settle(reservation, undefined);
        this.#account(settlement, reservation, counted, countedBy, attempt, { outcome: "error", error: describeError(error) });
        this.#log("transcript.jsonl", { type: "error", step: this.steps + 1, attempt, error: describeError(error) });
        if (!retryable(error) || attempt > runner.maxRetriesPerStep) throw error;
        this.retries += 1;
        await runner.sleep(Math.min(1000 * 2 ** (attempt - 1), 30_000));
        continue;
      }
      const settlement = await runner.budget.settle(reservation, response.usage);
      this.#account(settlement, reservation, counted, countedBy, attempt, { outcome: "ok", usage: response.usage, stopReason: response.stop_reason });
      this.#log("transcript.jsonl", { type: "response", step: this.steps + 1, attempt, response });
      return response;
    }
  }

  #account(settlement: Settlement, reservation: { id: string; long: boolean; nano: number }, counted: number, countedBy: string, attempt: number, extra: Record<string, unknown>): void {
    this.spentNano += settlement.costNano;
    this.#log("usage.jsonl", {
      step: this.steps + 1,
      attempt,
      reservationId: reservation.id,
      model: this.spec.model,
      countedInputTokens: counted,
      countedBy,
      longPrompt: reservation.long,
      settledLongPrompt: settlement.long,
      reservedNano: reservation.nano,
      charged: settlement.charged,
      costNano: settlement.costNano,
      overrun: settlement.overrun,
      ...extra,
    });
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// A run
// ---------------------------------------------------------------------------------------------------------------------

export type RunSpec = {
  runId: string;
  participants: ParticipantSpec[];
  /** Called after each participant's turn, with the run-wide turn counter: the harness advances the scripted participants here. */
  afterTurn?: (participantId: string, step: number) => Promise<void> | void;
};

export type RunResult = {
  runId: string;
  /**
   * Which stop rule ended the run: the cap, a settlement that overran its reservation (or reached the cap), a participant's
   * step limit, or every participant having ended.
   */
  stoppedBy: "cap" | "overrun" | "step-limit" | "all-finished";
  /** Why the budget halted the run, when it did. */
  stopReason?: string;
  spentNano: number;
  spentUsd: string;
  /** The run-wide turn counter at the end of the run: the turns taken, the one that halted the run included. A replay needs it. */
  turns: number;
  participants: ParticipantResult[];
};

export async function runRun(runner: Runner, spec: RunSpec): Promise<RunResult> {
  if (!RUN_ID.test(spec.runId)) throw new RangeError(`run id ${JSON.stringify(spec.runId)} must be 1 to 64 letters, digits, dots, dashes or underscores`);
  const live = spec.participants.map((participant) => new LiveParticipant(runner, spec.runId, participant));
  let turn = 0;
  turns: while (live.some((p) => p.status === "active")) {
    for (const participant of live) {
      if (participant.status !== "active") continue;
      turn += 1;
      await participant.step(turn);
      // The budget is shared: a settlement that overran its reservation, or one that reached a cap, ends the whole run.
      if (runner.budget.halted !== undefined) break turns;
      // The cap is shared too: when it stops one participant it ends the run.
      if ((participant.status as ParticipantStatus) === "capped") break turns; // step() changed it; TypeScript narrowed it to "active"
      await spec.afterTurn?.(participant.spec.id, turn);
    }
  }
  const halted = runner.budget.halted;
  const stoppedBy: RunResult["stoppedBy"] = halted !== undefined
    ? halted.kind
    : live.some((p) => p.status === "capped") ? "cap" : live.some((p) => p.status === "step-limit") ? "step-limit" : "all-finished";
  const spentNano = live.reduce((sum, p) => sum + p.spentNano, 0);
  const result: RunResult = { runId: spec.runId, stoppedBy, ...(halted === undefined ? {} : { stopReason: halted.reason }), spentNano, spentUsd: usd(spentNano), turns: turn, participants: live.map((p) => p.result()) };
  runner.log.writeJson(`${spec.runId}/actions.json`, Object.fromEntries(live.map((p) => [p.spec.id, p.actions])));
  runner.log.writeJson(`${spec.runId}/result.json`, result);
  return result;
}
