import assert from "node:assert/strict";
import { test } from "node:test";
import { erc20Abi, parseAbi, parseEventLogs, type Address } from "viem";
import { collateralOf } from "../../packages/client/src/index.ts";
import { ensureShares } from "../../examples/agents/src/lib/session.ts";
import type { AgentContext } from "../../examples/agents/src/lib/env.ts";
import { deployAlphaProtocol, startAnvil } from "../helpers/anvil.ts";
import { protocolAbi, quoteStruct, startRfqStack } from "../helpers/rfq-stack.ts";
import { mintAssetCall } from "../helpers/shares.ts";

const WAD = 10n ** 18n;
const vaultAbi = parseAbi([
  "function redeem(uint256 shares, address receiver, address owner) returns (uint256)",
  "function convertToAssets(uint256 shares) view returns (uint256)",
  "function decimals() view returns (uint8)",
  "event Withdraw(address indexed sender, address indexed receiver, address indexed owner, uint256 assets, uint256 shares)",
]);

test(
  "an account turns the asset into shares, buys one outcome share at 43% for exactly 0.4343 shares, and ends with the asset",
  { timeout: 300_000 },
  async () => {
    const stack = await startRfqStack();
    try {
      const { accounts } = stack.anvil;
      const { asset, address: vault, unit } = collateralOf(stack.d) as { asset: string; address: string; unit: bigint };
      assert.equal(unit, WAD);
      const balance = (token: string, who: Address) => stack.read<bigint>(token, erc20Abi, "balanceOf", [who]);
      await stack.onboard("admin", 0);
      await stack.onboard("maker", 1);
      await stack.onboard("taker", 2);
      await stack.onboard("proposer", 4);
      await stack.depositMaker("maker", 10n * WAD);
      await stack.stakeJurors();
      const market = await stack.createOpenMarket();
      // The taker's onboarding minted the asset and deposited all of it: it holds shares, no asset.
      assert.equal(await balance(asset, accounts.taker.address), 0n);
      const before = await balance(vault, accounts.taker.address);
      assert.ok(before > 900n * WAD, "1,000 of the asset became about 1,000 shares, less the fee and the stake");

      const quote = await stack.quoteFor(market, accounts.maker.address, accounts.taker.address, {
        priceBps: "4300",
        quantity: "1",
      });
      const signature = await stack.sign(accounts.maker, quote);
      // One outcome share at 43% costs 0.43 shares, plus the 1% fee on that.
      await stack.write(accounts.taker, vault, erc20Abi, "approve", [stack.markets, 434_300_000_000_000_000n]);
      await stack.write(accounts.taker, stack.markets, protocolAbi.markets, "fillQuote", [quoteStruct(quote), signature]);
      assert.equal(before - (await balance(vault, accounts.taker.address)), 434_300_000_000_000_000n);

      // The market settles YES, the position pays one whole share, and the shares redeem to the asset.
      await stack.resolve(market);
      await stack.write(accounts.taker, stack.markets, protocolAbi.markets, "redeem", [market.marketId]);
      assert.equal(
        (await balance(vault, accounts.taker.address)) - (before - 434_300_000_000_000_000n),
        WAD,
        "the winning position pays exactly one share",
      );
      const shares = await balance(vault, accounts.taker.address);
      // A minute passes first, so that a price read at any other time than the redeeming block's is off.
      await stack.anvil.setNextTimestamp((await stack.anvil.publicClient.getBlock()).timestamp + 60n);
      const redeemed = await stack.write(accounts.taker, vault, vaultAbi, "redeem", [shares, accounts.taker.address, accounts.taker.address]);
      assert.equal(await balance(vault, accounts.taker.address), 0n);
      // The price rises each second: what the shares were worth on the state before that block, at its time.
      const { timestamp } = await stack.anvil.publicClient.getBlock({ blockNumber: redeemed.blockNumber });
      const owed = await stack.anvil.publicClient.readContract({
        address: vault as Address,
        abi: vaultAbi,
        functionName: "convertToAssets",
        args: [shares],
        blockNumber: redeemed.blockNumber - 1n,
        blockOverrides: { time: timestamp },
      });
      // The taker held no asset, so its balance is what the redemption moved: the amount the vault's event states.
      const assets = await balance(asset, accounts.taker.address);
      const [withdrawn] = parseEventLogs({ abi: vaultAbi, eventName: "Withdraw", logs: redeemed.logs });
      assert.equal(assets, withdrawn!.args.assets);
      assert.equal(assets, owed);
      assert.ok(assets > 900n * 10n ** 6n, "about a thousand of the asset");
    } finally {
      await stack.close();
    }
  },
);

