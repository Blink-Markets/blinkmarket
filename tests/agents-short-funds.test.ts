import assert from "node:assert/strict";
import { after, test } from "node:test";
import { BlinkApiError, OUTCOME, ROLE, templateIdFor, QUESTION_CLASS } from "../packages/client/src/index.ts";
import { presets } from "../packages/schemas/src/index.ts";
import type { AgentContext, RoleName } from "../examples/agents/src/lib/env.ts";
import { runAgent, type RoleTick } from "../examples/agents/src/lib/loop.ts";
import { joinOnChain } from "../examples/agents/src/lib/session.ts";
import { challenger } from "../examples/agents/src/roles/challenger.ts";
import { GENERIC_TEMPLATE_URI, creator } from "../examples/agents/src/roles/creator.ts";
import { maker } from "../examples/agents/src/roles/maker.ts";
import { proposer } from "../examples/agents/src/roles/proposer.ts";
import { createTrader } from "../examples/agents/src/roles/trader.ts";
import { FakeLogChain, LONG_HEAD, ME, OTHER, cleanFakeDirs, fakeAgent, timestampOf } from "./helpers/fake-log-chain.ts";
import { protocolManifest, vaultManifest } from "./helpers/protocol-index.ts";

// An agent on a vault deployment that cannot pay for what a role tick is about to do sends nothing, however many
// ticks pass, and goes on once it is funded, without a restart. The roles run under `runAgent` on a chain that
// moves balances: an estimate reverts when the call would, and `depositMaker`, which is sent with a fixed gas and
// no estimate, is mined and reverts.

after(cleanFakeDirs);

const SHARE = 10n ** 18n;
const USDC = 10n ** 6n;
const params = presets.alpha;
const vault = vaultManifest();
const { vault: VAULT, asset: ASSET } = vault.collateral;
const now = timestampOf(LONG_HEAD);

type World = {
  shares?: bigint;
  assets?: bigint;
  /** Roles the registry already records. */
  held?: number[];
  registered?: boolean;
  staked?: bigint;
  /** The creator's role stake, which stays on record when the role is no longer held. */
  roleStake?: bigint;
  /** The vault's share price cannot be read. */
  noPrice?: boolean;
  house?: boolean;
  /** What the API lists, by market state. */
  markets?: Partial<Record<"PENDING" | "OPEN" | "PROPOSED" | "DISPUTED", Record<string, unknown>[]>>;
  proposal?: Record<string, unknown>;
  disputes?: Record<string, unknown>[];
  /** The last bond of a dispute, by its id; 1 share for one that is not named. */
  lastBonds?: Record<string, bigint>;
};

