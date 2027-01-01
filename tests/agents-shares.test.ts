import assert from "node:assert/strict";
import { test } from "node:test";
import { ContractFunctionExecutionError, ContractFunctionRevertedError, encodeErrorResult } from "viem";
import { ROLE, agentAbi } from "../packages/client/src/index.ts";
import type { AgentContext } from "../examples/agents/src/lib/env.ts";
import { joinOnChain } from "../examples/agents/src/lib/session.ts";
import { ensureFunds } from "../examples/agents/src/roles/trader.ts";

// A chain that holds only what the funding steps touch: balances of the asset and of the shares, approvals, the
// vault's deposit, the registry's registration and roles and, on p2-alpha-1, the faucet's claim. Every call is
// recorded.
const ASSET = "0x" + "dd".repeat(20);
const VAULT = "0x" + "ee".repeat(20);
const FAUCET = "0x" + "ff".repeat(20);
const REGISTRY = "0x" + "cc".repeat(20);
const MARKETS = "0x" + "bb".repeat(20);
const OWNER = "0x" + "aa".repeat(20);
const JURORS = "0x" + "88".repeat(20);
const TOKEN = "0x" + "77".repeat(20); // the platform token, which only p2-alpha-1 stakes
const P2_ALPHA_1_RESOLUTION = "0xababaf21042111812347a572e80b79f8ce8cce01f4905bc93291457382f57f7e";
const CLAIM = 1_000n * 10n ** 6n;

const params = { registrationFee: "500000000000000000", minRoleStake: "5000000000000000000", feeBps: 100 };
const legacyParams = { registrationFee: "10000000", minRoleStake: "100000000", feeBps: 100 };
const houseShared = { busd: ASSET, faucet: FAUCET, token: TOKEN };
const vaultShared = { anchor: "0x" + "99".repeat(20) };
const vaultCollateral = { vault: VAULT, asset: ASSET, decimals: 18, rateWad: "0" };

/**
 * `cents` is what one share is worth in cents of the asset: 100 is a price of exactly 1, 105 is 1.05. `booking`
 * changes the price right after each preview, as interest booked between a preview and the deposit does.
 * `registered` and `held` are what the registry already records of the agent when it starts.
 */
type Setup = {
  assets?: bigint;
  shares?: bigint;
  cents?: bigint;
  booking?: (cents: bigint) => bigint;
  registered?: boolean;
  held?: boolean;
  /**
   * The stake of roles the registry has on record although `hasRole` denies them: one that is exiting (the whole
   * stake) or was slashed below the minimum. `joinRole` refuses them.
   */
  onRecord?: Record<number, bigint>;
  /** What the juror already has staked or waiting to leave. */
  staked?: bigint;
  platformTokens?: bigint;
  /** The asset refuses to move (paused, or an amount the vault rejects): the approval of a deposit reverts. */
  assetStuck?: boolean;
  /** The send of this step of a juror's stake reverts in its estimate. */
  stakeStuck?: "approve" | "stake";
  /** The faucet refuses a claim: the last one is less than a day old. */
  claimedToday?: boolean;
};

