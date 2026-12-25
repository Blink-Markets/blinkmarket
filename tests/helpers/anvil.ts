import { spawn } from "node:child_process";
import { createServer } from "node:net";
import {
  deployProtocol,
  planProtocolDeployment,
} from "../../packages/adapters/src/protocol-deployer.ts";
import { presets } from "../../packages/schemas/src/index.ts";
import { readFile } from "node:fs/promises";
import { mintAssetCall } from "./shares.ts";
import { setTimeout as delay } from "node:timers/promises";
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  http,
  numberToHex,
  type Address,
  type Hex,
  type LocalAccount,
} from "viem";
import { mnemonicToAccount } from "viem/accounts";
// @ts-expect-error Plain JS tool resolver has no declaration file.
import { anvilStateFolder, foundryBinary } from "../../scripts/foundry.mjs";

// Public Anvil fixture mnemonic: never funded on a live network.
const mnemonic = "test test test test test test test test test test test junk";

export type Anvil = Awaited<ReturnType<typeof startAnvil>>;

/**
 * One entry for each node that is still up: it kills the node and discards its state. A process
 * that ends without `stop` (it exits, dies of an uncaught error or is signalled) runs them all on
 * its way out. Nothing runs in a process that is killed with SIGKILL.
 */
const up = new Set<() => void>();
const discardAll = () => {
  for (const discard of up) discard();
};
const SIGNALS = ["SIGHUP", "SIGINT", "SIGTERM"] as const;
const onSignal = (signal: NodeJS.Signals) => {
  // Another listener means the process shuts itself down, and that stops its nodes.
  if (process.listenerCount(signal) > 1) return;
  discardAll();
  for (const each of SIGNALS) process.off(each, onSignal);
  process.kill(process.pid, signal);
};
function watch(discard: () => void) {
  if (up.size === 0) {
    process.on("exit", discardAll);
    // First in line: a listener added with `once` is still counted when this one runs.
    for (const signal of SIGNALS) process.prependListener(signal, onSignal);
  }
  up.add(discard);
}
function unwatch(discard: () => void) {
  if (!up.delete(discard) || up.size > 0) return;
  process.off("exit", discardAll);
  for (const signal of SIGNALS) process.off(signal, onSignal);
}