async function agentOn(roles: RoleName[], world: World = {}) {
  const house = protocolManifest();
  const deployment = world.house
    ? { ...house, params: { ...house.params, maxFillShares: 5 }, startBlock: LONG_HEAD - 100 }
    : { ...vault, params, startBlock: LONG_HEAD - 100 };
  const collateral = world.house ? house.shared.busd : VAULT;
  const balances = new Map<string, bigint>([
    [collateral, world.shares ?? 0n],
    ...(world.house ? [] : ([[ASSET, world.assets ?? 0n]] as const)),
  ]);
  const of = (token: string) => balances.get(token) ?? 0n;
  const held = new Set(world.held ?? []);
  const registered = world.registered ?? true;
  const chain = new FakeLogChain();
  /** The name of every transaction the wallet sent. */
  const writes: string[] = [];
  const rfqs: string[] = [];
  const read = ({ address, functionName, args }: { address?: string; functionName: string; args?: unknown[] }) => {
    switch (functionName) {
      case "balanceOf": return of(address!);
      // A price of exactly 1: one share is worth one unit of the 6-decimal asset.
      case "previewMint":
        if (world.noPrice) throw new Error("PRICE_READ_FAILED");
        return ((args![0] as bigint) + 10n ** 12n - 1n) / 10n ** 12n;
      case "isRegistered": return registered;
      case "hasRole": return args![1] === ROLE.JUROR ? registered : held.has(args![1] as number);
      case "slashableStake": return world.staked ?? 0n;
      case "getMarket": return { maxPairs: 100n, totalMintedPairs: 0n };
      case "bondFor": return args![2];
      case "getDispute":
        return [
          { appealRound: 0, lastBond: world.lastBonds?.[String(args![0])] ?? SHARE },
          { settled: true, restarted: false, leadingChoice: OUTCOME.NO, appealEnd: BigInt(now + 1_000) },
        ];
      case "attackCostMicros": return 1_000_000n * SHARE;
      case "openPayoutTotal":
      case "openPayoutByCreator": return 0n;
      // A role never joined has no stake on record; only the creator's stays when the role is no longer held.
      case "roleStake":
        if (args![1] === ROLE.CREATOR) return world.roleStake ?? BigInt(params.minRoleStake);
        return held.has(args![1] as number) ? BigInt(params.minRoleStake) : 0n;
      case "limitMultiplierBps": return 10_000n;
      default: throw new Error("UNEXPECTED_READ:" + functionName);
    }
  };
  /** The role and the shares a call needs; undefined for a call that needs neither. */
  const needs = (functionName: string, args: readonly unknown[] = []): [number | undefined, bigint] | undefined => {
    if (functionName === "joinRole") return [undefined, args[1] as bigint];
    if (functionName === "propose") return [ROLE.PROPOSER, SHARE];
    if (functionName === "challengeResult") return [ROLE.CHALLENGER, SHARE];
    if (functionName === "createMarket") return [ROLE.CREATOR, SHARE];
    if (functionName === "appeal") return [undefined, 2n * SHARE];
    if (functionName === "depositMaker") return [ROLE.MAKER, args[0] as bigint];
    return undefined;
  };
  const reverts = (functionName: string, args?: readonly unknown[]) => {
    const need = needs(functionName, args);
    return need !== undefined && ((need[0] !== undefined && !held.has(need[0])) || of(collateral) < need[1]);
  };
  const model = {
    probabilityBps: async () => 7000,
    outcome: async () => ({ outcome: "YES", evidence: new Uint8Array([1]) }),
    appeal: async () => true,
    creationObjection: async () => null,
    fromSuggestion: async () => null,
    questions: async () => [{ key: "q1", spec: { schema: "blink.market-spec/0.2", sources: [], class: "B", title: "Will it rain?", question: "Will it rain?", resolution: { yes: "Rain", no: "No rain" } }, closeInSeconds: 60, maxPairs: 2 }],
  };
  const client = {
    listMarkets: async ({ state }: { state: keyof NonNullable<World["markets"]> }) => ({ items: world.markets?.[state] ?? [], next: null }),
    getMarket: async ({ marketId }: { marketId: string }) => ({ market: { marketId, state: "OPEN" }, proposal: world.proposal }),
    listDisputes: async ({ marketId }: { marketId: string }) => ({
      items: (world.disputes ?? []).filter((d) => (d.marketId ?? marketId) === marketId),
    }),
    listRfqs: async () => (rfqs.push("listed"), { items: [] }),
    createRfq: async () => {
      rfqs.push("posted");
      throw new Error("REACHED_RFQ");
    },
    uploadContent: async () => ({ hash: "0x" + "ab".repeat(32) }),
    listSuggestions: async () => ({ items: [] }),
    listTemplates: async () => ({
      items: [{ templateId: templateIdFor(QUESTION_CLASS.B_VERIFIABLE, ("0x" + "00".repeat(32)) as `0x${string}`, GENERIC_TEMPLATE_URI) }],
    }),
  };
  const agent = await fakeAgent(chain, {
    origin: LONG_HEAD - 100,
    readContract: read,
    parts: { deployment, roles, jurorStake: 10n * SHARE, model, client },
  });
  Object.assign(agent.ctx.publicClient as object, {
    estimateContractGas: async ({ functionName, args }: { functionName: string; args?: unknown[] }) => {
      if (reverts(functionName, args)) throw new Error("the fake chain: " + functionName + " reverts");
      return 100_000n;
    },
  });
  Object.assign(agent.ctx.walletClient as object, {
    writeContract: async ({ functionName, args = [] }: { functionName: string; args?: unknown[] }) => {
      writes.push(functionName);
      const reverted = reverts(functionName, args);
      chain.nonce++;
      if (reverted) return "0x" + "01".repeat(32);
      const pay = (amount: bigint) => balances.set(collateral, of(collateral) - amount);
      if (functionName === "deposit") {
        balances.set(ASSET, of(ASSET) - (args[0] as bigint));
        balances.set(VAULT, of(VAULT) + (args[0] as bigint) * 10n ** 12n);
      }
      if (functionName === "joinRole") {
        pay(args[1] as bigint);
        held.add(args[0] as number);
      }
      if (functionName === "stake") pay(args[0] as bigint);
      if (functionName === "depositMaker") {
        pay(args[0] as bigint);
        chain.head++;
        chain.add(chain.head, deployment.generation.markets as `0x${string}`, "MakerDeposited", { maker: ME, amount: args[0] });
      }
      return "0x" + "01".repeat(32);
    },
  });
  const events = (name: string) => agent.lines.filter((l) => l.event === name);
  /** `count` rounds of `runAgent` with the role's tick and then the juror's, which must run in every round. */
  const rounds = async (tick: RoleTick, count: number) => {
    const stop = new AbortController();
    let done = 0;
    let jurorTicks = 0;
    await runAgent(agent.ctx, [tick, async () => void jurorTicks++], {
      tickMs: 1,
      signal: stop.signal,
      sleep: async () => {
        if (++done === count) stop.abort();
      },
    });
    assert.equal(jurorTicks, count, "a role that cannot pay does not stop the juror's tick");
  };
  /** The codes of the tick errors since the last call. */
  let seen = 0;
  const errors = () => {
    const all = events("tick_error").map((l) => l.code);
    const fresh = all.slice(seen);
    seen = all.length;
    return fresh;
  };
  return { ...agent, writes, rfqs, balances, held, events, rounds, errors, of };
}

