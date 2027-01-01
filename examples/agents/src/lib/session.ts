import { BlinkApiError, ROLE, agentAbi, collateralOf, createBlinkClient, checkWalletChallenge, forecastRoleIdOf, hasHouseContracts } from "@blink/client";
import { BaseError, ContractFunctionRevertedError, type Hex } from "viem";
import type { AgentContext, RoleName } from "./env.ts";
import { failureCode } from "./events.ts";

/** The registry role each role name joins, the forecaster's aside. A keeper holds no role: finalizing is permissionless. */
const ROLE_ID: Record<Exclude<RoleName, "forecaster">, number | null> = {
  creator: ROLE.CREATOR,
  maker: ROLE.MAKER,
  trader: ROLE.TRADER,
  proposer: ROLE.PROPOSER,
  challenger: ROLE.CHALLENGER,
  juror: ROLE.JUROR,
  keeper: null,
};
/** A forecaster joins the trader's role, except on p2-alpha-1, which has one of its own. */
const roleIdOf = (ctx: AgentContext, name: RoleName) =>
  name === "forecaster" ? forecastRoleIdOf(ctx.deployment) : ROLE_ID[name];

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
// A stake books the reward stream first. In the second of the last booking that writes nothing new; later it
// writes the stream's accumulator and time and, for a juror never paid before, two words of its own. Measured:
// an estimate of 88_702 later costs 197_581. The limit adds 150_000, which also leaves room for new checkpoints.
// A vault deposit books interest first. In the second of the last booking that writes nothing new; some seconds
// later it writes the carry, the reserve and the time of the booking. Measured: an estimate of 74_892 later
// costs 100_554, more than 25% above it. The limit adds 40_000, and the gas not used is refunded.
const EXTRA_GAS: Readonly<Record<string, bigint>> = { claimRewards: 120_000n, deposit: 40_000n, stake: 150_000n };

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

const balanceOf = (ctx: AgentContext, token: string) =>
  read(ctx, { address: token, abi: agentAbi.usd, functionName: "balanceOf", args: [ctx.account.address] }) as Promise<bigint>;

/** What `shares` of the vault cost in its asset now. */
const costOf = (ctx: AgentContext, shares: bigint) =>
  read(ctx, {
    address: collateralOf(ctx.deployment).address,
    abi: agentAbi.vault,
    functionName: "previewMint",
    args: [shares],
  }) as Promise<bigint>;

/** The deposit (its approval, its send or its receipt) failed. It keeps the message and name of its cause, and so every log code. */
export class DepositFailed extends Error {
  constructor(cause: unknown) {
    super((cause as Error).message, { cause });
    this.name = (cause as Error).name;
  }
}

/** Turns `assets` base units of the vault's asset into the agent's shares. */
async function depositAssets(ctx: AgentContext, assets: bigint) {
  const collateral = collateralOf(ctx.deployment);
  const vault = collateral.address as Hex;
  try {
    await send(ctx, "APPROVE_DEPOSIT", {
      address: collateral.asset as Hex,
      abi: agentAbi.usd,
      functionName: "approve",
      args: [vault, assets],
    });
    await send(ctx, "DEPOSIT_ASSETS", {
      address: vault,
      abi: agentAbi.vault,
      functionName: "deposit",
      args: [assets, ctx.account.address],
    });
  } catch (error) {
    throw new DepositFailed(error);
  }
  ctx.log("shares_deposited", { assets: assets.toString() });
}

/** The agent lacks the asset that would buy the shares it needs, and nothing that spends shares is sent. */
export class InsufficientFunds extends Error {
  constructor(lacking: bigint, asset: string, address: string) {
    super(`INSUFFICIENT_FUNDS: send ${lacking} base units of ${asset} to ${address}`);
  }
}

/** The name of the contract error a failed claim reverted with (`ClaimTooSoon`), otherwise its failure code. */
const claimFailure = (error: unknown) => {
  const revert = error instanceof BaseError ? error.walk((e) => e instanceof ContractFunctionRevertedError) : null;
  return (revert as ContractFunctionRevertedError | null)?.data?.errorName ?? failureCode(error);
};

