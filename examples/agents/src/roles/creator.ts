// The creator. Each tick it turns the questions its model wants asked, and the human suggestions its
// model can write up, into markets: upload the spec bytes, make sure the template is registered,
// post the creation bond and call `createMarket`. `maxPairs` is clamped to what the contract will
// accept right now (the juror security bound and the creator's own exposure limit); with no room
// the creator logs `cap_exhausted`, sends nothing and tries again on a later tick. A spec that
// carries `reference` is refused before the upload, and before a saved attempt is sent again, when
// a set block or time is at or before the latest head; the check runs once more right before
// `createMarket` is sent, since the deposit, the template, the upload and the approval take time. That
// item is logged once as `reference_past` and the tick continues with the others. The intent stays, and so
// does a saved attempt. A stored reference the market spec would refuse is `reference_invalid`, and a
// latest block without a number or timestamp is `reference_unchecked`: both leave the item unsent.
// An item whose bond and keeper reward cannot be paid registers and uploads nothing, keeps its intent, saves no
// attempt and is asked again next tick; the tick goes on with the others. No new suggestion is claimed in a
// tick that could not pay a draft.
// A new spec whose title, question and rules disagree about the threshold itself ("above" over ">=") is
// logged once as `spec_inconsistent` and not saved, claimed or created; a corrected draft is taken later.
// So is one that `parseMarketSpec` refuses, for its size or another rule (`spec_unreadable`): nobody could read its market.
//
// What is to be created is written to the saved state, with its exact spec bytes and hash, before
// anything is sent. A later tick (or a restarted process) reuses those bytes, looks for a market of
// this creator with that hash on the chain, and only then marks the item done: the model is not asked
// again for an item that is pending, so a changed answer cannot make a second market. The creator's
// own `MarketCreated` events are read forward from a saved cursor in bounded chunks (lib/events.ts);
// while the cursor lags the head, an item with no market found yet waits: nothing is created on an
// answer that is not complete.
//
// The creation transaction is sent with a nonce that is saved, together with the numbers it carries
// (the windows and the size), once its gas estimate has succeeded and right before the broadcast; the
// hash is saved when the node accepts it. An attempt whose nonce is still free and that cannot be estimated any
// more (it never went out, or the pool dropped it) is dropped (`dropUnsent`), so that stale windows cannot stall the item for good. The market of
// a transaction that is mined may be in a block the scan does not read yet, and a process may die between the send and the save of anything that comes
// after it, so the next tick decides from the nonce and the events as of one confirmed block: a nonce
// that is not used there is sent again unchanged (never a new one), unless its reference is already
// past, in which case the attempt stays and nothing is sent. A nonce that
// is used with no market for it after a complete scan went to a creation that reverted or never
// landed, and only then is a new creation made.
//
// A suggestion is claimed through the API first. Claims are not exclusive (each creator claims once),
// so a 409 only means "this identity already claimed it", for example from a duplicated process.
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { decodeEventLog, keccak256, type Hex } from "viem";
import {
  BlinkApiError,
  GM_LT_V1,
  QUESTION_CLASS,
  ROLE,
  agentAbi,
  collateralOf,
  findThresholdConflicts,
  parseMarketReference,
  parseMarketSpec,
  referenceIsPast,
  templateIdFor,
  type MarketReference,
  type MarketSpecV02,
} from "@blink/client";
import type { AgentContext } from "../lib/env.ts";
import { confirmedHead, scanEvents, withScanBudget } from "../lib/events.ts";
import type { RoleTick } from "../lib/loop.ts";
import type { QuestionDraft } from "../lib/model.ts";
import { InsufficientFunds, ensureRoleShares, gasWithHeadroom, send } from "../lib/session.ts";
import type { CreateAttempt, CreateIntent } from "../lib/state.ts";