const trader = createTrader({ pollMs: 1, waitMs: { quotes: 50 } });
const openForTrade = {
  OPEN: [{ market: { marketId: "1", closeAt: now + 10_000, maxPairs: "100", mintedPairs: "0" }, spec: { ok: true, spec: { title: "t" } } }],
};
const thrice = (code: string) => [code, code, code];

test("a maker without its working balance sends nothing, and deposits it once it is funded", async () => {
  // The amount onboarding names covers the fee and the role stake, so none of it is left for the deposit.
  const agent = await agentOn(["maker"], { held: [ROLE.MAKER] });
  await agent.rounds(maker, 3);
  assert.deepEqual(agent.writes, []);
  assert.deepEqual(agent.errors(), thrice("INSUFFICIENT_FUNDS"));
  agent.balances.set(ASSET, 20n * USDC);
  await agent.rounds(maker, 2);
  assert.deepEqual(agent.writes, ["approve", "deposit", "approve", "depositMaker"]);
  assert.deepEqual(agent.errors(), []);
  assert.equal(agent.events("deposited").length, 1);
});

test("a maker whose role was never joined sends nothing, even with the funds, and goes on once it holds the role", async () => {
  // Onboarding was short, and the juror's stake let the agent go on without the maker role.
  for (const world of [{ shares: 100n * SHARE }, { assets: 50n * USDC }]) {
    const agent = await agentOn(["juror", "maker"], world);
    await agent.rounds(maker, 3);
    assert.deepEqual(agent.writes, []);
    assert.deepEqual(agent.errors(), thrice("MAKER_ROLE_NOT_HELD"));
    agent.held.add(ROLE.MAKER);
    await agent.rounds(maker, 1);
    assert.equal(agent.writes.at(-1), "depositMaker");
    assert.deepEqual(agent.errors(), []);
  }
});

// The next two makers have neither the role nor the working balance. What an earlier deposit left behind is still
// settled: the check of both stands where a new attempt is made, and nowhere ahead of that.
test("a short maker still reconciles a deposit that landed, and goes on quoting", async () => {
  const agent = await agentOn(["maker"]);
  agent.chain.add(LONG_HEAD - 1, vault.generation.markets as `0x${string}`, "MakerDeposited", { maker: ME, amount: SHARE });
  await agent.rounds(maker, 2);
  assert.deepEqual(agent.errors(), []);
  assert.deepEqual(agent.writes, []);
  assert.equal(agent.events("deposit_reconciled").length, 1);
  assert.deepEqual(agent.rfqs, ["listed", "listed"]);
});

test("a short maker still repeats an unresolved deposit attempt, without a new approval", async () => {
  const agent = await agentOn(["maker"]);
  agent.ctx.state.data.acted["maker.deposit-attempt"] = [JSON.stringify({ nonce: agent.chain.nonce })];
  await agent.rounds(maker, 1);
  assert.deepEqual(agent.writes, ["depositMaker"]);
  // The fake chain mines the repeat and refuses it, which ends the attempt.
  assert.deepEqual(agent.errors(), ["DEPOSIT_FAILED"]);
});