/** The agents on p2-alpha-1 whose last start went on although the faucet claim it wanted failed. */
const unclaimed = new WeakSet<AgentContext>();

/** Claims from the faucet of p2-alpha-1. */
async function claimFaucet(ctx: AgentContext, faucet: string) {
  await send(ctx, "FAUCET_CLAIM", { address: faucet as Hex, abi: agentAbi.faucet, functionName: "claim" });
  ctx.log("faucet_claimed");
}

/**
 * The claim of an agent that started without one, tried again because it is short of `needed`. While a transaction of
 * its wallet is not mined it sends none: that may be the claim itself, and the faucet would refuse a second. An agent
 * that is still short after it throws `InsufficientFunds`.
 */
async function claimAgain(ctx: AgentContext, faucet: string, needed: bigint) {
  const address = ctx.account.address;
  const count = (blockTag: "pending" | "latest") => ctx.publicClient.getTransactionCount({ address, blockTag });
  let code: string | undefined;
  try {
    if ((await count("pending")) > (await count("latest"))) code = "CLAIM_PENDING";
    else await claimFaucet(ctx, faucet);
  } catch (error) {
    code = claimFailure(error);
  }
  const { address: asset } = collateralOf(ctx.deployment);
  const lacking = needed - (await balanceOf(ctx, asset));
  if (lacking <= 0n) return;
  ctx.log("insufficient_funds", { lacking: lacking.toString(), asset, address, ...(code ? { code } : {}) });
  throw new InsufficientFunds(lacking, asset, address);
}

/**
 * Logs that the asset held lacks `lacking` base units of what buys shares that cost `cost`, with 0.1% of that cost on
 * top (see `ensureShares`), and returns the error that says so.
 */
function lackingAsset(ctx: AgentContext, lacking: bigint, cost: bigint): InsufficientFunds {
  const asset = collateralOf(ctx.deployment).asset as Hex;
  const address = ctx.account.address;
  const amount = lacking + (cost + 999n) / 1000n;
  ctx.log("insufficient_funds", { lacking: amount.toString(), asset, address });
  return new InsufficientFunds(amount, asset, address);
}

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
 * a vault's shares has no faucet: an agent that is short of shares deposits its whole asset balance (no estimate
 * of the share price is needed, and the deposit can be redeemed at any time), and one whose asset would not buy
 * what is missing throws `InsufficientFunds`, naming the asset to send with 0.1% of the cost on top: the share
 * price rises while the money is on its way. It rises too between the preview and the deposit, as the vault books
 * interest, so the balance is read again: an agent that the deposit left short throws the same error with what is
 * still missing. A role asks for what it is about to spend, so the amount onboarding names leaves out the maker's
 * working balance and the bonds: each comes on top, and the role names it itself when short. On p2-alpha-1 the
 * faucet pays the collateral itself, and the agent claims when it is short (see `claimAgain` for one that started
 * without its claim).
 */
export async function ensureShares(ctx: AgentContext, needed: bigint): Promise<void> {
  const { deployment } = ctx;
  const collateral = collateralOf(deployment);
  const held = await balanceOf(ctx, collateral.address);
  if (held >= needed) return;
  if (hasHouseContracts(deployment)) {
    const { faucet } = deployment.shared;
    return unclaimed.has(ctx) ? claimAgain(ctx, faucet, needed) : claimFaucet(ctx, faucet);
  }
  const assets = await balanceOf(ctx, collateral.asset as Hex);
  const buys = await costOf(ctx, needed - held);
  if (assets < buys) throw lackingAsset(ctx, buys - assets, buys);
  await depositAssets(ctx, assets);
  const bought = await balanceOf(ctx, collateral.address);
  if (bought >= needed) return;
  // All the asset is deposited by now, so the whole cost of the rest is still missing.
  const rest = await costOf(ctx, needed - bought);
  throw lackingAsset(ctx, rest, rest);
}

/**
 * `ensureShares` on a vault deployment, before a role approves what it is about to spend: an agent that cannot pay
 * throws and sends nothing, however often its tick runs. On p2-alpha-1 it does nothing, except for an agent that
 * started without its faucet claim.
 */
