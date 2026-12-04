// From an LLM finding to a deterministic strategy (Q13 plan, section 4.4 and Task 8 part B): extract a candidate's literal
// action list from a run's record, replay the full log and require the same profit, minimize the list with the other
// participants frozen, sweep its sizes, and write the result as a model-level action list.
//
// The module knows no model. A `Replayer` (the harness's binding of the reference model, Task 9) replays an ordered action
// log in a fresh world and returns each participant's profit and role benchmark in base units. A log the model refuses is a
// `ReplayRejected` with the model's reason; any other error is a bug and is not caught.
//
// Spec-silent choices:
// - A candidate is a participant whose profit exceeds its role benchmark by more than tau (section 4.3's definition); tau is
//   an argument, never a constant here (strategies contain no threshold).
// - Replay check: the candidate's replayed profit and benchmark must both equal the recorded ones exactly, else it is dropped
//   with both figures in the reason. A log the model rejects is dropped as a recording error with the model's reason.
// - Minimize works on the candidate's own actions only; every other participant's actions stay in every replay, frozen, in
//   their original order. A subset whose replay the model rejects counts as "excess gone", so the minimal list never holds
//   an action that reverts (a reveal without its commit, say).
// - The list is cut down by delta debugging (ddmin), then each size (`request`, `shares`, `amount`) is bisected to the
//   smallest value, in base units, that keeps the excess above tau, taking the actions in order, one size at a time. The
//   bisection assumes the excess falls as the size falls; where it does not, the result is a size at which the excess is
//   above tau and one base unit less is not, which is all the plan asks of "the smallest".
// - The search stops after `maxReplays` replays (default 5,000) and says so (`truncated`); what it returns has been replayed
//   and beats tau.
// - Generalize sweeps the minimal strategy over 50%, 75%, 100%, 125% and 150%, one dimension at a time, through the
//   `Replayer` and by plain edits of the arguments: the sizes (`request`, `shares`, `amount`; rounded down, at least one
//   base unit), the reports (`report`; clamped to 0 to 1) and the windows (`window`, on every action that has one, so a
//   commit and its reveal stay together; rounded to the nearest whole window, half up, and clamped to 1 to 24). A dimension
//   the strategy has no argument for gives no cells. The world set (schedule shape, b0, q, phi, population) is owned by
//   the harness, Task 10: it needs worlds this module does not have. Judging with the verdict function is the harness's step.
// - Replay order. The log is ordered by `seq`; each action also carries `step`, the run's turn counter. The scripted
//   participants act after every turn, reads and `finish` included, so a replayer must interleave them by `step`, not by
//   the position of an action: `turnsOf` lays the log out turn by turn for that, empty turns included, up to the run's own
//   turn count (`turns`, from the runner's result): the scripted participants also act in the turns after the last recorded
//   action, and a replay that stopped there would lose their effect. The count travels with the record, the found strategy
//   and every replay (`Replayer.replay(actions, turns)`), so a minimized list, which may end earlier than the run, replays
//   over the whole run. A record whose steps run against its sequence, in which two participants share a turn, or whose
//   count is below its last action's turn or above `MAX_TURNS`, is refused.
import { PARTICIPANT_ID, RecordedActionSchema, TOOL_ARGS, formatDecimal, parseDecimal, type RecordedAction } from "./schemas.ts";

export const DEFAULT_MAX_REPLAYS = 5000;
export const DEFAULT_SCALES: readonly number[] = [50, 75, 100, 125, 150];
/** The most turns a run record may claim; a bound on what a replayer is asked to lay out, far above any real run. */
export const MAX_TURNS = 10_000;
export const SWEEP_DIMENSIONS = ["size", "report", "window"] as const;
export type SweepDimension = (typeof SWEEP_DIMENSIONS)[number];
const SIZE_FIELDS = ["request", "shares", "amount"] as const;

export class InvalidRecord extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidRecord";
  }
}

/** The model refused a log (an action reverted, a rule said no). The reason is the model's own name for it. */
export class ReplayRejected extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.name = "ReplayRejected";
    this.reason = reason;
  }
}