test("a staked juror that restarts short of the trader's stake sends nothing, and joins once it is funded", async () => {
  const agent = await agentOn(["juror", "trader"], { shares: 4n * SHARE, staked: 10n * SHARE, markets: openForTrade });
  await joinOnChain(agent.ctx);
  assert.equal(agent.events("juror_top_up_skipped").length, 1);
  await agent.rounds(trader, 3);
  assert.deepEqual(agent.writes, []);
  assert.deepEqual(agent.errors(), thrice("INSUFFICIENT_FUNDS"));
  agent.balances.set(ASSET, 20n * USDC);
  await agent.rounds(trader, 1);
  assert.deepEqual(agent.writes, ["approve", "deposit", "approve", "joinRole"]);
  assert.deepEqual(agent.rfqs, ["posted"]);
});

test("a juror's top-up leaves the stake of a trader role that is not yet joined", async () => {
  // 5 shares and 9 staked: the top-up of 1 would leave the trader 4, short of its stake of 5.
  const agent = await agentOn(["juror", "trader"], { shares: 5n * SHARE, staked: 9n * SHARE, markets: openForTrade });
  await joinOnChain(agent.ctx);
  assert.deepEqual(agent.writes, []);
  assert.equal(agent.events("juror_top_up_skipped").length, 1);
  // The trader joins with them. Nothing is left for a fill, which sends nothing more.
  await agent.rounds(trader, 3);
  assert.deepEqual(agent.writes, ["approve", "joinRole"]);
  assert.deepEqual(agent.errors(), thrice("INSUFFICIENT_FUNDS"));
  agent.balances.set(ASSET, 20n * USDC);
  await agent.rounds(trader, 1);
  assert.deepEqual(agent.writes, ["approve", "joinRole", "approve", "deposit"]);
  assert.deepEqual(agent.rfqs, ["posted"]);
});

test("a juror tops up when what is left covers the trader's stake, or the trader role is joined", async () => {
  for (const world of [{ shares: 6n * SHARE }, { shares: SHARE, held: [ROLE.TAKER] }]) {
    const agent = await agentOn(["juror", "trader"], { ...world, staked: 9n * SHARE });
    await joinOnChain(agent.ctx);
    assert.deepEqual(agent.writes, ["approve", "stake"]);
  }
});

test("a staked juror that can pay a new role but not its top-up still joins the role", async () => {
  // 5 shares pay the maker's stake. The top-up of 6 is tried after it, on its own, and skipped.
  const agent = await agentOn(["juror", "maker"], { shares: 5n * SHARE, staked: 4n * SHARE });
  await joinOnChain(agent.ctx);
  assert.deepEqual(agent.writes, ["approve", "joinRole"]);
  assert.ok(agent.held.has(ROLE.MAKER));
  assert.equal(agent.events("juror_top_up_skipped").length, 1);
});

/** A role that posts a bond: its tick, what the chain holds for it, and the call the bond is for. */
const bonded: [string, RoleName, RoleTick, number, World, string][] = [
  [
    "proposer", "proposer", proposer, ROLE.PROPOSER,
    { markets: { OPEN: [{ market: { marketId: "1", closeAt: now - 10, proposalDeadline: now + 1_000, maxPairs: "20" }, spec: { ok: true, spec: {} } }] } },
    "propose",
  ],
  [
    "challenger", "challenger", challenger, ROLE.CHALLENGER,
    {
      markets: { PROPOSED: [{ market: { marketId: "1", maxPairs: "20" }, spec: { ok: true, spec: {} } }] },
      proposal: { proposer: OTHER, challengeEnd: now + 1_000, outcome: "NO" },
    },
    "challengeResult",
  ],
  ["creator", "creator", creator, ROLE.CREATOR, {}, "createMarket"],
];

for (const [label, role, tick, id, world, call] of bonded) {
  test(`a ${label} without its bond sends nothing, and goes on once it is funded`, async () => {
    const agent = await agentOn([role], { ...world, held: [id] });
    await agent.rounds(tick, 3);
    assert.deepEqual(agent.writes, []);
    assert.deepEqual(agent.errors(), []);
    assert.equal(agent.events("insufficient_funds").length, 3);
    agent.balances.set(ASSET, 20n * USDC);
    await agent.rounds(tick, 1);
    assert.deepEqual(agent.writes, ["approve", "deposit", "approve", call]);
    assert.deepEqual(agent.errors(), []);
  });
}