/** The template of every class B and C market: no parser, one per class, shared by every creator. */
export const GENERIC_TEMPLATE_URI = "blink:generic-v1";
const ZERO_HASH = ("0x" + "00".repeat(32)) as Hex;
/** How long after close a proposer has to propose. */
const PROPOSAL_WINDOW_SECONDS = 120;
/** Slack on top of the contract's minimum gap between the proposal and the hard deadline. */
const HARD_DEADLINE_MARGIN_SECONDS = 60;
const SUGGESTION_PAGE = 50;
/** Draft keys already created, suggestion ids claimed / finished / given up on, templates registered (`state.acted`). */
const DRAFTS = "creator.drafts";
const CLAIMED = "creator.claimed";
const DONE = "creator.suggestions";
const SKIPPED = "creator.skipped";
const TEMPLATES = "creator.templates";
/** The cursor of the creator's own `MarketCreated` events (`state.chain.scans`); its facts are the spec hashes. */
const CREATED_SCAN = "creator.created";

/** What a node says when a send repeats a transaction that is in its pool or mined already. */
const ALREADY_KNOWN = /already known|underpriced|nonce too low|nonce provided .* is lower/i;

/** The room last reported as exhausted, by intent: `cap_exhausted` is said again only when it changes. */
const reportedRoom = new WeakMap<AgentContext, Map<string, bigint>>();

/** Why an item with a `reference` is not sent: the reference is past or malformed, or the head cannot be read. */
export class ReferenceRefusedError extends Error {
  readonly code: "REFERENCE_IN_THE_PAST" | "REFERENCE_INVALID" | "HEAD_UNKNOWN";
  constructor(code: ReferenceRefusedError["code"]) {
    super(code);
    this.name = "ReferenceRefusedError";
    this.code = code;
  }
}

/** The intents (by id) whose refusal is permanent (past or malformed) and already reported: said once per process. */
const reportedReference = new WeakMap<AgentContext, Set<string>>();
const reportedOf = (ctx: AgentContext) => {
  const known = reportedReference.get(ctx) ?? new Set<string>();
  reportedReference.set(ctx, known);
  return known;
};

type Template = { cls: number; parserHash: Hex; uri: string; templateId: Hex };
type Outcome = "created" | "exists" | "exhausted" | "waiting";

/** The items (by intent id) whose spec was refused for its wording and already reported: said once per process. */
const reportedWording = new WeakMap<AgentContext, Set<string>>();

/**
 * True when the title, the question and the rules agree on what happens at the threshold itself. Asked before
 * the bytes are saved, so nothing is frozen and a draft the model corrects later is taken.
 */
function wordingAgrees(ctx: AgentContext, id: string, draft: QuestionDraft): boolean {
  const conflicts = findThresholdConflicts(draft.spec);
  if (conflicts.length === 0) return true;
  const reported = reportedWording.get(ctx) ?? new Set<string>();
  reportedWording.set(ctx, reported);
  if (!reported.has(id)) {
    reported.add(id);
    ctx.log("spec_inconsistent", { key: draft.key, conflicts });
  }
  return false;
}

/** The items (by intent id) whose spec nobody could read and already reported: said once per process. */
const reportedUnreadable = new WeakMap<AgentContext, Set<string>>();

/** The exact text of a spec whose keccak256 goes on chain: what is checked is what is uploaded. */
const textOf = (spec: MarketSpecV02) => JSON.stringify(spec);

/**
 * True when the text of a spec, as it would be uploaded, is one the API and the client read. Asked before anything is
 * saved, and again before a saved intent is created: an earlier version of the agent did not ask.
 */
function isReadable(ctx: AgentContext, id: string, key: string, text: string): boolean {
  const parsed = parseMarketSpec(new TextEncoder().encode(text));
  if (parsed.ok) return true;
  const reported = reportedUnreadable.get(ctx) ?? new Set<string>();
  reportedUnreadable.set(ctx, reported);
  if (!reported.has(id)) {
    reported.add(id);
    ctx.log("spec_unreadable", { key, reason: parsed.reason });
  }
  return false;
}