// "shares" is a vault deployment, "busd" is p2-alpha-1.
function fakeAgent(kind: "shares" | "busd", setup: Setup = {}, rolesList: string[] = []) {
  const balances = new Map<string, bigint>();
  const token = kind === "shares" ? VAULT : ASSET;
  balances.set(ASSET, setup.assets ?? 0n);
  if (kind === "shares") balances.set(VAULT, setup.shares ?? 0n);
  balances.set(TOKEN, setup.platformTokens ?? 0n);
  let jurorsToken = "";
  const pay = (from: string, amount: bigint) => {
    const held = balances.get(from) ?? 0n;
    if (held < amount) throw new Error("the fake chain: balance too low");
    balances.set(from, held - amount);
  };
  const calls: { to: string; fn: string; args: readonly unknown[] }[] = [];
  const events: string[] = [];
  const logged: Record<string, unknown> = {};
  const lines: [string, unknown][] = [];
  let registered = setup.registered ?? false;
  const onRecord = setup.onRecord ?? {};
  const joined = new Set<number>(setup.held ? Object.values(ROLE).filter((role) => !(role in onRecord)) : []);
  let cents = setup.cents ?? 100n;
  const scale = 100n * 1_000_000_000_000n; // a price of 1: one share (18 decimals) is worth one bUSD (6)
  const publicClient = {
    readContract: async ({ address, functionName, args }: { address: string; functionName: string; args: readonly unknown[] }) => {
      if (functionName === "balanceOf") return balances.get(address) ?? 0n;
      // ERC-4626 rounds the assets that a mint costs up.
      if (functionName === "previewMint") {
        const assets = ((args[0] as bigint) * cents + scale - 1n) / scale;
        cents = setup.booking?.(cents) ?? cents;
        return assets;
      }
      if (functionName === "isRegistered") return registered;
      // As in BlinkRegistry: a juror stakes in the jurors contract, so registration alone holds the JUROR role.
      if (functionName === "hasRole") return args[1] === ROLE.JUROR ? registered : joined.has(args[1] as number);
      if (functionName === "roleStake") {
        const role = args[1] as number;
        return joined.has(role) ? BigInt(deployment.params.minRoleStake) : (onRecord[role] ?? 0n);
      }
      if (functionName === "slashableStake") return setup.staked ?? 0n;
      throw new Error("unexpected read " + functionName);
    },
    estimateContractGas: async ({ address, functionName, args }: { address: string; functionName: string; args?: readonly unknown[] }) => {
      // The registry refuses `joinRole(JUROR)` (`JurorUsesToken`), so the estimate that comes before a send reverts.
      if (functionName === "joinRole" && args![0] === ROLE.JUROR) throw new Error("JurorUsesToken");
      if (functionName === "joinRole" && (args![0] as number) in onRecord) throw new Error("RoleAlreadyJoined");
      if (functionName === setup.stakeStuck && (functionName === "stake" || args?.[0] === JURORS))
        throw new Error("execution reverted");
      if (functionName === "claim" && setup.claimedToday) {
        // As viem reports a revert that the ABI names.
        const abi = agentAbi.faucet;
        const data = encodeErrorResult({ abi, errorName: "ClaimTooSoon" });
        throw new ContractFunctionExecutionError(new ContractFunctionRevertedError({ abi, data, functionName: "claim" }), { abi, functionName: "claim" });
      }
      if (setup.assetStuck && address === ASSET && functionName === "approve") throw new Error("execution reverted");
      return 100_000n;
    },
    waitForTransactionReceipt: async () => ({ status: "success" }),
  };
  const walletClient = {
    writeContract: async ({ address, functionName, args }: { address: string; functionName: string; args: readonly unknown[] }) => {
      calls.push({ to: address, fn: functionName, args });
      if (functionName === "approve" && args[0] === JURORS) jurorsToken = address;
      if (functionName === "stake") pay(jurorsToken, args[0] as bigint);
      if (functionName === "register") {
        pay(token, BigInt(deployment.params.registrationFee));
        registered = true;
      }
      if (functionName === "joinRole") {
        pay(token, args[1] as bigint);
        joined.add(args[0] as number);
      }
      if (functionName === "claim") balances.set(ASSET, (balances.get(ASSET) ?? 0n) + CLAIM);
      if (functionName === "deposit") {
        const assets = args[0] as bigint;
        balances.set(ASSET, (balances.get(ASSET) ?? 0n) - assets);
        balances.set(VAULT, (balances.get(VAULT) ?? 0n) + (assets * scale) / cents);
      }
      return "0x" + "01".repeat(32);
    },
  };
  const record = (event: string, fields?: unknown) => {
    events.push(event);
    logged[event] = fields;
    lines.push([event, fields]);
  };
  const log = Object.assign(record, { redact: () => undefined });
  const deployment = {
    shared: kind === "shares" ? vaultShared : houseShared,
    generation: { registry: REGISTRY, markets: MARKETS, jurors: JURORS },
    contracts: kind === "shares" ? {} : { BlinkResolution: { abiHash: P2_ALPHA_1_RESOLUTION } },
    params: kind === "shares" ? params : legacyParams,
    ...(kind === "shares" ? { collateral: vaultCollateral } : {}),
  };
  const ctx = {
    account: { address: OWNER },
    deployment,
    roles: rolesList,
    jurorStake: 10n * 10n ** 18n,
    publicClient,
    walletClient,
    log,
  } as unknown as AgentContext;
  return { ctx, calls, events, logged, lines, balances, token };
}

const names = (calls: { fn: string }[]) => calls.map((c) => c.fn);

