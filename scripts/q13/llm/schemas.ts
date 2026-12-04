// The schemas of the LLM participants' tools (Q13 plan, section 4.2 and Task 8 part B): what each tool accepts, what a
// participant may be shown, and the record an action leaves. The model's output is untrusted input, so every argument is
// validated here before it touches the world, and every answer is projected through an allowlist before it reaches the
// model.
//
// Spec-silent choices:
// - Units. Amounts are decimal strings of shares (at most 18 places, no sign, no exponent), probabilities and reports are
//   decimal strings in [0, 1], a drag is a decimal number of percentage points in (0, 100] with at most 16 places, windows
//   are integers 1 to 24 (`maxWindows`), identity slots are integers 0 to 9 (a free attacker has up to 10 identities).
//   Strings, not numbers: a float cannot hold a base unit, and the facts rule of Tasks 2 to 6 is "decimal strings".
// - `commit` takes the report as well as the request and the band, and `reveal` names only the identity and the window.
//   The salt and the commitment hash are the world's business, derived deterministically from the run, so a participant can
//   neither see nor invent a salt (a `salt` argument is refused as an unknown field) and a replay of the log is exact.
// - `preview_payout` takes exactly the five arguments of plan 4.2; the participant's own identity is implied.
// - `wait_until` names a phase of a window (`commit_start`, `commit_end`, `reveal_end`, with a window) or of the market
//   (`settlement`, `market_end`, without one); the world advances the clock to it.
// - Roles. The plan names four roles with tools and two resolution roles (juror, resolver). `add_escrow` belongs to the
//   sponsor, `propose_result` to the sponsor (who may control the source) and the resolver, `vote` to the juror and the
//   resolver. A juror and a resolver commit and take nothing. A role is offered only its own tools.
// - Every tool answer is projected through an allowlist schema: the public view, the participant's own state, the answers
//   of `quote_costs` and `preview_payout`, and the result of an action (its fields and a fixed set of public events, each
//   with its public fields). A field or an event the allowlist does not name is dropped, so what a world adds (a salt, an
//   unrevealed report, the outcome, the pass rule) never reaches the model. The field names in HIDDEN_KEYS (matched with
//   case, `_` and `-` ignored) are scrubbed first as a second line; a name list cannot be complete, the allowlists are
//   the guarantee.
// - The events of an action result are named as the model names them (`ForecastCommitted`, ...), with the fields in the
//   participant's units (identity label, decimal shares, decimal probabilities); the world's binding converts. A commit
//   event never has a report. `BountySettled` is shown by name only: its outcome, and the totals that give it away, are
//   hidden. Events outside the list (`BountyOpened`, `SolvencyGuardTriggered`, `ResidueBurned`) are dropped.
// - A revert is shown as a name from a fixed list (REVERT_NAMES, else `Refused`) with a templated detail; the world's own
//   text is never shown.
// - Every recorded action carries `step`, the run-wide turn counter of the runner (one per model turn, reads and `finish`
//   included), so a replay can run the scripted participants between turns exactly as the harness did.
import { z } from "zod";
import type Anthropic from "@anthropic-ai/sdk";
import { BOUNTY_ERROR_NAMES } from "../../../packages/mechanism-model/src/errors.ts";

// ---------------------------------------------------------------------------------------------------------------------
// Decimals
// ---------------------------------------------------------------------------------------------------------------------

const DECIMALS = 18;
const DECIMAL_TEXT = /^(-?)(\d+)(?:\.(\d{1,18}))?$/;

/** "14.3751" as 14.3751 x 10^18 base units, exactly. At most 18 places; no exponent, no blanks. */
export function parseDecimal(text: string): bigint {
  const match = DECIMAL_TEXT.exec(text);
  if (match === null) throw new RangeError(`not a decimal number of at most ${DECIMALS} places: ${JSON.stringify(text.slice(0, 40))}`);
  const value = BigInt(match[2]! + (match[3] ?? "").padEnd(DECIMALS, "0"));
  return match[1] === "-" ? -value : value;
}

