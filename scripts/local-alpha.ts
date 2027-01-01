import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { erc20Abi, type Abi, type Address, type Hex, type LocalAccount } from "viem";
import { collateralOf, createBlinkClient } from "../packages/client/src/index.ts";
import { protocolAbi as typedAbi, type ProtocolContractName } from "../packages/adapters/src/protocol-abi.ts";
import type { WindowSchedule } from "../packages/domain/src/forecast-windows.ts";
import {
  ALPHA_FORECAST_SCHEDULE,
  runCleanup,
  startAlphaPlatform,
  waitFor,
  type PlatformName,
  type PlatformProcess,
} from "./alpha/platform.ts";
import { mintSharesCalls } from "../tests/helpers/shares.ts";

// What used to live here stays importable from here.
export { ALPHA_FORECAST_SCHEDULE, runCleanup, waitFor, type PlatformName, type PlatformProcess };

/**
 * The infrastructure-only local alpha (P2 spec 2.1.3). It starts what the platform consists of and
 * nothing else: Anvil (chain 84532), the alpha protocol generation registered in a fresh PostgreSQL
 * database, and the real API, indexer and worker as separate processes. Those three get an explicit
 * environment (never the caller's), without any key, and `assertNoRoleKeys` is applied to each one
 * before it starts. The agents that exercise the protocol are the caller's: they hold Anvil's public
 * test keys inside their own process and reach the platform only through the public API,
 * `@blink/client` and the contracts. The platform itself is `startAlphaPlatform` in
 * `scripts/alpha/platform.ts` (this module starts its postgres backend and adds the helpers the
 * P2 scenario uses); P3's `pnpm alpha:autonomous` is built on that function.
 *
 * Time. The platform business clock is the database clock and the chain clock is Anvil's, and both
 * follow the wall clock: the alpha protocol periods (60 s windows) are short enough to wait out in
 * real time. A heartbeat mines one block per second so the chain head stays fresh for the indexer's
 * 30 second lag gate while Anvil would otherwise sit idle. The platform itself sets neither the clock
 * offset (`blink.test_clock_offset_seconds`, which the API and the worker refuse at startup) nor a
 * chain timestamp, and a scenario waits for chain time with `waitForChainTime`. The one exception a
 * caller may make is to jump the chain clock forward (`anvil.setNextTimestamp`), once, as
 * tests/alpha/web-live does to skip a market's creation window, or several times, as
 * tests/alpha/local-alpha.test.ts does for `openAt`, `closeAt` and the challenge end. The jumps add
 * up. After each one the index counts as stale until it holds a block of the new time, because the
 * lag gate compares the head's timestamp with the indexed block's (the age of a sync compares two
 * database times), so a caller waits for that before it uses the API. The database clock is never
 * moved, and forecast windows open and close on it. The chain stays ahead of that clock afterwards,
 * so a caller that compares a chain time with a database time has to allow for the jumps.
 */

export const protocolAbi = typedAbi as unknown as Record<ProtocolContractName, Abi>;
export const ROLE = {
  CREATOR: 0,
  MAKER: 1,
  TRADER: 2,
  PROPOSER: 4,
  CHALLENGER: 5,
  JUROR: 6,
} as const;

/** By number, not by position: number 3 is retired. */
const roleNameOf = (role: number) => (Object.keys(ROLE) as (keyof typeof ROLE)[]).find((name) => ROLE[name] === role)!;

/**
 * Waits until the index shows `address` registered with every role in `roles`. The index counts as
 * fresh while it lags by up to 30 s, so it can show the registration before the `joinRole` that
 * followed it; a role-gated route called in between refuses with 403 ROLE_REQUIRED.
 */
export async function waitForIndexedRoles(
  client: {
    getAccount(ref: { address: string }): Promise<{
      registered: boolean;
      index: { stale: boolean };
      roles: Record<string, { hasRole: boolean }>;
    }>;
  },
  address: string,
  roles: readonly number[],
  options: { timeoutMs?: number; everyMs?: number } = {},
) {
  const names = roles.map(roleNameOf);
  await waitFor(
    "indexed registration" + (names.length ? " and roles " + names.join(", ") : "") + " of " + address.toLowerCase(),
    async () => {
      const account = await client.getAccount({ address: address.toLowerCase() });
      return (
        account.registered &&
        !account.index.stale &&
        names.every((name) => account.roles[name]?.hasRole === true)
      );
    },
    options.timeoutMs,
    options.everyMs,
  );
}