for (const [label, role, tick, , world] of bonded.filter(([label]) => label !== "creator")) {
  test(`a ${label} whose role was never joined sends nothing, even with the funds`, async () => {
    const agent = await agentOn(["juror", role], { ...world, shares: 100n * SHARE });
    await agent.rounds(tick, 3);
    assert.deepEqual(agent.writes, []);
    assert.deepEqual(agent.errors(), thrice(label.toUpperCase() + "_ROLE_NOT_HELD"));
  });
}

// `hasRole` is false for a role that was slashed below the minimum or is exiting, while `roleStake` stays
// positive: the creator still finds room for a market, and only the check of the role keeps it from approving one.
for (const [state, roleStake] of [
  ["slashed below the minimum", BigInt(params.minRoleStake) - 1n],
  ["exiting", BigInt(params.minRoleStake)],
] as const) {
  test(`a creator whose role is ${state} sends nothing, tick after tick, and creates once it holds it again`, async () => {
    const agent = await agentOn(["juror", "creator"], { shares: 100n * SHARE, roleStake });
    await agent.rounds(creator, 3);
    assert.deepEqual(agent.writes, []);
    assert.deepEqual(agent.errors(), thrice("CREATOR_ROLE_NOT_HELD"));
    agent.held.add(ROLE.CREATOR);
    await agent.rounds(creator, 1);
    assert.deepEqual(agent.writes, ["approve", "createMarket"]);
    assert.deepEqual(agent.errors(), []);
  });
}

test("a creator that can pay the bond but not the keeper reward with it sends nothing", async () => {
  // A bond of 0.1 shares for 2 pairs and a keeper reward of 0.1: 0.15 shares pay the one and not both.
  const agent = await agentOn(["creator"], { held: [ROLE.CREATOR], shares: (15n * SHARE) / 100n });
  await agent.rounds(creator, 3);
  assert.deepEqual(agent.writes, []);
  assert.deepEqual(agent.errors(), []);
  assert.equal(agent.events("insufficient_funds").length, 3);
  // The missing 0.05 shares, and 0.1% of their price on top.
  assert.equal(agent.events("insufficient_funds")[0]!.lacking, "50050");
});

/** Two markets of one role: the bond of the first is 5 shares, and of the second 1. */
const dearThenCheap: [string, RoleName, RoleTick, number, World, string, string][] = [
  [
    "proposer", "proposer", proposer, ROLE.PROPOSER,
    {
      markets: {
        OPEN: [["1", "100"], ["2", "20"]].map(([marketId, maxPairs]) => ({
          market: { marketId, maxPairs, closeAt: now - 10, proposalDeadline: now + 1_000 },
          spec: { ok: true, spec: {} },
        })),
      },
    },
    "propose", "proposed",
  ],
  [
    "challenger", "challenger", challenger, ROLE.CHALLENGER,
    {
      markets: {
        PROPOSED: [["1", "100"], ["2", "20"]].map(([marketId, maxPairs]) => ({ market: { marketId, maxPairs }, spec: { ok: true, spec: {} } })),
      },
      proposal: { proposer: OTHER, challengeEnd: now + 1_000, outcome: "NO" },
    },
    "challengeResult", "challenged",
  ],
];

for (const [label, role, tick, id, world, call, sent] of dearThenCheap) {
  test(`a ${label} that cannot pay one bond goes on to a cheaper one, and asks for the first again`, async () => {
    const agent = await agentOn([role], { ...world, held: [id], shares: SHARE });
    await agent.rounds(tick, 3);
    assert.deepEqual(agent.writes, ["approve", call]);
    assert.deepEqual(agent.errors(), []);
    assert.deepEqual(agent.events(sent).map((l) => l.marketId), ["2"]);
    assert.equal(agent.events("insufficient_funds").length, 3);
    agent.balances.set(ASSET, 20n * USDC);
    await agent.rounds(tick, 1);
    assert.deepEqual(agent.writes.slice(2), ["approve", "deposit", "approve", call]);
    assert.deepEqual(agent.events(sent).map((l) => l.marketId), ["2", "1"]);
  });

  test(`a ${label} whose bond check fails for another reason than funds ends its tick there`, async () => {
    const agent = await agentOn([role], { ...world, held: [id], shares: SHARE, noPrice: true });
    await agent.rounds(tick, 1);
    assert.deepEqual(agent.writes, []);
    assert.deepEqual(agent.errors(), ["PRICE_READ_FAILED"]);
  });
}