/** What is asked of the spec before anything is saved, claimed or created for it. The wording is compared only once it can be read. */
const canCreate = (ctx: AgentContext, id: string, draft: QuestionDraft, spec: MarketSpecV02) =>
  isReadable(ctx, id, draft.key, textOf(spec)) && wordingAgrees(ctx, id, draft);

const intentsOf = (ctx: AgentContext) => (ctx.state.data.intents ??= {});
const actedOn = (ctx: AgentContext, action: string) => (ctx.state.data.acted[action] ??= []);
const minOf = (values: bigint[]) => values.reduce((a, b) => (b < a ? b : a));
const lower = (value: string) => value.toLowerCase();
const isRefusal = (error: unknown, status: number, code: string) =>
  error instanceof BlinkApiError && error.status === status && error.body.code === code;

const readChain = <T>(ctx: AgentContext, address: string, abi: unknown, functionName: string, args: unknown[] = []) =>
  ctx.publicClient.readContract({ address: address as Hex, abi, functionName, args } as never) as Promise<T>;

function templateFor(spec: MarketSpecV02): Template {
  if (spec.class === "A") {
    const computation = spec.computation!;
    if (
      lower(computation.templateId) !== lower(GM_LT_V1.templateId) ||
      lower(computation.parserHash) !== lower(GM_LT_V1.parserHash)
    )
      throw new Error("SPEC_TEMPLATE_UNSUPPORTED");
    return GM_LT_V1;
  }
  const cls = spec.class === "B" ? QUESTION_CLASS.B_VERIFIABLE : QUESTION_CLASS.C_JUDGMENT;
  return { cls, parserHash: ZERO_HASH, uri: GENERIC_TEMPLATE_URI, templateId: templateIdFor(cls, ZERO_HASH, GENERIC_TEMPLATE_URI) };
}

/** The parser's exact bytes, which the template's `parserHash` names, into the content store. */
async function uploadParser(ctx: AgentContext) {
  const bytes = await readFile(fileURLToPath(import.meta.resolve("@blink/client/templates/gm-lt-v1")));
  if (keccak256(bytes) !== GM_LT_V1.parserHash) throw new Error("PARSER_HASH_MISMATCH");
  await ctx.client.uploadContent(new Uint8Array(bytes), "text/plain");
}

/** Registers the template unless this agent did, or the API lists it (`registerTemplate` is idempotent anyway). */
async function ensureTemplate(ctx: AgentContext, template: Template) {
  const known = actedOn(ctx, TEMPLATES);
  if (known.includes(template.templateId)) return;
  // ponytail: the first 100 templates only; page through if a deployment ever has more.
  const listed = (await ctx.client.listTemplates({ limit: 100 })).items.some(
    (t) => lower(t.templateId) === lower(template.templateId),
  );
  if (!listed) {
    if (template === GM_LT_V1) await uploadParser(ctx);
    await send(ctx, "REGISTER_TEMPLATE", {
      address: ctx.deployment.generation.markets as Hex,
      abi: agentAbi.markets,
      functionName: "registerTemplate",
      args: [template.cls, template.parserHash, template.uri],
    });
    ctx.log("template_registered", { templateId: template.templateId });
  }
  known.push(template.templateId);
  await ctx.state.save();
}

/**
 * How many pairs `createMarket` accepts from this creator now, at most `wanted`: the market cap, the
 * security bound (open payout stays within the jurors' attack cost over the security multiple) and the
 * creator's exposure limit. These are the checks of the contract, read from the chain.
 */
