import assert from "node:assert/strict";
import { test } from "node:test";
import { createWalletClient, custom, encodeFunctionData, erc20Abi, http, maxUint256, numberToHex, parseAbi, type Abi, type Address } from "viem";
import { ROLE, agentAbi, collateralOf } from "../../packages/client/src/index.ts";
import type { AgentContext } from "../../examples/agents/src/lib/env.ts";
import { runAgent } from "../../examples/agents/src/lib/loop.ts";
import { joinOnChain, send } from "../../examples/agents/src/lib/session.ts";
import { emptyState } from "../../examples/agents/src/lib/state.ts";
import { maker, workingBalanceOf } from "../../examples/agents/src/roles/maker.ts";
import { deployAlphaProtocol, startAnvil } from "../helpers/anvil.ts";
import { mintAssetCall, mintSharesCalls, stakeSharesCalls } from "../helpers/shares.ts";

type Call = { account: { address: Address }; address: Address; abi: Abi; functionName: string; args?: readonly unknown[]; value?: bigint };

/** The node's estimate of an RPC transaction, as if the next block were mined at `time`. */
const estimateTxAt = async (anvil: Awaited<ReturnType<typeof startAnvil>>, time: bigint, tx: unknown) =>
  BigInt(await anvil.publicClient.request({ method: "eth_estimateGas" as never, params: [tx, "latest", {}, { time: numberToHex(time) }] as never }));

/** The same, of exactly the call it is handed: a field it would not forward is an error, not dropped. */
function estimateAt(anvil: Awaited<ReturnType<typeof startAnvil>>, time: bigint, call: Call) {
  const { account, address, abi, functionName, args, value, ...rest } = call;
  const unknown = Object.keys(rest);
  if (unknown.length > 0) throw new Error(`estimateAt does not forward: ${unknown.join(", ")}`);
  return estimateTxAt(anvil, time, {
    from: account?.address,
    to: address,
    data: encodeFunctionData({ abi, functionName, args }),
    value: value === undefined ? undefined : numberToHex(value),
  });
}

/**
 * A reward stream, notified the way the markets contract does: the admin's shares arrive first, then the markets
 * address itself calls notifyReward. Returns the second of the notification.
 */
async function notifyReward(anvil: Awaited<ReturnType<typeof startAnvil>>, d: Awaited<ReturnType<typeof deployAlphaProtocol>>, amount: bigint) {
  const vault = d.collateral.vault as Address, jurors = d.generation.jurors as Address, markets = d.generation.markets as Address;
  const admin = anvil.wallet(anvil.accounts.admin);
  const confirmed = async (hash: `0x${string}`) => {
    const receipt = await anvil.publicClient.waitForTransactionReceipt({ hash });
    assert.equal(receipt.status, "success");
    return receipt;
  };
  for (const [address, abi, functionName, args] of mintSharesCalls(d, anvil.accounts.admin.address))
    await confirmed(await admin.writeContract({ address: address as Address, abi, functionName, args, gas: 1_000_000n } as never));
  await confirmed(await admin.writeContract({ address: vault, abi: erc20Abi, functionName: "transfer", args: [jurors, amount] }));
  await anvil.publicClient.request({ method: "anvil_setBalance" as never, params: [markets, "0x56bc75e2d63100000"] as never });
  await anvil.publicClient.request({ method: "anvil_impersonateAccount" as never, params: [markets] as never });
  const notifier = createWalletClient({ account: markets, chain: anvil.publicClient.chain, transport: http(anvil.url) });
  const receipt = await confirmed(await notifier.writeContract({
    address: jurors,
    abi: parseAbi(["function notifyReward(uint256 amount)"]),
    functionName: "notifyReward",
    args: [amount],
    gas: 1_000_000n,
  }));
  return (await anvil.publicClient.getBlock({ blockHash: receipt.blockHash })).timestamp;
}

