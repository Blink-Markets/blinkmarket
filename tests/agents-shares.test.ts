import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentContext } from "../examples/agents/src/lib/env.ts";
import { joinOnChain } from "../examples/agents/src/lib/session.ts";
import { ensureFunds } from "../examples/agents/src/roles/trader.ts";

// A chain that holds only what the funding steps touch: balances of the asset and of the shares, the
// faucet's claim, approvals and the vault's deposit. Every call the agent makes is recorded.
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

type Setup = { assets?: bigint; shares?: bigint; registered?: boolean; held?: boolean };

function fakeAgent(kind: "shares" | "busd", setup: Setup = {}, rolesList: string[] = []) {
  const balances = new Map<string, bigint>();
  const token = kind === "shares" ? VAULT : ASSET;
  balances.set(ASSET, setup.assets ?? 0n);
  if (kind === "shares") balances.set(VAULT, setup.shares ?? 0n);
  const calls: { to: string; fn: string; args: readonly unknown[] }[] = [];
  const events: string[] = [];
  const price = 1_000_000_000_000n; // shares per base unit of the asset: one share is worth one bUSD
  const publicClient = {
    readContract: async ({ address, functionName, args }: { address: string; functionName: string; args: readonly unknown[] }) => {
      if (functionName === "balanceOf") return balances.get(address) ?? 0n;
      if (functionName === "previewMint") return ((args[0] as bigint) + price - 1n) / price;
      if (functionName === "isRegistered") return setup.registered ?? false;
      if (functionName === "hasRole") return setup.held ?? false;
      throw new Error("unexpected read " + functionName);
    },
    estimateContractGas: async () => 100_000n,
    waitForTransactionReceipt: async () => ({ status: "success" }),
  };
  const walletClient = {
    writeContract: async ({ address, functionName, args }: { address: string; functionName: string; args: readonly unknown[] }) => {
      calls.push({ to: address, fn: functionName, args });
      if (functionName === "claim") balances.set(ASSET, (balances.get(ASSET) ?? 0n) + CLAIM);
      if (functionName === "deposit") {
        const assets = args[0] as bigint;
        balances.set(ASSET, (balances.get(ASSET) ?? 0n) - assets);
        balances.set(VAULT, (balances.get(VAULT) ?? 0n) + assets * price);
      }
      return "0x" + "01".repeat(32);
    },
  };
  const log = Object.assign((event: string) => void events.push(event), { redact: () => undefined });
  const deployment = {
    shared,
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

test("onboarding approves the registration fee and each role stake in shares, to the registry", async () => {
  const agent = fakeAgent("shares", { shares: 100n * 10n ** 18n }, ["maker", "juror", "trader"]);
  await joinOnChain(agent.ctx);
  const approvals = agent.calls.filter((c) => c.fn === "approve");
  // The fee, then one stake for the maker and one for the juror (the trader joins on its first trade).
  assert.deepEqual(
    approvals.map((c) => [c.to, c.args[0], c.args[1]]),
    [
      [VAULT, REGISTRY, 500_000_000_000_000_000n],
      [VAULT, REGISTRY, 5_000_000_000_000_000_000n],
      [VAULT, REGISTRY, 5_000_000_000_000_000_000n],
    ],
  );
  assert.deepEqual(names(agent.calls), ["approve", "register", "approve", "joinRole", "approve", "joinRole"]);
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