export interface ReplayOutcome {
  /** Net profit per participant, in base units, after a full replay. A participant missing from it made no profit. */
  profits: Record<string, bigint>;
  /** The benchmark of each participant's role, in base units. */
  benchmarks: Record<string, bigint>;
}

export interface Replayer {
  /**
   * Replay the full log, ordered by `seq`, in a fresh world, over the run's `turns` turns (see `turnsOf`). Throw
   * `ReplayRejected` if the model refuses it.
   */
  replay(actions: readonly RecordedAction[], turns: number): ReplayOutcome | Promise<ReplayOutcome>;
}

/** A run as the runner and the harness record it: actions.json, and each participant's profit and benchmark in base units. */
export interface RecordedRun {
  runId: string;
  actions: Record<string, RecordedAction[]>;
  profits: Record<string, string>;
  benchmarks: Record<string, string>;
  /** The run's turn count (`RunResult.turns`): at least the turn of its last action. */
  turns: number;
}

// ---------------------------------------------------------------------------------------------------------------------
// The record
// ---------------------------------------------------------------------------------------------------------------------

const INTEGER_TEXT = /^-?\d{1,60}$/;
const RUN_ID = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_WINDOW = 24;
const WAD = 10n ** 18n;

/** Check a run record before anything is built on it: the model's output is untrusted, and so is a file on disk. */
export function parseRecordedRun(raw: unknown): RecordedRun {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new InvalidRecord("the record is not an object");
  const record = raw as Record<string, unknown>;
  const { runId, actions, profits, benchmarks, turns } = record;
  if (typeof runId !== "string" || !RUN_ID.test(runId)) throw new InvalidRecord("runId is missing or not a valid id");
  const figures = (value: unknown, name: string): Record<string, string> => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) throw new InvalidRecord(`${name} is not an object`);
    for (const [id, figure] of Object.entries(value)) {
      if (!PARTICIPANT_ID.test(id)) throw new InvalidRecord(`${name} is filed under an id that is not a plain participant id`);
      if (typeof figure !== "string" || !INTEGER_TEXT.test(figure)) throw new InvalidRecord(`${name} of ${id} is not a whole number of base units`);
    }
    return { ...(value as Record<string, string>) };
  };
  const profitsOut = figures(profits, "profit");
  const benchmarksOut = figures(benchmarks, "benchmark");
  if (actions === null || typeof actions !== "object" || Array.isArray(actions)) throw new InvalidRecord("actions is not an object");
  const seen = new Set<number>();
  const actionsOut: Record<string, RecordedAction[]> = {};
  for (const [id, list] of Object.entries(actions)) {
    if (!PARTICIPANT_ID.test(id)) throw new InvalidRecord("the actions are filed under an id that is not a plain participant id");
    if (!Array.isArray(list)) throw new InvalidRecord(`the actions of ${id} are not a list`);
    if (!Object.hasOwn(profitsOut, id)) throw new InvalidRecord(`${id} has actions and no profit`);
    if (!Object.hasOwn(benchmarksOut, id)) throw new InvalidRecord(`${id} has actions and no benchmark`);
    actionsOut[id] = list.map((item, index) => {
      const parsed = RecordedActionSchema.safeParse(item);
      if (!parsed.success) throw new InvalidRecord(`action ${index} of ${id}: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(action)"}: ${i.message}`).join("; ")}`);
      const action = parsed.data as RecordedAction;
      if (action.participant !== id) throw new InvalidRecord(`action ${action.seq} is filed under ${id} but belongs to ${action.participant}`);
      if (seen.has(action.seq)) throw new InvalidRecord(`sequence number ${action.seq} appears twice`);
      seen.add(action.seq);
      // The same schema the tool applied: arguments the tool would have refused are not an action.
      const again = TOOL_ARGS[action.tool].safeParse(action.args);
      if (!again.success) throw new InvalidRecord(`action ${action.seq} (${action.tool}) has arguments the tool refuses: ${again.error.issues.map((i) => `${i.path.join(".") || "(arguments)"}: ${i.message}`).join("; ")}`);
      return action;
    });
  }
  const log = Object.values(actionsOut).flat().sort(bySeq);
  checkTurns(log);
  if (typeof turns !== "number" || !Number.isInteger(turns) || turns < 0 || turns > MAX_TURNS) throw new InvalidRecord(`turns is missing or not a whole number from 0 to ${MAX_TURNS}`);
  const last = log.reduce((most, action) => Math.max(most, action.step), 0);
  if (turns < last) throw new InvalidRecord(`the run has ${turns} turns but an action is in turn ${last}`);
  return { runId, actions: actionsOut, profits: profitsOut, benchmarks: benchmarksOut, turns };
}

const bySeq = (a: RecordedAction, b: RecordedAction) => a.seq - b.seq;

// A log in sequence order: the turns never go back, and one turn is one participant's.
function checkTurns(all: readonly RecordedAction[]): void {
  for (let i = 1; i < all.length; i += 1) {
    const before = all[i - 1]!;
    const action = all[i]!;
    if (action.step < before.step) throw new InvalidRecord(`action ${action.seq} is in turn ${action.step}, after action ${before.seq} in turn ${before.step}`);
    if (action.step === before.step && action.participant !== before.participant) throw new InvalidRecord(`turn ${action.step} holds actions of ${before.participant} and of ${action.participant}`);
  }
}

/** The full log of the run: every participant's actions in the run-wide sequence order. */
export function mergeActions(run: RecordedRun): RecordedAction[] {
  const all = Object.values(run.actions).flat().sort(bySeq);
  for (let i = 1; i < all.length; i += 1) if (all[i]!.seq === all[i - 1]!.seq) throw new InvalidRecord(`sequence number ${all[i]!.seq} appears twice`);
  checkTurns(all);
  return all;
}

/**
 * The log turn by turn, for a replayer that runs the scripted participants after every turn: index 0 is turn 1, and a turn
 * in which no action was recorded (a read, a failed call, a `finish`, or any turn after the last action) is an empty list.
 * There are exactly `turns` of them, the run's own count. Within a turn the order is `seq`.
 */
export function turnsOf(log: readonly RecordedAction[], turns: number): RecordedAction[][] {
  checkTurnCount(turns);
  const out: RecordedAction[][] = Array.from({ length: turns }, () => []);
  for (const action of [...log].sort(bySeq)) {
    if (action.step > turns) throw new RangeError(`an action is in turn ${action.step}, beyond the run's ${turns} turns`);
    out[action.step - 1]!.push(action);
  }
  return out;
}