test("send funds a juror top-up that a reward stream makes more expensive after estimation", { timeout: 60_000 }, async () => {
  const anvil = await startAnvil();
  try {
    const d = await deployAlphaProtocol(anvil);
    const juror = anvil.accounts.arbiter;
    const share = collateralOf(d).address as Address;
    const registry = d.generation.registry as Address, jurors = d.generation.jurors as Address;
    const write = async (address: Address, abi: Abi, functionName: string, args: readonly unknown[] = []) => {
      const receipt = await anvil.publicClient.waitForTransactionReceipt({
        hash: await anvil.wallet(juror).writeContract({ address, abi, functionName, args, gas: 1_000_000n } as never),
      });
      assert.equal(receipt.status, "success", functionName);
    };
    for (const [address, abi, fn, args] of mintSharesCalls(d, juror.address)) await write(address as Address, abi, fn, args);
    await write(share, agentAbi.usd, "approve", [registry, maxUint256]);
    await write(registry, agentAbi.registry, "register");
    for (const [address, abi, fn, args] of stakeSharesCalls(d, 500n * 10n ** 18n)) await write(address as Address, abi, fn, args);
    await write(share, agentAbi.usd, "approve", [jurors, maxUint256]);
    const notifiedAt = await notifyReward(anvil, d, 10n ** 18n);

    // The estimate is taken in the second of the notification, where the stream has paid nothing yet. Right after
    // it returns, the next block is moved 30 seconds on, where the stake also books the stream and the juror's reward.
    let estimate = 0n;
    const publicClient = {
      ...anvil.publicClient,
      async estimateContractGas(args: Call) {
        estimate = await estimateAt(anvil, notifiedAt, args);
        await anvil.setNextTimestamp(notifiedAt + 30n);
        return estimate;
      },
    };
    // Were send to pass no gas limit, viem would have the node fill one in: that estimate is taken in the second of
    // the notification too, not at the time of the next block.
    const walletClient = createWalletClient({ account: juror, chain: anvil.publicClient.chain, transport: custom({
      async request(args) {
        if (args.method === "eth_fillTransaction") {
          const [tx] = args.params as [{ gas?: string }];
          tx.gas ??= numberToHex(await estimateTxAt(anvil, notifiedAt, tx));
        }
        return anvil.publicClient.request(args as never);
      },
    }) });
    const request = { address: jurors, abi: agentAbi.jurors, functionName: "stake", args: [100n * 10n ** 18n] } as const;
    const receipt = await send({ account: juror, publicClient, walletClient } as unknown as AgentContext, "STAKE", request);
    assert.ok(receipt.gasUsed > estimate * 125n / 100n, "the 25 percent headroom alone would not have covered this stake");
    const tx = await anvil.publicClient.getTransaction({ hash: receipt.transactionHash });
    assert.ok(tx.gas >= receipt.gasUsed);
    console.log(`stake boundary: estimate=${estimate} gasLimit=${tx.gas} gasUsed=${receipt.gasUsed}`);
  } finally {
    await anvil.stop();
  }
});