/** A draft of `pairs` pairs: its bond and keeper reward are 0.05 shares a pair and 0.1, as far as the creator's room of 25 pairs goes. */
const draftOf = (key: string, pairs: number) => ({
  key,
  spec: { schema: "blink.market-spec/0.2", sources: [], class: "B", title: key, question: key + "?", resolution: { yes: "Yes", no: "No" } },
  closeInSeconds: 60,
  maxPairs: pairs,
});

test("a creator that cannot pay for one draft creates the next, claims no new suggestion, and writes up a claimed one", async () => {
  // 1 share: the first draft takes 1.35, the second and each suggestion 0.2.
  const agent = await agentOn(["creator"], { held: [ROLE.CREATOR], shares: SHARE });
  const claims: string[] = [];
  const [claimed, open] = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"];
  Object.assign(agent.ctx.model as object, {
    questions: async () => [draftOf("dear", 100), draftOf("cheap", 2)],
    fromSuggestion: async (text: string) => draftOf(text, 2),
  });
  Object.assign(agent.ctx.client as object, {
    listSuggestions: async () => ({ items: [{ id: open, text: "new" }] }),
    getSuggestion: async (id: string) => ({ text: id === open ? "new" : "claimed" }),
    claimSuggestion: async (id: string) => void claims.push(id),
  });
  agent.ctx.state.data.acted["creator.claimed"] = [claimed!];
  await agent.rounds(creator, 3);
  assert.deepEqual(agent.errors(), []);
  assert.deepEqual(agent.events("market_created").map((l) => l.key), ["cheap", "claimed"]);
  assert.deepEqual(agent.writes, ["approve", "createMarket", "approve", "createMarket"]);
  assert.deepEqual(claims, [], "a claim takes the suggestion out of the open queue");
  assert.equal(agent.events("insufficient_funds").length, 3);
  const kept = agent.ctx.state.data.intents?.["draft:dear"];
  assert.ok(kept, "the intent stays");
  assert.equal(kept.attempt, undefined, "and no attempt is recorded");
  agent.balances.set(ASSET, 20n * USDC);
  await agent.rounds(creator, 1);
  assert.deepEqual(claims, [open]);
  assert.deepEqual(agent.events("market_created").map((l) => l.key), ["cheap", "claimed", "dear", "new"]);
});

test("a creator whose bond check fails for another reason than funds ends its tick there", async () => {
  const agent = await agentOn(["creator"], { held: [ROLE.CREATOR], shares: SHARE, noPrice: true });
  Object.assign(agent.ctx.model as object, { questions: async () => [draftOf("dear", 100), draftOf("cheap", 2)] });
  await agent.rounds(creator, 1);
  assert.deepEqual(agent.writes, []);
  assert.deepEqual(agent.errors(), ["PRICE_READ_FAILED"]);
});

/** A lost dispute of this proposer's own proposal, whose appeal bond is 2 shares. */
const lostDispute: World = {
  held: [ROLE.PROPOSER],
  markets: { DISPUTED: [{ market: { marketId: "1", hardDeadline: now + 100_000 }, spec: { ok: true, spec: {} } }] },
  proposal: { proposer: ME, outcome: "YES" },
  disputes: [{ disputeId: "1", kind: "RESULT", settled: false }],
};

test("a proposer without the shares of an appeal bond sends nothing, and appeals once it is funded", async () => {
  const agent = await agentOn(["proposer"], lostDispute);
  await agent.rounds(proposer, 3);
  assert.deepEqual(agent.writes, []);
  assert.deepEqual(agent.errors(), []);
  assert.equal(agent.events("insufficient_funds").length, 3);
  agent.balances.set(ASSET, 20n * USDC);
  await agent.rounds(proposer, 1);
  assert.deepEqual(agent.writes, ["approve", "deposit", "approve", "appeal"]);
});

test("a proposer that cannot pay an appeal bond still proposes what it can pay, and appeals once it is funded", async () => {
  // 1.5 shares: the appeal costs 2, the bond of the other market's proposal 1. The asset would not buy the missing
  // half share, so nothing of it is deposited.
  const due = { market: { marketId: "2", closeAt: now - 10, proposalDeadline: now + 1_000, maxPairs: "20" }, spec: { ok: true, spec: {} } };
  const agent = await agentOn(["proposer"], {
    ...lostDispute,
    shares: (15n * SHARE) / 10n,
    assets: 400_000n,
    markets: { ...lostDispute.markets, OPEN: [due] },
  });
  await agent.rounds(proposer, 3);
  assert.deepEqual(agent.writes, ["approve", "propose"]);
  assert.deepEqual(agent.errors(), []);
  assert.equal(agent.events("proposed").length, 1);
  assert.equal(agent.events("insufficient_funds").length, 3);
  assert.equal(agent.of(ASSET), 400_000n);
  agent.balances.set(ASSET, 20n * USDC);
  await agent.rounds(proposer, 1);
  assert.deepEqual(agent.writes.slice(2), ["approve", "deposit", "approve", "appeal"]);
  assert.deepEqual(agent.errors(), []);
});