test("ensureShares deposits the asset of an agent that holds no shares, does nothing for one that has enough, and stops one that has neither", async () => {
  const anvil = await startAnvil();
  try {
    const d = await deployAlphaProtocol(anvil);
    const { asset, address: vault } = collateralOf(d) as { asset: string; address: string };
    const events: string[] = [];
    const agent = (who: keyof typeof anvil.accounts) =>
      ({
        account: anvil.accounts[who],
        deployment: d,
        publicClient: anvil.publicClient,
        walletClient: anvil.wallet(anvil.accounts[who]),
        log: Object.assign((event: string) => void events.push(event), { redact: () => undefined }),
      }) as unknown as AgentContext;
    const balance = (token: string, who: keyof typeof anvil.accounts) =>
      anvil.publicClient.readContract({ address: token as Address, abi: erc20Abi, functionName: "balanceOf", args: [anvil.accounts[who].address] });
    // The maker holds the asset and no shares.
    const maker = agent("maker");
    const [at, abi, functionName, args] = mintAssetCall(asset, anvil.accounts.maker.address);
    await anvil.publicClient.waitForTransactionReceipt({
      hash: await anvil.wallet(anvil.accounts.maker).writeContract({ address: at as Address, abi, functionName, args }),
    });
    assert.equal(await balance(asset, "maker"), 1_000n * 10n ** 6n);
    assert.equal(await balance(vault, "maker"), 0n);
    events.length = 0;
    await ensureShares(maker, 10n * WAD);
    assert.deepEqual(events, ["shares_deposited"]);
    assert.equal(await balance(asset, "maker"), 0n);
    // The vault's price is above one within seconds, so there are slightly fewer than 1,000 shares per 1,000 bUSD.
    const shares = (await balance(vault, "maker")) as bigint;
    assert.ok(shares > 990n * WAD && shares <= 1_000n * WAD, String(shares));

    // With enough shares it does nothing.
    events.length = 0;
    await ensureShares(maker, 10n * WAD);
    assert.deepEqual(events, []);
    assert.equal((await balance(vault, "maker")) as bigint, shares);

    // An agent with nothing stops and sends nothing.
    const taker = agent("taker");
    events.length = 0;
    await assert.rejects(ensureShares(taker, 10n * WAD), /INSUFFICIENT_FUNDS/);
    assert.deepEqual(events, ["insufficient_funds"]);
    assert.equal(await anvil.publicClient.getTransactionCount({ address: anvil.accounts.taker.address }), 0);
  } finally {
    await anvil.stop();
  }
});

test("the vault the helper deploys has 18 decimals and the 6-decimal test USDC as its asset", async () => {
  const anvil = await startAnvil();
  try {
    const d = await deployAlphaProtocol(anvil);
    const { address: vault } = collateralOf(d);
    assert.equal(await anvil.publicClient.readContract({ address: vault as Address, abi: vaultAbi, functionName: "decimals" }), 18);
    assert.equal(
      (await anvil.publicClient.readContract({ address: vault as Address, abi: parseAbi(["function asset() view returns (address)"]), functionName: "asset" })).toLowerCase(),
      d.collateral.asset.toLowerCase(),
    );
    assert.equal(await anvil.publicClient.readContract({ address: d.collateral.asset as Address, abi: erc20Abi, functionName: "decimals" }), 6);
  } finally {
    await anvil.stop();
  }
});
