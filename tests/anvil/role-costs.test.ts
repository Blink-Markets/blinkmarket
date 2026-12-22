import assert from "node:assert/strict";
import { test } from "node:test";
import { erc20Abi, keccak256, parseAbi, toBytes, type Abi, type Address, type Hex, type LocalAccount } from "viem";
import { ROLE, templateIdFor } from "../../packages/client/src/index.ts";
import { collateralOf, presets, quoteTypes, type QuoteFields } from "../../packages/schemas/src/index.ts";
import { makerBalanceUnitsOf, traderQuantityOf } from "../../examples/agents/src/lib/sizes.ts";
import { deployAlphaProtocol, startAnvil } from "../helpers/anvil.ts";
import { protocolAbi, quoteStruct } from "../helpers/rfq-stack.ts";
import { mintSharesCalls, stakeSharesCalls, type Call } from "../helpers/shares.ts";

const WAD = 10n ** 18n;
/** Millionths of a share. */
const micro = (n: bigint) => (n * WAD) / 1_000_000n;
/** What one claim of Circle's faucet gives: 20 of the 6-decimal asset (O-34). */
const CLAIM = 20n * 10n ** 6n;
const assetAbi = parseAbi(["function mint(address to, uint256 amount)"]);
const vaultAbi = parseAbi(["function deposit(uint256 assets, address receiver) returns (uint256)"]);