async function pairsAvailable(ctx: AgentContext, wanted: number): Promise<{ pairs: bigint; roomMicros: bigint }> {
  const { params, generation } = ctx.deployment;
  const markets = generation.markets;
  const me = ctx.account.address;
  const [attackCost, openTotal, openByMe, stake, multiplier] = await Promise.all([
    readChain<bigint>(ctx, generation.jurors, agentAbi.jurors, "attackCostMicros"),
    readChain<bigint>(ctx, markets, agentAbi.markets, "openPayoutTotal"),
    readChain<bigint>(ctx, markets, agentAbi.markets, "openPayoutByCreator", [me]),
    readChain<bigint>(ctx, generation.registry, agentAbi.registry, "roleStake", [me, ROLE.CREATOR]),
    readChain<bigint>(ctx, generation.registry, agentAbi.registry, "limitMultiplierBps", [me, ROLE.CREATOR]),
  ]);
  const securityRoom = (attackCost * 10_000n) / BigInt(params.securityMultipleBps) - openTotal;
  const exposureRoom = (stake * multiplier * BigInt(params.creatorExposureMultiple)) / 10_000n - openByMe;
  const { unit } = collateralOf(ctx.deployment);
  const pairs = minOf([BigInt(wanted), BigInt(params.maxMarketPairs), securityRoom / unit, exposureRoom / unit]);
  return { pairs: pairs > 0n ? pairs : 0n, roomMicros: minOf([securityRoom, exposureRoom]) };
}

/** The wallet's transaction count as of the confirmed block `upTo`: the transactions that are in the blocks the events are read from. */
const confirmedNonce = (ctx: AgentContext, upTo: number) =>
  ctx.publicClient.getTransactionCount({ address: ctx.account.address, blockNumber: BigInt(Math.max(0, upTo)) });

/** The `createMarket` call of a saved attempt: the same bytes, with the nonce it was given. */
const createRequest = (ctx: AgentContext, intent: CreateIntent, template: Template, attempt: CreateAttempt) =>
  ({
    address: ctx.deployment.generation.markets as Hex,
    abi: agentAbi.markets,
    functionName: "createMarket",
    args: [
      {
        templateId: template.templateId,
        specHash: intent.specHash,
        specURI: `/v1/content/${intent.specHash}`,
        replay: false,
        closeAt: BigInt(attempt.closeAt),
        proposalDeadline: BigInt(attempt.proposalDeadline),
        hardDeadline: BigInt(attempt.hardDeadline),
        maxPairs: BigInt(attempt.maxPairs),
      },
    ],
    nonce: attempt.nonce,
  }) as never;

/** Ticks of the same saved attempt that could not be estimated, with a free nonce, before it is given up on. */
const UNSENT_TICKS_LIMIT = 5;

/**
 * Sends a saved attempt again, with its own nonce, for the case that the pool dropped it. A node that
 * knows the transaction already, or has mined its nonce, refuses it, which is fine: at most one
 * transaction can ever have this nonce. The gas is estimated now; an estimate that fails (the market
 * exists already, say) means there is nothing to send, and the next tick finds the market. Returns
 * false for such an estimate, so that the caller can tell an attempt that cannot be sent from one that is waiting.
 */
async function resend(ctx: AgentContext, intent: CreateIntent, attempt: CreateAttempt): Promise<boolean> {
  const request = createRequest(ctx, intent, templateFor(JSON.parse(intent.spec) as MarketSpecV02), attempt);
  let gas: bigint;
  try {
    gas = gasWithHeadroom(await ctx.publicClient.estimateContractGas({ ...(request as object), account: ctx.account } as never));
  } catch {
    return false;
  }
  try {
    const hash = await ctx.walletClient.writeContract({ ...(request as object), gas } as never);
    if (attempt.txHash === undefined) {
      attempt.txHash = hash;
      await ctx.state.save();
    }
  } catch (error) {
    if (!ALREADY_KNOWN.test(String((error as Error).message))) throw error;
  }
  return true;
}