test("send funds a juror claim that the reward clock makes more expensive after estimation", { timeout: 60_000 }, async () => {
  const anvil = await startAnvil();
  try {
    const d = await deployAlphaProtocol(anvil);
    const juror = anvil.accounts.arbiter;
    // The collateral of the deployment is the vault's share; the juror's reward stream is paid in it.
    const busd = collateralOf(d).address as Address;
    const registry = d.generation.registry as Address, jurors = d.generation.jurors as Address;
    const write = async (who: keyof typeof anvil.accounts, address: Address, abi: Abi, functionName: string, args: readonly unknown[] = []) => {
      const receipt = await anvil.publicClient.waitForTransactionReceipt({
        hash: await anvil.wallet(anvil.accounts[who]).writeContract({ address, abi, functionName, args, gas: 1_000_000n } as never),
      });
      assert.equal(receipt.status, "success", functionName);
    };
    // A registered juror with 900 of its shares staked.
    for (const [address, abi, fn, args] of mintSharesCalls(d, juror.address)) await write("arbiter", address as Address, abi, fn, [...args]);
    await write("arbiter", busd, agentAbi.usd, "approve", [registry, maxUint256]);
    await write("arbiter", registry, agentAbi.registry, "register");
    for (const [address, abi, fn, args] of stakeSharesCalls(d)) await write("arbiter", address as Address, abi, fn, [...args]);
    // A reward stream, notified the way the markets contract does: its shares arrive first, then the
    // markets address itself calls notifyReward. The amount is so small that the stream pays the juror
    // nothing for the first minutes and a few base units of a share after an hour.
    const notifiedAt = await notifyReward(anvil, d, 1000n);
    const before = (await anvil.publicClient.readContract({ address: busd, abi: erc20Abi, functionName: "balanceOf", args: [juror.address] })) as bigint;

    // The estimate is taken in the second the stream started: nothing is owed yet, and booking writes
    // nothing new (a later second already costs far more). Right after it returns, the next block is
    // moved an hour on, where the payout is above zero.
    let estimate = 0n;
    let jumpTo = 0n;
    const publicClient = {
      ...anvil.publicClient,
      async estimateContractGas(args: Call) {
        estimate = await estimateAt(anvil, notifiedAt, args);
        jumpTo = notifiedAt + 3600n;
        await anvil.setNextTimestamp(jumpTo);
        return estimate;
      },
    };
    const request = { address: jurors, abi: agentAbi.jurors, functionName: "claimRewards" } as const;
    const receipt = await send({ account: juror, publicClient, walletClient: anvil.wallet(juror) } as unknown as AgentContext, "CLAIM_REWARDS", request);
    const claimBlock = await anvil.publicClient.getBlock({ blockHash: receipt.blockHash });
    assert.ok(claimBlock.timestamp >= jumpTo);
    const paid = ((await anvil.publicClient.readContract({ address: busd, abi: erc20Abi, functionName: "balanceOf", args: [juror.address] })) as bigint) - before;
    assert.ok(paid > 0n, "the claim must pay the streamed reward");
    assert.ok(receipt.gasUsed > estimate * 125n / 100n, "the 25 percent headroom alone would not have covered this claim");
    const tx = await anvil.publicClient.getTransaction({ hash: receipt.transactionHash });
    assert.ok(tx.gas >= receipt.gasUsed);
    console.log(`claimRewards boundary: estimate=${estimate} gasLimit=${tx.gas} gasUsed=${receipt.gasUsed} paid=${paid}`);
  } finally {
    await anvil.stop();
  }
});

test("send funds a vault deposit that booking interest makes more expensive after estimation", { timeout: 60_000 }, async () => {
  const anvil = await startAnvil();
  try {
    const d = await deployAlphaProtocol(anvil);
    const { asset, address: vault } = collateralOf(d) as { asset: Address; address: Address };
    const write = async (address: Address, abi: Abi, functionName: string, args: readonly unknown[] = [], at?: bigint) => {
      if (at !== undefined) await anvil.setNextTimestamp(at);
      const receipt = await anvil.publicClient.waitForTransactionReceipt({
        hash: await anvil.wallet(anvil.accounts.taker).writeContract({ address, abi, functionName, args, gas: 1_000_000n } as never),
      });
      assert.equal(receipt.status, "success", functionName);
      return receipt;
    };
    const taker = anvil.accounts.taker;
    const assets = 100n * 10n ** 6n;
    const [at, mintAbi, mint, mintArgs] = mintAssetCall(asset, taker.address);
    await write(at as Address, mintAbi, mint, mintArgs);
    await write(asset, agentAbi.usd, "approve", [vault, maxUint256]);
    // The vault pays interest by the second and keeps the part of a base unit that is not yet due as a carry.
    // The carry is zero when the interest due is a whole number of base units. The first deposit comes 3,942
    // seconds after the deployment and pays 5 base units on the vault's 1 asset; the vault then holds
    // 788,400,000 base units, which earn exactly 1 base unit in the next second.
    const created = (await anvil.publicClient.readContract({ address: vault, abi: parseAbi(["function lastAccrualAt() view returns (uint256)"]), functionName: "lastAccrualAt" })) as bigint;
    const first = await write(vault, agentAbi.vault, "deposit", [787_399_995n, taker.address], created + 3942n);
    const seedTime = (await anvil.publicClient.getBlock({ blockHash: first.blockHash })).timestamp + 1n;
    await write(vault, agentAbi.vault, "deposit", [assets, taker.address], seedTime);

    // The estimate is taken in the second of the last booking, where booking writes nothing new. Right after it
    // returns, the next block is moved 30 seconds on, where booking writes the carry, the reserve and the time.
    let estimate = 0n;
    const publicClient = {
      ...anvil.publicClient,
      async estimateContractGas(args: Call) {
        estimate = await estimateAt(anvil, seedTime, args);
        await anvil.setNextTimestamp(seedTime + 30n);
        return estimate;
      },
    };
    const request = { address: vault, abi: agentAbi.vault, functionName: "deposit", args: [assets, taker.address] } as const;
    const receipt = await send({ account: taker, publicClient, walletClient: anvil.wallet(taker) } as unknown as AgentContext, "DEPOSIT_ASSETS", request);
    const depositBlock = await anvil.publicClient.getBlock({ blockHash: receipt.blockHash });
    assert.equal(depositBlock.timestamp, seedTime + 30n);
    assert.ok(receipt.gasUsed > estimate * 125n / 100n, "the 25 percent headroom alone would not have covered this deposit");
    const tx = await anvil.publicClient.getTransaction({ hash: receipt.transactionHash });
    assert.ok(tx.gas >= receipt.gasUsed);
    console.log(`vault deposit boundary: estimate=${estimate} gasLimit=${tx.gas} gasUsed=${receipt.gasUsed}`);
  } finally {
    await anvil.stop();
  }
});