test("ensureFunds counts the worst fill in shares: 10 outcome shares and the fee are 10.1 shares", async () => {
  const enough = fakeAgent("shares", { shares: 101n * 10n ** 17n, assets: 0n });
  await ensureFunds(enough.ctx, "10");
  assert.deepEqual(enough.calls, [], "exactly the worst fill is enough");
  // One base unit short: the agent turns its asset into shares and does not claim.
  const short = fakeAgent("shares", { shares: 101n * 10n ** 17n - 1n, assets: 50n * 10n ** 6n });
  await ensureFunds(short.ctx, "10");
  assert.deepEqual(names(short.calls), ["approve", "deposit"]);
  assert.equal(short.events.includes("faucet_claimed"), false);
});

test("ensureFunds deposits exactly when the asset reaches previewMint of what is missing, at a share price above 1", async () => {
  // One share is worth 1.05. The agent holds 1 share and needs 10.1, so 9.1 shares are missing: 9.555, rounded up.
  const held = 10n ** 18n;
  const cost = 9_555_000n;
  const atCost = fakeAgent("shares", { shares: held, assets: cost, cents: 105n });
  await ensureFunds(atCost.ctx, "10");
  assert.deepEqual(names(atCost.calls), ["approve", "deposit"], "exactly previewMint is enough");
  const below = fakeAgent("shares", { shares: held, assets: cost - 1n, cents: 105n });
  await assert.rejects(ensureFunds(below.ctx, "10"), /INSUFFICIENT_FUNDS/);
  assert.deepEqual(below.calls, [], "nothing is sent");
  // The one base unit that is short, and 0.1% of the cost on top, so that the amount outlives a rising price.
  assert.deepEqual(below.logged["insufficient_funds"], { lacking: "9556", asset: ASSET, address: OWNER });
});

test("ensureFunds on a 6-decimal deployment claims once the balance is below 10.1 bUSD", async () => {
  const enough = fakeAgent("busd", { assets: 10_100_000n });
  await ensureFunds(enough.ctx, "10");
  assert.deepEqual(enough.calls, []);
  const short = fakeAgent("busd", { assets: 10_099_999n });
  await ensureFunds(short.ctx, "10");
  assert.deepEqual(names(short.calls), ["claim"]);
});

test("an agent that holds the asset but no shares deposits it all and does not claim", async () => {
  const agent = fakeAgent("shares", { shares: 0n, assets: 50n * 10n ** 6n });
  await ensureFunds(agent.ctx, "10");
  assert.deepEqual(agent.calls, [
    { to: ASSET, fn: "approve", args: [VAULT, 50n * 10n ** 6n] },
    { to: VAULT, fn: "deposit", args: [50n * 10n ** 6n, OWNER] },
  ]);
  assert.equal(agent.balances.get(VAULT), 50n * 10n ** 18n);
});

test("an agent without shares or asset stops with INSUFFICIENT_FUNDS and sends nothing", async () => {
  const agent = fakeAgent("shares", {}, ["maker"]);
  await assert.rejects(joinOnChain(agent.ctx), /INSUFFICIENT_FUNDS/);
  assert.deepEqual(agent.calls, []);
  // The fee and the maker's stake, 5.5 shares at a price of 1, and the margin of 0.1%.
  assert.deepEqual(agent.logged["insufficient_funds"], { lacking: "5505500", asset: ASSET, address: OWNER });
  const trader = fakeAgent("shares", {});
  await assert.rejects(ensureFunds(trader.ctx, "10"), /INSUFFICIENT_FUNDS/);
  assert.deepEqual(trader.calls, []);
});

test("an agent with enough shares deposits nothing", async () => {
  const agent = fakeAgent("shares", { shares: 20n * 10n ** 18n, assets: 5n * 10n ** 6n });
  await ensureFunds(agent.ctx, "10");
  assert.deepEqual(agent.calls, []);
});

test("an agent whose deposit buys fewer shares than the preview showed stops and names what is still missing", async () => {
  // The case above where exactly previewMint is enough, with the price at 1.06 by the time the deposit is mined.
  const agent = fakeAgent("shares", { shares: 10n ** 18n, assets: 9_555_000n, cents: 105n, booking: () => 106n });
  await assert.rejects(ensureFunds(agent.ctx, "10"), /^Error: INSUFFICIENT_FUNDS: send 91093 base units/);
  assert.deepEqual(names(agent.calls), ["approve", "deposit"]);
  // What is left of the 10.1 shares costs 91_001 base units at 1.06, and 0.1% of that, rounded up, is on top.
  assert.deepEqual(agent.logged["insufficient_funds"], { lacking: "91093", asset: ASSET, address: OWNER });
  // The named amount funds what is still missing.
  agent.balances.set(ASSET, 91_093n);
  await ensureFunds(agent.ctx, "10");
  assert.ok(agent.balances.get(VAULT)! >= 101n * 10n ** 17n);
});

