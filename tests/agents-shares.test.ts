import assert from "node:assert/strict";
import { test } from "node:test";
import { ROLE } from "../packages/client/src/index.ts";
import type { AgentContext } from "../examples/agents/src/lib/env.ts";
import { joinOnChain } from "../examples/agents/src/lib/session.ts";
import { ensureFunds } from "../examples/agents/src/roles/trader.ts";

// A chain that holds only what the funding steps touch: balances of the asset and of the shares, the
// faucet's claim, approvals, the vault's deposit, and the registry's registration and roles. Every call the agent
// makes is recorded.
const ASSET = "0x" + "dd".repeat(20);
const VAULT = "0x" + "ee".repeat(20);
const FAUCET = "0x" + "ff".repeat(20);
const REGISTRY = "0x" + "cc".repeat(20);
const MARKETS = "0x" + "bb".repeat(20);
const OWNER = "0x" + "aa".repeat(20);
const CLAIM = 1_000n * 10n ** 6n;

const params = { registrationFee: "500000000000000000", minRoleStake: "5000000000000000000", feeBps: 100 };
const legacyParams = { registrationFee: "10000000", minRoleStake: "100000000", feeBps: 100 };
const shared = { busd: ASSET, faucet: FAUCET };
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
  vaultOnly?: boolean;
};

function fakeAgent(kind: "shares" | "busd", setup: Setup = {}, rolesList: string[] = []) {
  const balances = new Map<string, bigint>();
  const token = kind === "shares" ? VAULT : ASSET;
  balances.set(ASSET, setup.assets ?? 0n);
  if (kind === "shares") balances.set(VAULT, setup.shares ?? 0n);
  const calls: { to: string; fn: string; args: readonly unknown[] }[] = [];
  const events: string[] = [];
  let registered = setup.registered ?? false;
  const joined = new Set<number>(setup.held ? Object.values(ROLE) : []);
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
      // As in BlinkRegistry: a juror's stake is the platform token, so registration alone holds the JUROR role.
      if (functionName === "hasRole") return args[1] === ROLE.JUROR ? registered : joined.has(args[1] as number);
      throw new Error("unexpected read " + functionName);
    },
    // The registry refuses `joinRole(JUROR)` (`JurorUsesToken`), so the estimate that comes before a send reverts.
    estimateContractGas: async ({ functionName, args }: { functionName: string; args?: readonly unknown[] }) => {
      if (functionName === "joinRole" && args![0] === ROLE.JUROR) throw new Error("JurorUsesToken");
      return 100_000n;
    },
    waitForTransactionReceipt: async () => ({ status: "success" }),
  };
  const walletClient = {
    writeContract: async ({ address, functionName, args }: { address: string; functionName: string; args: readonly unknown[] }) => {
      calls.push({ to: address, fn: functionName, args });
      if (functionName === "register") registered = true;
      if (functionName === "joinRole") joined.add(args[0] as number);
      if (functionName === "claim") balances.set(ASSET, (balances.get(ASSET) ?? 0n) + CLAIM);
      if (functionName === "deposit") {
        const assets = args[0] as bigint;
        balances.set(ASSET, (balances.get(ASSET) ?? 0n) - assets);
        balances.set(VAULT, (balances.get(VAULT) ?? 0n) + (assets * scale) / cents);
      }
      return "0x" + "01".repeat(32);
    },
  };
  const log = Object.assign((event: string) => void events.push(event), { redact: () => undefined });
  const deployment = {
    shared: setup.vaultOnly ? { anchor: "0x" + "99".repeat(20) } : shared,
    generation: { registry: REGISTRY, markets: MARKETS },
    params: kind === "shares" ? params : legacyParams,
    ...(kind === "shares" ? { collateral: vaultCollateral } : {}),
  };
  const ctx = {
    account: { address: OWNER },
    deployment,
    roles: rolesList,
    publicClient,
    walletClient,
    log,
  } as unknown as AgentContext;
  return { ctx, calls, events, balances, token };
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