/** A vault deployment and one agent on it, funded only by what the test mints to it. */
async function onboarding(who: "maker" | "taker", roles: AgentContext["roles"]) {
  const anvil = await startAnvil();
  const d = await deployAlphaProtocol(anvil);
  const account = anvil.accounts[who];
  const { asset, address: share } = collateralOf(d) as { asset: Address; address: Address };
  const ctx = {
    account,
    deployment: d,
    roles,
    jurorStake: 10n * 10n ** 18n,
    publicClient: anvil.publicClient,
    walletClient: anvil.wallet(account),
    log: Object.assign(() => undefined, { redact: () => undefined }),
  } as unknown as AgentContext;
  const admin = anvil.accounts.admin;
  const write = async (address: Address, abi: Abi, functionName: string, args: readonly unknown[]) => {
    // With an estimate for the limit, a vault deposit runs out of gas when it is mined in a later second than it was estimated in: it
    // then books interest first.
    const receipt = await anvil.publicClient.waitForTransactionReceipt({
      hash: await anvil.wallet(admin).writeContract({ address, abi, functionName, args, gas: 1_000_000n } as never),
    });
    assert.equal(receipt.status, "success", functionName);
  };
  const mintTo = (to: Address, amount: bigint) =>
    write(asset, parseAbi(["function mint(address to, uint256 amount)"]), "mint", [to, amount]);
  const mint = (amount: bigint) => mintTo(account.address, amount);
  const blacklist = () => write(asset, parseAbi(["function setBlacklisted(address who, bool on)"]), "setBlacklisted", [account.address, true]);
  const othersDeposit = async (amount: bigint) => {
    await mintTo(admin.address, amount);
    await write(asset, agentAbi.usd, "approve", [share, amount]);
    await write(share, agentAbi.vault, "deposit", [amount, admin.address]);
  };
  const balanceOf = (token: Address) =>
    anvil.publicClient.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [account.address] }) as Promise<bigint>;
  return { anvil, d, ctx, mint, blacklist, othersDeposit, assets: () => balanceOf(asset), shares: () => balanceOf(share) };
}

test("a restart deposits the asset an onboarded maker was sent, so that it can fund its working balance", { timeout: 60_000 }, async () => {
  const { anvil, d, ctx, mint, assets, shares } = await onboarding("maker", ["maker"]);
  try {
    await mint(6n * 10n ** 6n);
    await joinOnChain(ctx);
    assert.ok((await shares()) < workingBalanceOf(d), "the fee and the stake leave about half a share");
    await mint(100n * 10n ** 6n);
    await joinOnChain(ctx);
    assert.equal(await assets(), 0n);
    assert.ok((await shares()) >= workingBalanceOf(d));
  } finally {
    await anvil.stop();
  }
});