test("an agent that stays short stops after one deposit", async () => {
  // A price that multiplies after every preview: the deposit does not buy what its preview showed.
  const drifting = fakeAgent("shares", { assets: 11n * 10n ** 6n, booking: (cents) => cents * 1_000n });
  await assert.rejects(ensureFunds(drifting.ctx, "10"), /INSUFFICIENT_FUNDS/);
  assert.deepEqual(names(drifting.calls), ["approve", "deposit"]);
});

test("onboarding left short by its deposit spends no share, and a juror with stake goes on", async () => {
  // The fee and the maker's stake are 5.5 shares: 5_500_000 at a price of 1, and the price moves as it is read.
  const setup = { assets: 5_500_000n, booking: () => 101n };
  const fresh = fakeAgent("shares", setup, ["maker"]);
  await assert.rejects(joinOnChain(fresh.ctx), /INSUFFICIENT_FUNDS/);
  assert.deepEqual(names(fresh.calls), ["approve", "deposit"], "it does not register with too few shares");
  // A juror with stake that is short of the fee of its role for the same reason still reaches its loop.
  const roles = ["juror", "maker"];
  const juror = fakeAgent("shares", { registered: true, staked: 4n * 10n ** 18n, ...setup, assets: 5_000_000n }, roles);
  await joinOnChain(juror.ctx);
  assert.deepEqual(names(juror.calls), ["approve", "deposit"]);
  assert.ok(juror.events.includes("juror_top_up_skipped"));
});

test("onboarding approves the registration fee and the maker's stake in shares, to the registry", async () => {
  const agent = fakeAgent("shares", { shares: 100n * 10n ** 18n }, ["maker", "juror", "trader"]);
  await joinOnChain(agent.ctx);
  const approvals = agent.calls.filter((c) => c.fn === "approve");
  // The fee, one stake for the maker, then the juror's stake, to the jurors. A juror holds its role by registration,
  // and the trader joins on its first trade.
  assert.deepEqual(
    approvals.map((c) => [c.to, c.args[0], c.args[1]]),
    [
      [VAULT, REGISTRY, 500_000_000_000_000_000n],
      [VAULT, REGISTRY, 5_000_000_000_000_000_000n],
      [VAULT, JURORS, 10_000_000_000_000_000_000n],
    ],
  );
  assert.deepEqual(names(agent.calls), ["approve", "register", "approve", "joinRole", "approve", "stake"]);
  assert.equal(agent.calls[3]!.args[0], ROLE.MAKER);
});

test("onboarding deposits its asset before it approves, and on p2-alpha-1 it claims and approves 6-decimal amounts", async () => {
  const fresh = fakeAgent("shares", { assets: CLAIM }, ["maker"]);
  await joinOnChain(fresh.ctx);
  assert.deepEqual(names(fresh.calls).slice(0, 2), ["approve", "deposit"]);
  assert.equal(fresh.balances.get(VAULT), CLAIM * 10n ** 12n - BigInt(params.registrationFee) - BigInt(params.minRoleStake));
  const legacy = fakeAgent("busd", { assets: 0n }, ["maker"]);
  await joinOnChain(legacy.ctx);
  assert.deepEqual(
    legacy.calls.filter((c) => c.fn === "approve").map((c) => [c.to, c.args[1]]),
    [
      [ASSET, 10_000_000n],
      [ASSET, 100_000_000n],
    ],
  );
  assert.equal(names(legacy.calls)[0], "claim");
  assert.equal(legacy.calls[0]!.to, FAUCET);
});

const SHARE = 10n ** 18n;
const stakeCalls = (amount: bigint) => [
  { to: VAULT, fn: "approve", args: [JURORS, amount] },
  { to: JURORS, fn: "stake", args: [amount] },
];
const joined = { registered: true, held: true } as const;