export async function startAnvil(
  options: {
    chainId?: number;
    baseFee?: bigint;
    receiptTimeoutMs?: number;
    accountCount?: number;
  } = {},
) {
  const chainId = options.chainId ?? 84532;
  // Reserve an OS-selected loopback port; this helper only ever connects to its own Anvil.
  const probe = createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>((r, j) => probe.close((e) => (e ? j(e) : r())));
  const binary = foundryBinary("anvil");
  const state = anvilStateFolder();
  const node = spawn(
    binary,
    [
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--chain-id",
      String(chainId),
      // One more than the named ones: the deployer.
      "--accounts",
      String((options.accountCount ?? 10) + 1),
      ...(options.baseFee === undefined
        ? []
        : ["--base-fee", String(options.baseFee), "--gas-price", "1"]),
      "--silent",
      ...state.args,
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  let nodeError = "";
  node.stderr.on("data", (d) => {
    nodeError += String(d);
  });
  node.on("error", (e) => {
    nodeError = e.message;
  });
  const discard = () => {
    node.kill("SIGKILL");
    state.discard();
  };
  watch(discard);
  let stopping: Promise<void> | undefined;
  const stop = () =>
    (stopping ??= (async () => {
      if (node.exitCode === null && node.signalCode === null) {
        const exited = new Promise<void>((r) => node.once("exit", () => r()));
        node.kill("SIGTERM");
        const timer = setTimeout(() => node.kill("SIGKILL"), 3000);
        await exited;
        clearTimeout(timer);
      }
      state.discard();
      unwatch(discard);
    })());
  const url = "http://127.0.0.1:" + port;
  const chain = defineChain({
    id: chainId,
    name: "Blink local Anvil",
    nativeCurrency: { name: "Test Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [url] } },
  });
  const publicClient = createPublicClient({
    chain,
    transport: http(url, { retryCount: 0 }),
    pollingInterval: 10,
    // Snapshot/revert tests must never read a cached head.
    cacheTime: 0,
  });
  const { receiptTimeoutMs } = options;
  if (receiptTimeoutMs !== undefined) {
    // viem polls a missing receipt for 3 minutes and swallows every error meanwhile, which
    // would keep an abandoned run's process alive after its Anvil is gone. Anvil automines:
    // a receipt that is not there within seconds never will be.
    const waitForReceipt = publicClient.waitForTransactionReceipt;
    publicClient.waitForTransactionReceipt = (args) =>
      waitForReceipt({ timeout: receiptTimeoutMs, ...args });
  }
  try {
    let ready = false;
    for (let i = 0; i < 100 && !ready; ++i) {
      if (node.exitCode !== null || nodeError)
        throw new Error(nodeError || "Anvil exited");
      try {
        ready = (await publicClient.getChainId()) === chainId;
      } catch {
        await delay(50);
      }
    }
    if (!ready) throw new Error("Local Anvil startup timeout");
  } catch (error) {
    await stop();
    throw error;
  }
  const account = (addressIndex: number) =>
    mnemonicToAccount(mnemonic, { addressIndex });
  const accounts = {
    admin: account(0),
    maker: account(1),
    proposer: account(2),
    challenger: account(3),
    arbiter: account(4),
    minter: account(5),
    taker: account(6),
    taker2: account(7),
    keeper: account(8),
    trader: account(9),
    ...Object.fromEntries(Array.from({ length: Math.max(0, (options.accountCount ?? 10) - 10) }, (_, i) => [`agent${i + 10}`, account(i + 10)])),
  };
  return {
    url,
    chainId,
    publicClient,
    accounts,
    /**
     * The account that deploys and mints the test asset. No actor of a test is this account: an agent refuses a
     * new state for a wallet that has already sent transactions.
     */
    deployer: account(options.accountCount ?? 10),
    /** The funded account at `addressIndex`, also beyond the ten named ones when `accountCount` asks for more. */
    account,
    wallet: (account: LocalAccount) =>
      createWalletClient({ account, chain, transport: http(url) }),
    async snapshot() {
      return (await publicClient.request({
        method: "evm_snapshot" as never,
      })) as unknown as string;
    },
    async revert(id: string) {
      const reverted = await publicClient.request({
        method: "evm_revert" as never,
        params: [id] as never,
      });
      if (reverted !== true) throw new Error("ANVIL_REVERT_FAILED: " + id);
    },
    async mine(blocks = 1) {
      await publicClient.request({
        method: "anvil_mine" as never,
        params: [numberToHex(blocks)] as never,
      });
    },
    // Applies to the next mined block only; the caller mines (or sends a transaction).
    async setNextTimestamp(seconds: bigint) {
      await publicClient.request({
        method: "evm_setNextBlockTimestamp" as never,
        params: [numberToHex(seconds)] as never,
      });
    },
    stop,
  };
}

/**
 * Deploys MockUSDC, the asset of a local vault, and mints TEST_ASSET_BALANCE of it to the deployer, which pays
 * the vault's seed and reserve, and to `holders`. Returns its address.
 */
export async function deployTestAsset(anvil: Anvil, holders: readonly Address[] = []): Promise<Address> {
  const artifact = JSON.parse(
    await readFile(new URL("../../contracts/artifacts/MockUSDC.json", import.meta.url), "utf8"),
  ) as { abi: []; bytecode: Hex };
  const wallet = anvil.wallet(anvil.deployer);
  const confirmed = async (hash: Hex) => {
    const receipt = await anvil.publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error("TEST_ASSET_TRANSACTION_REVERTED: " + hash);
    return receipt;
  };
  const { contractAddress } = await confirmed(await wallet.deployContract(artifact));
  const asset = contractAddress!;
  for (const holder of [anvil.deployer.address, ...holders]) {
    const [address, abi, functionName, args] = mintAssetCall(asset, holder);
    await confirmed(await wallet.writeContract({ address: address as Address, abi, functionName, args }));
  }
  return asset;
}

export async function deployAlphaProtocol(anvil: Anvil) {
  const asset = await deployTestAsset(anvil);
  const wallet = anvil.wallet(anvil.deployer);
  const plan = await planProtocolDeployment({
    deployer: anvil.deployer.address,
    nonce: await anvil.publicClient.getTransactionCount({
      address: anvil.deployer.address,
    }),
    params: presets.alpha,
    treasury: anvil.accounts.keeper.address,
    asset,
  });
  return deployProtocol(wallet, anvil.publicClient, plan, {
    deploymentId: "local-protocol",
    releaseCommit: "0".repeat(40),
  });
}
