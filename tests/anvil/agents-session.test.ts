import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createWalletClient, custom, erc20Abi, http, maxUint256, parseAbi, type Abi, type Address } from "viem";
import { agentAbi, collateralOf } from "../../packages/client/src/index.ts";
import { loadProtocolArtifacts } from "../../packages/adapters/src/protocol-deployer.ts";
import type { AgentContext } from "../../examples/agents/src/lib/env.ts";
import { send } from "../../examples/agents/src/lib/session.ts";
import { deployAlphaProtocol, startAnvil } from "../helpers/anvil.ts";
import { claimAsSharesCalls } from "../helpers/shares.ts";

test("send funds a faucet checkpoint append when estimation and mining cross a second", { timeout: 30_000 }, async () => {
  const anvil = await startAnvil();
  try {
    const { BlinkFaucet: faucet } = await loadProtocolArtifacts();
    const deployed = await anvil.publicClient.waitForTransactionReceipt({
      hash: await anvil.wallet(anvil.accounts.admin).deployContract({ abi: faucet.abi, bytecode: faucet.bytecode }),
    });
    assert.equal(deployed.status, "success");
    const request = { address: deployed.contractAddress as Address, abi: agentAbi.faucet, functionName: "claim" } as const;
    // Start near a wall-clock second's beginning so the seed and estimate share its checkpoint.
    await delay(1000 - Date.now() % 1000 + 20);
    const seeded = await anvil.publicClient.waitForTransactionReceipt({
      hash: await anvil.wallet(anvil.accounts.maker).writeContract({ ...request, gas: 300_000n }),
    });
    assert.equal(seeded.status, "success");
    const account = anvil.accounts.taker;
    const estimate = await anvil.publicClient.estimateContractGas({ ...request, account });
    assert.ok(estimate < 145_631n, `expected the checkpoint-update estimate, got ${estimate}`);
    // Delay only the signed transaction's submission: viem's real gas estimation still runs.
    const walletClient = createWalletClient({ account, chain: anvil.publicClient.chain, transport: custom({
      async request(args) {
        if (args.method === "eth_sendRawTransaction") await delay(1200);
        return anvil.publicClient.request(args as never);
      },
    }) });
    const receipt = await send({ account, publicClient: anvil.publicClient, walletClient } as unknown as AgentContext, "FAUCET_CLAIM", request);
    const seedBlock = await anvil.publicClient.getBlock({ blockHash: seeded.blockHash });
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
    assert.equal((await anvil.publicClient.waitForTransactionReceipt({ hash: notifyHash })).status, "success");
    const before = (await anvil.publicClient.readContract({ address: busd, abi: erc20Abi, functionName: "balanceOf", args: [juror.address] })) as bigint;

    // The estimate sees the stream a moment after it started: nothing is owed yet. Right after it
    // returns, the next block is moved an hour on, where the payout is above zero.
    let estimate = 0n;
    let jumpTo = 0n;
    const publicClient = {
      ...anvil.publicClient,
      async estimateContractGas(args: never) {
        estimate = await anvil.publicClient.estimateContractGas(args);
        jumpTo = (await anvil.publicClient.getBlock()).timestamp + 3600n;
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