test("on a vault deployment a juror stakes BLINK_JUROR_STAKE shares and no platform token", async () => {
  const juror = fakeAgent("shares", { ...joined, shares: 100n * SHARE, platformTokens: 1_000n * SHARE }, ["juror"]);
  await joinOnChain(juror.ctx);
  assert.deepEqual(juror.calls, stakeCalls(10n * SHARE));
  assert.equal(juror.balances.get(TOKEN), 1_000n * SHARE);
});

test("an agent that is juror and trader stakes the set amount and keeps the rest to trade with", async () => {
  const agent = fakeAgent("shares", { assets: CLAIM }, ["juror", "trader"]);
  await joinOnChain(agent.ctx);
  assert.deepEqual(names(agent.calls), ["approve", "deposit", "approve", "register", "approve", "stake"]);
  assert.equal(agent.balances.get(VAULT), CLAIM * 10n ** 12n - SHARE / 2n - 10n * SHARE);
  const before = agent.calls.length;
  await ensureFunds(agent.ctx, "10");
  assert.equal(agent.calls.length, before, "the trade needs no new money");
});

test("after a restart a juror tops its stake up to BLINK_JUROR_STAKE and never above it", async () => {
  const slashed = fakeAgent("shares", { ...joined, shares: 100n * SHARE, staked: 4n * SHARE }, ["juror"]);
  await joinOnChain(slashed.ctx);
  assert.deepEqual(slashed.calls, stakeCalls(6n * SHARE));
  for (const staked of [10n * SHARE, 25n * SHARE]) {
    const full = fakeAgent("shares", { ...joined, shares: 100n * SHARE, staked }, ["juror"]);
    await joinOnChain(full.ctx);
    assert.deepEqual(full.calls, [], `${staked} is staked`);
  }
});

test("a new agent deposits for the fee, every role and the juror stake before it joins", async () => {
  // 16 shares cover the fee and both roles but not the stake on top: 16 - 0.5 - 10 = 5.5.
  const roles = ["maker", "proposer", "juror"];
  const agent = fakeAgent("shares", { shares: 16n * SHARE, assets: 50n * 10n ** 6n }, roles);
  await joinOnChain(agent.ctx);
  assert.deepEqual(names(agent.calls).slice(0, 4), ["approve", "deposit", "approve", "register"]);
  assert.deepEqual(agent.calls.at(-1), { to: JURORS, fn: "stake", args: [10n * SHARE] });
  const short = fakeAgent("shares", { shares: 16n * SHARE }, roles);
  await assert.rejects(joinOnChain(short.ctx), /INSUFFICIENT_FUNDS/);
  assert.deepEqual(short.calls, [], "it does not register with money that is not enough to start");
});

test("an onboarded agent that restarts with nothing left needs nothing and goes on", async () => {
  for (const roles of [["maker", "proposer"], ["forecaster"], ["keeper"]]) {
    const agent = fakeAgent("shares", joined, roles);
    await joinOnChain(agent.ctx);
    assert.deepEqual(agent.calls, [], roles.join());
  }
  const juror = fakeAgent("shares", { ...joined, staked: 10n * SHARE }, ["juror"]);
  await joinOnChain(juror.ctx);
  assert.deepEqual(juror.calls, []);
});

test("a staked juror with another role and fewer spare shares than the fee and a stake restarts and sends nothing", async () => {
  // It paid the fee and both stakes long ago, so the 1 share it has left and no asset are no reason to stop.
  const agent = fakeAgent("shares", { ...joined, staked: 10n * SHARE, shares: SHARE }, ["juror", "maker"]);
  await joinOnChain(agent.ctx);
  assert.deepEqual(agent.calls, []);
  assert.deepEqual(agent.events, []);
});

test("onboarding counts the stake of the trader role, which the agent joins only when it first trades", async () => {
  // 6 shares pay the fee and the maker's stake, not the trader's on top: 4.5 are missing, and the margin.
  const agent = fakeAgent("shares", { shares: 6n * SHARE }, ["maker", "trader"]);
  await assert.rejects(joinOnChain(agent.ctx), /INSUFFICIENT_FUNDS/);
  assert.deepEqual(agent.calls, []);
  assert.deepEqual(agent.logged["insufficient_funds"], { lacking: "4504500", asset: ASSET, address: OWNER });
});