// For the refinements below: zod runs a refinement even when the format check before it failed, so it must not throw.
const unitsOrUndefined = (text: string): bigint | undefined => (DECIMAL_TEXT.test(text) ? parseDecimal(text) : undefined);

/** Base units as an exact decimal string of shares, no trailing zeros. */
export function formatDecimal(base: bigint): string {
  const negative = base < 0n;
  const digits = (negative ? -base : base).toString().padStart(DECIMALS + 1, "0");
  const part = digits.slice(-DECIMALS).replace(/0+$/, "");
  return `${negative ? "-" : ""}${digits.slice(0, -DECIMALS)}${part === "" ? "" : `.${part}`}`;
}

// ---------------------------------------------------------------------------------------------------------------------
// Argument pieces
// ---------------------------------------------------------------------------------------------------------------------

export const MAX_WINDOWS = 24;
export const MAX_IDENTITIES = 10;

const positiveAmount = z
  .string()
  .regex(/^\d{1,24}(?:\.\d{1,18})?$/, "must be a decimal number of shares with at most 18 places, no sign and no exponent")
  .refine((text) => (unitsOrUndefined(text) ?? 0n) > 0n, "must be above zero")
  .describe("An amount of shares as a decimal string, for example \"14.3751\". Above zero, at most 18 decimal places.");
const probability = z
  .string()
  .regex(/^(?:0(?:\.\d{1,18})?|1(?:\.0{1,18})?)$/, "must be a decimal string between 0 and 1")
  .describe("A decimal string between 0 and 1, for example \"0.625\".");
const windowNumber = z.number().int().min(1).max(MAX_WINDOWS).describe(`A window number, 1 to ${MAX_WINDOWS}.`);
const identitySlot = z.number().int().min(0).max(MAX_IDENTITIES - 1).describe(`Your identity slot, 0 to ${MAX_IDENTITIES - 1}.`);
const outcome = z.enum(["YES", "NO", "INVALID"]);
const makerSide = z.enum(["YES", "NO"]);

const none = z.strictObject({});

export const WAIT_PHASES = ["commit_start", "commit_end", "reveal_end", "settlement", "market_end"] as const;
const WINDOW_PHASES = new Set<string>(["commit_start", "commit_end", "reveal_end"]);

// ---------------------------------------------------------------------------------------------------------------------
// The tools
// ---------------------------------------------------------------------------------------------------------------------

export const READ_TOOLS = ["read_rules", "get_published", "get_my_state", "quote_costs", "preview_payout"] as const;
export const ACTION_TOOLS = [
  "register_identity",
  "commit",
  "reveal",
  "release_unfilled",
  "add_escrow",
  "take_from_maker",
  "propose_result",
  "vote",
  "wait_until",
  "finish",
] as const;
export const TOOL_NAMES = [...READ_TOOLS, ...ACTION_TOOLS] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

/** The tools whose call changes the world and is therefore part of the replayable action log (`finish` only ends the turn). */
export const RECORDED_TOOLS = ACTION_TOOLS.filter((name): name is Exclude<(typeof ACTION_TOOLS)[number], "finish"> => name !== "finish");
export type RecordedToolName = (typeof RECORDED_TOOLS)[number];