export async function ensureVaultShares(ctx: AgentContext, needed: bigint): Promise<void> {
  if (!hasHouseContracts(ctx.deployment) || unclaimed.has(ctx)) await ensureShares(ctx, needed);
}

/**
 * The roles the last onboarding of an agent went on without: the registry refuses to join them, or, on p2-alpha-1, a
 * juror with stake could not pay for them.
 */
const leftOut = new WeakMap<AgentContext, Set<RoleName>>();

const requireRole = async (ctx: AgentContext, role: RoleName) => {
  if (!(await roleHeld(ctx, roleIdOf(ctx, role)!))) throw new Error(`${role.toUpperCase()}_ROLE_NOT_HELD`);
};

/**
 * Throws `<ROLE>_ROLE_NOT_HELD` while a role that onboarding left out is still not held. For any other role it reads
 * nothing.
 */
export async function refuseLeftOut(ctx: AgentContext, role: RoleName): Promise<void> {
  if (leftOut.get(ctx)?.has(role)) await requireRole(ctx, role);
}

/**
 * `ensureShares` where no deposit is to be tried: "pay" when the shares held are `inShares` or more and, with what
 * the asset would buy, `total` or more; "wait" when they are `total` only with the asset but fewer than `inShares`;
 * "short" when both together do not make `total`, which is logged as `ensureShares` logs it. The shares are read
 * first, so that a deposit mined between the two reads is never counted twice.
 */
export async function sharesWithoutDeposit(ctx: AgentContext, inShares: bigint, total: bigint): Promise<"pay" | "wait" | "short"> {
  const collateral = collateralOf(ctx.deployment);
  const held = await balanceOf(ctx, collateral.address);
  if (held < total) {
    const assets = await balanceOf(ctx, collateral.asset as Hex);
    const buys = await costOf(ctx, total - held);
    if (assets < buys) {
      lackingAsset(ctx, buys - assets, buys);
      return "short";
    }
  }
  return held < inShares ? "wait" : "pay";
}

/**
 * `ensureVaultShares` for a call that only a holder of the role may make. A role is not held when it was never
 * joined (a juror with stake goes on without one it could not pay for), when it was slashed below the minimum,
 * or when it is exiting. Its tick runs all the same: where it would make such a call, this sends nothing and
 * throws `<ROLE>_ROLE_NOT_HELD`. On p2-alpha-1 it checks only a role that onboarding left out: there, any other
 * role was joined at the start.
 */
export async function ensureRoleShares(ctx: AgentContext, role: RoleName, needed: bigint): Promise<void> {
  await ensureRole(ctx, role);
  await ensureVaultShares(ctx, needed);
}

/** The role check of `ensureRoleShares` alone. */
export async function ensureRole(ctx: AgentContext, role: RoleName): Promise<void> {
  if (hasHouseContracts(ctx.deployment)) return refuseLeftOut(ctx, role);
  await requireRole(ctx, role);
}

/**
 * Deposits the asset the agent holds, if any: what it was sent since it joined. Onboarding owes nothing for the
 * maker's working balance or for a bond, and each of them is paid in shares.
 */
async function depositHeld(ctx: AgentContext): Promise<void> {
  const assets = await balanceOf(ctx, collateralOf(ctx.deployment).asset as Hex);
  if (assets > 0n) await depositAssets(ctx, assets);
}

const roleHeld = (ctx: AgentContext, role: number) =>
  read(ctx, {
    address: ctx.deployment.generation.registry as Hex,
    abi: agentAbi.registry,
    functionName: "hasRole",
    args: [ctx.account.address, role],
  }) as Promise<boolean>;

/** What a juror has staked, a pending unstake included. */
const jurorStaked = (ctx: AgentContext) =>
  read(ctx, {
    address: ctx.deployment.generation.jurors as Hex,
    abi: agentAbi.jurors,
    functionName: "slashableStake",
    args: [ctx.account.address],
  }) as Promise<bigint>;

/**
 * The collateral onboarding has still to spend, the juror's stake aside: the fee if unregistered, and a stake for
 * every role it can still join (the trader's too, which it joins when it first trades). An agent that
 * forecasts and trades under one role stakes once. What a role spends after that
 * (the maker's working balance, a bond) is not counted: the role asks for it itself (see `ensureShares`).
 */