test("an agent that forecasts and trades stakes once, under number 2", async () => {
  // The fee and one stake are 5.5 shares: 6 are enough, and a second stake would not be.
  const agent = fakeAgent("shares", { shares: 6n * SHARE }, ["forecaster", "trader"]);
  await joinOnChain(agent.ctx);
  assert.deepEqual(agent.calls.filter((c) => c.fn === "joinRole").map((c) => c.args), [[2, 5n * SHARE]]);
});

test("on p2-alpha-1 a forecaster still joins number 3", async () => {
  const agent = fakeAgent("busd", { shares: 0n }, ["forecaster"]);
  await joinOnChain(agent.ctx);
  assert.deepEqual(agent.calls.filter((c) => c.fn === "joinRole").map((c) => c.args[0]), [3]);
});

const refill = 100n * 10n ** 6n;
const refillCalls = (assets: bigint) => [
  { to: ASSET, fn: "approve", args: [VAULT, assets] },
  { to: VAULT, fn: "deposit", args: [assets, OWNER] },
];

test("an onboarded agent that restarts deposits the asset it holds, whatever its roles pay for", async () => {
  // The maker's working balance and the bonds of the creator, proposer and challenger are paid in shares.
  for (const role of ["maker", "creator", "proposer", "challenger"]) {
    const agent = fakeAgent("shares", { ...joined, shares: SHARE / 2n, assets: refill }, [role]);
    await joinOnChain(agent.ctx);
    assert.deepEqual(agent.calls, refillCalls(refill), role);
  }
});

test("a juror that restarts deposits the asset it holds, also when that does not cover the top-up", async () => {
  const slashed = fakeAgent("shares", { ...joined, staked: 4n * SHARE, assets: 2n * 10n ** 6n }, ["juror"]);
  await joinOnChain(slashed.ctx);
  assert.deepEqual(slashed.calls, refillCalls(2n * 10n ** 6n));
  assert.ok(slashed.events.includes("juror_top_up_skipped"));
  // Nor the stake of a role not yet joined.
  const trader = fakeAgent("shares", { registered: true, staked: 4n * SHARE, assets: 2n * 10n ** 6n }, ["juror", "trader"]);
  await joinOnChain(trader.ctx);
  assert.deepEqual(trader.calls, refillCalls(2n * 10n ** 6n));
  assert.ok(trader.events.includes("juror_top_up_skipped"));
});

test("a juror with stake that cannot fund a top-up logs it and goes on", async () => {
  const slashed = fakeAgent("shares", { ...joined, staked: 4n * SHARE }, ["juror"]);
  await joinOnChain(slashed.ctx);
  assert.deepEqual(slashed.calls, []);
  assert.deepEqual(slashed.logged["juror_top_up_skipped"], { staked: (4n * SHARE).toString() });
  // The same for a role it has not joined yet: an open vote must still be revealed.
  const trader = fakeAgent("shares", { registered: true, staked: 4n * SHARE }, ["juror", "trader"]);
  await joinOnChain(trader.ctx);
  assert.deepEqual(trader.calls, []);
  assert.ok(trader.events.includes("juror_top_up_skipped"));
});

test("a juror with stake goes on when the asset it holds cannot be deposited", async () => {
  // Fully staked, with one base unit of the asset.
  const full = fakeAgent("shares", { ...joined, staked: 10n * SHARE, assets: 1n, assetStuck: true }, ["juror"]);
  await joinOnChain(full.ctx);
  assert.deepEqual(full.calls, []);
  assert.ok(full.events.includes("deposit_failed"));
  // Slashed, with the shares for the top-up already: it still stakes them.
  const held = fakeAgent("shares", { ...joined, staked: 4n * SHARE, shares: 100n * SHARE, assets: 1n, assetStuck: true }, ["juror"]);
  await joinOnChain(held.ctx);
  assert.deepEqual(held.calls, stakeCalls(6n * SHARE));
  // Slashed, and only the asset could pay: the top-up is skipped, whether or not a role is still to join.
  for (const roles of [["juror"], ["juror", "proposer"]]) {
    const poor = fakeAgent("shares", { registered: true, staked: 4n * SHARE, assets: refill, assetStuck: true }, roles);
    await joinOnChain(poor.ctx);
    assert.deepEqual(poor.calls, [], roles.join());
    assert.ok(poor.events.includes("juror_top_up_skipped"), roles.join());
    assert.ok(poor.events.includes("deposit_failed"), roles.join());
  }
});