/**
 * An attempt that cannot be sent again and whose nonce is free: no transaction of this wallet holds
 * its nonce (not even in the pool, so the pending count has not passed it), and a send of it cannot
 * be estimated. Either it was saved and never went out, or the node took it (a hash is saved) and the
 * pool dropped it; a hash alone does not keep it for good. Saying it once, and giving it up when its
 * windows could not be accepted by a creation made now (the contract's `InvalidSchedule`) or after a
 * bounded number of ticks, lets the next creation compute fresh ones, at the same free nonce. An
 * attempt with a nonce that is taken is never given up here: its transaction may still land.
 * True when it was dropped.
 */
async function dropUnsent(ctx: AgentContext, intent: CreateIntent, attempt: CreateAttempt, template: Template) {
  const pending = await ctx.publicClient.getTransactionCount({ address: ctx.account.address, blockTag: "pending" });
  if (pending > attempt.nonce) return false;
  attempt.unsentTicks = (attempt.unsentTicks ?? 0) + 1;
  if (attempt.unsentTicks === 1) ctx.log("create_attempt_unsent", { key: intent.key, nonce: attempt.nonce });
  const { params } = ctx.deployment;
  const now = (await ctx.publicClient.getBlock({ blockTag: "latest" })).timestamp;
  const opensAt = now + BigInt(params.creationWindow[template.cls]! + params.firstUseExtraWindow);
  if (opensAt < BigInt(attempt.closeAt) && attempt.unsentTicks < UNSENT_TICKS_LIMIT) {
    await ctx.state.save();
    return false;
  }
  ctx.log("create_attempt_dropped", { key: intent.key, nonce: attempt.nonce, reason: "unsent" });
  delete intent.attempt;
  await ctx.state.save();
  return true;
}

/**
 * Throws a `ReferenceRefusedError` when the spec's `reference` is malformed, or a set block or time is
 * at or before the latest head (equality is past: that head is already mined), or the head has no
 * number or timestamp to compare with. Reads nothing when the spec has no reference.
 */
async function refuseIfPast(ctx: AgentContext, spec: MarketSpecV02) {
  const read = parseMarketReference((spec as { reference?: unknown }).reference);
  if (!read.ok) throw new ReferenceRefusedError("REFERENCE_INVALID");
  const reference: MarketReference | undefined = read.reference;
  if (reference === undefined) return;
  const seen = await ctx.publicClient.getBlock({ blockTag: "latest" });
  if (typeof seen.number !== "bigint" || typeof seen.timestamp !== "bigint") throw new ReferenceRefusedError("HEAD_UNKNOWN");
  if (referenceIsPast(reference, { block: seen.number, timestamp: seen.timestamp }))
    throw new ReferenceRefusedError("REFERENCE_IN_THE_PAST");
}

