import assert from "node:assert/strict";
import { test } from "node:test";
import { createWalletClient, custom, encodeFunctionData, erc20Abi, http, maxUint256, numberToHex, parseAbi, type Abi, type Address } from "viem";
import { agentAbi, collateralOf } from "../../packages/client/src/index.ts";
import { loadProtocolArtifacts } from "../../packages/adapters/src/protocol-deployer.ts";
import type { AgentContext } from "../../examples/agents/src/lib/env.ts";
import { send } from "../../examples/agents/src/lib/session.ts";
import { deployAlphaProtocol, startAnvil } from "../helpers/anvil.ts";
import { claimAsSharesCalls } from "../helpers/shares.ts";

type Call = { account: { address: Address }; address: Address; abi: Abi; functionName: string; args?: readonly unknown[]; value?: bigint };

/** The node's estimate of an RPC transaction, as if the next block were mined at `time`. */
const estimateTxAt = async (anvil: Awaited<ReturnType<typeof startAnvil>>, time: bigint, tx: unknown) =>
  BigInt(await anvil.publicClient.request({ method: "eth_estimateGas" as never, params: [tx, "latest", {}, { time: numberToHex(time) }] as never }));

/** The same, of exactly the call it is handed. */
function estimateAt(anvil: Awaited<ReturnType<typeof startAnvil>>, time: bigint, call: Call) {
  return estimateTxAt(anvil, time, {
    from: call.account?.address,
    to: call.address,
    data: encodeFunctionData({ abi: call.abi, functionName: call.functionName, args: call.args }),
    value: call.value === undefined ? undefined : numberToHex(call.value),
  });
}