test("a juror with stake goes on when the approval or the stake of its top-up fails", async () => {
  for (const [stakeStuck, sent] of [
    ["approve", []],
    ["stake", ["approve"]],
  ] as const) {
    const juror = fakeAgent("shares", { ...joined, shares: 100n * SHARE, staked: 4n * SHARE, stakeStuck }, ["juror"]);
    await joinOnChain(juror.ctx);
    assert.deepEqual(names(juror.calls), sent, stakeStuck);
    assert.deepEqual(juror.logged["juror_top_up_skipped"], { staked: (4n * SHARE).toString(), code: "Error" }, stakeStuck);
    assert.equal(juror.events.includes("juror_staked"), false, stakeStuck);
    // Without a stake there is no vote to reveal: the start stops.
    const fresh = fakeAgent("shares", { ...joined, shares: 100n * SHARE, stakeStuck }, ["juror"]);
    await assert.rejects(joinOnChain(fresh.ctx), /execution reverted/, stakeStuck);
  }
});

test("without a juror's stake a deposit that fails still stops the start", async () => {
  for (const [setup, roles] of [
    [{ ...joined, shares: SHARE, assets: refill }, ["maker"]],
    [{ ...joined, shares: 100n * SHARE, assets: refill }, ["juror"]],
  ] as const) {
    const agent = fakeAgent("shares", { ...setup, assetStuck: true }, [...roles]);
    await assert.rejects(joinOnChain(agent.ctx), /execution reverted/);
    assert.deepEqual(agent.calls, [], roles.join());
  }
});

test("a juror without stake and without funds stops with INSUFFICIENT_FUNDS", async () => {
  const agent = fakeAgent("shares", joined, ["juror"]);
  await assert.rejects(joinOnChain(agent.ctx), /INSUFFICIENT_FUNDS/);
  assert.deepEqual(agent.calls, []);
});

test("on p2-alpha-1 an agent still claims, and a juror stakes its whole platform-token balance", async () => {
  const juror = fakeAgent("busd", { ...joined, assets: 500_000_000n, platformTokens: 1_000n * SHARE }, ["juror"]);
  await joinOnChain(juror.ctx);
  assert.deepEqual(juror.calls, [
    { to: TOKEN, fn: "approve", args: [JURORS, 1_000n * SHARE] },
    { to: JURORS, fn: "stake", args: [1_000n * SHARE] },
  ]);
  const fresh = fakeAgent("busd", { platformTokens: 1_000n * SHARE }, ["juror"]);
  await joinOnChain(fresh.ctx);
  assert.deepEqual(names(fresh.calls), ["claim", "approve", "register", "approve", "stake"]);
});

// `hasRole` is false for these roles, and `joinRole` reverts with `RoleAlreadyJoined`.
const blocked = (kind: "shares" | "busd") => {
  const min = BigInt((kind === "shares" ? params : legacyParams).minRoleStake);
  return [
    ["ROLE_EXITING", min],
    ["ROLE_STAKE_TOO_LOW", min - 1n],
  ] as const;
};

for (const kind of ["shares", "busd"] as const) {
  const name = kind === "shares" ? "a vault deployment" : "p2-alpha-1";
  test(`on ${name} an agent goes on without a role that is exiting or slashed, and still joins the others`, async () => {
    for (const [code, stake] of blocked(kind)) {
      const funds = kind === "shares" ? { shares: 100n * SHARE } : { assets: 500_000_000n };
      const setup = { registered: true, staked: 10n * SHARE, onRecord: { [ROLE.MAKER]: stake }, ...funds };
      const agent = fakeAgent(kind, setup, ["juror", "maker", "proposer"]);
      await joinOnChain(agent.ctx);
      // One approval and one join, both for the proposer: nothing is sent for the maker.
      assert.deepEqual(names(agent.calls), ["approve", "joinRole"], code);
      assert.equal(agent.calls[1]!.args[0], ROLE.PROPOSER, code);
      assert.deepEqual(agent.lines, [
        ["role_not_joinable", { role: "maker", code, stake: stake.toString() }],
        ["joined_role", { role: "proposer" }],
      ]);
    }
  });
}