/** Creates the market of a saved intent unless this creator already has one with its hash. */
async function createFor(ctx: AgentContext, id: string, intent: CreateIntent): Promise<Outcome> {
  const { params, generation } = ctx.deployment;
  const markets = generation.markets as Hex;
  const bytes = new TextEncoder().encode(intent.spec);
  const specHash = intent.specHash;
  if (keccak256(bytes) !== specHash) throw new Error("STATE_CORRUPT");
  const spec = JSON.parse(intent.spec) as MarketSpecV02;
  const attempt = intent.attempt;
  // The wallet's transaction count and the events are read as of the same confirmed block, so a
  // creation that is mined above it is in neither and is never taken for one that was dropped.
  const upTo = await confirmedHead(ctx);
  const used = attempt === undefined ? false : (await confirmedNonce(ctx, upTo)) > attempt.nonce;
  // A creation that landed but was never recorded (a crash, a lost answer) must not be paid for twice.
  // The chain's answer is known once a market with this hash was found, or the scan has reached the confirmed block.
  const created = await scanEvents(
    ctx,
    {
      key: CREATED_SCAN,
      address: markets,
      abi: agentAbi.markets,
      eventName: "MarketCreated",
      args: { creator: ctx.account.address },
      fact: (args) => lower(String(args.specHash)),
    },
    { upTo },
  );
  if (created.found.has(lower(specHash))) {
    ctx.log("market_exists", { key: intent.key, specHash });
    return "exists";
  }
  if (!created.complete) return "waiting";
  if (attempt !== undefined) {
    if (!used) {
      // Sent, and its nonce is not used at the confirmed block: it is in the pool or in the newest blocks.
      // Wait for it; the same transaction is sent again in case the pool lost it. Never with a new nonce.
      // The same past check as a fresh creation runs first: a past reference is not estimated or broadcast,
      // and the intent, the nonce and the attempt stay. One that cannot even be estimated, and whose nonce
      // is still free, may be given up on.
      await refuseIfPast(ctx, spec);
      if (await resend(ctx, intent, attempt)) return "waiting";
      if (!(await dropUnsent(ctx, intent, attempt, templateFor(spec)))) return "waiting";
    } else {
      // The nonce is used and no market of this creator has the hash: the slot went to a creation that
      // reverted, or to another transaction. A new attempt is allowed.
      ctx.log("create_attempt_dropped", { key: intent.key, nonce: attempt.nonce });
      delete intent.attempt;
      await ctx.state.save();
    }
  }
  // Before the room is read: an item that is past is reported as past, not as having no room.
  await refuseIfPast(ctx, spec);
  // Nothing of this item is in flight here. The bytes are frozen, so the intent stays and is never sent.
  if (!isReadable(ctx, id, intent.key, intent.spec)) return "waiting";
  const { pairs, roomMicros } = await pairsAvailable(ctx, intent.maxPairs);
  if (pairs < 1n) {
    const reported = reportedRoom.get(ctx) ?? new Map<string, bigint>();
    reportedRoom.set(ctx, reported);
    if (reported.get(id) !== roomMicros) {
      reported.set(id, roomMicros);
      ctx.log("cap_exhausted", { key: intent.key, wantedPairs: intent.maxPairs });
    }
    return "exhausted";
  }
  const template = templateFor(spec);
  const bond = await readChain<bigint>(ctx, generation.registry, agentAbi.registry, "bondFor", [
    ctx.account.address,
    ROLE.CREATOR,
    (pairs * collateralOf(ctx.deployment).unit * BigInt(params.creationBondBps)) / 10_000n,
  ]);
  // The creator escrows the keeper reward next to the bond (absent in a generation without one). Room is no proof
  // of the role: `hasRole` is false for a role slashed below the minimum or exiting, while `roleStake` stays positive.
  const escrow = bond + BigInt(params.keeperReward ?? "0");
  // Asked before anything of the item is sent or uploaded, so that one that cannot be paid costs neither.
  await ensureRoleShares(ctx, "creator", escrow);
  await ensureTemplate(ctx, template);
  await ctx.client.uploadContent(bytes, "application/json");

  // The windows of the contract, counted from chain time. The extra first-use window is always added:
  // it only makes the market open for a little longer once the template is reviewed.
  const now = (await ctx.publicClient.getBlock({ blockTag: "latest" })).timestamp;
  const closeAt =
    now + BigInt(params.creationWindow[template.cls]! + params.firstUseExtraWindow + intent.closeInSeconds);
  const proposalDeadline = closeAt + BigInt(PROPOSAL_WINDOW_SECONDS);
  const hardDeadline =
    proposalDeadline +
    BigInt(
      params.resultChallengeWindow[template.cls]! +
        params.maxRounds * (params.commitSeconds + params.revealSeconds + params.appealSeconds) +
        HARD_DEADLINE_MARGIN_SECONDS,
    );
  await send(ctx, "APPROVE_BOND", {
    address: collateralOf(ctx.deployment).address as Hex,
    abi: agentAbi.usd,
    functionName: "approve",
    args: [markets, escrow],
  });
  // The approval is mined before the nonce is read, so it can never take the creation's nonce. The
  // nonce and the numbers are saved only after the gas estimate (a simulation of the creation) has
  // succeeded and right before the broadcast: an estimate that reverts leaves no attempt behind, and a
  // restart after the save sends this transaction again. The hash is saved once the node has accepted it.
  const record: CreateAttempt = {
    nonce: await ctx.publicClient.getTransactionCount({ address: ctx.account.address, blockTag: "pending" }),
    closeAt: closeAt.toString(),
    proposalDeadline: proposalDeadline.toString(),
    hardDeadline: hardDeadline.toString(),
    maxPairs: pairs.toString(),
  };
  // The deposit, the template, the upload and the approval may each have waited for a block: the head is read again
  // so that a reference that was ahead a moment ago and is past now is not sent. Nothing is saved yet.
  await refuseIfPast(ctx, spec);
  const receipt = await send(ctx, "CREATE_MARKET", createRequest(ctx, intent, template, record), {
    beforeBroadcast: async () => {
      intent.attempt = record;
      try {
        await ctx.state.save();
      } catch (error) {
        // Nothing is sent without its durable record: a later tick must not find this attempt in memory and send it.
        delete intent.attempt;
        throw error;
      }
    },
    broadcast: async (hash) => {
      record.txHash = hash;
      await ctx.state.save();
    },
  });
  let marketId = "";
  for (const entry of receipt.logs) {
    try {
      const event = decodeEventLog({ abi: agentAbi.markets, ...entry });
      if (event.eventName === "MarketCreated") marketId = event.args.marketId.toString();
    } catch {
      // Not an event of the markets ABI.
    }
  }
  ctx.log("market_created", {
    key: intent.key,
    marketId,
    specHash,
    maxPairs: pairs.toString(),
    ...(intent.suggestionId === undefined ? {} : { suggestionId: intent.suggestionId }),
  });
  return "created";
}