test("send funds a faucet checkpoint append when estimation and mining cross a second", { timeout: 30_000 }, async () => {
  const anvil = await startAnvil();
  try {
    const { BlinkFaucet: faucet } = await loadProtocolArtifacts();
    const deployed = await anvil.publicClient.waitForTransactionReceipt({
      hash: await anvil.wallet(anvil.accounts.admin).deployContract({ abi: faucet.abi, bytecode: faucet.bytecode }),
    });
    assert.equal(deployed.status, "success");
    const request = { address: deployed.contractAddress as Address, abi: agentAbi.faucet, functionName: "claim" } as const;
    const seeded = await anvil.publicClient.waitForTransactionReceipt({
      hash: await anvil.wallet(anvil.accounts.maker).writeContract({ ...request, gas: 300_000n }),
    });
    assert.equal(seeded.status, "success");
    const account = anvil.accounts.taker;
    // Both estimates, this one and send's, are taken in the second of the seed block: the claim only updates
    // that second's checkpoint. In a later second it appends one, and the estimate already pays for that.
    const seedBlock = await anvil.publicClient.getBlock({ blockHash: seeded.blockHash });
    const estimateAtSeed = (call: Call) => estimateAt(anvil, seedBlock.timestamp, call);
    const estimate = await estimateAtSeed({ ...request, account });
    assert.ok(estimate < 145_631n, `expected the checkpoint-update estimate, got ${estimate}`);
    // The signed transaction is mined in the next second. Were send to pass no gas limit, viem would have the
    // node fill one in: that estimate is taken in the seed block's second too, not at the wall clock's.
    const walletClient = createWalletClient({ account, chain: anvil.publicClient.chain, transport: custom({
      async request(args) {
        if (args.method === "eth_fillTransaction") {
          const [tx] = args.params as [{ gas?: string }];
          tx.gas ??= numberToHex(await estimateTxAt(anvil, seedBlock.timestamp, tx));
        }
        if (args.method === "eth_sendRawTransaction") await anvil.setNextTimestamp(seedBlock.timestamp + 1n);
        return anvil.publicClient.request(args as never);
      },
    }) });
    const publicClient = { ...anvil.publicClient, estimateContractGas: estimateAtSeed };
    const receipt = await send({ account, publicClient, walletClient } as unknown as AgentContext, "FAUCET_CLAIM", request);
    const claimBlock = await anvil.publicClient.getBlock({ blockHash: receipt.blockHash });
    assert.ok(claimBlock.timestamp > seedBlock.timestamp);
    assert.ok(receipt.gasUsed > estimate, "claim must exercise the more expensive checkpoint append");
    const tx = await anvil.publicClient.getTransaction({ hash: receipt.transactionHash });
    assert.ok(tx.gas > estimate);
    console.log(`faucet boundary: estimate=${estimate} gasLimit=${tx.gas} gasUsed=${receipt.gasUsed} seedTime=${seedBlock.timestamp} claimTime=${claimBlock.timestamp}`);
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
    const busd = collateralOf(d).address as Address, token = d.shared.token as Address;
    const registry = d.generation.registry as Address, jurors = d.generation.jurors as Address, markets = d.generation.markets as Address;
    const write = async (who: keyof typeof anvil.accounts, address: Address, abi: Abi, functionName: string, args: readonly unknown[] = []) => {
      const receipt = await anvil.publicClient.waitForTransactionReceipt({
        hash: await anvil.wallet(anvil.accounts[who]).writeContract({ address, abi, functionName, args, gas: 1_000_000n } as never),
      });
      assert.equal(receipt.status, "success", functionName);
    };
    // A registered juror with the whole faucet token grant staked.
    for (const [address, abi, fn, args] of claimAsSharesCalls(d, juror.address)) await write("arbiter", address as Address, abi, fn, [...args]);
    await write("arbiter", busd, agentAbi.usd, "approve", [registry, maxUint256]);
    await write("arbiter", registry, agentAbi.registry, "register");
    const stake = (await anvil.publicClient.readContract({ address: token, abi: agentAbi.platformToken, functionName: "balanceOf", args: [juror.address] })) as bigint;
    await write("arbiter", token, agentAbi.platformToken, "approve", [jurors, stake]);
    await write("arbiter", jurors, agentAbi.jurors, "stake", [stake]);
    // A reward stream, notified the way the markets contract does: its shares arrive first, then the
    // markets address itself calls notifyReward. The amount is so small that the stream pays the juror
    // nothing for the first minutes and a few base units of a share after an hour.
    const notified = 1000n;
    for (const [address, abi, fn, args] of claimAsSharesCalls(d, anvil.accounts.admin.address)) await write("admin", address as Address, abi, fn, [...args]);
    await write("admin", busd, erc20Abi, "transfer", [jurors, notified]);
    await anvil.publicClient.request({ method: "anvil_setBalance" as never, params: [markets, "0x56bc75e2d63100000"] as never });
    await anvil.publicClient.request({ method: "anvil_impersonateAccount" as never, params: [markets] as never });
    const notifier = createWalletClient({ account: markets, chain: anvil.publicClient.chain, transport: http(anvil.url) });
    const notifyHash = await notifier.writeContract({
      address: jurors,
      abi: parseAbi(["function notifyReward(uint256 busdAmount)"]),
      functionName: "notifyReward",
      args: [notified],
      gas: 1_000_000n,
    });
    const notification = await anvil.publicClient.waitForTransactionReceipt({ hash: notifyHash });
    assert.equal(notification.status, "success");
    const notifiedAt = (await anvil.publicClient.getBlock({ blockHash: notification.blockHash })).timestamp;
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
    await write(d.shared.faucet as Address, agentAbi.faucet, "claim");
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
      async estimateContractGas(args: { account: { address: Address }; address: Address; abi: Abi; functionName: string; args: readonly unknown[] }) {
        const data = encodeFunctionData({ abi: args.abi, functionName: args.functionName, args: args.args });
        estimate = BigInt(await anvil.publicClient.request({
          method: "eth_estimateGas" as never,
          params: [{ from: args.account?.address, to: args.address, data }, "latest", {}, { time: numberToHex(seedTime) }] as never,
        }));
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