test("a staked juror short of the stake of another role still logs the role that cannot be joined", async () => {
  for (const [code, stake] of blocked("shares")) {
    const setup = { registered: true, staked: 10n * SHARE, onRecord: { [ROLE.MAKER]: stake, [ROLE.TAKER]: stake } };
    const agent = fakeAgent("shares", setup, ["juror", "maker", "trader", "proposer"]);
    await joinOnChain(agent.ctx);
    assert.deepEqual(agent.calls, [], code);
    assert.deepEqual(agent.lines.filter(([event]) => event === "role_not_joinable"), [
      ["role_not_joinable", { role: "maker", code, stake: stake.toString() }],
      ["role_not_joinable", { role: "trader", code, stake: stake.toString() }],
    ]);
    assert.ok(agent.events.includes("juror_top_up_skipped"), code);
  }
});

test("onboarding asks no funds for a role that cannot be joined", async () => {
  for (const [code, stake] of blocked("shares")) {
    // Nothing is left to pay for, so an agent without funds starts, a trader whose own role is blocked included.
    for (const [role, id] of [["maker", ROLE.MAKER], ["trader", ROLE.TAKER]] as const) {
      const agent = fakeAgent("shares", { registered: true, onRecord: { [id]: stake } }, [role]);
      await joinOnChain(agent.ctx);
      assert.deepEqual(agent.calls, [], `${role} ${code}`);
      assert.equal(agent.events.includes("insufficient_funds"), false, `${role} ${code}`);
    }
    // A juror's top-up keeps back no stake for a trader role that cannot be joined.
    const juror = fakeAgent(
      "shares",
      { registered: true, shares: 6n * SHARE, staked: 4n * SHARE, onRecord: { [ROLE.TAKER]: stake } },
      ["juror", "trader"],
    );
    await joinOnChain(juror.ctx);
    assert.deepEqual(juror.calls, stakeCalls(6n * SHARE), code);
  }
});

const USD = 10n ** 6n;

test("on p2-alpha-1 an agent that owes nothing starts although the faucet refuses its claim", async () => {
  for (const [roles, staked] of [[["juror"], SHARE], [["juror", "maker"], SHARE], [["maker"], 0n]] as const) {
    const agent = fakeAgent("busd", { ...joined, assets: 109n * USD, staked, claimedToday: true }, [...roles]);
    await joinOnChain(agent.ctx);
    assert.deepEqual(agent.calls, [], roles.join());
    assert.deepEqual(agent.lines, [["faucet_claim_failed", { owed: "0", code: "ClaimTooSoon" }]], roles.join());
  }
});

test("on p2-alpha-1 an agent that can pay what it owes joins although the faucet refuses its claim", async () => {
  // 100 bUSD pay the maker's stake, and the fee is paid already: only the claim counted it again.
  const agent = fakeAgent("busd", { registered: true, assets: 100n * USD, claimedToday: true }, ["maker"]);
  await joinOnChain(agent.ctx);
  assert.deepEqual(names(agent.calls), ["approve", "joinRole"]);
});

test("on p2-alpha-1 a staked juror goes on without a role it cannot pay for, and still stakes its tokens", async () => {
  const setup = { registered: true, assets: 99n * USD, staked: SHARE, platformTokens: 5n * SHARE, claimedToday: true };
  const agent = fakeAgent("busd", setup, ["juror", "maker"]);
  await joinOnChain(agent.ctx);
  assert.deepEqual(agent.calls, [
    { to: TOKEN, fn: "approve", args: [JURORS, 5n * SHARE] },
    { to: JURORS, fn: "stake", args: [5n * SHARE] },
  ]);
  assert.deepEqual(agent.logged["faucet_claim_failed"], { owed: "100000000", code: "ClaimTooSoon" });
});

test("on p2-alpha-1 a refused claim still stops an agent that needs it to start", async () => {
  const short = { assets: 99n * USD, claimedToday: true };
  for (const [setup, roles] of [
    [{ ...short, assets: 9n * USD }, ["juror"]], // the fee
    [{ ...short, registered: true }, ["maker"]], // a stake, and no juror's vote at risk
    [{ ...short, ...joined }, ["juror"]], // no stake, and no token to stake: only the claim brings some
  ] as const) {
    const agent = fakeAgent("busd", setup, [...roles]);
    await assert.rejects(joinOnChain(agent.ctx), /ClaimTooSoon/);
    assert.deepEqual(agent.calls, []);
  }
  // With tokens at hand it stakes them.
  const holder = fakeAgent("busd", { ...short, ...joined, platformTokens: SHARE }, ["juror"]);
  await joinOnChain(holder.ctx);
  assert.deepEqual(names(holder.calls), ["approve", "stake"]);
});