// Every role but the juror joins with minRoleStake; the proposer and the challenger post their bonds on a market of
// 200 pairs, the largest that the 4,000 shares of the launch allow.
test(
  "from a balance of 20 of the asset each role gets from registration to its first action",
  { timeout: 300_000 },
  async () => {
    const anvil = await startAnvil({ accountCount: 24 });
    try {
      const d = await deployAlphaProtocol(anvil);
      const params = presets.alpha;
      const [registry, jurors, markets, resolution] = [d.generation.registry, d.generation.jurors, d.generation.markets, d.generation.resolution] as Address[];
      const { address: vault, asset } = collateralOf(d) as { address: Address; asset: Address };
      const write = async (who: LocalAccount, address: string, abi: Abi, functionName: string, args: readonly unknown[] = []) => {
        const receipt = await anvil.publicClient.waitForTransactionReceipt({
          hash: await anvil.wallet(who).writeContract({ address: address as Hex, abi, functionName, args, gas: 5_000_000n }),
        });
        if (receipt.status !== "success") throw new Error(functionName + " reverted");
        return receipt;
      };
      const run = async (who: LocalAccount, calls: Call[]) => {
        for (const [address, abi, fn, args] of calls) await write(who, address, abi, fn, args);
      };
      const held = (who: LocalAccount) =>
        anvil.publicClient.readContract({ address: vault, abi: erc20Abi, functionName: "balanceOf", args: [who.address] });
      const approveAll = async (who: LocalAccount) => {
        for (const spender of [registry!, markets!, resolution!]) await write(who, vault, erc20Abi as Abi, "approve", [spender, 2n ** 256n - 1n]);
      };
      const register = (who: LocalAccount) => write(who, registry!, protocolAbi.registry, "register");
      const join = (who: LocalAccount, role: number, stake = BigInt(params.minRoleStake)) =>
        write(who, registry!, protocolAbi.registry, "joinRole", [role, stake]);

      // The others' side of the market. Five jurors stake 900 shares each, 4,500 in all: room for the 200 pairs of
      // the large market next to the 25 pairs that the new creator opens.
      for (const index of [10, 11, 12, 13, 14]) {
        const juror = anvil.account(index);
        await run(juror, mintSharesCalls(d, juror.address));
        await approveAll(juror);
        await register(juror);
        await run(juror, stakeSharesCalls(d, 900n * WAD));
      }
      // A creator with 40 shares at stake may open 200 pairs.
      const sponsor = anvil.account(15);
      await run(sponsor, mintSharesCalls(d, sponsor.address));
      await approveAll(sponsor);
      await register(sponsor);
      await join(sponsor, ROLE.CREATOR, 40n * WAD);

      // The new agents: each holds what one claim buys and nothing else.
      const names = ["keeper", "forecaster", "creator", "maker", "trader", "proposer", "challenger", "juror"] as const;
      const who = Object.fromEntries(names.map((name, i) => [name, anvil.account(16 + i)])) as unknown as Record<(typeof names)[number], LocalAccount>;
      const start = {} as Record<(typeof names)[number], bigint>;
      for (const name of names) {
        const account = who[name];
        await write(account, asset, assetAbi, "mint", [account.address, CLAIM]);
        await write(account, asset, erc20Abi as Abi, "approve", [vault, CLAIM]);
        await write(account, vault, vaultAbi, "deposit", [CLAIM, account.address]);
        start[name] = await held(account);
        assert.ok(start[name] > 19n * WAD && start[name] <= 20n * WAD, `${name} starts with ${start[name]}`);
        await approveAll(account);
        await register(account);
      }
      const spent = async (name: (typeof names)[number]) => start[name] - (await held(who[name]));

      await join(who.forecaster, ROLE.FORECASTER);
      // The juror stakes the agents' default of 10 shares, before the dispute takes its snapshot.
      await run(who.juror, stakeSharesCalls(d, 10n * WAD));

      const parserHash = keccak256(toBytes("role-costs-parser"));
      await write(anvil.accounts.admin, markets!, protocolAbi.markets, "registerTemplate", [0, parserHash, "ipfs://template"]);
      const templateId = templateIdFor(0, parserHash, "ipfs://template");
      const create = async (creator: LocalAccount, maxPairs: bigint, closeIn: bigint) => {
        const now = (await anvil.publicClient.getBlock()).timestamp;
        const specHash = keccak256(toBytes("role-costs-" + maxPairs));
        await write(creator, markets!, protocolAbi.markets, "createMarket", [
          {
            templateId,
            specHash,
            specURI: "ipfs://spec",
            replay: false,
            closeAt: now + closeIn,
            proposalDeadline: now + closeIn + 100n,
            hardDeadline: now + closeIn + 600n,
            maxPairs,
          },
        ]);
        const id = (await anvil.publicClient.readContract({ address: markets!, abi: protocolAbi.markets, functionName: "nextMarketId" })) as bigint;
        const market = (await anvil.publicClient.readContract({ address: markets!, abi: protocolAbi.markets, functionName: "getMarket", args: [id - 1n] })) as {
          openAt: bigint;
          closeAt: bigint;
        };
        return { id: id - 1n, specHash, ...market };
      };
      await join(who.creator, ROLE.CREATOR);
      const own = await create(who.creator, 25n, 900n);
      const large = await create(sponsor, 200n, 300n);
      await anvil.setNextTimestamp(large.openAt);
      // The keeper's first action.
      await write(who.keeper, markets!, protocolAbi.markets, "open", [own.id]);
      await write(who.keeper, markets!, protocolAbi.markets, "open", [large.id]);

      await join(who.maker, ROLE.MAKER);
      await write(who.maker, markets!, protocolAbi.markets, "depositMaker", [makerBalanceUnitsOf(params) * WAD]);

      // The taker buys at the highest price a quote can name.
      await join(who.trader, ROLE.TAKER);
      const now = (await anvil.publicClient.getBlock()).timestamp;
      const quote: QuoteFields = {
        marketId: String(own.id),
        specHash: own.specHash,
        maker: who.maker.address.toLowerCase(),
        taker: who.trader.address.toLowerCase(),
        side: "0",
        quantity: String(traderQuantityOf(params)),
        priceBps: "9999",
        validAfter: String(now),
        expiresAt: String(now + 60n),
        nonce: "1",
        epoch: "0",
      };
      const signature = await who.maker.signTypedData({
        domain: { name: "Blink RFQ", version: "0.2", chainId: 84532, verifyingContract: markets! },
        types: quoteTypes,
        primaryType: "Quote",
        message: quoteStruct(quote),
      });
      await write(who.trader, markets!, protocolAbi.markets, "fillQuote", [quoteStruct(quote), signature]);

      await join(who.proposer, ROLE.PROPOSER);
      await join(who.challenger, ROLE.CHALLENGER);
      await anvil.setNextTimestamp(large.closeAt);
      await write(who.proposer, resolution!, protocolAbi.resolution, "propose", [large.id, 0, parserHash, "ipfs://evidence"]);
      const challenge = await write(who.challenger, resolution!, protocolAbi.resolution, "challengeResult", [large.id, 1, parserHash]);
      const [opened] = await anvil.publicClient.getContractEvents({
        address: resolution!,
        abi: protocolAbi.resolution,
        eventName: "DisputeOpened",
        fromBlock: challenge.blockNumber,
      });
      const disputeId = (opened as unknown as { args: { disputeId: bigint } }).args.disputeId;
      await write(who.juror, resolution!, protocolAbi.resolution, "commitVote", [disputeId, keccak256(toBytes("vote"))]);

      const costs = Object.fromEntries(await Promise.all(names.map(async (name) => [name, await spent(name)])));
      assert.deepEqual(costs, {
        keeper: micro(500_000n), // the registration fee
        forecaster: micro(5_500_000n), // the fee and the role stake
        creator: micro(6_850_000n), // and a bond of 1.25 on 25 pairs, and the keeper reward
        maker: micro(15_500_000n), // and a working balance of 10
        trader: micro(6_509_899n), // and one share at 99.99% with its 1% fee
        proposer: micro(15_500_000n), // and a bond of 10 on 200 pairs
        challenger: micro(15_500_000n),
        juror: micro(10_500_000n), // the fee and a juror stake of 10: no role stake
      });
      assert.equal(
        await anvil.publicClient.readContract({ address: jurors!, abi: protocolAbi.jurors, functionName: "slashableStake", args: [who.juror.address] }),
        10n * WAD,
      );
    } finally {
      await anvil.stop();
    }
  },
);