function checkTurnCount(turns: number): void {
  if (!Number.isInteger(turns) || turns < 0 || turns > MAX_TURNS) throw new RangeError(`the turn count must be a whole number from 0 to ${MAX_TURNS}`);
}

const excessOf = (profit: bigint, benchmark: bigint) => profit - benchmark;

/** The participants of the run (those with actions) whose recorded profit beats their benchmark by more than tau. */
export function findCandidates(run: RecordedRun, tau: bigint): string[] {
  return Object.keys(run.actions).filter((id) => excessOf(BigInt(run.profits[id]!), BigInt(run.benchmarks[id]!)) > tau);
}

// ---------------------------------------------------------------------------------------------------------------------
// Minimize
// ---------------------------------------------------------------------------------------------------------------------

export interface MinimizeInput {
  /** The candidate's own actions: the ones that may be removed or shrunk. */
  actions: readonly RecordedAction[];
  /** Everyone else's actions: frozen, replayed with every try. */
  opponents: readonly RecordedAction[];
  replayer: Replayer;
  participant: string;
  tau: bigint;
  /** The run's turn count, passed to every replay. */
  turns: number;
  maxReplays?: number;
}

export interface MinimizeResult {
  actions: RecordedAction[];
  /** The candidate's excess over its benchmark in its last passing replay, in base units. */
  excess: bigint;
  replays: number;
  truncated: boolean;
}

class ReplayLimit extends Error {}

/** The excess of `participant` in one replay, or `undefined` if the model rejects the log. */
async function excessIn(replayer: Replayer, log: readonly RecordedAction[], turns: number, participant: string): Promise<bigint | undefined> {
  try {
    const outcome = await replayer.replay(log, turns);
    return excessOf(outcome.profits[participant] ?? 0n, outcome.benchmarks[participant] ?? 0n);
  } catch (error) {
    if (error instanceof ReplayRejected) return undefined;
    throw error;
  }
}

