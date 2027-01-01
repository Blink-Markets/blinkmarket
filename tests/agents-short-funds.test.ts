import assert from "node:assert/strict";
import { after, test } from "node:test";
import { OUTCOME, ROLE, templateIdFor, QUESTION_CLASS } from "../packages/client/src/index.ts";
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
  /** The stake the registry has on record for a role that is no longer held (slashed or exiting); none by default. */
  roleStake?: bigint;
  /** The vault's share price cannot be read. */
  noPrice?: boolean;
  house?: boolean;
  /** p2-alpha-1's faucet refuses a claim: the last one is less than a day old. */
  claimedToday?: boolean;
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
      case "roleStake": return held.has(args![1] as number) ? BigInt(params.minRoleStake) : (world.roleStake ?? 0n);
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
      if (functionName === "claim" && world.claimedToday) throw new Error("ClaimTooSoon");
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
      if (functionName === "claim") balances.set(collateral, of(collateral) + 1_000n * USDC);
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
    assert.deepEqual(agent.errors(), thrice("INSUFFICIENT_FUNDS"));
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

// Onboarding goes on without a role that is exiting or slashed on p2-alpha-1 too, so these ticks run there without it.
for (const [label, role, tick, id, world, call] of [
  ["maker", "maker", maker, ROLE.MAKER, {}, "depositMaker"] as const,
  ...bonded,
]) {
  test(`on p2-alpha-1 a ${label} that does not hold its role sends nothing, and goes on once it does`, async () => {
    const agent = await agentOn(["juror", role], { ...world, house: true, shares: 1_000_000n * SHARE, roleStake: BigInt(params.minRoleStake) });
    await joinOnChain(agent.ctx);
    assert.deepEqual(agent.events("role_not_joinable").map((l) => l.role), [role]);
    await agent.rounds(tick, 3);
    assert.deepEqual(agent.writes, []);
    assert.deepEqual(agent.errors(), thrice(role.toUpperCase() + "_ROLE_NOT_HELD"));
    agent.held.add(id);
    await agent.rounds(tick, 1);
    assert.deepEqual(agent.writes, ["approve", call]);
    assert.deepEqual(agent.errors(), []);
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
  assert.deepEqual(agent.errors(), thrice("INSUFFICIENT_FUNDS"));
  // The missing 0.05 shares, and 0.1% of their price on top.
  assert.equal(agent.events("insufficient_funds")[0]!.lacking, "50050");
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

for (const house of [false, true]) {
  test(`a maker whose role is exiting does not send its saved deposit again ${house ? "on p2-alpha-1" : "on a vault"}, and keeps it`, async () => {
    const agent = await agentOn(["juror", "maker"], { house, shares: 1_000n * SHARE, staked: 10n * SHARE, roleStake: BigInt(params.minRoleStake) });
    const saved = JSON.stringify({ nonce: agent.chain.nonce });
    agent.ctx.state.data.acted["maker.deposit-attempt"] = [saved];
    await joinOnChain(agent.ctx);
    await agent.rounds(maker, 3);
    assert.deepEqual(agent.writes, []);
    assert.deepEqual(agent.errors(), thrice("MAKER_ROLE_NOT_HELD"));
    // An earlier send may still be in the pool, so its record stays, and the same nonce is used once the role is held.
    assert.deepEqual(agent.ctx.state.data.acted["maker.deposit-attempt"], [saved]);
    agent.held.add(ROLE.MAKER);
    await agent.rounds(maker, 1);
    assert.deepEqual(agent.writes, ["depositMaker"]);
    assert.deepEqual(agent.errors(), []);
  });
}

for (const house of [false, true]) {
  test(`a trader whose role is exiting or slashed approves nothing for it ${house ? "on p2-alpha-1" : "on a vault"}, tick after tick`, async () => {
    for (const roleStake of [BigInt(params.minRoleStake), 1n]) {
      const agent = await agentOn(["juror", "trader"], { house, shares: 1_000n * SHARE, staked: 10n * SHARE, roleStake, markets: openForTrade });
      await agent.rounds(trader, 3);
      assert.deepEqual(agent.writes, []);
      assert.deepEqual(agent.errors(), []);
      assert.equal(agent.events("role_not_joinable").length, 1, "logged once, not on every tick");
    }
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

// The start went on although the faucet refused its claim, so a tick on p2-alpha-1 may lack what it is about to spend.
for (const [label, role, tick, id, world, call] of [
  ["maker", "maker", maker, ROLE.MAKER, {}, "depositMaker"] as const,
  ...bonded,
]) {
  test(`on p2-alpha-1 a ${label} that started without its claim sends nothing it cannot pay for, and claims once it can`, async () => {
    const chain = { ...world, house: true, held: [id], staked: SHARE, claimedToday: true };
    const agent = await agentOn(["juror", role], chain);
    await joinOnChain(agent.ctx);
    await agent.rounds(tick, 3);
    assert.deepEqual(agent.writes, []);
    assert.deepEqual(agent.errors(), thrice("INSUFFICIENT_FUNDS"));
    chain.claimedToday = false;
    // The fake's bonds cost a whole 18-decimal share, more than a claim: only the maker's deposit is paid by one.
    if (role !== "maker") agent.balances.set(protocolManifest().shared.busd, 1_000n * SHARE);
    await agent.rounds(tick, 1);
    assert.deepEqual(agent.writes, role === "maker" ? ["claim", "approve", call] : ["approve", call]);
    assert.deepEqual(agent.errors(), []);
  });
}

test("on p2-alpha-1 a staked juror that could not pay for its maker role sends no deposit for it", async () => {
  const agent = await agentOn(["juror", "maker"], { house: true, staked: SHARE, claimedToday: true });
  await joinOnChain(agent.ctx);
  await agent.rounds(maker, 3);
  assert.deepEqual(agent.writes, []);
  assert.deepEqual(agent.errors(), thrice("MAKER_ROLE_NOT_HELD"));
});

test("on p2-alpha-1 a staked juror whose claim was refused approves no trader stake it cannot pay", async () => {
  const agent = await agentOn(["juror", "trader"], { house: true, staked: SHARE, claimedToday: true, markets: openForTrade });
  await joinOnChain(agent.ctx);
  await agent.rounds(trader, 3);
  assert.deepEqual(agent.writes, []);
  assert.deepEqual(agent.errors(), thrice("INSUFFICIENT_FUNDS"));
});

test("on p2-alpha-1 a claim that is sent but not mined is not sent again, tick after tick", async () => {
  const agent = await agentOn(["juror", "maker"], { house: true, held: [ROLE.MAKER], staked: SHARE });
  const busd = protocolManifest().shared.busd;
  const publicClient = agent.ctx.publicClient as unknown as Record<string, (args: never) => Promise<unknown>>;
  const { waitForTransactionReceipt, getTransactionCount } = publicClient;
  // The claim stays in the pool: no receipt arrives, and only the pending count includes it.
  let stuck = true;
  publicClient.waitForTransactionReceipt = async (args) => {
    if (!stuck) return waitForTransactionReceipt!(args);
    agent.balances.set(busd, 0n);
    throw new Error("Timed out while waiting for transaction");
  };
  publicClient.getTransactionCount = async (args: { blockTag?: string }) =>
    ((await getTransactionCount!(args as never)) as number) - (stuck && args.blockTag === "latest" ? 1 : 0);
  await joinOnChain(agent.ctx);
  assert.deepEqual(agent.writes, ["claim"]);
  await agent.rounds(maker, 3);
  assert.deepEqual(agent.writes, ["claim"], "one claim in all");
  assert.deepEqual(agent.errors(), thrice("INSUFFICIENT_FUNDS"));
  assert.deepEqual(agent.events("insufficient_funds").map((l) => l.code), thrice("CLAIM_PENDING"));
  // It lands, and the maker goes on.
  stuck = false;
  agent.balances.set(busd, 1_000n * USDC);
  await agent.rounds(maker, 1);
  assert.deepEqual(agent.writes, ["claim", "approve", "depositMaker"]);
});

test("on p2-alpha-1 a trader that started without its claim names what a fill lacks, and sends nothing", async () => {
  const chain = { house: true, held: [ROLE.TAKER], staked: SHARE, claimedToday: true, markets: openForTrade };
  const agent = await agentOn(["juror", "trader"], chain);
  await joinOnChain(agent.ctx);
  await agent.rounds(trader, 3);
  assert.deepEqual(agent.writes, []);
  assert.deepEqual(agent.errors(), thrice("INSUFFICIENT_FUNDS"));
  assert.equal(agent.events("insufficient_funds").length, 3);
  chain.claimedToday = false;
  await agent.rounds(trader, 1);
  assert.deepEqual(agent.writes, ["claim"]);
  assert.deepEqual(agent.errors(), ["REACHED_RFQ"]);
});