test("an appeal bond that cannot be paid does not skip the appeal of another market that can", async () => {
  // The first dispute's appeal costs 8 shares and the second's 2, which is what the agent holds.
  const disputed = (marketId: string) => ({ market: { marketId, hardDeadline: now + 100_000 }, spec: { ok: true, spec: {} } });
  const agent = await agentOn(["proposer"], {
    ...lostDispute,
    shares: 2n * SHARE,
    markets: { DISPUTED: [disputed("1"), disputed("2")] },
    disputes: [
      { disputeId: "1", marketId: "1", kind: "RESULT", settled: false },
      { disputeId: "2", marketId: "2", kind: "RESULT", settled: false },
    ],
    lastBonds: { "1": 4n * SHARE },
  });
  await agent.rounds(proposer, 1);
  assert.deepEqual(agent.writes, ["approve", "appeal"]);
  assert.deepEqual(agent.errors(), []);
  assert.deepEqual(agent.events("appealed").map((l) => l.disputeId), ["2"]);
});

test("a proposer's appeal that fails for another reason than funds is still a tick error", async () => {
  const agent = await agentOn(["proposer"], { ...lostDispute, noPrice: true });
  await agent.rounds(proposer, 1);
  assert.deepEqual(agent.writes, []);
  assert.deepEqual(agent.errors(), ["PRICE_READ_FAILED"]);
});

/** The lost dispute, and a market that waits for a proposal whose bond is 1 share. */
const disputedAndDue: World = {
  ...lostDispute,
  shares: (15n * SHARE) / 10n,
  markets: {
    ...lostDispute.markets,
    OPEN: [{ market: { marketId: "2", closeAt: now - 10, proposalDeadline: now + 1_000, maxPairs: "20" }, spec: { ok: true, spec: {} } }],
  },
};

test("a proposer whose appeal keeps failing still sends its due proposals, and then reports the failure", async () => {
  const agent = await agentOn(["proposer"], { ...disputedAndDue, noPrice: true });
  await agent.rounds(proposer, 2);
  assert.deepEqual(agent.writes, ["approve", "propose"]);
  assert.deepEqual(agent.errors(), ["PRICE_READ_FAILED", "PRICE_READ_FAILED"]);
  const order = agent.lines.map((l) => l.event).filter((event) => event === "proposed" || event === "tick_error");
  assert.deepEqual(order, ["proposed", "tick_error", "tick_error"]);
});

/** The lost dispute and the due market, with `shares`: the next `failing` sends of an appeal do not reach the node. */
async function appealNotSent(shares: bigint, failing: number) {
  const agent = await agentOn(["proposer"], { ...disputedAndDue, shares });
  const wallet = agent.ctx.walletClient as unknown as { writeContract: (request: { functionName: string }) => Promise<string> };
  const write = wallet.writeContract.bind(wallet);
  wallet.writeContract = async (request) => {
    if (request.functionName === "appeal" && failing-- > 0) throw new Error("NODE_UNREACHABLE");
    const hash = await write(request);
    // Each of the two takes its bond, and the appeal is then on the chain.
    const pay = (bond: bigint) => agent.balances.set(VAULT, agent.of(VAULT) - bond);
    if (request.functionName === "propose") pay(SHARE);
    if (request.functionName === "appeal") {
      pay(2n * SHARE);
      agent.chain.add(++agent.chain.head, vault.generation.resolution as `0x${string}`, "Appealed", { disputeId: 1n, appellant: ME });
    }
    return hash;
  };
  return agent;
}

test("the bond of an appeal that did not reach the node is not spent on a proposal", async () => {
  // 2 shares: what the appeal takes. The proposal's bond is 1. The appeal fails when first sent and when sent again.
  const agent = await appealNotSent(2n * SHARE, 2);
  await agent.rounds(proposer, 4);
  assert.deepEqual(agent.writes, ["approve", "appeal"]);
  assert.deepEqual(agent.errors(), ["NODE_UNREACHABLE", "NODE_UNREACHABLE"]);
  assert.deepEqual(agent.ctx.state.data.acted["proposer.appealed"], ["1"]);
  agent.balances.set(ASSET, 20n * USDC);
  await agent.rounds(proposer, 1);
  assert.deepEqual(agent.writes.slice(2), ["approve", "deposit", "approve", "propose"]);
});