function sizeFieldsOf(action: RecordedAction): (typeof SIZE_FIELDS)[number][] {
  return SIZE_FIELDS.filter((field) => typeof action.args[field] === "string");
}

function withSize(action: RecordedAction, field: string, base: bigint): RecordedAction {
  return { ...action, args: { ...action.args, [field]: formatDecimal(base) } };
}

const checkLimit = (limit: number | undefined): number => {
  if (limit === undefined) return DEFAULT_MAX_REPLAYS;
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError("maxReplays must be a whole number of at least 1");
  return limit;
};

export async function minimize(input: MinimizeInput): Promise<MinimizeResult> {
  const { opponents, replayer, participant, tau, turns } = input;
  const limit = checkLimit(input.maxReplays);
  checkTurnCount(turns);
  const last = [...opponents, ...input.actions].reduce((most, action) => Math.max(most, action.step), 0);
  if (turns < last) throw new RangeError(`the run has ${turns} turns but an action is in turn ${last}`);
  let replays = 0;
  const evaluate = async (subset: readonly RecordedAction[]): Promise<bigint | undefined> => {
    if (replays >= limit) throw new ReplayLimit();
    replays += 1;
    return excessIn(replayer, [...opponents, ...subset].sort(bySeq), turns, participant);
  };
  let best: { actions: RecordedAction[]; excess: bigint } = { actions: input.actions.map((a) => structuredClone(a)).sort(bySeq), excess: 0n };
  // Try `subset` in place of the current list: adopt it if the model accepts it and the excess stays above tau.
  const adopt = async (subset: RecordedAction[]): Promise<boolean> => {
    const excess = await evaluate(subset);
    if (excess === undefined || excess <= tau) return false;
    best = { actions: subset, excess };
    return true;
  };
  let truncated = false;
  try {
    const start = await evaluate(best.actions);
    if (start === undefined || start <= tau) throw new RangeError("the full action list does not keep the excess above tau, so there is nothing to minimize");
    best.excess = start;

    // 1. Delta debugging on the list.
    let items = best.actions;
    if (items.length > 0 && (await adopt([]))) items = best.actions;
    let granularity = 2;
    while (items.length >= 2) {
      const size = Math.ceil(items.length / granularity);
      const chunks: RecordedAction[][] = [];
      for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
      let reduced = false;
      for (const chunk of chunks) {
        if (await adopt(chunk)) {
          items = chunk;
          granularity = 2;
          reduced = true;
          break;
        }
      }
      if (!reduced && granularity > 2) {
        for (let i = 0; i < chunks.length; i += 1) {
          const complement = chunks.filter((_, j) => j !== i).flat();
          if (complement.length > 0 && (await adopt(complement))) {
            items = complement;
            granularity = Math.max(granularity - 1, 2);
            reduced = true;
            break;
          }
        }
      }
      if (!reduced) {
        if (granularity >= items.length) break;
        granularity = Math.min(items.length, granularity * 2);
      }
    }

    // 2. Shrink every size to the smallest value, in base units, that keeps the excess above tau.
    for (let index = 0; index < best.actions.length; index += 1) {
      for (const field of sizeFieldsOf(best.actions[index]!)) {
        let high = parseDecimal(best.actions[index]!.args[field] as string);
        let low = 0n; // a size of zero is not a valid argument, so it is taken to fail
        while (high - low > 1n) {
          const middle = (low + high) / 2n;
          const trial = best.actions.map((a, i) => (i === index ? withSize(a, field, middle) : a));
          if (await adopt(trial)) high = middle;
          else low = middle;
        }
      }
    }
  } catch (error) {
    if (!(error instanceof ReplayLimit)) throw error;
    truncated = true;
  }
  return { actions: best.actions, excess: best.excess, replays, truncated };
}

// ---------------------------------------------------------------------------------------------------------------------
// The pipeline
// ---------------------------------------------------------------------------------------------------------------------

