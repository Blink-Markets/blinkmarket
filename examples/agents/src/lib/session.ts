import { BlinkApiError, ROLE, agentAbi, collateralOf, createBlinkClient, checkWalletChallenge, hasHouseContracts } from "@blink/client";
import type { Hex } from "viem";
import type { AgentContext, RoleName } from "./env.ts";

/** The registry role each role name joins. A keeper holds no role: finalizing is permissionless. */
export const ROLE_ID: Record<RoleName, number | null> = {
  creator: ROLE.CREATOR,
  maker: ROLE.MAKER,
  trader: ROLE.TAKER,
  forecaster: ROLE.FORECASTER,
  proposer: ROLE.PROPOSER,
  challenger: ROLE.CHALLENGER,
  juror: ROLE.JUROR,
  keeper: null,
};

/** Refusals of a wallet proof that pass: the index has not caught up, or the node did not check the signature. */
const KEY_RETRYABLE = ["NOT_REGISTERED", "INDEX_STALE", "SIGNATURE_CHECK_UNAVAILABLE"];
// Each refused round leaves a pending challenge for five minutes, and the platform allows a wallet five.
const KEY_ATTEMPTS = 5;
const KEY_PAUSE_MS = 1000;
const RECEIPT_TIMEOUT_MS = 180_000;
// An estimate in one second may mine in the next, appending a token supply checkpoint during a faucet claim.
const GAS_HEADROOM_PERCENT = 25n;
// claimRewards spends much more gas once block.timestamp moves far enough past lastUpdateTime for the
// juror's streamed payout to round above zero: that is the second the call adds the reward transfer and
// its cold writes. 25% of the cheaper estimate does not cover it. Measured on the anvil suite's stake,
// a same-second estimate of 39_706 later costs 136_529, and one of 64_776 later costs 119_429. The
// limit adds 120_000 on top of the percentage headroom, which covers both.
// A vault deposit books interest first. In the second of the last booking that writes nothing new; some seconds
// later it writes the carry, the reserve and the time of the booking. Measured: an estimate of 74_892 later
// costs 100_554, more than 25% above it. The limit adds 40_000, and the gas not used is refunded.
const EXTRA_GAS: Readonly<Record<string, bigint>> = { claimRewards: 120_000n, deposit: 40_000n };

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** An estimate plus the headroom every transaction is sent with. */
export const gasWithHeadroom = (estimate: bigint) => (estimate * (100n + GAS_HEADROOM_PERCENT) + 99n) / 100n;

/** Steps a caller can take around the broadcast of one transaction (see `send`). */
export type SendHooks = {
  /** Runs after the gas estimate succeeded and right before the broadcast; a throw stops the send. */
  beforeBroadcast?: () => Promise<void>;
  /** Runs when the node has accepted the transaction, before the wait for its receipt. */
  broadcast?: (hash: Hex) => Promise<void>;
};

/**
 * A transaction of this agent's wallet, waited for. Only a receipt that says `reverted` is a revert
 * (`<WHAT>_REVERTED`, a final refusal by the chain); any other status that is not `success` is an
 * answer this code does not understand (`<WHAT>_RECEIPT_UNKNOWN`), which a caller may retry.
 * The gas is estimated first: an estimate that reverts throws before anything is broadcast.
 */
export async function send(
  ctx: AgentContext,
  what: string,
  request: Parameters<AgentContext["walletClient"]["writeContract"]>[0],
  hooks: SendHooks = {},
) {
  const estimate = await ctx.publicClient.estimateContractGas({ ...request, account: ctx.account } as never);
  const extra = "functionName" in request ? (EXTRA_GAS[request.functionName] ?? 0n) : 0n;
  const gas = gasWithHeadroom(estimate) + extra;
  await hooks.beforeBroadcast?.();
  const hash = await ctx.walletClient.writeContract({ ...request, gas });
  await hooks.broadcast?.(hash);
  const receipt = await ctx.publicClient.waitForTransactionReceipt({
    hash,
    timeout: RECEIPT_TIMEOUT_MS,
  });
  if (receipt.status === "reverted") throw new Error(`${what}_REVERTED`);
  if (receipt.status !== "success") throw new Error(`${what}_RECEIPT_UNKNOWN`);
  return receipt;
}

const read = (ctx: AgentContext, request: Record<string, unknown>) =>
  ctx.publicClient.readContract(request as never) as Promise<never>;

/** The registry refuses to join this role (`RoleAlreadyJoined`), although the agent does not hold it. */
type Unjoinable = { code: "ROLE_EXITING" | "ROLE_STAKE_TOO_LOW"; stake: bigint };

/**
 * Whether the agent holds a role, can join it, or neither. `hasRole` alone does not tell the last two apart: it
 * also denies a role that is exiting or was slashed below the minimum, which the registry still has on record. Such
 * a role keeps a stake above zero (a slash takes a part of it, rounded down), and one never joined, or withdrawn,
 * has none (this holds while `roleSlashBps` is below 10,000, a whole stake). A stake that still reaches the minimum is one that is exiting; a smaller one was slashed, and may be
 * exiting as well.
 */
