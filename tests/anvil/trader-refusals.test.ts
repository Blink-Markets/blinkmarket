import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { bytesToHex, encodeFunctionData, erc20Abi, type Abi, type Hex } from "viem";
import { createContext } from "../../examples/agents/src/lib/env.ts";
import { createLogger } from "../../examples/agents/src/lib/log.ts";
import type { Model } from "../../examples/agents/src/lib/model.ts";
import { onboard } from "../../examples/agents/src/lib/session.ts";
import { MAX_FILL_GAS, createTrader } from "../../examples/agents/src/roles/trader.ts";
import { ROLE, collateralOf, createBlinkClient } from "../../packages/client/src/index.ts";
import { protocolAbi, startRfqStack } from "../helpers/rfq-stack.ts";
import { UNIT_18 } from "../helpers/units.ts";

const POLL_MS = 100;
/** A wallet that takes every signature after a loop of 77,000 turns, about 2,000,000 gas. */
const BURNING_WALLET: Hex = "0x62012cc85b6001900380600457631626ba7e60e01b5f5260205ff3";
/** A wallet that takes every signature once it has burned all but 4,096 of the gas it is given. */
const BURN_ALL_WALLET: Hex = "0x5b6110005a11600057631626ba7e60e01b5f5260205ff3";

test(
  "on a real chain the trader sends no fill above its gas ceiling, and nothing while its role is slashed or exiting",
  { timeout: 300_000 },
  async () => {
    const stack = await startRfqStack();
    const stateDir = await mkdtemp(join(tmpdir(), "blink-trader-refusals-"));
    let running = true;
    let bots: Promise<unknown> = Promise.resolve();
    try {
      const { anvil } = stack;
      const { accounts } = anvil;
      await stack.onboard("admin", ROLE.CREATOR);
      for (const maker of ["maker", "trader", "taker2"] as const) {
        await stack.onboard(maker, ROLE.MAKER);
        await stack.depositMaker(maker, 100n * UNIT_18);
      }
      await stack.stakeJurors();
      await stack.fundAsset("taker");
      await stack.sync();
      const market = await stack.createOpenMarket(600n, true, 10n);
      await stack.sync();
      const quoting = [
        { account: accounts.maker, priceBps: "3000", client: createBlinkClient(stack.apiUrl, await stack.keyFor(accounts.maker)) },
        { account: accounts.trader, priceBps: "3500", client: createBlinkClient(stack.apiUrl, await stack.keyFor(accounts.trader)) },
        { account: accounts.taker2, priceBps: "4000", client: createBlinkClient(stack.apiUrl, await stack.keyFor(accounts.taker2)) },
      ];
      const rpc = (method: string, params: unknown[]) => anvil.publicClient.request({ method: method as never, params: params as never });
      // The two cheaper makers' accounts now have code, as with an EIP-7702 delegation. The estimate of the first is a
      // number above the ceiling. The second leaves too little gas for the fill at any limit, so with the gas limit of
      // the target chain's node (16,777,216) the estimate is an error, not a number.
      await rpc("anvil_setCode", [accounts.maker.address, BURNING_WALLET]);
      await rpc("anvil_setCode", [accounts.trader.address, BURN_ALL_WALLET]);
      await rpc("evm_setBlockGasLimit", ["0x1000000"]);
      const answered = new Set<string>();
      bots = (async () => {
        while (running) {
          for (const { account, priceBps, client } of quoting)
            for (const rfq of (await client.listRfqs()).items) {
              if (answered.has(rfq.rfqId + account.address)) continue;
              answered.add(rfq.rfqId + account.address);
              // These makers only sell: nobody bids when the trader offers its shares.
              if (rfq.action === "SELL") continue;
              const quote = await stack.quoteFor(market, account.address, rfq.taker as Hex, {
                priceBps,
                quantity: rfq.quantity,
                side: rfq.side === "YES" ? "0" : "1",
              });
              await client.postQuote(rfq.rfqId, { quote, signature: await stack.sign(account, quote) });
            }
          await new Promise((r) => setTimeout(r, POLL_MS));
        }
      })();

      const model: Model = {
        questions: async () => [],
        fromSuggestion: async () => null,
        probabilityBps: async () => 7000,
        outcome: async () => null,
        creationObjection: async () => null,
        appeal: async () => false,
      };
      const key = bytesToHex(accounts.taker.getHdKey().privateKey!);
      const lines: { event: string; [field: string]: unknown }[] = [];
      const ctx = await createContext(
        { name: "trader", roles: ["trader"], apiUrl: stack.apiUrl, rpcUrl: anvil.url, key, worldPath: "", stateDir },
        {
          model,
          fetcher: async () => ({ status: "error", code: "NOT_IN_WORLD" }),
          log: createLogger("trader", [key], (line) => void lines.push(JSON.parse(line))),
          pollingIntervalMs: POLL_MS,
        },
      );
      await onboard(ctx);
      const trade = createTrader({ pollMs: POLL_MS, waitMs: { quotes: 20_000, receipt: 30_000, settle: 30_000, grace: 1_000 } });
      const events = (name: string) => lines.filter((l) => l.event === name);

      await trade(ctx); // joins TAKER; the index must show the role before an RFQ is accepted
      await stack.sync();
      if (events("filled").length === 0) await trade(ctx);
      assert.deepEqual(
        events("maker_set_aside").map((l) => [String(l.maker).toLowerCase(), l.reason]),
        [accounts.maker, accounts.trader].map((a) => [a.address.toLowerCase(), "FILL_GAS_TOO_HIGH"]),
      );
      assert.equal(events("fill_outcome_unknown").length, 0);
      assert.equal(events("filled").length, 1);
      const fill = await anvil.publicClient.getTransaction({ hash: events("filled")[0]!.txHash as Hex });
      assert.ok(fill.gas <= MAX_FILL_GAS);
      console.log(`first fill of a market: gasLimit=${fill.gas}`);

      // The trader has another market to trade. Its role is slashed below the minimum by the resolution contract,
      // topped up, and then given up: `joinRole` reverts in both states, and the trader sends nothing.
      await stack.createOpenMarket(600n, true, 10n);
      const { registry, resolution } = stack.d.generation as Record<"registry" | "resolution", Hex>;
      const joining = () =>
        anvil.publicClient.simulateContract({
          address: registry,
          abi: protocolAbi.registry,
          functionName: "joinRole",
          args: [ROLE.TAKER, BigInt(stack.d.params.minRoleStake)],
          account: accounts.taker.address,
        });
      const count = () => anvil.publicClient.getTransactionCount({ address: accounts.taker.address });
      const sendsNothing = async () => {
        await stack.sync();
        await assert.rejects(joining(), /RoleAlreadyJoined/);
        const before = await count();
        for (let i = 0; i < 3; i++) await trade(ctx);
        assert.equal(await count(), before);
      };
      await rpc("anvil_setBalance", [resolution, "0xde0b6b3a7640000"]);
      await rpc("anvil_impersonateAccount", [resolution]);
      const slash = await rpc("eth_sendTransaction", [
        {
          from: resolution,
          to: registry,
          data: encodeFunctionData({ abi: protocolAbi.registry, functionName: "slashRole", args: [accounts.taker.address, ROLE.TAKER] }),
        },
      ]);
      assert.equal((await anvil.publicClient.waitForTransactionReceipt({ hash: slash as Hex })).status, "success");
      await sendsNothing();
      await stack.write(accounts.taker, collateralOf(stack.d).address, erc20Abi as Abi, "approve", [registry, 2n ** 255n]);
      await stack.write(accounts.taker, registry, protocolAbi.registry, "addRoleStake", [ROLE.TAKER, BigInt(stack.d.params.minRoleStake)]);
      assert.equal(await stack.read(registry, protocolAbi.registry, "hasRole", [accounts.taker.address, ROLE.TAKER]), true);
      await stack.write(accounts.taker, registry, protocolAbi.registry, "requestRoleExit", [ROLE.TAKER]);
      await sendsNothing();
      assert.deepEqual(events("role_not_joinable").map((l) => l.code), ["ROLE_STAKE_TOO_LOW", "ROLE_EXITING"]);
    } finally {
      running = false;
      await bots.catch(() => undefined);
      await rm(stateDir, { recursive: true, force: true });
      await stack.close();
    }
  },
);