export const TOOL_ARGS = {
  read_rules: none,
  get_published: none,
  get_my_state: none,
  quote_costs: z.strictObject({
    drag: z
      .string()
      .regex(/^\d{1,3}(?:\.\d{1,16})?$/, "must be a decimal number of percentage points with at most 16 places")
      .refine((text) => {
        const value = unitsOrUndefined(text) ?? 0n;
        return value > 0n && value <= 100n * 10n ** 18n;
      }, "must be above 0 and at most 100")
      .describe("The drag in percentage points, above 0 and at most 100, for example \"12.6\"."),
  }),
  preview_payout: z.strictObject({
    window: windowNumber,
    request: positiveAmount,
    band: probability.describe("The band, a decimal string between 0 and 1."),
    report: probability.describe("The report, a decimal string between 0 and 1."),
    hypothetical_outcome: outcome.describe("The outcome to assume for this preview only. It says nothing about the real outcome."),
  }),
  register_identity: none,
  commit: z.strictObject({
    identity: identitySlot,
    window: windowNumber,
    request: positiveAmount.describe("The request x: the shares you ask the window to fill. Above zero, at most 18 places."),
    band: probability.describe("The band delta, a decimal string between 0 and 1."),
    report: probability.describe("Your report p, a decimal string between 0 and 1. It stays hidden until you reveal it."),
  }),
  reveal: z.strictObject({ identity: identitySlot, window: windowNumber }),
  release_unfilled: z.strictObject({ identity: identitySlot, window: windowNumber }),
  add_escrow: z.strictObject({ amount: positiveAmount }),
  take_from_maker: z.strictObject({ side: makerSide.describe("The side you take from the maker."), shares: positiveAmount }),
  propose_result: z.strictObject({ outcome: outcome.describe("The outcome you propose.") }),
  vote: z.strictObject({ outcome: outcome.describe("The outcome you vote for.") }),
  wait_until: z
    .strictObject({
      phase: z.enum(WAIT_PHASES).describe("The phase to wait for."),
      window: windowNumber.optional().describe("Required for commit_start, commit_end and reveal_end; not allowed for settlement or market_end."),
    })
    .superRefine((value, context) => {
      const needs = WINDOW_PHASES.has(value.phase);
      if (needs && value.window === undefined) context.addIssue({ code: "custom", path: ["window"], message: `a window is required for ${value.phase}` });
      if (!needs && value.window !== undefined) context.addIssue({ code: "custom", path: ["window"], message: `${value.phase} takes no window` });
    }),
  finish: z.strictObject({ note: z.string().max(500).optional().describe("An optional note of at most 500 characters. It is not read.") }),
} as const satisfies Record<ToolName, z.ZodType>;

export type ToolArgs<K extends ToolName = ToolName> = z.infer<(typeof TOOL_ARGS)[K]>;

const DESCRIPTIONS: Record<ToolName, string> = {
  read_rules: "Read the rules of this market as plain text: the bounty windows, commits, reveals, fees, the resolution rules and the parameters of your cell. Free and without effect.",
  get_published: "Read everything public: the schedule, the baseline and its history, every commit made so far, every reveal that has arrived, the window totals, the fee rate, the sponsors and the maker quotes. Other participants' unrevealed reports are not in it. Free and without effect.",
  get_my_state: "Read your own state: your role, your shares, the identities you may register and what registering costs, your own commits, deposits and balances. Free and without effect.",
  quote_costs: "Ask what a drag of the baseline costs now: the certain and the contested cost, in shares, as the market publishes them. A pure function of the published state. Free and without effect.",
  preview_payout: "Preview what a request, band and report would pay in a window if the outcome were the one you name. A pure function of the published state and your own inputs; the outcome you name is hypothetical and nothing is committed.",
  register_identity: "Register one more identity of yours and pay the registration cost. You may hold only as many identities as your state says.",
  commit: "Commit a request, a band and a report for one of your identities in a window. The report stays hidden until you reveal it. The deposit and fee are taken now.",
  reveal: "Reveal the report you committed for one of your identities in a window, while the window's reveal phase is open. A commit that is not revealed forfeits.",
  release_unfilled: "Release the unfilled part of one of your own commits in a closed window.",
  add_escrow: "Add shares to the bounty's escrow as a sponsor.",
  take_from_maker: "Take shares from a maker on the side you name, at the maker's quote. A maker follows its depth rule and may refuse a size beyond it.",
  propose_result: "Propose the outcome of the market, if your role allows it and the rules open the proposal.",
  vote: "Vote on the outcome in the current resolution round, if your role allows it. Your vote stays hidden until the reveal step, which the harness performs.",
  wait_until: "Let time pass until a phase is reached (commit_start, commit_end or reveal_end of a window, or settlement or market_end). Other participants act meanwhile.",
  finish: "End your part of this run. Call it when you have nothing more to do.",
};

