import assert from "node:assert/strict";
import { test } from "node:test";
import { erc20Abi, keccak256, toBytes, type Abi, type Hex, type LocalAccount } from "viem";
import { ROLE, templateIdFor } from "../../packages/client/src/index.ts";
import { collateralOf, presets } from "../../packages/schemas/src/index.ts";
import { protocolAbi as typedAbi, type ProtocolContractName } from "../../packages/adapters/src/protocol-abi.ts";
import { deployAlphaProtocol, startAnvil } from "../helpers/anvil.ts";
import { claimAsSharesCalls } from "../helpers/shares.ts";

const abis = typedAbi as unknown as Record<ProtocolContractName, Abi>;
const WAD = 10n ** 18n;

// Four accounts stake the faucet's whole token grant: 4,000 tokens, priced at one share each until stage 2. The jurors'
// attack cost is a tenth of that and the security multiple is 2, so the open payouts stay within 200 shares (O-34).
test(
  "a juror stake of 4,000 tokens leaves room for exactly 200 open pairs, and the 201st reverts SecurityBoundExceeded",
  { timeout: 300_000 },
  async () => {
    const anvil = await startAnvil({ accountCount: 24 });
    try {
      const d = await deployAlphaProtocol(anvil);
      const params = presets.alpha;
      const markets = d.generation.markets;
      const vault = collateralOf(d).address;
      const write = async (who: LocalAccount, address: string, abi: Abi, functionName: string, args: readonly unknown[] = []) => {
        const receipt = await anvil.publicClient.waitForTransactionReceipt({
          hash: await anvil.wallet(who).writeContract({ address: address as Hex, abi, functionName, args, gas: 5_000_000n }),
        });
        if (receipt.status !== "success") throw new Error(functionName + " reverted");
      };
      const approveAll = async (who: LocalAccount) => {
        for (const spender of [d.generation.registry, markets]) await write(who, vault, erc20Abi as Abi, "approve", [spender, 2n ** 256n - 1n]);
      };

      for (const juror of [10, 11, 12, 13].map(anvil.account)) {
        for (const [address, abi, fn, args] of claimAsSharesCalls(d, juror.address)) await write(juror, address, abi, fn, args);
        await approveAll(juror);
        await write(juror, d.generation.registry, abis.registry, "register");
        await write(juror, d.shared.token, erc20Abi as Abi, "approve", [d.generation.jurors, 1000n * WAD]);
        await write(juror, d.generation.jurors, abis.jurors, "stake", [1000n * WAD]);
      }
      const attackCost = await anvil.publicClient.readContract({
        address: d.generation.jurors as Hex,
        abi: abis.jurors,
        functionName: "attackCostMicros",
      });
      assert.equal(attackCost, 400n * WAD);

      const parserHash = keccak256(toBytes("security-room-parser"));
      await write(anvil.accounts.admin, markets, abis.markets, "registerTemplate", [0, parserHash, "ipfs://template"]);
      const templateId = templateIdFor(0, parserHash, "ipfs://template");

      // A creator at the minimum stake may open 25 pairs, so eight of them fill the room of 200 and a ninth finds none.
      const request = async (maxPairs: bigint, label: string) => {
        const now = (await anvil.publicClient.getBlock()).timestamp;
        return [
          {
            templateId,
            specHash: keccak256(toBytes("security-room-" + label)),
            specURI: "ipfs://spec",
            replay: false,
            closeAt: now + 600n,
            proposalDeadline: now + 700n,
            hardDeadline: now + 1200n,
            maxPairs,
          },
        ];
      };
      const create = async (creator: LocalAccount, maxPairs: bigint, label: string) =>
        write(creator, markets, abis.markets, "createMarket", await request(maxPairs, label));
      // A revert, by name: the call is simulated, so nothing is mined.
      const refused = async (creator: LocalAccount, maxPairs: bigint, label: string) =>
        anvil.publicClient.simulateContract({
          account: creator,
          address: markets as Hex,
          abi: abis.markets,
          functionName: "createMarket",
          args: [(await request(maxPairs, label))[0]],
        } as never);
      const creators = Array.from({ length: 9 }, (_, i) => anvil.account(14 + i));
      for (const creator of creators) {
        for (const [address, abi, fn, args] of claimAsSharesCalls(d, creator.address)) await write(creator, address, abi, fn, args);
        await approveAll(creator);
        await write(creator, d.generation.registry, abis.registry, "register");
        await write(creator, d.generation.registry, abis.registry, "joinRole", [ROLE.CREATOR, BigInt(params.minRoleStake)]);
      }
      // The creator's own limit: 5 times its stake of 5 shares.
      await assert.rejects(refused(creators[0]!, 26n, "26th"), /CreatorLimitExceeded/);
      for (const [i, creator] of creators.slice(0, 8).entries()) await create(creator, 25n, "fill-" + i);
      assert.equal(
        await anvil.publicClient.readContract({ address: markets as Hex, abi: abis.markets, functionName: "openPayoutTotal" }),
        200n * WAD,
        "200 pairs are open",
      );
      await assert.rejects(refused(creators[8]!, 1n, "201st"), /SecurityBoundExceeded/);
    } finally {
      await anvil.stop();
    }
  },
);