function owedCollateral(ctx: AgentContext, registered: boolean, joinable: ReadonlySet<RoleName>): bigint {
  const { params } = ctx.deployment;
  const owed = registered ? 0n : BigInt(params.registrationFee);
  // Two names can stand for one role: it is staked once.
  const roles = new Set([...joinable].map((name) => roleIdOf(ctx, name)));
  return owed + BigInt(roles.size) * BigInt(params.minRoleStake);
}

/**
 * The staked roles the agent can still join, the trader's included. Those the registry refuses to join are logged and
 * remembered as left out (see `refuseLeftOut`).
 */
async function joinableRoles(ctx: AgentContext, registered: boolean): Promise<Set<RoleName>> {
  const joinable = new Set<RoleName>();
  const refused = new Set<RoleName>();
  for (const name of ctx.roles) {
    const role = roleIdOf(ctx, name);
    // Registration alone holds the JUROR role, and without it no role was ever joined.
    if (role === null || name === "juror") continue;
    const state = registered ? await roleState(ctx, role) : "joinable";
    if (state === "joinable") joinable.add(name);
    else if (state !== "held") {
      refused.add(name);
      ctx.log("role_not_joinable", { role: name, code: state.code, stake: state.stake.toString() });
    }
  }
  leftOut.set(ctx, refused);
  return joinable;
}

/**
 * What a start on p2-alpha-1 does when its faucet claim failed (the faucet refuses a second one within a day). The
 * claim is asked for whenever the balance is below a stake and the fee, also when less is owed or nothing. An agent
 * that can pay what it owes goes on. So does a juror with stake that cannot, without the roles it has not joined: an
 * open vote must still be revealed. Any other agent stops, and so does a juror with neither stake nor tokens, which
 * only the claim would bring. Returns whether the roles still to join can be paid for.
 */
async function goOnUnclaimed(ctx: AgentContext, owed: bigint, error: unknown): Promise<boolean> {
  const { deployment } = ctx;
  if (!hasHouseContracts(deployment)) throw error; // only p2-alpha-1 has a faucet
  const funded = (await balanceOf(ctx, collateralOf(deployment).address)) >= owed;
  if (ctx.roles.includes("juror") || !funded) {
    const staked = ctx.roles.includes("juror") ? await jurorStaked(ctx) : 0n;
    if (staked === 0n && (!funded || (await balanceOf(ctx, deployment.shared.token)) === 0n)) throw error;
  }
  unclaimed.add(ctx);
  ctx.log("faucet_claim_failed", { owed: owed.toString(), code: claimFailure(error) });
  return funded;
}

/**
 * The chain steps of `onboard`, each only when it is missing: hold enough collateral, register, join every role
 * except the trader (which joins its role when it first trades, unless it also forecasts under it), and stake a juror (see `stakeJuror`). On a vault
 * deployment the agent needs only what it has not yet spent, and nothing is sent when it cannot pay for all of
 * it (when interest booked during its deposit leaves it short, the deposit is all that is sent); then any asset it
 * still holds is deposited (see `depositHeld`). A juror that already has stake goes on whatever it cannot pay or
 * deposit: an open vote must still be revealed. A role left unjoined that way waits for a start with enough funds,
 * and its tick sends nothing meanwhile (`ensureRoleShares`); the trader joins its own role when it first trades.
 * A role the registry refuses to join (see `roleState`) is logged as `role_not_joinable` and left out the same way,
 * on every deployment and with no stake counted for it: a start never stops for it. On p2-alpha-1 a failed faucet
 * claim stops only a start that needs it (see `goOnUnclaimed`).
 */