export async function roleState(ctx: AgentContext, role: number): Promise<"held" | "joinable" | Unjoinable> {
  const of = (functionName: "hasRole" | "roleStake") =>
    read(ctx, {
      address: ctx.deployment.generation.registry as Hex,
      abi: agentAbi.registry,
      functionName,
      args: [ctx.account.address, role],
    });
  if ((await of("hasRole")) as boolean) return "held";
  const stake = (await of("roleStake")) as bigint;
  if (stake === 0n) return "joinable";
  return { code: stake >= BigInt(ctx.deployment.params.minRoleStake) ? "ROLE_EXITING" : "ROLE_STAKE_TOO_LOW", stake };
}

/**
 * Makes sure the agent holds `needed` base units of the deployment's collateral. A deployment that counts in
 * a vault's shares: when the agent is short of shares, it claims from the faucet if it is also short of the
 * asset that would buy them, then deposits its whole asset balance (the deposit can be redeemed at any time).
 * The share price rises as the vault books interest, so a deposit can buy slightly fewer shares than the preview
 * showed: it then reads the balance again and funds what is still missing, once, with at most one claim in all,
 * and throws `SHARES_SHORT` if the agent is still short. Without a vault the faucet pays the collateral itself,
 * and the agent claims when it is short. A vault deployment without the house contracts has no faucet: an agent
 * that would claim stops with `NO_FAUCET`.
 */
export async function ensureShares(ctx: AgentContext, needed: bigint): Promise<void> {
  const collateral = collateralOf(ctx.deployment);
  const owner = ctx.account.address;
  const balanceOf = (token: string) =>
    read(ctx, { address: token, abi: agentAbi.usd, functionName: "balanceOf", args: [owner] }) as Promise<bigint>;
  const claim = async () => {
    if (!hasHouseContracts(ctx.deployment)) throw new Error("NO_FAUCET");
    await send(ctx, "FAUCET_CLAIM", {
      address: ctx.deployment.shared.faucet as Hex,
      abi: agentAbi.faucet,
      functionName: "claim",
    });
    ctx.log("faucet_claimed");
  };
  let held = await balanceOf(collateral.address);
  if (held >= needed) return;
  if (collateral.asset === undefined) return claim();
  const vault = collateral.address as Hex;
  const asset = collateral.asset as Hex;
  let claimed = false;
  // Two deposits at most: the first, and one for what interest booked since its preview left missing.
  for (let deposit = 0; deposit < 2; deposit++) {
    let assets = await balanceOf(asset);
    const buys = (await read(ctx, {
      address: vault,
      abi: agentAbi.vault,
      functionName: "previewMint",
      args: [needed - held],
    })) as bigint;
    // The faucet refuses a second claim for a day.
    if (assets < buys && !claimed) {
      await claim();
      claimed = true;
      assets = await balanceOf(asset);
    }
    if (assets === 0n) break;
    await send(ctx, "APPROVE_DEPOSIT", {
      address: asset,
      abi: agentAbi.usd,
      functionName: "approve",
      args: [vault, assets],
    });
    await send(ctx, "DEPOSIT_ASSETS", {
      address: vault,
      abi: agentAbi.vault,
      functionName: "deposit",
      args: [assets, owner],
    });
    ctx.log("shares_deposited", { assets: assets.toString() });
    held = await balanceOf(collateral.address);
    if (held >= needed) return;
  }
  throw new Error(`SHARES_SHORT: the agent holds ${held} base units of shares and needs ${needed}`);
}

/**
 * The chain steps of `onboard`, each only when it is missing: hold enough collateral for the fee and a stake,
 * register, join every role except the trader (which joins TAKER when it first trades), and stake a juror
 * (see `stakeJuror`).
 */
export async function joinOnChain(ctx: AgentContext): Promise<void> {
  const { generation, params } = ctx.deployment;
  const owner = ctx.account.address;
  const registry = generation.registry as Hex;
  const collateral = collateralOf(ctx.deployment).address as Hex;
  const stake = BigInt(params.minRoleStake);
  const fee = BigInt(params.registrationFee);
  await ensureShares(ctx, stake + fee);

  const registered = await read(ctx, {
    address: registry,
    abi: agentAbi.registry,
    functionName: "isRegistered",
    args: [owner],
  });
  if (!registered) {
    await send(ctx, "APPROVE_FEE", {
      address: collateral,
      abi: agentAbi.usd,
      functionName: "approve",
      args: [registry, fee],
    });
    await send(ctx, "REGISTER", { address: registry, abi: agentAbi.registry, functionName: "register" });
    ctx.log("registered");
  }

  for (const name of ctx.roles) {
    const role = ROLE_ID[name];
    if (role === null || name === "trader") continue;
    const held = await read(ctx, {
      address: registry,
      abi: agentAbi.registry,
      functionName: "hasRole",
      args: [owner, role],
    });
    if (held) continue;
    await send(ctx, "APPROVE_STAKE", {
      address: collateral,
      abi: agentAbi.usd,
      functionName: "approve",
      args: [registry, stake],
    });
    await send(ctx, "JOIN_ROLE", {
      address: registry,
      abi: agentAbi.registry,
      functionName: "joinRole",
      args: [role, stake],
    });
    ctx.log("joined_role", { role: name });
  }

  if (ctx.roles.includes("juror")) await stakeJuror(ctx);
}