test("a proposal still goes out in the tick of a failed appeal when the shares cover both bonds", async () => {
  const agent = await appealNotSent(3n * SHARE, 1);
  await agent.rounds(proposer, 1);
  assert.deepEqual(agent.writes, ["approve", "approve", "propose"]);
  await agent.rounds(proposer, 2);
  // The proposal took the slot the appeal was saved for, so the appeal is approved and sent anew.
  assert.deepEqual(agent.writes.slice(3), ["approve", "appeal"]);
  assert.deepEqual(agent.errors(), ["NODE_UNREACHABLE"]);
  assert.equal(agent.events("appealed").length, 1);
  assert.equal(agent.events("insufficient_funds").length, 0);
});

test("an appeal that went out leaves nothing aside: the proposal of the same tick takes what is left", async () => {
  const agent = await appealNotSent(3n * SHARE, 0);
  await agent.rounds(proposer, 1);
  assert.deepEqual(agent.writes, ["approve", "appeal", "approve", "propose"]);
});

test("a proposer whose appeal and proposal both fail in one tick reports both, the appeal's first", async () => {
  const agent = await agentOn(["proposer"], { ...disputedAndDue, noPrice: true });
  Object.assign(agent.ctx.client as object, {
    uploadContent: async () => {
      throw new Error("UPLOAD_REFUSED");
    },
  });
  await agent.rounds(proposer, 2);
  assert.deepEqual(agent.errors(), ["PRICE_READ_FAILED", "UPLOAD_REFUSED", "PRICE_READ_FAILED", "UPLOAD_REFUSED"]);
});

test("a failed appeal is reported before a backoff of the proposals, which still waits as the server asks", async () => {
  const agent = await agentOn(["proposer"], { ...disputedAndDue, noPrice: true });
  Object.assign(agent.ctx.client as object, {
    uploadContent: async () => {
      throw new BlinkApiError(429, { code: "RATE_LIMITED", message: "slow down" } as never);
    },
  });
  const stop = new AbortController();
  const waits: number[] = [];
  await runAgent(agent.ctx, [proposer], { tickMs: 1, signal: stop.signal, sleep: async (ms) => (waits.push(ms), stop.abort()) });
  assert.deepEqual(waits, [5_000]);
  const logged = agent.lines.filter((l) => l.event === "tick_error" || l.event === "backoff");
  assert.deepEqual(logged.map((l) => [l.event, l.code]), [["tick_error", "PRICE_READ_FAILED"], ["backoff", "RATE_LIMITED"]]);
});

for (const [status, code] of [[429, "RATE_LIMITED"], [503, "INDEX_STALE"]] as const) {
  test(`a proposer whose appeal part is answered ${status} ${code} backs off before any proposal`, async () => {
    const agent = await agentOn(["proposer"], disputedAndDue);
    const refusal = new BlinkApiError(status, { code, message: code } as never);
    Object.assign(agent.ctx.client as object, {
      listDisputes: async () => {
        throw refusal;
      },
    });
    await assert.rejects(proposer(agent.ctx), refusal);
    assert.deepEqual(agent.writes, []);
  });
}

test("on p2-alpha-1 the trader and the maker send what they sent before: no claim ahead of a join or a deposit", async () => {
  // With 1,000 bUSD, and with none: short of the stake and of the working balance, an agent would claim from the
  // faucet if a check of either ran here. It sends what it did, and the chain refuses what it cannot pay.
  for (const [shares, joins] of [
    [1_000n * USDC, ["approve", "joinRole"]],
    [0n, ["approve"]],
  ] as const) {
    const taker = await agentOn(["trader"], { house: true, shares, markets: openForTrade });
    await taker.rounds(trader, 1);
    assert.deepEqual(taker.writes, joins);
    const quoter = await agentOn(["maker"], { house: true, shares, held: [ROLE.MAKER] });
    await quoter.rounds(maker, 1);
    assert.deepEqual(quoter.writes, ["approve", "depositMaker"]);
    assert.equal(quoter.chain.callsOf("readContract:hasRole"), 0);
  }
});