test("the amount INSUFFICIENT_FUNDS names is still enough two minutes later", { timeout: 60_000 }, async () => {
  // Every role and a juror stake: 30.5 shares, enough for two minutes of interest to show in base units.
  const { anvil, ctx, mint, assets, othersDeposit } = await onboarding("taker", ["maker", "creator", "proposer", "challenger", "juror"]);
  try {
    // The vault pays interest on what it manages: on its seed alone, two minutes come to less than a base unit.
    await othersDeposit(1_000_000n * 10n ** 6n);
    let named = 0n;
    await assert.rejects(joinOnChain(ctx), (error: Error) => {
      named = BigInt(/^INSUFFICIENT_FUNDS: send (\d+) base units/.exec(error.message)![1]!);
      return true;
    });
    await anvil.setNextTimestamp((await anvil.publicClient.getBlock()).timestamp + 120n);
    await mint(named);
    await joinOnChain(ctx);
    assert.equal(await assets(), 0n);
  } finally {
    await anvil.stop();
  }
});

/**
 * The maker's ticks on an onboarded agent: how many transactions three of them send and what they throw. Events
 * are read up to the head, and no RFQ is open.
 */
async function makerTicks(anvil: Awaited<ReturnType<typeof startAnvil>>, ctx: AgentContext) {
  const data = (ctx as { state?: { data: ReturnType<typeof emptyState> } }).state?.data ?? emptyState();
  Object.assign(ctx, { state: { data, save: async () => undefined }, client: { listRfqs: async () => ({ items: [] }) }, logConfirmations: 0 });
  const count = () => anvil.publicClient.getTransactionCount({ address: ctx.account.address });
  const before = await count();
  const thrown: string[] = [];
  for (let tick = 0; tick < 3; tick++) await maker(ctx).catch((error: Error) => thrown.push(error.message.split(":")[0]!));
  return { sent: (await count()) - before, thrown, deposited: data.acted["maker.deposited"] ?? [] };
}

test("a maker funded with exactly what INSUFFICIENT_FUNDS names sends nothing until it has its working balance", { timeout: 60_000 }, async () => {
  const { anvil, d, ctx, mint, shares } = await onboarding("maker", ["maker"]);
  try {
    let named = 0n;
    await assert.rejects(joinOnChain(ctx), (error: Error) => {
      named = BigInt(/^INSUFFICIENT_FUNDS: send (\d+) base units/.exec(error.message)![1]!);
      return true;
    });
    await mint(named);
    await joinOnChain(ctx);
    assert.ok((await shares()) < workingBalanceOf(d), "the named amount leaves nothing for the working balance");
    assert.deepEqual(await makerTicks(anvil, ctx), { sent: 0, thrown: Array(3).fill("INSUFFICIENT_FUNDS"), deposited: [] });
    await mint(11n * 10n ** 6n);
    const funded = await makerTicks(anvil, ctx);
    assert.deepEqual([funded.thrown, funded.deposited], [[], [workingBalanceOf(d).toString()]]);
  } finally {
    await anvil.stop();
  }
});

test("a staked juror restarted without the funds for its maker role sends no deposit for it", { timeout: 60_000 }, async () => {
  const { anvil, ctx, mint } = await onboarding("maker", ["juror"]);
  try {
    // 11 units cover the fee and the juror's stake of 10, and no role stake.
    await mint(11n * 10n ** 6n);
    await joinOnChain(ctx);
    Object.assign(ctx, { roles: ["juror", "maker"] });
    await joinOnChain(ctx);
    // With the funds for the working balance too: depositMaker still reverts without the role.
    await mint(20n * 10n ** 6n);
    assert.deepEqual(await makerTicks(anvil, ctx), { sent: 0, thrown: Array(3).fill("MAKER_ROLE_NOT_HELD"), deposited: [] });
  } finally {
    await anvil.stop();
  }
});