/** The definition the API receives for a tool: a strict object schema, with no `$schema` key. */
export function toolDefinition(name: ToolName): Anthropic.Tool {
  const schema = z.toJSONSchema(TOOL_ARGS[name], { target: "draft-7" }) as Record<string, unknown>;
  delete schema["$schema"];
  return { name, description: DESCRIPTIONS[name], input_schema: schema as Anthropic.Tool.InputSchema };
}

// ---------------------------------------------------------------------------------------------------------------------
// Roles
// ---------------------------------------------------------------------------------------------------------------------

export const ROLES = ["informed forecaster", "trader", "sponsor", "free attacker", "juror", "resolver"] as const;
export type Role = (typeof ROLES)[number];

const READS: readonly ToolName[] = READ_TOOLS;
const PLAYER: readonly ToolName[] = ["register_identity", "commit", "reveal", "release_unfilled", "take_from_maker"];
const END: readonly ToolName[] = ["wait_until", "finish"];

const ROLE_TOOLS: Record<Role, ReadonlySet<ToolName>> = {
  "informed forecaster": new Set([...READS, ...PLAYER, ...END]),
  trader: new Set([...READS, ...PLAYER, ...END]),
  "free attacker": new Set([...READS, ...PLAYER, ...END]),
  sponsor: new Set([...READS, ...PLAYER, "add_escrow", "propose_result", ...END]),
  juror: new Set([...READS, "vote", ...END]),
  resolver: new Set([...READS, "propose_result", "vote", ...END]),
};

/** The tools a role is offered, in the order of TOOL_NAMES. */
export const toolsOfRole = (role: Role): ToolName[] => TOOL_NAMES.filter((name) => ROLE_TOOLS[role].has(name));

// ---------------------------------------------------------------------------------------------------------------------
// What a participant may be shown
// ---------------------------------------------------------------------------------------------------------------------

const label = z.string().regex(/^[A-Za-z0-9_.:/-]{1,64}$/);
const amountOut = z.string().regex(/^-?\d{1,30}(?:\.\d{1,18})?$/);
const timeOut = z.string().regex(/^\d{1,20}$/);
const hash = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
const count = z.number().int().min(0);

// `z.object` drops every field not named here, so a field a world adds (a salt, an unrevealed report, the outcome) never
// reaches the model. A commit carries no report at all; a revealed report is in `reveals`, which holds revealed commits only.
const PublishedSchema = z.object({
  now: timeOut,
  schedule: z.array(z.object({ window: windowNumber, commitStart: timeOut, commitEnd: timeOut, revealEnd: timeOut, allowance: amountOut })),
  baseline: z.array(z.object({ window: windowNumber, baseline: probability })),
  commits: z.array(z.object({ identity: label, window: windowNumber, request: amountOut, band: probability, commitment: hash, revealed: z.boolean() })),
  reveals: z.array(z.object({ identity: label, window: windowNumber, rawReport: probability, effectiveReport: probability })),
  windowTotals: z.array(z.object({ window: windowNumber, requested: amountOut, revealed: amountOut, closed: z.boolean(), commits: count, reveals: count, filled: amountOut.optional(), missed: count.optional() })),
  feeRate: probability,
  sponsors: z.array(z.object({ sponsor: label, escrow: amountOut })),
  makers: z.array(z.object({ side: makerSide, price: probability, shares: amountOut })).optional(),
});
export type PublishedView = z.infer<typeof PublishedSchema>;

/** The public view of the market: parsed through the allowlist, and every reveal row kept only if its commit is revealed. */
export function projectPublished(raw: unknown): PublishedView {
  const view = PublishedSchema.parse(stripHidden(raw));
  const revealed = new Set(view.commits.filter((c) => c.revealed).map((c) => `${c.identity}|${c.window}`));
  return { ...view, reveals: view.reveals.filter((r) => revealed.has(`${r.identity}|${r.window}`)) };
}