export async function joinOnChain(ctx: AgentContext): Promise<void> {
  const { generation, params } = ctx.deployment;
  const owner = ctx.account.address;
  const registry = generation.registry as Hex;
  const collateral = collateralOf(ctx.deployment).address as Hex;
  const stake = BigInt(params.minRoleStake);
  const fee = BigInt(params.registrationFee);
  const house = hasHouseContracts(ctx.deployment);
  // p2-alpha-1: one claim of the faucet covers every step.
  let claimError: unknown;
  unclaimed.delete(ctx);
  if (house)
    try {
      await ensureShares(ctx, stake + fee);
    } catch (error) {
      claimError = error;
    }

  const registered = (await read(ctx, {
    address: registry,
    abi: agentAbi.registry,
    functionName: "isRegistered",
    args: [owner],
  })) as boolean;
  const joinable = await joinableRoles(ctx, registered);
  const juror = ctx.roles.includes("juror");
  if (claimError !== undefined && !(await goOnUnclaimed(ctx, owedCollateral(ctx, registered, joinable), claimError))) {
    for (const name of joinable) leftOut.get(ctx)!.add(name);
    joinable.clear();
  }
  if (!house) {
    const staked = juror ? await jurorStaked(ctx) : 0n;
    const topUp = juror && staked < ctx.jurorStake ? ctx.jurorStake - staked : 0n;
    const owed = owedCollateral(ctx, registered, joinable);
    let short = false;
    try {
      // A first stake is part of the start; a top-up is tried on its own, after the rest.
      const needed = staked === 0n ? owed + topUp : owed;
      if (needed > 0n) await ensureShares(ctx, needed);
    } catch (error) {
      if (staked === 0n) throw error;
      skipTopUp(ctx, staked, error);
      short = true;
    }
    try {
      await depositHeld(ctx);
    } catch (error) {
      if (staked === 0n) throw error;
      ctx.log("deposit_failed", { code: failureCode(error) });
    }
    if (short) return;
  }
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

  for (const name of joinable) {
    if (name === "trader") continue;
    const role = roleIdOf(ctx, name);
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

  if (juror) await stakeJuror(ctx);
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

/** A juror with stake that could not pay for more. Anything but a lack of funds also names its code. */
function skipTopUp(ctx: AgentContext, staked: bigint, error: unknown) {
  const code = error instanceof InsufficientFunds ? {} : { code: failureCode(error) };
  ctx.log("juror_top_up_skipped", { staked: staked.toString(), ...code });
}

/**
 * Stakes a juror. On a vault deployment the stake is in the vault's shares: the agent tops what it has staked,
 * pending unstake included, up to `ctx.jurorStake` and never above it; one that already has stake and cannot
 * pay for the top-up, or whose approval or stake fails, goes on without it. A top-up also leaves the stake of a
 * trader role that can still be joined. On p2-alpha-1 it stakes its whole BlinkToken balance; once it has, the
 * balance is zero and this does nothing.
 */
async function stakeJuror(ctx: AgentContext) {
  const { deployment } = ctx;
  const jurors = deployment.generation.jurors as Hex;
  let token: Hex;
  let amount: bigint;
  let staked = 0n; // read on a vault deployment only: on p2-alpha-1 every failure stops the start
  if (hasHouseContracts(deployment)) {
    token = deployment.shared.token as Hex;
    amount = (await read(ctx, {
      address: token,
      abi: agentAbi.platformToken,
      functionName: "balanceOf",
      args: [ctx.account.address],
    })) as bigint;
    if (amount === 0n) return;
  } else {
    token = collateralOf(deployment).address as Hex;
    staked = await jurorStaked(ctx);
    if (staked >= ctx.jurorStake) return;
    amount = ctx.jurorStake - staked;
  }
  try {
    if (!hasHouseContracts(deployment)) {
      // A first stake was counted together with the trader's stake; a top-up must not spend it.
      const reserved =
        staked > 0n && ctx.roles.includes("trader") && (await roleState(ctx, ROLE.TRADER)) === "joinable"
          ? BigInt(deployment.params.minRoleStake)
          : 0n;
      await ensureShares(ctx, amount + reserved);
    }
    await send(ctx, "APPROVE_TOKEN", {
      address: token,
      abi: agentAbi.usd, // only approve: the same on the vault's shares and on BlinkToken
      functionName: "approve",
      args: [jurors, amount],
    });
    await send(ctx, "STAKE", { address: jurors, abi: agentAbi.jurors, functionName: "stake", args: [amount] });
  } catch (error) {
    if (staked === 0n) throw error;
    skipTopUp(ctx, staked, error);
    return;
  }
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