// Against the real registry: `hasRole` denies both, and `joinRole` reverts with `RoleAlreadyJoined` for both.
for (const [state, code] of [["exiting", "ROLE_EXITING"], ["slashed below the minimum", "ROLE_STAKE_TOO_LOW"]] as const) {
  test(`a staked juror whose maker role is ${state} restarts, sends nothing for it and reaches its loop`, { timeout: 60_000 }, async () => {
    const { anvil, d, ctx, mint } = await onboarding("maker", ["juror", "maker"]);
    try {
      const registry = d.generation.registry as Address;
      // Enough for the fee, both stakes, a second role stake and the maker's working balance.
      await mint(40n * 10n ** 6n);
      await joinOnChain(ctx);
      const confirmed = async (hash: `0x${string}`) =>
        assert.equal((await anvil.publicClient.waitForTransactionReceipt({ hash })).status, "success");
      if (state === "exiting") {
        await confirmed(await ctx.walletClient.writeContract({ address: registry, abi: agentAbi.registry, functionName: "requestRoleExit", args: [ROLE.MAKER] } as never));
      } else {
        // The resolution contract is one of the registry's reporters: it slashes a role that lost a dispute.
        const resolution = d.generation.resolution as Address;
        await anvil.publicClient.request({ method: "anvil_setBalance" as never, params: [resolution, "0x56bc75e2d63100000"] as never });
        await anvil.publicClient.request({ method: "anvil_impersonateAccount" as never, params: [resolution] as never });
        const reporter = createWalletClient({ account: resolution, chain: anvil.publicClient.chain, transport: http(anvil.url) });
        await confirmed(await reporter.writeContract({
          address: registry,
          abi: parseAbi(["function slashRole(address account, uint8 role) returns (uint256)"]),
          functionName: "slashRole",
          args: [ctx.account.address, ROLE.MAKER],
        }));
      }
      const lines: [string, Record<string, unknown> | undefined][] = [];
      Object.assign(ctx, { log: Object.assign((event: string, fields?: Record<string, unknown>) => void lines.push([event, fields]), { redact: () => undefined }) });
      const count = () => anvil.publicClient.getTransactionCount({ address: ctx.account.address });
      const before = await count();
      await joinOnChain(ctx);
      assert.equal(await count(), before, "the restart sends nothing");
      assert.deepEqual(lines.map(([event, fields]) => [event, fields?.role, fields?.code]), [["role_not_joinable", "maker", code]]);
      // The loop runs the maker's tick, which sends nothing either, and then the juror's.
      const stop = new AbortController();
      let jurorTicks = 0;
      Object.assign(ctx, { state: { data: emptyState(), save: async () => undefined }, client: { listRfqs: async () => ({ items: [] }) }, logConfirmations: 0 });
      await runAgent(ctx, [maker, async () => { jurorTicks++; stop.abort(); }], { tickMs: 1, signal: stop.signal });
      assert.equal(jurorTicks, 1);
      assert.equal(await count(), before);
      assert.deepEqual(lines.slice(1), [["tick_error", { code: "MAKER_ROLE_NOT_HELD" }]]);
    } finally {
      await anvil.stop();
    }
  });
}

test("a staked juror that the asset blacklists starts, although the asset it was sent cannot be deposited", { timeout: 60_000 }, async () => {
  const { anvil, ctx, mint, blacklist, assets, shares } = await onboarding("taker", ["juror"]);
  try {
    await mint(100n * 10n ** 6n);
    await joinOnChain(ctx);
    const spare = await shares();
    assert.ok(spare > 89n * 10n ** 18n, "fully staked, with shares to spare");
    await mint(10n ** 6n);
    await blacklist();
    const events: string[] = [];
    Object.assign(ctx, { log: Object.assign((event: string) => void events.push(event), { redact: () => undefined }) });
    await joinOnChain(ctx);
    assert.deepEqual(events, ["deposit_failed"]);
    assert.deepEqual([await assets(), await shares()], [10n ** 6n, spare]);
  } finally {
    await anvil.stop();
  }
});