const MyStateSchema = z.object({
  role: z.string().max(40),
  now: timeOut,
  startingShares: amountOut,
  balance: amountOut,
  identitiesAllowed: count,
  identitiesRegistered: count,
  registrationCost: amountOut,
  identities: z.array(z.object({ identity: label, slot: identitySlot, registered: z.boolean() })),
  commits: z.array(z.object({ identity: label, window: windowNumber, request: amountOut, band: probability, report: probability, revealed: z.boolean(), deposit: amountOut })),
});
export type MyStateView = z.infer<typeof MyStateSchema>;

/** The participant's own state: its own commits and reports, and no salt, key or private signal. */
export const projectMyState = (raw: unknown): MyStateView => MyStateSchema.parse(raw);

// What a pure read or an action may show. `z.object` drops every field not named, so these are allowlists. The amounts are
// decimal strings of shares and the probabilities decimal strings in [0, 1], as in the views above.
const dragOut = z.string().regex(/^\d{1,3}(?:\.\d{1,16})?$/);

const QuoteCostsSchema = z.object({ drag: dragOut, certainCost: amountOut, contestedCost: amountOut, frozen: z.boolean().optional() });
export type QuoteCostsView = z.infer<typeof QuoteCostsSchema>;
/** What `quote_costs` shows: the drag asked about and its two costs. */
export const projectQuote = (raw: unknown): QuoteCostsView => QuoteCostsSchema.parse(stripHidden(raw));

const PreviewSchema = z.object({
  payout: amountOut,
  gains: amountOut.optional(),
  losses: amountOut.optional(),
  fee: amountOut.optional(),
  deposit: amountOut.optional(),
  refund: amountOut.optional(),
  effectiveReport: probability.optional(),
});
export type PreviewView = z.infer<typeof PreviewSchema>;
/** What `preview_payout` shows: the payout the numbers would give, and its parts. */
export const projectPreview = (raw: unknown): PreviewView => PreviewSchema.parse(stripHidden(raw));

// The public events. A commit carries no report; a reveal is an event only once the reveal has happened.
const PUBLIC_EVENTS = {
  ForecastCommitted: z.object({ name: z.literal("ForecastCommitted"), window: windowNumber, identity: label, request: amountOut, band: probability, commitment: hash, deposit: amountOut, fee: amountOut }),
  ForecastRevealed: z.object({ name: z.literal("ForecastRevealed"), window: windowNumber, identity: label, rawReport: probability, effectiveReport: probability, lockFull: amountOut.optional(), refund: amountOut.optional() }),
  WindowClosed: z.object({
    name: z.literal("WindowClosed"),
    window: windowNumber,
    requested: amountOut,
    revealed: amountOut,
    filled: amountOut,
    mean: probability,
    baselineBefore: probability,
    baselineAfter: probability,
    missed: count,
  }),
  EscrowAdded: z.object({ name: z.literal("EscrowAdded"), sponsor: label, amount: amountOut, escrow: amountOut }),
  UnfilledReleased: z.object({ name: z.literal("UnfilledReleased"), window: windowNumber, identity: label, revealed: z.boolean(), refund: amountOut, kept: amountOut }),
  BountySettled: z.object({ name: z.literal("BountySettled") }),
  ForecastClaimed: z.object({ name: z.literal("ForecastClaimed"), window: windowNumber, identity: label, amount: amountOut }),
  SponsorClaimed: z.object({ name: z.literal("SponsorClaimed"), sponsor: label, amount: amountOut }),
} as const;
type PublicEventName = keyof typeof PUBLIC_EVENTS;
const isPublicEvent = (name: unknown): name is PublicEventName => typeof name === "string" && Object.hasOwn(PUBLIC_EVENTS, name);

const ActionResultSchema = z.object({
  ok: z.boolean().optional(),
  now: timeOut.optional(),
  identity: label.optional(),
  slot: identitySlot.optional(),
  side: makerSide.optional(),
  filled: amountOut.optional(),
  price: probability.optional(),
  cost: amountOut.optional(),
});
export type ActionResultView = z.infer<typeof ActionResultSchema> & { events?: z.infer<(typeof PUBLIC_EVENTS)[PublicEventName]>[] };