/**
 * Saves what is to be created, once, and returns the saved copy: a pending item keeps the bytes it
 * was first given, whatever the model says on a later tick. Null when the model has nothing for it.
 */
async function intentFor(
  ctx: AgentContext,
  id: string,
  make: () => Promise<CreateIntent | null>,
): Promise<CreateIntent | null> {
  const saved = intentsOf(ctx)[id];
  if (saved) return saved;
  const made = await make();
  if (made === null) return null;
  intentsOf(ctx)[id] = made;
  await ctx.state.save();
  return made;
}

const intentOf = (draft: QuestionDraft, spec: MarketSpecV02, suggestionId?: string): CreateIntent => {
  const text = textOf(spec);
  return {
    key: draft.key,
    specHash: keccak256(new TextEncoder().encode(text)),
    spec: text,
    closeInSeconds: draft.closeInSeconds,
    maxPairs: draft.maxPairs,
    ...(suggestionId === undefined ? {} : { suggestionId }),
  };
};

/**
 * Creates the item and, only after the chain says the market exists, marks it done and drops its intent.
 * False when its bond cannot be paid.
 */
async function finish(ctx: AgentContext, id: string, intent: CreateIntent, done: string[], mark: string): Promise<boolean> {
  const reported = reportedOf(ctx);
  // A past or malformed reference does not get better, and an intent with no saved attempt has nothing in
  // flight that a chain read could find: it is not read again until the process restarts. One with a
  // saved attempt is still read, because its transaction may have landed anyway.
  if (intent.attempt === undefined && reported.has(id)) return true;
  let outcome: Outcome;
  try {
    outcome = await createFor(ctx, id, intent);
  } catch (error) {
    // Already logged. No attempt is saved, and the next item may be cheaper.
    if (error instanceof InsufficientFunds) return false;
    // One frozen past intent must not stop the drafts and suggestions that follow it in this tick.
    if (!(error instanceof ReferenceRefusedError)) throw error;
    if (error.code === "HEAD_UNKNOWN") {
      // Not permanent: the next tick reads the head again.
      ctx.log("reference_unchecked", { key: intent.key, code: error.code });
      return true;
    }
    if (!reported.has(id)) {
      reported.add(id);
      ctx.log(error.code === "REFERENCE_INVALID" ? "reference_invalid" : "reference_past", { key: intent.key, code: error.code });
    }
    return true;
  }
  if (outcome === "exhausted" || outcome === "waiting") return true;
  done.push(mark);
  delete intentsOf(ctx)[id];
  await ctx.state.save();
  return true;
}