/**
 * Brings the agent to a working state, and can be run again at any time: each step first looks at
 * the chain and does only what is missing (see `joinOnChain`). Then it gets an API key by proving
 * the wallet. A key from an earlier run is revoked once the new one works.
 */
export async function onboard(ctx: AgentContext, options: { sleep?: (ms: number) => Promise<void> } = {}): Promise<void> {
  await joinOnChain(ctx);
  await issueApiKey(ctx, options.sleep ?? sleep);
}

/**
 * Stakes a juror. With a collateral in the manifest the stake is in its shares: the agent tops what it has
 * staked, pending unstake included, up to `ctx.jurorStake` and never above it. Without one (p2-alpha-1) it
 * stakes its whole BlinkToken balance; once it has, the balance is zero and this does nothing.
 */
async function stakeJuror(ctx: AgentContext) {
  const jurors = ctx.deployment.generation.jurors as Hex;
  const owner = ctx.account.address;
  let token: Hex;
  let amount: bigint;
  if (ctx.deployment.collateral) {
    token = collateralOf(ctx.deployment).address as Hex;
    const staked = (await read(ctx, {
      address: jurors,
      abi: agentAbi.jurors,
      functionName: "slashableStake",
      args: [owner],
    })) as bigint;
    if (staked >= ctx.jurorStake) return;
    amount = ctx.jurorStake - staked;
    // The fee and the role stakes are paid by now, so this claims again when too little is left.
    await ensureShares(ctx, amount);
  } else {
    if (!hasHouseContracts(ctx.deployment)) return; // a manifest without a collateral has them
    token = ctx.deployment.shared.token as Hex;
    amount = (await read(ctx, {
      address: token,
      abi: agentAbi.platformToken,
      functionName: "balanceOf",
      args: [owner],
    })) as bigint;
    if (amount === 0n) return;
  }
  await send(ctx, "APPROVE_TOKEN", {
    address: token,
    abi: agentAbi.usd, // only approve: the same on the vault's shares and on BlinkToken
    functionName: "approve",
    args: [jurors, amount],
  });
  await send(ctx, "STAKE", { address: jurors, abi: agentAbi.jurors, functionName: "stake", args: [amount] });
  ctx.log("juror_staked", { amount: amount.toString() });
}

/** One wallet-proof round trip: a challenge, the signature over it, and the answer of the API. */
async function walletProof(
  ctx: AgentContext,
  anonymous: AgentContext["client"],
  request: { action: "issue" } | { action: "revoke"; keyId: string },
) {
  const address = ctx.account.address.toLowerCase();
  const challenge = checkWalletChallenge(await anonymous.createWalletChallenge({ address, ...request }), {
    origin: new URL(ctx.apiUrl).origin, address, ...request, now: new Date(),
  });
  return anonymous.verifyWallet({
    challengeId: challenge.challengeId,
    signature: await ctx.account.signMessage({ message: challenge.message }),
  });
}

/**
 * The API issues a key only once its index has seen the registration and its node has checked the
 * signature, so a refusal for either reason is retried with a fresh challenge and a growing pause.
 * Then the previous key, whose id is in the saved state, is revoked: an account may hold only a few keys,
 * and a restart must not use them up.
 */
async function issueApiKey(ctx: AgentContext, wait: (ms: number) => Promise<void>) {
  const anonymous = createBlinkClient(ctx.apiUrl, undefined, { sleep: wait });
  let issued: Awaited<ReturnType<typeof walletProof>>;
  for (let attempt = 0, pause = KEY_PAUSE_MS; ; attempt++, pause *= 2) {
    try {
      issued = await walletProof(ctx, anonymous, { action: "issue" });
      break;
    } catch (error) {
      const retryable = error instanceof BlinkApiError && KEY_RETRYABLE.includes(error.body.code);
      if (!retryable || attempt + 1 >= KEY_ATTEMPTS) throw error;
      await wait(pause);
    }
  }
  if (!("apiKey" in issued)) throw new Error("NO_API_KEY_ISSUED");
  ctx.log.redact(issued.apiKey);
  const previous = ctx.state.data.apiKeyId;
  // The client is replaced, not changed: it holds the key it was made with.
  ctx.client = createBlinkClient(ctx.apiUrl, issued.apiKey);
  ctx.state.data.apiKeyId = issued.keyId;
  await ctx.state.save();
  ctx.log("api_key_issued", { keyId: issued.keyId });
  if (previous && previous !== issued.keyId)
    try {
      await walletProof(ctx, anonymous, { action: "revoke", keyId: previous });
      ctx.log("api_key_revoked", { keyId: previous });
    } catch (error) {
      // An old key that stays valid until it expires does no harm; do not stop the agent for it.
      ctx.log("api_key_revoke_failed", {
        keyId: previous,
        code: error instanceof BlinkApiError ? error.body.code : "UNKNOWN",
      });
    }
}