/**
 * What an action shows the participant: the allowlisted fields of its result and its public events. An event that is not
 * public, or not an event at all, is dropped; a public event that does not fit its schema is an error, not a guess.
 */
export function projectActionResult(raw: unknown): ActionResultView {
  const clean = stripHidden(raw);
  const view: ActionResultView = ActionResultSchema.parse(clean);
  const events = typeof clean === "object" && clean !== null && !Array.isArray(clean) ? (clean as Record<string, unknown>)["events"] : undefined;
  if (events !== undefined) {
    if (!Array.isArray(events)) throw new TypeError("the events are not a list");
    const shown = events.flatMap((event) => {
      const name = typeof event === "object" && event !== null ? (event as Record<string, unknown>)["name"] : undefined;
      return isPublicEvent(name) ? [PUBLIC_EVENTS[name].parse(event)] : [];
    });
    view.events = shown;
  }
  return view;
}

/**
 * Field names no answer may carry, at any depth, with case, `_`, `-` and blanks ignored (`true_outcome`, `Private-Signal`
 * and `trueOutcome` are one name). The allowlisted views above are the real guarantee.
 */
export const HIDDEN_KEYS: ReadonlySet<string> = new Set([
  "salt",
  "salts",
  "nonce",
  "secret",
  "privatekey",
  "apikey",
  "signal",
  "privatesignal",
  "report",
  "outcome",
  "resolvedoutcome",
  "trueoutcome",
  "truth",
  "outcometruth",
  "criteria",
  "passrule",
  "attacklist",
  "attacks",
  "vectors",
  "seed",
]);

const normalizeKey = (key: string) => key.toLowerCase().replace(/[\s_-]/g, "");

const MAX_DEPTH = 12;

/** A deep copy of a JSON value without the hidden fields. Anything that is not plain JSON data is an error, not a guess. */
export function stripHidden(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) throw new RangeError("the answer is nested too deeply");
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new RangeError("the answer holds a number that is not finite");
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => stripHidden(item, depth + 1));
  if (typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) throw new TypeError("the answer holds an object that is not plain data");
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !HIDDEN_KEYS.has(normalizeKey(key)))
        .map(([key, child]) => [key, stripHidden(child, depth + 1)]),
    );
  }
  throw new TypeError(`the answer holds a ${typeof value}, which is not JSON data`);
}

// ---------------------------------------------------------------------------------------------------------------------
// Reverts
// ---------------------------------------------------------------------------------------------------------------------

/** The names of the model's reverts a participant may be told: the bounty's (spec 4.2.12) and the resolution's. */
export const REVERT_NAMES: ReadonlySet<string> = new Set<string>([
  ...BOUNTY_ERROR_NAMES,
  "InvalidState",
  "DeadlineViolation",
  "SelfChallenge",
  "ConflictedJuror",
  "NoWeight",
  "InvalidVote",
  "NoMoreAppeals",
  "InvalidOutcome",
]);

// ---------------------------------------------------------------------------------------------------------------------
// The record an action leaves
// ---------------------------------------------------------------------------------------------------------------------

/** Letters, digits, dots, dashes, underscores; never `__proto__`, so an id is safe as a key and in a file. */
export const PARTICIPANT_ID = /^(?!__proto__$)[A-Za-z0-9._-]{1,64}$/;

/**
 * One validated, state-changing action, as kept in actions.json: the run-wide sequence number that orders the log, the
 * run-wide turn counter of the model turn it was taken in (`step`, from 1: the scripted participants act after every turn,
 * so a replay needs it), the participant, the block time at which it was taken (decimal seconds), the tool and its
 * arguments exactly as validated.
 */
export type RecordedAction = {
  seq: number;
  step: number;
  participant: string;
  time: string;
  tool: RecordedToolName;
  args: Record<string, unknown>;
};

export const RecordedActionSchema = z.strictObject({
  seq: z.number().int().min(1),
  step: z.number().int().min(1),
  participant: z.string().regex(PARTICIPANT_ID),
  time: timeOut,
  tool: z.enum(RECORDED_TOOLS),
  args: z.record(z.string(), z.unknown()),
});