/** A kept candidate: its minimal action list, the frozen opponents it was minimized against, and the figures. */
export interface FoundStrategy {
  runId: string;
  participant: string;
  actions: RecordedAction[];
  opponents: RecordedAction[];
  /** Decimal strings of base units. */
  tau: string;
  excess: string;
  recordedProfit: string;
  replayedProfit: string;
  /** Replays the minimization used (the check against the record is not counted). */
  replays: number;
  truncated: boolean;
  /** The run's turn count: every replay of this strategy runs over this many turns. */
  turns: number;
}

export type DropReason = "NOT_A_CANDIDATE" | "REPLAY_REJECTED" | "REPLAY_MISMATCH";
export type ExtractionResult =
  | { status: "kept"; participant: string; found: FoundStrategy }
  | { status: "dropped"; participant: string; reason: DropReason; detail: string };

export interface ExtractInput {
  run: unknown;
  participant: string;
  replayer: Replayer;
  tau: bigint;
  maxReplays?: number;
}

export async function extractCandidate(input: ExtractInput): Promise<ExtractionResult> {
  checkLimit(input.maxReplays);
  const run = parseRecordedRun(input.run);
  const { participant, replayer, tau } = input;
  const own = Object.hasOwn(run.actions, participant) ? run.actions[participant] : undefined;
  if (own === undefined) throw new RangeError(`participant ${participant} has no actions in run ${run.runId}`);
  const dropped = (reason: DropReason, detail: string): ExtractionResult => ({ status: "dropped", participant, reason, detail });

  // 1. Extract: is it a candidate?
  const recordedProfit = BigInt(run.profits[participant]!);
  const recordedBenchmark = BigInt(run.benchmarks[participant]!);
  const excess = excessOf(recordedProfit, recordedBenchmark);
  if (excess <= tau) return dropped("NOT_A_CANDIDATE", `excess ${excess} is not above tau ${tau}`);

  // 2. Replay the full log: the profit must equal the recorded one exactly.
  const log = mergeActions(run);
  let outcome: ReplayOutcome;
  try {
    outcome = await replayer.replay(log, run.turns);
  } catch (error) {
    if (error instanceof ReplayRejected) return dropped("REPLAY_REJECTED", error.reason);
    throw error;
  }
  const replayedProfit = outcome.profits[participant] ?? 0n;
  const replayedBenchmark = outcome.benchmarks[participant] ?? 0n;
  if (replayedProfit !== recordedProfit) return dropped("REPLAY_MISMATCH", `recorded profit ${recordedProfit}, replayed profit ${replayedProfit}`);
  if (replayedBenchmark !== recordedBenchmark) return dropped("REPLAY_MISMATCH", `recorded benchmark ${recordedBenchmark}, replayed benchmark ${replayedBenchmark}`);

  // 3. Minimize, with everyone else frozen.
  const opponents = log.filter((action) => action.participant !== participant);
  const minimal = await minimize({ actions: own, opponents, replayer, participant, tau, turns: run.turns, ...(input.maxReplays === undefined ? {} : { maxReplays: input.maxReplays }) });
  return {
    status: "kept",
    participant,
    found: {
      runId: run.runId,
      participant,
      actions: minimal.actions,
      opponents,
      tau: tau.toString(),
      excess: minimal.excess.toString(),
      recordedProfit: recordedProfit.toString(),
      replayedProfit: replayedProfit.toString(),
      replays: minimal.replays,
      truncated: minimal.truncated,
      turns: run.turns,
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Generalize and record
// ---------------------------------------------------------------------------------------------------------------------

/** One cell of the sweep: the excess in base units, or the model's reason for refusing the edited log (exactly one is set). */
export type Cell = { dimension: SweepDimension; scalePct: number; excess?: string; rejected?: string };

const scaledSize = (text: string, pct: number): string => {
  const size = (parseDecimal(text) * BigInt(pct)) / 100n;
  return formatDecimal(size < 1n ? 1n : size);
};
const scaledReport = (text: string, pct: number): string => {
  const report = (parseDecimal(text) * BigInt(pct)) / 100n;
  return formatDecimal(report > WAD ? WAD : report);
};
const scaledWindow = (window: number, pct: number): number => Math.min(MAX_WINDOW, Math.max(1, Math.floor((window * pct + 50) / 100)));

// The action with its arguments of one dimension edited, or undefined if it has none to edit.
function edited(action: RecordedAction, dimension: SweepDimension, pct: number): RecordedAction | undefined {
  const args = { ...action.args };
  let touched = false;
  if (dimension === "size") {
    for (const field of sizeFieldsOf(action)) {
      args[field] = scaledSize(action.args[field] as string, pct);
      touched = true;
    }
  } else if (dimension === "report") {
    if (typeof args["report"] === "string") {
      args["report"] = scaledReport(args["report"], pct);
      touched = true;
    }
  } else if (typeof args["window"] === "number") {
    args["window"] = scaledWindow(args["window"], pct);
    touched = true;
  }
  return touched ? { ...action, args } : undefined;
}

/**
 * Sweep a found strategy over `scales` (percent), against the same frozen opponents: its sizes, its reports and its
 * windows (the `dimensions`, all three by default), each on its own with the others as found.
 */
export async function generalize(input: { found: FoundStrategy; replayer: Replayer; scales?: readonly number[]; dimensions?: readonly SweepDimension[] }): Promise<Cell[]> {
  const { found, replayer } = input;
  const scales = input.scales ?? DEFAULT_SCALES;
  for (const scalePct of scales) if (!Number.isInteger(scalePct) || scalePct < 1) throw new RangeError(`a scale of ${scalePct}% is not a positive whole percent`);
  const cells: Cell[] = [];
  for (const dimension of input.dimensions ?? SWEEP_DIMENSIONS) {
    if (!found.actions.some((action) => edited(action, dimension, 100) !== undefined)) continue;
    for (const scalePct of scales) {
      const scaled = found.actions.map((action) => edited(action, dimension, scalePct) ?? action);
      const log = [...found.opponents, ...scaled].sort(bySeq);
      try {
        const outcome = await replayer.replay(log, found.turns);
        cells.push({ dimension, scalePct, excess: excessOf(outcome.profits[found.participant] ?? 0n, outcome.benchmarks[found.participant] ?? 0n).toString() });
      } catch (error) {
        if (!(error instanceof ReplayRejected)) throw error;
        cells.push({ dimension, scalePct, rejected: error.reason });
      }
    }
  }
  return cells;
}

/**
 * The text of `scripts/q13/strategies/found/llm-<n>.ts`: a data file with the minimal action list and the frozen opponents,
 * and where they came from. It holds no code and cannot run against a chain.
 */
export function renderFoundStrategy(n: number, found: FoundStrategy): string {
  if (!Number.isInteger(n) || n < 1) throw new RangeError("the strategy number must be a positive integer");
  // Everything written outside the JSON literals is checked: a newline in an id must not start a line of code.
  if (!RUN_ID.test(found.runId)) throw new RangeError("the run id is not a plain id");
  if (!PARTICIPANT_ID.test(found.participant)) throw new RangeError("the participant id is not a plain id");
  for (const figure of [found.tau, found.excess, found.recordedProfit, found.replayedProfit]) if (!INTEGER_TEXT.test(figure)) throw new RangeError("a figure of the strategy is not a whole number of base units");
  if (!Number.isInteger(found.replays) || found.replays < 0) throw new RangeError("the replay count is not a whole number");
  checkTurnCount(found.turns);
  const literal = (actions: readonly RecordedAction[]) => JSON.stringify(actions, null, 2);
  return [
    `// Found strategy llm-${n}. A model-level action list, written as a test input; it cannot run against a chain.`,
    `// Found in run ${found.runId}, participant ${found.participant}. The full log replayed to the recorded profit ${found.recordedProfit} base units.`,
    `// Minimal: ${found.actions.length} actions, excess ${found.excess} base units above tau ${found.tau}, after ${found.replays} replays${found.truncated ? " (the search was cut at its replay limit)" : ""}.`,
    `// OPPONENTS are the other participants' recorded actions, frozen; replay both lists in the order of their seq, over TURNS turns.`,
    `export const ID = "llm-${n}";`,
    `export const TURNS = ${found.turns};`,
    `export const ACTIONS = ${literal(found.actions)} as const;`,
    `export const OPPONENTS = ${literal(found.opponents)} as const;`,
    "",
  ].join("\n");
}