export async function startLocalAlpha(
  options: {
    adminUrl?: string;
    forecastSchedule?: WindowSchedule;
    accountCount?: number;
    corsOrigins?: readonly string[];
  } = {},
) {
  const platform = await startAlphaPlatform({ backend: "postgres", ...options });
  const { anvil, deployment, apiUrl } = platform;
  const write = async (
    who: LocalAccount,
    address: string,
    abi: Abi,
    functionName: string,
    args: readonly unknown[] = [],
  ) => {
    const receipt = await anvil.publicClient.waitForTransactionReceipt({
      hash: await anvil.wallet(who).writeContract({
        address: address as Hex,
        abi,
        functionName,
        args,
        gas: 5_000_000n,
      }),
    });
    if (receipt.status !== "success") throw new Error(functionName + " reverted");
    return receipt;
  };
  const markets = deployment.generation.markets as Hex;
  /** The roles each EOA has joined on chain, which `apiKeyFor` waits to see in the index. */
  const joinedRoles = new Map<string, Set<number>>();
  const joined = (address: string, role: number) =>
    joinedRoles.set(address.toLowerCase(), (joinedRoles.get(address.toLowerCase()) ?? new Set()).add(role));
  /**
   * The calls an account makes to join the protocol as `role`, sent by the account itself (`holder`): a mint of
   * the test asset, that asset turned into vault shares, approvals of the shares, register and the role stake.
   */
  const onboardingCalls = (role: number | null, holder: Address) => {
    const { generation, params } = deployment;
    const vault = collateralOf(deployment).address;
    const calls: [string, Abi, string, readonly unknown[]][] = [
      ...mintSharesCalls(deployment, holder),
      ...[generation.registry, markets, generation.resolution].map(
        (spender): [string, Abi, string, readonly unknown[]] => [
          vault,
          erc20Abi as Abi,
          "approve",
          [spender, 2n ** 256n - 1n],
        ],
      ),
      [generation.registry, protocolAbi.registry, "register", []],
    ];
    if (role !== null)
      calls.push([generation.registry, protocolAbi.registry, "joinRole", [role, BigInt(params.minRoleStake)]]);
    return calls;
  };

  return {
    anvil,
    deployment,
    accounts: platform.accounts,
    apiUrl,
    indexerUrl: platform.indexerUrl,
    workerUrl: platform.workerUrl,
    platform: platform.processes,
    markets,
    /** A login of the indexer role, for verifying the index against the journal. */
    indexerPool: platform.indexerPool,
    logReader: platform.logReader,
    failureLogs: platform.failureLogs,
    write,
    read: <T = unknown>(address: string, abi: Abi, functionName: string, args: readonly unknown[] = []) =>
      anvil.publicClient.readContract({ address: address as Hex, abi, functionName, args } as never) as Promise<T>,
    /** Latest block timestamp. */
    chainNow: async () => (await anvil.publicClient.getBlock()).timestamp,
    /** Blocks keep coming (heartbeat), so this is a condition wait, not a sleep of a guessed length. */
    async waitForChainTime(seconds: bigint, timeoutMs = 300_000) {
      await waitFor(
        "chain time " + seconds,
        async () => (await anvil.publicClient.getBlock()).timestamp >= seconds,
        timeoutMs,
        250,
      );
    },
    onboardingCalls,
    /** An EOA joins the protocol; further roles need `joinRole` only. */
    async onboard(who: LocalAccount, role: number | null) {
      for (const [address, abi, fn, args] of onboardingCalls(role, who.address))
        await write(who, address, abi, fn, args);
      if (role !== null) joined(who.address, role);
    },
    /** An onboarded EOA takes a further role. */
    async joinRole(who: LocalAccount, role: number) {
      await write(who, deployment.generation.registry, protocolAbi.registry, "joinRole", [
        role,
        BigInt(deployment.params.minRoleStake),
      ]);
      joined(who.address, role);
    },
    /**
     * An API key by wallet proof, the way an agent gets one. It first waits until the index shows the
     * account registered with every role it joined through `onboard` and `joinRole`, plus `roles` for
     * an address that joined by other means (a contract wallet): the role-gated routes read the index,
     * which can lag behind the chain, and refuse with ROLE_REQUIRED until it has the role. A challenge
     * is rate limited per address, so it is requested once.
     */
    async apiKeyFor(
      signer: LocalAccount,
      address: string = signer.address,
      roles: readonly number[] = [],
    ) {
      const client = createBlinkClient(apiUrl);
      await waitForIndexedRoles(client, address, [
        ...new Set([...(joinedRoles.get(address.toLowerCase()) ?? []), ...roles]),
      ]);
      const challenge = await client.createWalletChallenge({
        address: address.toLowerCase(),
        action: "issue",
      });
      const issued = await client.verifyWallet({
        challengeId: challenge.challengeId,
        signature: await signer.signMessage({ message: challenge.message }),
      });
      if (!("apiKey" in issued)) throw new Error("NO_API_KEY");
      return issued.apiKey;
    },
    /** The real environments of the running processes (Linux only), to prove no key got in. */
    async liveEnvironment(name: PlatformName): Promise<Record<string, string> | null> {
      const raw = await readFile(`/proc/${platform.processes[name].pid}/environ`, "utf8").catch(() => null);
      if (raw === null) return null;
      return Object.fromEntries(
        raw
          .split("\0")
          .filter(Boolean)
          .map((entry) => {
            const at = entry.indexOf("=");
            return [entry.slice(0, at), entry.slice(at + 1)];
          }),
      );
    },
    stop: platform.stop,
  };
}
export type LocalAlpha = Awaited<ReturnType<typeof startLocalAlpha>>;

// `node --import tsx scripts/local-alpha.ts` keeps the stack up for manual use until interrupted.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const alpha = await startLocalAlpha();
  console.log(
    JSON.stringify({ api: alpha.apiUrl, indexer: alpha.indexerUrl, worker: alpha.workerUrl, rpc: alpha.anvil.url }),
  );
  await new Promise<void>((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
  await alpha.stop();
}