/** False when the bond of a draft could not be paid. */
async function createDrafts(ctx: AgentContext): Promise<boolean> {
  let paid = true;
  const created = actedOn(ctx, DRAFTS);
  const listed = new Map((await ctx.model.questions()).map((draft) => [draft.key, draft]));
  // Drafts still pending from an earlier tick come first, listed by the model now or not.
  const pending = Object.keys(intentsOf(ctx))
    .filter((id) => id.startsWith("draft:"))
    .map((id) => id.slice("draft:".length));
  for (const key of new Set([...pending, ...listed.keys()])) {
    if (created.includes(key)) continue;
    const id = `draft:${key}`;
    const draft = listed.get(key);
    const intent = await intentFor(ctx, id, async () => (draft && canCreate(ctx, id, draft, draft.spec) ? intentOf(draft, draft.spec) : null));
    if (intent && !(await finish(ctx, id, intent, created, key))) paid = false;
  }
  return paid;
}

/**
 * Claims the open suggestions the model can write up. The claim is saved before anything else is
 * done for it. A 409 means this identity has claimed it already (the claim of another creator does
 * not refuse); it is logged once and the suggestion is left alone.
 */
async function claimSuggestions(ctx: AgentContext) {
  const claimed = actedOn(ctx, CLAIMED);
  const skipped = actedOn(ctx, SKIPPED);
  // ponytail: the newest page of the queue only; older open suggestions wait until this one drains.
  const page = await ctx.client.listSuggestions({ status: "OPEN", limit: SUGGESTION_PAGE });
  for (const item of page.items) {
    if (claimed.includes(item.id) || skipped.includes(item.id)) continue;
    const draft = await ctx.model.fromSuggestion(item.text);
    if (draft === null || !canCreate(ctx, `suggestion:${item.id}`, draft, { ...draft.spec, suggestionId: item.id })) continue;
    try {
      await ctx.client.claimSuggestion(item.id);
    } catch (error) {
      if (!isRefusal(error, 409, "ALREADY_CLAIMED")) throw error;
      skipped.push(item.id);
      await ctx.state.save();
      ctx.log("suggestion_already_claimed", { suggestionId: item.id });
      continue;
    }
    claimed.push(item.id);
    await ctx.state.save();
    ctx.log("suggestion_claimed", { suggestionId: item.id });
  }
}

/** Writes up every claimed suggestion that has no market yet; a claim from an earlier run is resumed here. */
async function createClaimed(ctx: AgentContext) {
  const done = actedOn(ctx, DONE);
  for (const suggestionId of actedOn(ctx, CLAIMED).filter((claimed) => !done.includes(claimed))) {
    const id = `suggestion:${suggestionId}`;
    const intent = await intentFor(ctx, id, async () => {
      const draft = await ctx.model.fromSuggestion((await ctx.client.getSuggestion(suggestionId)).text);
      if (draft === null) return null;
      const spec = { ...draft.spec, suggestionId };
      return canCreate(ctx, id, draft, spec) ? intentOf(draft, spec, suggestionId) : null;
    });
    if (intent) await finish(ctx, id, intent, done, suggestionId);
  }
}

export const creator: RoleTick = (ctx) =>
  withScanBudget(ctx, async () => {
    // A claim takes a suggestion out of the open queue: none is made while a draft waits for funds.
    if (await createDrafts(ctx)) await claimSuggestions(ctx);
    await createClaimed(ctx);
  }, "creator");