test("ensureFunds claims exactly when the asset is below previewMint of what is missing, at a share price above 1", async () => {
  // One share is worth 1.05 bUSD. The agent holds 1 share and needs 10.1, so 9.1 shares are missing: 9.555 bUSD, rounded up.
  const held = 10n ** 18n;
  const cost = 9_555_000n;
  const atCost = fakeAgent("shares", { shares: held, assets: cost, cents: 105n });
  await ensureFunds(atCost.ctx, "10");
  assert.deepEqual(names(atCost.calls), ["approve", "deposit"], "exactly previewMint is enough");
  assert.equal(atCost.events.includes("faucet_claimed"), false);
  const below = fakeAgent("shares", { shares: held, assets: cost - 1n, cents: 105n });
  await ensureFunds(below.ctx, "10");
  assert.deepEqual(names(below.calls), ["claim", "approve", "deposit"], "one base unit below previewMint claims");
  // The claim is deposited whole: the shares it buys cover what was missing.
  assert.ok(below.balances.get(VAULT)! >= 101n * 10n ** 17n);
  // A 1:1 comparison would count 9.1 bUSD and let this agent skip the claim.
  const between = fakeAgent("shares", { shares: held, assets: 9_300_000n, cents: 105n });
  await ensureFunds(between.ctx, "10");
  assert.equal(names(between.calls)[0], "claim");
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

test("an agent with neither the asset nor shares claims first, then deposits the whole claim", async () => {
  const agent = fakeAgent("shares", {});
  await ensureFunds(agent.ctx, "10");
  assert.deepEqual(names(agent.calls), ["claim", "approve", "deposit"]);
  assert.deepEqual(agent.calls[2]!.args, [CLAIM, OWNER]);
  assert.equal(agent.calls[0]!.to, FAUCET);
});

test("an agent with enough shares neither claims nor deposits", async () => {
  const agent = fakeAgent("shares", { shares: 20n * 10n ** 18n, assets: 5n * 10n ** 6n });
  await ensureFunds(agent.ctx, "10");
  assert.deepEqual(agent.calls, []);
});

test("an agent whose deposit buys fewer shares than the preview showed funds what is still missing", async () => {
  // The case above where exactly previewMint is enough, with the price at 1.06 by the time the deposit is mined.
  const agent = fakeAgent("shares", { shares: 10n ** 18n, assets: 9_555_000n, cents: 105n, booking: () => 106n });
  await ensureFunds(agent.ctx, "10");
  assert.deepEqual(names(agent.calls), ["approve", "deposit", "claim", "approve", "deposit"]);
  assert.ok(agent.balances.get(VAULT)! >= 101n * 10n ** 17n);
});

test("an agent that stays short stops after a second deposit, and claims once at most", async () => {
  // A price that multiplies after every preview: no deposit buys what its preview showed.
  const drifting = fakeAgent("shares", { assets: 11n * 10n ** 6n, booking: (cents) => cents * 1_000n });
  await assert.rejects(ensureFunds(drifting.ctx, "10"), /SHARES_SHORT/);
  assert.deepEqual(names(drifting.calls), ["approve", "deposit", "claim", "approve", "deposit"]);
  // More shares than one claim buys: the second claim would be refused by the faucet, so none is tried.
  const greedy = fakeAgent("shares", {});
  await assert.rejects(ensureFunds(greedy.ctx, "2000"), /SHARES_SHORT/);
  assert.deepEqual(names(greedy.calls), ["claim", "approve", "deposit"]);
});

test("onboarding approves the registration fee and the maker's stake in shares, to the registry", async () => {
  const agent = fakeAgent("shares", { shares: 100n * 10n ** 18n }, ["maker", "juror", "trader"]);
  await joinOnChain(agent.ctx);
  const approvals = agent.calls.filter((c) => c.fn === "approve");
  // The fee, then one stake for the maker. A juror holds its role by registration, and the trader joins on its first
  // trade.
  assert.deepEqual(
    approvals.map((c) => [c.to, c.args[0], c.args[1]]),
    [
      [VAULT, REGISTRY, 500_000_000_000_000_000n],
      [VAULT, REGISTRY, 5_000_000_000_000_000_000n],
    ],
  );
  assert.deepEqual(names(agent.calls), ["approve", "register", "approve", "joinRole"]);
  assert.equal(agent.calls[3]!.args[0], ROLE.MAKER);
});

test("onboarding turns the claim into shares before it approves, and approves the 6-decimal amounts on p2-alpha-1", async () => {
  const fresh = fakeAgent("shares", {}, ["maker"]);
  await joinOnChain(fresh.ctx);
  assert.deepEqual(names(fresh.calls).slice(0, 3), ["claim", "approve", "deposit"]);
  assert.equal(fresh.balances.get(VAULT), CLAIM * 10n ** 12n);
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
});

test("on a vault deployment an agent deposits its asset and never calls a faucet", async () => {
  const funded = fakeAgent("shares", { vaultOnly: true, assets: 50n * 10n ** 6n });
  await ensureFunds(funded.ctx, "10");
  assert.deepEqual(names(funded.calls), ["approve", "deposit"]);
  const short = fakeAgent("shares", { vaultOnly: true, assets: 0n });
  await assert.rejects(ensureFunds(short.ctx, "10"), /NO_FAUCET/);
  assert.deepEqual(short.calls, [], "nothing is sent");
});

test("on a vault deployment a juror has no platform token to stake", async () => {
  const juror = fakeAgent("shares", { vaultOnly: true, shares: 100n * 10n ** 18n, registered: true, held: true }, ["juror"]);
  await assert.rejects(joinOnChain(juror.ctx), /NO_PLATFORM_TOKEN/);
  assert.deepEqual(juror.calls, [], "nothing is sent");
});
