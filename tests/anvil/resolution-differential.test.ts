// Differential test of the mechanism model's resolution rounds (`StylisedResolution`, resolution.ts) against today's
// contracts on a local Anvil. Seeded, generated sequences of actions go to both sides with the same block time, and after
// every action both sides must agree: accepted or refused (with the same error name), the market's and the dispute's state,
// the current round, every bUSD balance the resolution can move, every juror's stake, and the treasury's slashed tokens.
//
// What the model's header leaves out, or takes from its host, and how this test treats it (never by a tolerance):
//   creation challenges      not in the resolution sequences; the schedule test below covers their effect on the schedule.
//   roles and credit         every bond poster holds its roles before the dispute. A lost bond also slashes the loser's role
//                            stake to the treasury (`_settleBonds`, `slashRole`): the `RoleSlashed` amounts are moved in
//                            the model's ledger. That leaves the role below its minimum, so the loser's next `propose` or
//                            `challengeResult` reverts `MissingRole` where the model names the state. A vote of the
//                            decided round settled while the dispute was open is settled a second time once it is
//                            final, for its credit only (`settleVote`, `creditSettled`):
//                            the contract accepts it with no slash and no reward, the model refuses `AlreadySettled`.
//   juror rewards            the reward tokens are not compared. A coherent vote of a level's deciding round cannot be
//                            settled while a losing vote of that level is unsettled (`settleVote`, `LosersPending`): the test
//                            expects that refusal and does not ask the model.
//   creation bond            `BlinkMarkets.finalize` returns it to the creator: moved in the model's ledger.
//   caller's tip on bonds    `BlinkResolution` takes none from the bonds: the finalizing caller gets the creator's
//                            `keeperReward` and nothing else, which the balance comparison checks to the micro.
//   challenge window         no bond poster has credit, so the window is `resultChallengeWindow` of the market's class and
//                            `registry.bondFor` takes no discount.
//   pending unstake          no juror asks to unstake.
//   bounty stake (rule 12)   these contracts have no bounty, so no account has one.
//   credit and phase-in      (the model's host and stakes) some scenarios switch the credit thresholds on, by writing the
//                            markets' finalized counter, and give jurors credit as a registry reporter would.
//
// Replay one scenario: DIFFERENTIAL_SCENARIO=<index> (and DIFFERENTIAL_SEED=<seed> for another run seed).
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import {
  createPublicClient,
  decodeErrorResult,
  encodeAbiParameters,
  encodeFunctionData,
  http,
  keccak256,
  numberToHex,
  parseAbiParameters,
  parseEventLogs,
  toBytes,
  TransactionReceiptNotFoundError,
  type Abi,
  type Address,
  type Hex,
  type TransactionReceipt,
} from "viem";
import { loadProtocolArtifacts } from "../../packages/adapters/src/protocol-deployer.ts";
import {
  IntegerAlgebra,
  ResolutionRevert,
  ShareLedger,
  SimpleJurorStakes,
  SimpleResolutionHost,
  StylisedResolution,
  TODAYS_RESOLUTION,
  canOpen,
  checkDuration,
  rejectedCreationRuling,
  type Outcome,
  type ResolutionParams,
} from "../../packages/mechanism-model/src/index.ts";
import { presets, type ProtocolParams } from "../../packages/schemas/src/index.ts";
import { Prng, scenarioSeed } from "../../scripts/q13/prng.ts";
import { deployAlphaProtocol, startAnvil, type Anvil } from "../helpers/anvil.ts";

const RUN_SEED = BigInt(process.env.DIFFERENTIAL_SEED ?? "20261223");
const SCENARIOS = 90;
const SCENARIOS_PER_NODE = 30;
const SCHEDULE_CASES = 32;
const REPLAY = process.env.DIFFERENTIAL_SCENARIO === undefined ? undefined : Number(process.env.DIFFERENTIAL_SCENARIO);

const UNIT = 10n ** 18n; // one juror token
const BPS = 10_000n;
const OUTCOMES: readonly Outcome[] = ["YES", "NO", "INVALID"];
const code = (outcome: Outcome): number => OUTCOMES.indexOf(outcome);
const ROLE = { CREATOR: 0, MAKER: 1, TAKER: 2, PROPOSER: 4, CHALLENGER: 5, JUROR: 6 } as const;
const STATE = ["PENDING", "OPEN", "PROPOSED", "DISPUTED", "FINAL", "CANCELLED"] as const;
const CLASS_B = 1;
const PARSER_HASH = ("0x" + "00".repeat(32)) as Hex;
const EVIDENCE = keccak256(toBytes("evidence"));

// ---------------------------------------------------------------------------------------------------------------- actors

// Account 0 deploys and account 8 is the deployment's treasury (tests/helpers/anvil.ts): neither acts.
const INDEX = { creator: 1, proposer: 2, challenger: 3, appellantA: 4, appellantB: 5, keeper: 6, maker: 7, J0: 9, J1: 10, J2: 11, J3: 12, J4: 13, J5: 14, J6: 15 } as const;
type Actor = keyof typeof INDEX;
const ACTORS = Object.keys(INDEX) as Actor[];
const JURORS: readonly Actor[] = ["J0", "J1", "J2", "J3", "J4", "J5", "J6"];
/** Bond posters: they hold both roles that a bond can need. J4 is also a juror, so a voter can try to appeal. */
const POSTERS: readonly Actor[] = ["proposer", "challenger", "appellantA", "appellantB", "J4"];

/**
 * Juror-token stakes, 1,000 units and 7 wei in all, so that no quorum divides evenly: 20% of it is J0's stake to the wei,
 * 30% is J0 and J1, 40% is J0, J1 and J2; and J3, J3 and J1, J3, J1 and J2 are one wei short of those.
 */
const STAKES: Partial<Record<Actor, bigint>> = {
  J0: 200n * UNIT + 1n,
  J1: 100n * UNIT + 1n,
  J2: 100n * UNIT,
  J3: 200n * UNIT,
  J4: 150n * UNIT + 2n,
  J5: 100n * UNIT + 3n,
  J6: 50n * UNIT,
  creator: 20n * UNIT,
  proposer: 20n * UNIT,
  challenger: 20n * UNIT,
  appellantA: 20n * UNIT,
  maker: 20n * UNIT,
};
const EXACT: readonly (readonly Actor[])[] = [["J0"], ["J0", "J1"], ["J0", "J1", "J2"]];
const BELOW: readonly (readonly Actor[])[] = [["J3"], ["J3", "J1"], ["J3", "J1", "J2"]];

// ---------------------------------------------------------------------------------------------------------------- chain

interface Chain {
  anvil: Anvil;
  reads: ReturnType<typeof createPublicClient>;
  abis: { registry: Abi; jurors: Abi; markets: Abi; resolution: Abi; busd: Abi; token: Abi; faucet: Abi; all: Abi };
  at: { registry: Address; jurors: Address; markets: Address; resolution: Address; busd: Address; token: Address; faucet: Address; treasury: Address };
  who: Record<Actor, Address>;
  templateId: Hex;
  finalizedSlot: Hex;
  snapshot: string;
  params: ProtocolParams;
  model: ResolutionParams;
}

let chain: Chain;

/**
 * Anvil keeps the states of past blocks under $HOME/.foundry and leaves them there when it is stopped. This file mines
 * thousands of blocks, about a gigabyte of states in all, so its node gets a home of its own, removed with it, and a new
 * node takes over every `SCENARIOS_PER_NODE` scenarios to keep what is on disk at once small.
 */
let anvilHome: string;

async function startNode(): Promise<Anvil> {
  anvilHome = await mkdtemp(join(tmpdir(), "blink-differential-"));
  const home = process.env.HOME;
  process.env.HOME = anvilHome;
  try {
    return await startAnvil({ accountCount: 16 });
  } finally {
    if (home === undefined) delete process.env.HOME;
    else process.env.HOME = home;
  }
}

interface Sent {
  readonly receipt: TransactionReceipt;
  /** The custom error's name when the call reverted. */
  readonly error: string | undefined;
}

const rpc = <T>(c: Pick<Chain, "anvil">, method: string, params: unknown[]): Promise<T> =>
  c.anvil.publicClient.request({ method: method as never, params: params as never }) as Promise<T>;

/** One transaction in one block, from an unlocked Anvil account; a revert is returned, not thrown. */
async function send(c: Pick<Chain, "anvil" | "reads" | "abis">, from: Address, to: Address, abi: Abi, functionName: string, args: readonly unknown[] = []): Promise<Sent> {
  const data = encodeFunctionData({ abi, functionName, args } as never);
  const hash = await rpc<Hex>(c, "eth_sendTransaction", [{ from, to, data, gas: numberToHex(5_000_000) }]);
  // Anvil mines the transaction at once. Ask for its receipt directly: viem's block watcher is not made for a chain that
  // goes back on every `evm_revert`.
  let receipt: TransactionReceipt | undefined;
  for (const deadline = Date.now() + 10_000; receipt === undefined; ) {
    receipt = await c.anvil.publicClient.getTransactionReceipt({ hash }).catch((error: unknown) => {
      if (error instanceof TransactionReceiptNotFoundError && Date.now() < deadline) return undefined;
      throw new Error(`no receipt for ${functionName} ${show({ args, pool: hash })}: ${String(error)}`);
    });
  }
  if (receipt.status === "success") return { receipt, error: undefined };
  const trace = await rpc<{ output?: Hex }>(c, "debug_traceTransaction", [hash, { tracer: "callTracer" }]);
  assert.ok(trace.output && trace.output !== "0x", `${functionName} reverted without data`);
  return { receipt, error: decodeErrorResult({ abi: c.abis.all, data: trace.output }).errorName };
}

async function must(c: Pick<Chain, "anvil" | "reads" | "abis">, from: Address, to: Address, abi: Abi, functionName: string, args: readonly unknown[] = []): Promise<TransactionReceipt> {
  const sent = await send(c, from, to, abi, functionName, args);
  assert.equal(sent.error, undefined, functionName);
  return sent.receipt;
}

const read = <T>(address: Address, abi: Abi, functionName: string, args: readonly unknown[] = []): Promise<T> =>
  chain.reads.readContract({ address, abi, functionName, args } as never) as Promise<T>;

const events = (receipt: TransactionReceipt, eventName: string): Record<string, any>[] =>
  (parseEventLogs({ abi: chain.abis.all, logs: receipt.logs, eventName } as never) as unknown as { args: Record<string, any> }[]).map((log) => log.args);

async function setUp(): Promise<Chain> {
  const anvil = await startNode();
  const deployment = await deployAlphaProtocol(anvil);
  const artifacts = await loadProtocolArtifacts();
  const abis = {
    registry: artifacts.BlinkRegistry.abi,
    jurors: artifacts.BlinkJurors.abi,
    markets: artifacts.BlinkMarkets.abi,
    resolution: artifacts.BlinkResolution.abi,
    busd: artifacts.BlinkTestUSD.abi,
    token: artifacts.BlinkToken.abi,
    faucet: artifacts.BlinkFaucet.abi,
    all: [] as unknown as Abi,
  };
  abis.all = [...abis.registry, ...abis.jurors, ...abis.markets, ...abis.resolution];
  const at = {
    registry: deployment.generation.registry as Address,
    jurors: deployment.generation.jurors as Address,
    markets: deployment.generation.markets as Address,
    resolution: deployment.generation.resolution as Address,
    busd: deployment.shared.busd as Address,
    token: deployment.shared.token as Address,
    faucet: deployment.shared.faucet as Address,
    treasury: deployment.treasury as Address,
  };
  const who = Object.fromEntries(ACTORS.map((name) => [name, anvil.account(INDEX[name]).address])) as Record<Actor, Address>;
  const reads = createPublicClient({ transport: http(anvil.url, { batch: true, retryCount: 0 }), cacheTime: 0 });
  const c = { anvil, reads, abis };

  const max = 2n ** 256n - 1n;
  for (const name of ACTORS) {
    const from = who[name];
    await must(c, from, at.faucet, abis.faucet, "claim");
    for (const spender of [at.registry, at.markets, at.resolution]) await must(c, from, at.busd, abis.busd, "approve", [spender, max]);
    await must(c, from, at.token, abis.token, "approve", [at.jurors, max]);
    await must(c, from, at.registry, abis.registry, "register");
    const stake = STAKES[name];
    if (stake !== undefined) await must(c, from, at.jurors, abis.jurors, "stake", [stake]);
  }
  const roleStake = BigInt(deployment.params.minRoleStake);
  await must(c, who.creator, at.registry, abis.registry, "joinRole", [ROLE.CREATOR, roleStake]);
  for (const name of POSTERS) {
    await must(c, who[name], at.registry, abis.registry, "joinRole", [ROLE.PROPOSER, roleStake]);
    await must(c, who[name], at.registry, abis.registry, "joinRole", [ROLE.CHALLENGER, roleStake]);
  }
  await must(c, who.maker, at.registry, abis.registry, "joinRole", [ROLE.MAKER, roleStake]);
  await must(c, who.maker, at.markets, abis.markets, "depositMaker", [100_000_000n]);
  await must(c, who.J6, at.registry, abis.registry, "joinRole", [ROLE.TAKER, roleStake]);
  const template = await must(c, who.keeper, at.markets, abis.markets, "registerTemplate", [CLASS_B, PARSER_HASH, "blink://templates/differential"]);
  const templateId = (parseEventLogs({ abi: abis.markets, logs: template.logs, eventName: "TemplateRegistered" } as never) as unknown as { args: { templateId: Hex } }[])[0]!.args.templateId;

  // The markets contract is a registry reporter: the credited scenarios give juror credit as it.
  await rpc(c, "anvil_impersonateAccount", [at.markets]);
  await rpc(c, "anvil_setBalance", [at.markets, numberToHex(10n ** 20n)]);

  // `_finalizedCount`, which switches the credit thresholds on: found by writing each slot and reading the view back.
  let finalizedSlot: Hex | undefined;
  for (let slot = 0; slot < 16 && finalizedSlot === undefined; slot++) {
    const key = numberToHex(slot, { size: 32 });
    const old = await rpc<Hex>(c, "eth_getStorageAt", [at.markets, key, "latest"]);
    await rpc(c, "anvil_setStorageAt", [at.markets, key, numberToHex(7n, { size: 32 })]);
    if ((await reads.readContract({ address: at.markets, abi: abis.markets, functionName: "finalizedCount" })) === 7n) finalizedSlot = key;
    await rpc(c, "anvil_setStorageAt", [at.markets, key, old]);
  }
  assert.ok(finalizedSlot, "found the finalized-market counter");

  const p = (await reads.readContract({ address: at.registry, abi: abis.registry, functionName: "params" })) as Record<string, any>;
  return {
    ...c,
    at,
    who,
    templateId,
    finalizedSlot,
    snapshot: await anvil.snapshot(),
    params: deployment.params,
    model: modelParams(p, CLASS_B),
  };
}

/** The model's parameters, from `BlinkRegistry.params()` of the deployed contracts; the rule switches are today's. */
function modelParams(p: Record<string, any>, cls: number): ResolutionParams {
  return {
    ...TODAYS_RESOLUTION,
    proposerBondBps: BigInt(p.proposerBondBps),
    challengeBondBps: BigInt(p.challengeBondBps),
    jurorBondCutBps: BigInt(p.jurorBondCutBps),
    resultChallengeWindow: BigInt(p.resultChallengeWindow[cls]),
    commitSeconds: BigInt(p.commitSeconds),
    revealSeconds: BigInt(p.revealSeconds),
    appealSeconds: BigInt(p.appealSeconds),
    maxRounds: BigInt(p.maxRounds),
    quorumBps: (p.quorumBps as readonly number[]).map(BigInt),
    roundCreditThreshold: (p.roundCreditThreshold as readonly number[]).map(BigInt),
    nonRevealSlashBps: BigInt(p.nonRevealSlashBps),
    incoherentSlashBps: BigInt(p.incoherentSlashBps),
    keeperReward: BigInt(p.keeperReward),
  };
}

async function tearDown(): Promise<void> {
  await chain?.anvil.stop();
  if (anvilHome) await rm(anvilHome, { recursive: true, force: true });
}

before(async () => {
  chain = await setUp();
});
after(tearDown);

/** Back to the state right after `setUp`, and the time of that state's block. */
async function reset(): Promise<bigint> {
  await chain.anvil.revert(chain.snapshot);
  chain.snapshot = await chain.anvil.snapshot();
  return (await chain.anvil.publicClient.getBlock()).timestamp;
}

interface Times {
  closeAt: bigint;
  proposalDeadline: bigint;
  hardDeadline: bigint;
}

const createArgs = (times: Times, maxPairs: bigint, specHash: Hex) => ({
  templateId: chain.templateId,
  specHash,
  specURI: "ipfs://differential",
  replay: false,
  ...times,
  maxPairs,
});

// ---------------------------------------------------------------------------------------------------------------- coverage

const coverage = new Map<string, number>();
const count = (key: string): void => void coverage.set(key, (coverage.get(key) ?? 0) + 1);

/** What the run has to reach: a sequence that stays on the happy path proves little. */
const FLOOR: Record<string, number> = {
  "ok propose": 40,
  "ok challengeResult": 30,
  "ok finalizeUnchallenged": 5,
  "ok commitVote": 200,
  "ok revealVote": 150,
  "ok settleRound": 60,
  "ok appeal": 20,
  "ok finalizeDispute": 10,
  "ok finalizeTimeout": 15,
  "ok settleVote": 200,
  "ok topUpStake": 10,
  "refused InvalidState": 20,
  "refused DeadlineViolation": 40,
  "refused SelfChallenge": 5,
  "refused ConflictedJuror": 20,
  "refused InsufficientCredit": 3,
  "refused NoWeight": 3,
  "refused InvalidChoice": 3,
  "refused InvalidVote": 10,
  "refused AlreadySettled": 10,
  "refused NoMoreAppeals": 3,
  "refused LosersPending": 3,
  "outcome YES": 5,
  "outcome NO": 5,
  "outcome INVALID": 5,
  "appeal to the highest level": 3,
  "timeout with a decided round": 3,
  "timeout with an open dispute and no decided round": 3,
  "timeout returns a restarted appeal's bond": 1,
  "timeout of an unchallenged proposal": 1,
  "timeout with no proposal": 3,
  "round restarted below quorum": 10,
  "round restarted with no majority": 10,
  "level 0 decided with exactly the quorum": 5,
  "level 1 decided with exactly the quorum": 5,
  "level 2 decided with exactly the quorum": 5,
  "level 0 restarted one wei below the quorum": 5,
  "level 1 restarted one wei below the quorum": 5,
  "level 2 restarted one wei below the quorum": 5,
  "stake added in the second a round starts": 3,
  "commit refused: the reveal would end after the hard deadline": 1,
  "commit with the reveal ending at the hard deadline": 2,
  "commit refused with the reveal ending a second after it": 2,
  "appeal in the last second that leaves the margin": 2,
  "appeal refused one second later": 2,
  "credited round": 3,
  "credit gate lifted": 3,
  "vote in a credited round": 10,
  "losing bonds with no winner": 1,
  "uneven prize split": 1,
  "opening bond returned to an overturning challenger": 1,
  "slash that does not divide evenly": 20,
  "second settlement for credit": 3,
};

// ---------------------------------------------------------------------------------------------------------------- scenario

interface VoteBook {
  readonly choice: Outcome;
  readonly weight: bigint;
  revealed: boolean;
  settled: boolean;
  /** Settled before the dispute was final, so the contract still owes it a second call for its credit. */
  creditOwed: boolean;
}

interface RoundBook {
  readonly level: bigint;
  settled: boolean;
  restarted: boolean;
  readonly votes: Map<Actor, VoteBook>;
}

type Action =
  | { kind: "propose"; by: Actor; outcome: Outcome }
  | { kind: "challengeResult"; by: Actor; claim: Outcome }
  | { kind: "finalizeUnchallenged" }
  | { kind: "commitVote"; by: Actor; choice: Outcome }
  | { kind: "revealVote"; by: Actor }
  | { kind: "settleRound" }
  | { kind: "appeal"; by: Actor; choice: Outcome }
  | { kind: "finalizeDispute" }
  | { kind: "finalizeTimeout" }
  | { kind: "settleVote"; juror: Actor; round: number }
  | { kind: "topUpStake"; juror: Actor; amount: bigint };

const show = (value: unknown): string => JSON.stringify(value, (_key, v) => (typeof v === "bigint" ? v.toString() : v));

class Scenario {
  readonly log: string[] = [];
  private readonly rounds: RoundBook[] = [];
  private decided: number | undefined;
  /** No noise, top-ups or early settlements: the stakes stay as `STAKES` has them, so the quorum boundaries hold. */
  quiet = false;
  /** The bonds posted, in order, with the answer each stands on. */
  private bonds: { backs: Outcome; amount: bigint }[] = [];
  disputeId: bigint | undefined;
  /** What the contracts held at the last read. */
  private contracts: Awaited<ReturnType<Scenario["readContracts"]>> | undefined;
  private slashedByTreasuryAtStart = 0n;
  private creationBond = 0n;
  /** The roles a lost bond has slashed below their minimum, as `account:role`. */
  private readonly lostRoles = new Set<string>();

  now = 0n;
  marketId = 0n;
  times: Times = { closeAt: 0n, proposalDeadline: 0n, hardDeadline: 0n };
  res!: StylisedResolution;
  host!: SimpleResolutionHost;
  stakes!: SimpleJurorStakes;
  private ledger!: ShareLedger<bigint>;

  constructor(
    readonly index: number,
    readonly rng: Prng,
  ) {}

  // ------------------------------------------------------------------------------------------ setup

  /** A fresh open market on both sides. `gaps` are the seconds between its deadlines. */
  async start(options: { maxPairs: bigint; toClose: bigint; toProposalDeadline: bigint; hardSlack: bigint; position: boolean; credit?: "sparse" | "broad" }): Promise<void> {
    const { at, who, abis } = chain;
    this.now = await reset();
    const credits = new Map<Actor, bigint>();
    if (options.credit) {
      await rpc(chain, "anvil_setStorageAt", [at.markets, chain.finalizedSlot, numberToHex(BigInt(chain.params.phaseInFinalizedMarkets), { size: 32 })]);
      // `sparse`: only the two smallest stakes have credit, too little for the gate to stand.
      for (const juror of options.credit === "sparse" ? (["J2", "J6"] as const) : JURORS) {
        const credit = options.credit === "sparse" ? this.rng.pick([5n, 10n]) : this.rng.pick([0n, 5n, 10n, 20n]);
        if (credit === 0n) continue;
        this.now += 1n;
        await chain.anvil.setNextTimestamp(this.now);
        await must(chain, at.markets, at.registry, abis.registry, "reportGain", [who[juror], ROLE.JUROR, credit * BigInt(chain.params.creditUnitMicros)]);
        credits.set(juror, credit);
      }
      this.log.push(`credited jurors: ${show(Object.fromEntries(credits))}`);
    }

    const window = chain.model.resultChallengeWindow;
    const rounds = chain.model.maxRounds * (chain.model.commitSeconds + chain.model.revealSeconds + chain.model.appealSeconds);
    this.now += 10n;
    const openAt = this.now + BigInt(chain.params.creationWindow[CLASS_B]!) + BigInt(chain.params.firstUseExtraWindow);
    const closeAt = openAt + options.toClose;
    const proposalDeadline = closeAt + options.toProposalDeadline;
    this.times = { closeAt, proposalDeadline, hardDeadline: proposalDeadline + window + rounds + 1n + options.hardSlack };
    await chain.anvil.setNextTimestamp(this.now);
    const created = await must(chain, who.creator, at.markets, abis.markets, "createMarket", [createArgs(this.times, options.maxPairs, keccak256(toBytes(`differential ${this.index}`)))]);
    this.marketId = events(created, "MarketCreated")[0]!.marketId as bigint;
    this.creationBond = events(created, "MarketCreated")[0]!.creationBond as bigint;
    this.now = openAt;
    await chain.anvil.setNextTimestamp(this.now);
    await must(chain, who.keeper, at.markets, abis.markets, "open", [this.marketId]);
    this.log.push(`market: maxPairs ${options.maxPairs}, closeAt = T, open at T-${options.toClose}, proposalDeadline T+${options.toProposalDeadline}, hardDeadline T+${this.times.hardDeadline - closeAt}`);
    if (options.position) await this.trade();

    const algebra = new IntegerAlgebra();
    this.ledger = new ShareLedger<bigint>(algebra);
    for (const account of this.accounts()) this.ledger.mint(account, await read<bigint>(at.busd, abis.busd, "balanceOf", [account]));
    this.host = new SimpleResolutionHost({ hasStakeOf: () => false, boundSharesOf: () => 0n });
    const maxPayout = await read<bigint>(at.markets, abis.markets, "maxPayout", [this.marketId]);
    this.host.addMarket({ marketId: this.marketId, creator: who.creator, maxPayout, ...this.times });
    this.host.setPhasedIn(options.credit !== undefined);
    // `BlinkMarkets.finalize` returns the creation bond to the creator: outside the model.
    this.host.onFinalize = () => this.ledger.transfer(at.markets, who.creator, this.creationBond);
    if (options.position) for (const holder of [who.maker, who.J6]) this.host.setPosition(this.marketId, holder);
    this.stakes = new SimpleJurorStakes();
    for (const actor of ACTORS) {
      const stake = STAKES[actor];
      if (stake !== undefined) this.stakes.setStake(who[actor], stake, 0n);
    }
    for (const [juror, credit] of credits) {
      const levels = chain.model.roundCreditThreshold.flatMap((threshold, level) => (threshold !== 0n && credit >= threshold ? [level] : []));
      this.stakes.setEligibility(who[juror], levels, 0n);
    }
    this.res = new StylisedResolution(chain.model, this.host, this.stakes, this.ledger, {
      resolutionAccount: at.resolution,
      jurorsAccount: at.jurors,
      keeperEscrowAccount: at.markets,
      treasuryAccount: at.treasury,
    });
    this.res.register(this.marketId);
    this.slashedByTreasuryAtStart = await read<bigint>(at.token, abis.token, "balanceOf", [at.treasury]);
    await this.compare("the market as opened");
  }

  /** The maker sells one YES share to J6, so both hold a position and cannot vote (rule 12). */
  private async trade(): Promise<void> {
    const { at, who, abis } = chain;
    this.now += 1n;
    const quote = {
      marketId: this.marketId,
      specHash: keccak256(toBytes(`differential ${this.index}`)),
      maker: who.maker,
      taker: who.J6,
      side: 0,
      quantity: 1n,
      priceBps: 5_000,
      validAfter: this.now - 1n,
      expiresAt: this.now + 1n,
      nonce: 1n,
      epoch: 0n,
    };
    const digest = await read<Hex>(at.markets, abis.markets, "hashQuote", [quote]);
    const signature = await chain.anvil.account(INDEX.maker).sign!({ hash: digest });
    await chain.anvil.setNextTimestamp(this.now);
    await must(chain, who.J6, at.markets, abis.markets, "fillQuote", [quote, signature]);
    this.log.push("J6 bought one share from the maker");
  }

  private accounts(): Address[] {
    const { at, who } = chain;
    return [...ACTORS.map((a) => who[a]), at.resolution, at.jurors, at.markets, at.registry, at.treasury];
  }

  // ------------------------------------------------------------------------------------------ one action on both sides

  fail(what: string, contract: unknown, model: unknown): never {
    throw new Error(
      [
        `the model and the contracts differ: ${what}`,
        `  contract: ${show(contract)}`,
        `  model:    ${show(model)}`,
        ...this.context(),
      ].join("\n"),
    );
  }

  /** How to replay the scenario, and what it has done so far. */
  context(): string[] {
    return [
      `  run seed ${RUN_SEED}, scenario ${this.index}; replay with DIFFERENTIAL_SEED=${RUN_SEED} DIFFERENTIAL_SCENARIO=${this.index}`,
      ...this.log.map((line, i) => `  ${i + 1}. ${line}`),
    ];
  }

  private same(what: string, contract: unknown, model: unknown): void {
    if (show(contract) !== show(model)) this.fail(what, contract, model);
  }

  private commitment(by: Actor, round: number, choice: Outcome): { commitment: Hex; salt: Hex } {
    const salt = keccak256(toBytes(`salt ${this.index} ${round} ${by}`));
    const commitment = keccak256(
      encodeAbiParameters(parseAbiParameters("uint256, uint256, address, uint8, bytes32"), [this.disputeId ?? 0n, BigInt(round), chain.who[by], code(choice), salt]),
    );
    return { commitment, salt };
  }

  currentRound(): number {
    return this.disputeId === undefined ? 0 : Number(this.res.disputeOf(this.disputeId).currentRound);
  }

  private callContract(action: Action): Promise<Sent> {
    const { at, who, abis } = chain;
    const resolution = (by: Actor, functionName: string, args: readonly unknown[]) => send(chain, who[by], at.resolution, abis.resolution, functionName, args);
    const dispute = this.disputeId ?? 0n;
    const round = this.currentRound();
    switch (action.kind) {
      case "propose":
        return resolution(action.by, "propose", [this.marketId, code(action.outcome), EVIDENCE, "ipfs://evidence"]);
      case "challengeResult":
        return resolution(action.by, "challengeResult", [this.marketId, code(action.claim), EVIDENCE]);
      case "finalizeUnchallenged":
        return resolution("keeper", "finalizeUnchallenged", [this.marketId]);
      case "commitVote":
        return resolution(action.by, "commitVote", [dispute, this.commitment(action.by, round, action.choice).commitment]);
      case "revealVote": {
        const vote = this.rounds[round]?.votes.get(action.by);
        const choice = vote?.choice ?? "YES";
        return resolution(action.by, "revealVote", [dispute, code(choice), this.commitment(action.by, round, choice).salt]);
      }
      case "settleRound":
        return resolution("keeper", "settleRound", [dispute]);
      case "appeal":
        return resolution(action.by, "appeal", [dispute, code(action.choice)]);
      case "finalizeDispute":
        return resolution("keeper", "finalizeDispute", [dispute]);
      case "finalizeTimeout":
        return resolution("keeper", "finalizeTimeout", [this.marketId]);
      case "settleVote":
        return resolution("keeper", "settleVote", [dispute, BigInt(action.round), who[action.juror]]);
      case "topUpStake":
        return send(chain, who[action.juror], at.jurors, abis.jurors, "stake", [action.amount]);
    }
  }

  /** Runs the model; returns the refusal's name, or what the accepted call returned. */
  private callModel(action: Action): { error: string } | { error: undefined; result: any } {
    const { who } = chain;
    const now = this.now;
    const disputeId = this.disputeId ?? 0n;
    const marketId = this.marketId;
    const keeper = who.keeper;
    try {
      const result = (() => {
        switch (action.kind) {
          case "propose":
            return this.res.propose({ marketId, proposer: who[action.by], outcome: action.outcome, now });
          case "challengeResult":
            return this.res.challengeResult({ marketId, challenger: who[action.by], claim: action.claim, now });
          case "finalizeUnchallenged":
            return this.res.finalizeUnchallenged({ marketId, keeper, now });
          case "commitVote":
            return this.res.commitVote({ disputeId, juror: who[action.by], choice: action.choice, now });
          case "revealVote":
            return this.res.revealVote({ disputeId, juror: who[action.by], now });
          case "settleRound":
            return this.res.settleRound({ disputeId, now });
          case "appeal":
            return this.res.appeal({ disputeId, appellant: who[action.by], choice: action.choice, now });
          case "finalizeDispute":
            return this.res.finalizeDispute({ disputeId, keeper, now });
          case "finalizeTimeout":
            return this.res.finalizeTimeout({ marketId, keeper, now });
          case "settleVote":
            return this.res.settleVote({ disputeId, round: BigInt(action.round), juror: who[action.juror], now });
          case "topUpStake":
            this.stakes.setStake(who[action.juror], this.stakes.stakeNow(who[action.juror]) + action.amount, now);
            return undefined;
        }
      })();
      return { error: undefined, result };
    } catch (error) {
      if (error instanceof ResolutionRevert) return { error: error.error };
      throw error; // `play` adds how to replay it
    }
  }

  /**
   * `settleVote` of a coherent vote of a level's deciding round while a loser of that level is unsettled: the contract
   * pays the level's slashes to its coherent jurors, so it takes the losers first (juror rewards).
   */
  private losersPending(round: number, juror: Actor): boolean {
    if (this.disputeId === undefined || this.decided === undefined) return false;
    const dispute = this.res.disputeOf(this.disputeId);
    const book = this.rounds[round];
    const vote = book?.votes.get(juror);
    if (!dispute.settled || dispute.timedOut || !book || !book.settled || book.restarted || !vote || vote.settled || !vote.revealed) return false;
    const final = this.res.roundOf(this.disputeId, BigInt(this.decided)).leadingChoice;
    // A level above the decided round's never decided, so `book` is of a level at or below it.
    if (vote.choice !== final) return false;
    return this.rounds.some(
      (r) => r.level === book.level && r.settled && [...r.votes.values()].some((v) => !v.settled && (!v.revealed || (!r.restarted && v.choice !== final))),
    );
  }

  private creditOwed(round: number, juror: Actor): boolean {
    if (this.disputeId === undefined || round !== this.decided) return false;
    const dispute = this.res.disputeOf(this.disputeId);
    return dispute.settled && !dispute.timedOut && (this.rounds[round]?.votes.get(juror)?.creditOwed ?? false);
  }

  /** Sends `action` to both sides at `at` (never before the last action) and compares. Returns whether it was accepted. */
  async act(action: Action, at: bigint = this.now): Promise<boolean> {
    if (at > this.now) this.now = at;
    this.log.push(`T${this.now - this.times.closeAt >= 0n ? "+" : ""}${this.now - this.times.closeAt} ${show(action)}`);
    const waitsForLosers = action.kind === "settleVote" && this.losersPending(action.round, action.juror);
    const secondForCredit = action.kind === "settleVote" && this.creditOwed(action.round, action.juror);
    const round = this.currentRound();
    const before = this.disputeId === undefined ? undefined : this.res.disputeOf(this.disputeId);
    const quorum = action.kind === "settleRound" && before ? this.res.roundOf(this.disputeId!) : undefined;
    const treasurySlashed = this.res.treasurySlashed;
    const roleGone =
      (action.kind === "propose" && this.lostRoles.has(`${chain.who[action.by]}:${ROLE.PROPOSER}`)) ||
      (action.kind === "challengeResult" && this.lostRoles.has(`${chain.who[action.by]}:${ROLE.CHALLENGER}`));

    await chain.anvil.setNextTimestamp(this.now);
    const sent = await this.callContract(action);
    const minedAt = (await chain.anvil.publicClient.getBlock({ blockNumber: sent.receipt.blockNumber })).timestamp;
    assert.equal(minedAt, this.now, "the block has the time the model is given");

    let accepted: boolean;
    if (waitsForLosers) {
      this.same("a coherent vote waits for its level's losers", sent.error, "LosersPending");
      count("refused LosersPending");
      accepted = false;
    } else if (roleGone) {
      this.same("a role a lost bond has slashed below its minimum", sent.error, "MissingRole");
      assert.ok(this.callModel(action).error, "the model refuses the call too");
      count("refused MissingRole");
      accepted = false;
    } else {
      const outcome = this.callModel(action);
      if (secondForCredit) {
        this.same("the second settlement of a vote, for its credit", sent.error ?? "accepted", "accepted");
        this.same("the model, which has no credit, has settled the vote", outcome.error, "AlreadySettled");
        const [event] = events(sent.receipt, "VoteSettled");
        this.same("a second settlement moves nothing", { slash: event!.slash, reward: event!.reward }, { slash: 0n, reward: 0n });
        this.rounds[action.round]!.votes.get(action.juror)!.creditOwed = false;
        count("second settlement for credit");
        accepted = true;
      } else {
        this.same(`${action.kind}: accepted or refused`, sent.error ?? "accepted", outcome.error ?? "accepted");
        accepted = outcome.error === undefined;
        count(accepted ? `ok ${action.kind}` : `refused ${outcome.error}`);
        if (accepted) this.accept(action, sent.receipt, (outcome as { result: any }).result, round, treasurySlashed);
        if (quorum && accepted) this.noteQuorum(quorum, (outcome as { result: any }).result.tied);
        if (action.kind === "commitVote" && outcome.error === "DeadlineViolation" && this.disputeId !== undefined && !this.res.disputeOf(this.disputeId).settled) {
          const current = this.res.roundOf(this.disputeId);
          if (!current.settled && this.now < current.commitEnd && this.now < this.times.hardDeadline && current.revealEnd > this.times.hardDeadline)
            count("commit refused: the reveal would end after the hard deadline");
        }
      }
    }
    await this.compare(`after ${action.kind}`, sent.error !== undefined);
    return accepted;
  }

  /** Counts the settlements that the quorum alone decided, one wei either way. */
  private noteQuorum(round: { level: bigint; committedWeight: bigint; quorumWeight: bigint }, tied: boolean): void {
    if (tied) return;
    if (round.committedWeight === round.quorumWeight) count(`level ${round.level} decided with exactly the quorum`);
    if (round.committedWeight === round.quorumWeight - 1n) count(`level ${round.level} restarted one wei below the quorum`);
  }

  /** What an accepted call returned or emitted, on both sides; and the test's own record of the dispute. */
  private accept(action: Action, receipt: TransactionReceipt, result: any, round: number, treasurySlashedBefore: bigint): void {
    const { at } = chain;
    // Roles are outside the model: a lost bond also sends part of the loser's role stake to the treasury.
    for (const slashed of events(receipt, "RoleSlashed")) {
      this.ledger.transfer(at.registry, at.treasury, slashed.amount as bigint);
      this.lostRoles.add(`${slashed.account}:${slashed.role}`);
    }
    switch (action.kind) {
      case "propose": {
        const [event] = events(receipt, "Proposed");
        this.same("the proposal's bond and challenge window", { bond: event!.bond, challengeEnd: event!.challengeEnd }, { bond: result.bond, challengeEnd: result.challengeEnd });
        this.sameBondRounding(event!.bond as bigint, chain.model.proposerBondBps);
        this.bonds = [{ backs: action.outcome, amount: result.bond }];
        return;
      }
      case "challengeResult": {
        this.disputeId = result.disputeId as bigint;
        const [event] = events(receipt, "DisputeOpened");
        this.same("the dispute and the challenger's bond", { disputeId: event!.disputeId, bond: event!.bond }, { disputeId: result.disputeId, bond: result.bond });
        this.sameBondRounding(event!.bond as bigint, chain.model.challengeBondBps);
        this.bonds.push({ backs: action.claim, amount: result.bond });
        this.newRound();
        return;
      }
      case "appeal": {
        const [event] = events(receipt, "Appealed");
        this.same("the appeal's bond and level", { bond: event!.bond, level: BigInt(event!.appealRound) }, { bond: result.bond, level: result.level });
        if (result.level === chain.model.maxRounds - 1n) count("appeal to the highest level");
        this.bonds.push({ backs: action.choice, amount: result.bond });
        this.newRound();
        return;
      }
      case "commitVote":
        this.rounds[round]!.votes.set(action.by, { choice: action.choice, weight: result.weight, revealed: false, settled: false, creditOwed: false });
        if (this.res.roundOf(this.disputeId!).creditThreshold !== 0n) count("vote in a credited round");
        this.same("the vote's weight", events(receipt, "VoteCommitted")[0]!.weight, result.weight);
        return;
      case "revealVote":
        this.rounds[round]!.votes.get(action.by)!.revealed = true;
        return;
      case "settleRound": {
        const book = this.rounds[round]!;
        book.settled = true;
        book.restarted = result.restarted;
        const settled = events(receipt, "RoundSettled")[0];
        this.same(
          "the round's result",
          settled ? { restarted: false, leading: OUTCOMES[Number(settled.choice)] } : { restarted: events(receipt, "RoundRestarted").length === 1, leading: undefined },
          { restarted: result.restarted, leading: result.leadingChoice },
        );
        if (result.restarted) {
          count(result.quorumMet ? "round restarted with no majority" : "round restarted below quorum");
          this.newRound();
        } else this.decided = round;
        return;
      }
      case "finalizeUnchallenged":
        this.same("the returned proposal bond", events(receipt, "UnchallengedFinalized")[0]!.returnedBond, result.bond);
        return;
      case "finalizeDispute":
        this.noteBonds(result);
        return;
      case "finalizeTimeout": {
        const dispute = this.disputeId === undefined ? undefined : this.res.disputeOf(this.disputeId);
        if (dispute && !dispute.timedOut) {
          count("timeout with a decided round");
          if (result.returnedBond > 0n) count("timeout returns a restarted appeal's bond");
        } else if (dispute) {
          count("timeout with an open dispute and no decided round");
          this.same("the returned bonds", events(receipt, "TimeoutFinalized")[0]!.returnedBond, result.returnedBond);
        } else if (this.res.proposalOf(this.marketId)) {
          count("timeout of an unchallenged proposal");
          this.same("the returned proposal bond", events(receipt, "UnchallengedFinalized")[0]!.returnedBond, result.returnedBond);
        } else count("timeout with no proposal");
        return;
      }
      case "settleVote": {
        const [event] = events(receipt, "VoteSettled");
        this.same("the slash", event!.slash, result.slashed);
        const vote = this.rounds[action.round]!.votes.get(action.juror)!;
        const final = this.res.disputeOf(this.disputeId!).settled;
        vote.settled = true;
        vote.creditOwed = !final && !this.rounds[action.round]!.restarted;
        const bps = vote.revealed ? chain.model.incoherentSlashBps : chain.model.nonRevealSlashBps;
        if (result.slashed > 0n && (vote.weight * bps) % BPS !== 0n) count("slash that does not divide evenly");
        if (this.res.treasurySlashed !== treasurySlashedBefore) count("slash to the treasury");
        return;
      }
      case "topUpStake":
        return;
    }
  }

  /**
   * The model's header says its bonds round down as `BlinkResolution` does. The contract's base is `maxPairs` x 1,000,000
   * micros, a multiple of 10,000, so on these contracts floor and ceiling give the same bond whatever the bps: the
   * direction cannot be observed here, and this pins that fact and the value.
   */
  private sameBondRounding(bond: bigint, bps: bigint): void {
    const base = this.host.market(this.marketId).maxPayout;
    assert.equal((base * bps) % BPS, 0n, "a market's bond base divides evenly");
    this.same("the bond is floor(maxPayout x bps / 10,000)", bond, (base * bps) / BPS);
  }

  private noteBonds(result: { challengerWins: boolean; payouts: Map<string, bigint>; jurorCut: bigint; outcome: Outcome }): void {
    if (this.res.overturnWinner(this.marketId) === undefined) count("losing bonds with no winner");
    const challenger = this.res.disputeOf(this.disputeId!).challenger as Address;
    const bond = (this.host.market(this.marketId).maxPayout * chain.model.challengeBondBps) / BPS;
    if (result.challengerWins && result.payouts.get(challenger) === bond) count("opening bond returned to an overturning challenger");
    // The winners share the lost bonds less the juror cut by their bonds' weight, each rounded down, the last taking the rest.
    const winners = this.bonds.filter((b) => b.backs === result.outcome);
    const winning = winners.reduce((sum, b) => sum + b.amount, 0n);
    const lost = this.bonds.reduce((sum, b) => sum + b.amount, 0n) - winning - (result.challengerWins && this.bonds[1]!.backs !== result.outcome ? this.bonds[1]!.amount : 0n);
    const prizes = lost - result.jurorCut;
    if (winners.some((b) => (prizes * b.amount) % winning !== 0n)) count("uneven prize split");
  }

  private newRound(): void {
    const view = this.res.roundOf(this.disputeId!);
    this.rounds.push({ level: view.level, settled: false, restarted: false, votes: new Map() });
    if (view.creditThreshold !== 0n) count("credited round");
    else if (view.level > 0n && this.host.phasedIn()) count("credit gate lifted");
  }

  // ------------------------------------------------------------------------------------------ comparison

  async readContracts() {
    const { at, who, abis } = chain;
    const accounts = this.accounts();
    const jurors = ACTORS.filter((a) => STAKES[a] !== undefined);
    const resolution = <T>(fn: string, args: readonly unknown[]) => read<T>(at.resolution, abis.resolution, fn, args);
    const [market, proposer, proposed, undecided, bountyWinner, balances, staked, treasuryTokens, dispute] = await Promise.all([
      read<any>(at.markets, abis.markets, "getMarket", [this.marketId]),
      resolution<Address>("proposerOf", [this.marketId]),
      resolution<number>("proposedOutcome", [this.marketId]),
      resolution<boolean>("undecided", [this.marketId]),
      resolution<Address>("bountyWinner", [this.marketId]),
      Promise.all(accounts.map((a) => read<bigint>(at.busd, abis.busd, "balanceOf", [a]))),
      Promise.all(jurors.map((a) => read<bigint>(at.jurors, abis.jurors, "slashableStake", [who[a]]))),
      read<bigint>(at.token, abis.token, "balanceOf", [at.treasury]),
      this.disputeId === undefined ? undefined : resolution<[any, any]>("getDispute", [this.disputeId]),
    ]);
    const snapshot = dispute
      ? await Promise.all([
          read<bigint>(at.jurors, abis.jurors, "totalStakeAt", [dispute[1].snapshotAt]),
          read<bigint>(at.jurors, abis.jurors, "eligibleStakeAt", [dispute[1].level, dispute[1].snapshotAt]),
        ])
      : undefined;
    return { market, proposer, proposed, undecided, bountyWinner, balances, staked, treasuryTokens, dispute, snapshot };
  }

  /** `reverted`: the last call reverted, so the contracts hold what they held when they were last read. */
  private async compare(when: string, reverted = false): Promise<void> {
    const { at, who } = chain;
    const accounts = this.accounts();
    const jurors = ACTORS.filter((a) => STAKES[a] !== undefined);
    if (!reverted || !this.contracts) this.contracts = await this.readContracts();
    const { market, proposer, proposed, undecided, bountyWinner, balances, staked, treasuryTokens, dispute, snapshot } = this.contracts;
    const phase = this.res.phaseOf(this.marketId);
    const final = this.host.finalOf(this.marketId);
    this.same(`${when}: the market's state and outcome`, { state: STATE[market.state], outcome: market.state === 4 ? OUTCOMES[market.finalOutcome] : undefined }, { state: phase, outcome: final });
    const proposal = this.res.proposalOf(this.marketId);
    this.same(
      `${when}: the proposal`,
      { proposer: /^0x0+$/.test(proposer) ? undefined : proposer, outcome: /^0x0+$/.test(proposer) ? undefined : OUTCOMES[proposed] },
      { proposer: proposal?.proposer, outcome: proposal?.outcome },
    );
    if (final !== undefined) {
      const context = this.res.feeContext(this.marketId, final);
      this.same(
        `${when}: what distributeFees reads`,
        { proposalWon: !/^0x0+$/.test(proposer) && OUTCOMES[proposed] === final && !undecided, overturnWinner: /^0x0+$/.test(bountyWinner) ? undefined : bountyWinner },
        { proposalWon: context.proposalWon, overturnWinner: this.res.overturnWinner(this.marketId) },
      );
    }
    const names = [...ACTORS, "resolution", "jurors", "markets", "registry", "treasury"];
    this.same(
      `${when}: bUSD balances`,
      Object.fromEntries(names.map((n, i) => [n, balances[i]])),
      Object.fromEntries(names.map((n, i) => [n, this.ledger.balanceOf(accounts[i]!)])),
    );
    this.same(`${when}: juror stakes`, Object.fromEntries(jurors.map((a, i) => [a, staked[i]])), Object.fromEntries(jurors.map((a) => [a, this.stakes.stakeNow(who[a])])));
    this.same(`${when}: tokens slashed to the treasury`, treasuryTokens - this.slashedByTreasuryAtStart, this.res.treasurySlashed);
    if (!dispute) return;

    const [d, r] = dispute;
    const view = this.res.disputeOf(this.disputeId!);
    this.same(
      `${when}: the dispute`,
      { challenger: d.challenger, currentRound: d.currentRound, appealRound: BigInt(d.appealRound), lastBond: d.lastBond, settled: d.settled, timedOut: d.timedOut },
      { challenger: view.challenger, currentRound: view.currentRound, appealRound: view.appealRound, lastBond: view.lastBond, settled: view.settled, timedOut: view.timedOut },
    );
    const round = this.res.roundOf(this.disputeId!);
    const [total, eligible] = snapshot!;
    const decided = r.settled && !r.restarted;
    this.same(
      `${when}: round ${view.currentRound}`,
      {
        level: BigInt(r.level),
        creditThreshold: BigInt(r.creditThreshold),
        snapshotAt: r.snapshotAt,
        commitEnd: r.commitEnd,
        revealEnd: r.revealEnd,
        appealEnd: r.appealEnd,
        snapshotTotalStake: total,
        // The contract's eligible total is zero for a level without a threshold.
        snapshotEligibleStake: (chain.model.roundCreditThreshold[r.level] ?? 0n) === 0n ? 0n : eligible,
        committedWeight: r.committedWeight,
        revealedWeight: r.revealedWeight,
        committers: r.committers,
        revealers: r.revealers,
        settled: r.settled,
        restarted: r.restarted,
        leading: decided ? OUTCOMES[r.leadingChoice] : undefined,
      },
      {
        level: round.level,
        creditThreshold: round.creditThreshold,
        snapshotAt: round.snapshotAt,
        commitEnd: round.commitEnd,
        revealEnd: round.revealEnd,
        appealEnd: round.appealEnd,
        snapshotTotalStake: this.stakes.totalStakeAt(round.snapshotAt),
        snapshotEligibleStake: (chain.model.roundCreditThreshold[Number(round.level)] ?? 0n) === 0n ? 0n : this.stakes.eligibleStakeAt(Number(round.level), round.snapshotAt),
        committedWeight: round.committedWeight,
        revealedWeight: [round.revealedWeight.YES, round.revealedWeight.NO, round.revealedWeight.INVALID],
        committers: round.committers,
        revealers: round.revealers,
        settled: round.settled,
        restarted: round.restarted,
        leading: round.leadingChoice,
      },
    );
  }

  // ------------------------------------------------------------------------------------------ the generator

  final(): boolean {
    return this.res.phaseOf(this.marketId) === "FINAL";
  }

  private shuffle<T>(items: readonly T[]): T[] {
    const out = [...items];
    for (let i = out.length - 1; i > 0; i--) {
      const j = this.rng.below(i + 1);
      [out[i], out[j]] = [out[j]!, out[i]!];
    }
    return out;
  }

  /**
   * Now and then a juror adds stake just before a call that starts a round, a second before it or in its own second: the
   * snapshot is the second before the round starts, so only the first counts. `at` is the time of that call.
   */
  async stakeBefore(at: bigint): Promise<bigint> {
    const start = at > this.now ? at : this.now;
    if (this.quiet || !this.rng.chance(1, 5)) return start;
    const same = this.rng.chance(1, 2) || start === this.now;
    const juror = this.rng.pick(JURORS);
    await this.act({ kind: "topUpStake", juror, amount: this.rng.between(1n, 3n) * UNIT + this.rng.between(0n, 9n) }, same ? start : start - 1n);
    if (same) count("stake added in the second a round starts");
    return start;
  }

  /** A time in [now, end - 1], often exactly `end - 1`; `now` when that window is over. */
  private within(end: bigint): bigint {
    if (end - 1n <= this.now) return this.now;
    if (this.rng.chance(1, 8)) return end - 1n;
    const room = end - 1n - this.now;
    return this.now + this.rng.between(0n, room < 3n ? room : 3n);
  }

  /** `end`, or a little after it. */
  private from(end: bigint): bigint {
    const start = end > this.now ? end : this.now;
    return this.rng.chance(2, 3) ? start : start + this.rng.between(1n, 5n);
  }

  private otherThan(outcome: Outcome): Outcome {
    return this.rng.pick(OUTCOMES.filter((o) => o !== outcome));
  }

  /** Any action at all, at the current time or just after: mostly refused, and both sides must say the same. */
  async noise(chance = 6): Promise<void> {
    if (this.quiet || !this.rng.chance(1, chance)) return;
    const juror = this.rng.pick([...JURORS, "creator", "proposer", "challenger", "appellantA", "appellantB", "maker", "keeper"] as const);
    const poster = this.rng.pick(POSTERS);
    const rounds = this.rounds.length;
    const choices: Action[] = [
      { kind: "propose", by: poster, outcome: this.rng.pick(OUTCOMES) },
      { kind: "challengeResult", by: poster, claim: this.rng.pick(OUTCOMES) },
      { kind: "finalizeUnchallenged" },
      { kind: "finalizeTimeout" },
    ];
    if (rounds > 0)
      choices.push(
        { kind: "commitVote", by: juror, choice: this.rng.pick(OUTCOMES) },
        { kind: "commitVote", by: juror, choice: this.rng.pick(OUTCOMES) },
        { kind: "revealVote", by: juror },
        { kind: "revealVote", by: juror },
        { kind: "settleRound" },
        { kind: "appeal", by: poster, choice: this.rng.pick(OUTCOMES) },
        { kind: "finalizeDispute" },
        { kind: "settleVote", juror, round: this.rng.below(rounds + 1) },
        { kind: "settleVote", juror, round: this.rng.below(rounds + 1) },
      );
    const action = this.rng.pick(choices);
    // Noise must not finish the scenario before its flavor plays out: finishing calls are tried only where they fail.
    const end = this.finishes(action);
    if (end) return;
    await this.act(action, this.now + this.rng.between(0n, 1n));
  }

  private finishes(action: Action): boolean {
    const at = this.now + 1n;
    if (this.final()) return false;
    if (action.kind === "finalizeTimeout") return at >= this.times.hardDeadline;
    if (action.kind === "finalizeUnchallenged") {
      const proposal = this.res.proposalOf(this.marketId);
      return this.res.phaseOf(this.marketId) === "PROPOSED" && proposal !== undefined && at >= proposal.challengeEnd;
    }
    if (action.kind === "finalizeDispute" && this.disputeId !== undefined) {
      const round = this.res.roundOf(this.disputeId);
      return round.settled && !round.restarted && at >= round.appealEnd;
    }
    return false;
  }

  /** The votes of one round, by plan: who votes what, and who never reveals. */
  private plan(level: number, kind: string): { juror: Actor; choice: Outcome; reveals: boolean }[] {
    const choice = this.rng.pick(OUTCOMES);
    const vote = (juror: Actor, c: Outcome = choice, reveals = true) => ({ juror, choice: c, reveals });
    switch (kind) {
      case "exact":
        return EXACT[level]!.map((j) => vote(j));
      case "below":
        return BELOW[level]!.map((j) => vote(j));
      case "all":
        return this.shuffle(JURORS).map((j) => (this.rng.chance(1, 5) ? vote(j, this.otherThan(choice)) : vote(j, choice, !this.rng.chance(1, 8))));
      case "tie": {
        const other = this.otherThan(choice);
        return [vote("J0"), vote("J1", other), vote("J2", other)];
      }
      case "split": {
        const [a, b, c] = this.shuffle(OUTCOMES);
        return [vote("J0", a), vote("J3", b), vote("J2", c)];
      }
      case "one wei":
        return [vote("J0"), vote("J3", this.otherThan(choice))];
      case "withheld":
        return this.shuffle(JURORS)
          .slice(0, 3 + this.rng.below(3))
          .map((j) => vote(j, choice, false));
      case "silent":
        return [];
      default:
        return this.shuffle(JURORS)
          .slice(0, 1 + this.rng.below(6))
          .map((j) => vote(j, this.rng.chance(3, 4) ? choice : this.otherThan(choice), !this.rng.chance(1, 6)));
    }
  }

  /** Commits, reveals and settles the current round, unless `stopAt` says to leave it where it is. */
  async playRound(kind: string, stopAt: "commit" | "reveal" | "settled" = "settled"): Promise<void> {
    const round = this.res.roundOf(this.disputeId!);
    const votes = this.plan(Number(round.level), kind);
    this.log.push(`round ${round.index} (level ${round.level}): plan ${kind}`);
    if (!this.quiet && kind !== "exact" && kind !== "below" && this.rng.chance(1, 6)) {
      const juror = this.rng.pick(JURORS);
      await this.act({ kind: "topUpStake", juror, amount: this.rng.between(1n, 20n) * UNIT + this.rng.between(0n, 9n) });
    }
    for (const v of votes) {
      if (this.now >= this.times.hardDeadline) return;
      await this.act({ kind: "commitVote", by: v.juror, choice: v.choice }, this.within(round.commitEnd));
      if (this.rng.chance(1, 12)) await this.act({ kind: "commitVote", by: v.juror, choice: v.choice });
      await this.noise(10);
    }
    // Not all of these are conflicted in every scenario: whoever is not, votes, with a stake that moves the sum.
    if (!this.quiet && this.rng.chance(1, 3)) {
      const conflicted = this.rng.pick(["creator", "proposer", "challenger", "appellantA", "maker", "J6"] as const);
      await this.act({ kind: "commitVote", by: conflicted, choice: this.rng.pick(OUTCOMES) }, this.within(round.commitEnd));
    }
    if (this.rng.chance(1, 8)) await this.act({ kind: "commitVote", by: this.rng.pick(["keeper", "appellantB"] as const), choice: "YES" }, this.within(round.commitEnd));
    if (votes.length > 0 && this.rng.chance(1, 8)) await this.act({ kind: "revealVote", by: votes[0]!.juror }, this.within(round.commitEnd));
    if (stopAt === "commit" || this.final()) return;
    if (this.rng.chance(1, 8)) await this.act({ kind: "commitVote", by: this.rng.pick(JURORS), choice: "YES" }, round.commitEnd > this.now ? round.commitEnd : this.now);

    for (const v of this.shuffle(votes)) {
      if (!v.reveals) continue;
      const at = this.now >= round.commitEnd ? this.within(round.revealEnd) : round.commitEnd;
      await this.act({ kind: "revealVote", by: v.juror }, at);
      if (this.rng.chance(1, 12)) await this.act({ kind: "revealVote", by: v.juror });
      await this.noise(10);
    }
    if (stopAt === "reveal" || this.final()) return;
    if (this.rng.chance(1, 5)) await this.act({ kind: "settleRound" }, round.revealEnd - 1n > this.now ? round.revealEnd - 1n : this.now);
    if (!this.final() && this.res.disputeOf(this.disputeId!).currentRound === round.index) await this.act({ kind: "settleRound" }, await this.stakeBefore(this.from(round.revealEnd)));
  }

  /** Some settlements while the dispute is open: withheld votes may go, revealed ones of a counted round may not. */
  async settleSome(): Promise<void> {
    if (this.quiet) return;
    const vote = (v: { juror: Actor; round: number }) => this.rounds[v.round]!.votes.get(v.juror)!;
    // Withheld votes first: they are the ones that settle now, and the decided round's are owed their credit later.
    const votes = this.shuffle(this.votes().filter((v) => !vote(v).settled)).sort((a, b) => Number(vote(a).revealed) - Number(vote(b).revealed));
    for (const v of votes.slice(0, this.rng.below(4))) await this.act({ kind: "settleVote", juror: v.juror, round: v.round });
  }

  private votes(): { juror: Actor; round: number }[] {
    return this.rounds.flatMap((r, round) => [...r.votes.keys()].map((juror) => ({ juror, round })));
  }

  /** Tries an appeal that must be refused, on the settled current round. */
  async badAppeal(): Promise<void> {
    const view = this.res.roundOf(this.disputeId!);
    const leading = view.leadingChoice!;
    const voters = [...this.rounds[Number(view.index)]!.votes.keys()];
    const kind = this.rng.below(4);
    if (kind === 0) await this.act({ kind: "appeal", by: this.rng.pick(["appellantA", "appellantB"] as const), choice: leading }, this.within(view.appealEnd));
    else if (kind === 1) {
      const proposal = this.res.proposalOf(this.marketId)!;
      // The proposer backing anything but its proposal, or the challenger backing the proposal, opposes its own bond.
      const by = this.rng.pick(["proposer", "challenger"] as const);
      const choice = by === "challenger" ? proposal.outcome : this.otherThan(proposal.outcome);
      if (choice !== leading) await this.act({ kind: "appeal", by, choice }, this.within(view.appealEnd));
    } else if (kind === 2 && voters.includes("J4")) await this.act({ kind: "appeal", by: "J4", choice: this.otherThan(leading) }, this.within(view.appealEnd));
    else await this.act({ kind: "appeal", by: "appellantA", choice: this.otherThan(leading) }, view.appealEnd > this.now ? view.appealEnd : this.now);
  }

  /** Appeals the settled current round from an account the rules allow; returns whether it was accepted. */
  async appeal(): Promise<boolean> {
    const view = this.res.roundOf(this.disputeId!);
    const proposal = this.res.proposalOf(this.marketId)!;
    const choice = this.otherThan(view.leadingChoice!);
    const bonded = this.rng.chance(1, 3);
    // An account that already posted a bond may appeal only for the side it is on.
    const voted = this.rounds[Number(view.index)]!.votes.has("J4");
    const by: Actor =
      bonded && choice === proposal.outcome ? "proposer" : this.rng.pick(voted ? (["appellantA", "appellantB"] as const) : (["appellantA", "appellantB", "J4"] as const));
    return this.act({ kind: "appeal", by, choice }, await this.stakeBefore(this.within(view.appealEnd)));
  }

  async finalizeDispute(): Promise<void> {
    const view = this.res.roundOf(this.disputeId!);
    if (this.rng.chance(1, 4) && view.appealEnd - 1n > this.now) await this.act({ kind: "finalizeDispute" }, view.appealEnd - 1n);
    await this.act({ kind: "finalizeDispute" }, this.from(view.appealEnd));
  }

  async timeout(): Promise<void> {
    const hard = this.times.hardDeadline;
    if (this.rng.chance(1, 3) && hard - 1n > this.now) await this.act({ kind: "finalizeTimeout" }, hard - 1n);
    if (this.disputeId !== undefined && this.rng.chance(1, 3)) {
      await this.act({ kind: this.rng.pick(["settleRound", "finalizeDispute"] as const) }, this.from(hard));
      await this.act({ kind: "appeal", by: "appellantB", choice: this.rng.pick(OUTCOMES) });
    }
    await this.act({ kind: "finalizeTimeout" }, this.from(hard));
  }

  /** After the market is final: every vote of every round, in any order, until all are settled. */
  async settleAll(): Promise<void> {
    assert.ok(this.final(), "the scenario ends the market");
    await this.noise(1);
    await this.act({ kind: "finalizeTimeout" }, this.now + 1n);
    for (let pass = 0; pass < 4; pass++) {
      const open = this.votes().filter((v) => {
        const vote = this.rounds[v.round]!.votes.get(v.juror)!;
        return !vote.settled || vote.creditOwed;
      });
      for (const v of this.shuffle(open)) {
        await this.act({ kind: "settleVote", juror: v.juror, round: v.round }, this.now + this.rng.between(0n, 2n));
        if (this.rng.chance(1, 10)) await this.act({ kind: "settleVote", juror: v.juror, round: v.round });
        await this.noise(12);
      }
    }
    for (const v of this.votes()) assert.ok(this.rounds[v.round]!.votes.get(v.juror)!.settled, "every vote was settled");
    const all = this.votes();
    if (all.length > 0) await this.act({ kind: "settleVote", ...this.rng.pick(all) });
    await this.act({ kind: "settleVote", juror: "keeper", round: 0 });
    count(`outcome ${this.host.finalOf(this.marketId)}`);
  }
}

// ---------------------------------------------------------------------------------------------------------------- flavors

const DECIDING = ["exact", "all", "one wei", "exact", "all", "random"] as const;
const RESTARTING = ["below", "tie", "split", "silent", "withheld", "below", "tie"] as const;
const ANY = [...DECIDING, ...RESTARTING] as const;
const FLAVORS = ["unchallenged", "single", "ladder", "ladder", "decided timeout", "undecided timeout", "chaos", "boundaries", "deadlines"] as const;

/** Plays scenario `index`; any failure, also one of the generator or of a transaction, says how to replay it. */
async function play(index: number): Promise<void> {
  const rng = new Prng(scenarioSeed(RUN_SEED, index));
  const s = new Scenario(index, rng);
  try {
    await playFlavor(s, index, rng);
  } catch (error) {
    if (error instanceof Error && error.message.includes("replay with")) throw error;
    throw new Error([`${String(error)}`, ...s.context()].join("\n"), { cause: error });
  }
}

async function playFlavor(s: Scenario, index: number, rng: Prng): Promise<void> {
  const flavor = FLAVORS[index % FLAVORS.length]!;
  // These two set exact sums and exact times, which noise, top-ups and credit would move.
  s.quiet = flavor === "boundaries" || flavor === "deadlines";
  // Each other flavor runs both with and without the credit thresholds as the index advances.
  const cycle = Math.floor(index / FLAVORS.length);
  const credit = s.quiet || cycle % 2 === 0 ? undefined : cycle % 4 === 3 ? "sparse" : "broad";
  const short = flavor === "decided timeout" || flavor === "undecided timeout" || (flavor === "chaos" && rng.chance(1, 2));
  s.log.push(`flavor ${flavor}${credit ? `, credit thresholds on, ${credit} credit` : ""}`);
  await s.start({
    maxPairs: rng.pick([1n, 7n, 11n, 13n, 50n]),
    toClose: rng.between(3n, 40n),
    toProposalDeadline: rng.between(2n, 60n),
    hardSlack: short ? rng.between(0n, 60n) : rng.between(600n, 2_000n),
    position: rng.chance(1, 2),
    ...(credit ? { credit } : {}),
  });
  const { closeAt, proposalDeadline } = s.times;

  // Before the proposal: too early, and calls that need a proposal or a dispute.
  if (rng.chance(1, 3)) await s.act({ kind: "propose", by: "proposer", outcome: rng.pick(OUTCOMES) }, closeAt - 1n);
  if (rng.chance(1, 4)) await s.act({ kind: "finalizeUnchallenged" });
  await s.noise(3);
  // Every third `chaos` scenario gets no proposal (but one the noise makes) and runs into the hard deadline.
  if (flavor === "chaos" && cycle % 3 === 0) {
    if (rng.chance(1, 2)) await s.act({ kind: "propose", by: "proposer", outcome: rng.pick(OUTCOMES) }, proposalDeadline);
    else await s.act({ kind: "finalizeUnchallenged" }, proposalDeadline);
    await s.timeout();
    return s.settleAll();
  }
  await s.act({ kind: "propose", by: "proposer", outcome: rng.pick(OUTCOMES) }, rng.chance(1, 3) ? closeAt : closeAt + rng.between(0n, proposalDeadline - closeAt - 1n));
  // Noise may have proposed first: the flavor goes on with the proposal that stands.
  const { outcome, challengeEnd, proposer } = s.res.proposalOf(s.marketId)!;
  const challenger: Actor = proposer === chain.who.challenger ? "appellantA" : "challenger";
  if (rng.chance(1, 4)) await s.act({ kind: "propose", by: "challenger", outcome: rng.pick(OUTCOMES) });
  if (rng.chance(1, 4)) await s.act({ kind: "challengeResult", by: "proposer", claim: rng.pick(OUTCOMES) });
  if (rng.chance(1, 5)) await s.act({ kind: "challengeResult", by: "challenger", claim: outcome });

  if (flavor === "unchallenged" && s.disputeId === undefined) {
    if (rng.chance(1, 2)) await s.act({ kind: "finalizeUnchallenged" }, challengeEnd - 1n);
    if (rng.chance(1, 3)) await s.act({ kind: "challengeResult", by: "challenger", claim: outcome === "YES" ? "NO" : "YES" }, challengeEnd);
    if (cycle % 3 === 0) await s.timeout();
    else await s.act({ kind: "finalizeUnchallenged" }, rng.chance(1, 4) ? s.times.hardDeadline + rng.between(0n, 3n) : challengeEnd + rng.between(0n, 3n));
    return s.settleAll();
  }

  const claim = rng.pick(OUTCOMES.filter((o) => o !== outcome));
  if (s.disputeId === undefined) await s.act({ kind: "challengeResult", by: challenger, claim }, await s.stakeBefore(rng.chance(1, 4) ? challengeEnd - 1n : s.now));
  if (rng.chance(1, 3)) await s.act({ kind: "finalizeUnchallenged" }, challengeEnd > s.now ? challengeEnd : s.now);

  if (flavor === "deadlines") {
    await aroundTheHardDeadline(s, cycle % 4);
  } else if (flavor === "boundaries") {
    // At every level, a round one wei short of the quorum and then one exactly at it.
    for (let level = 0; BigInt(level) < chain.model.maxRounds; level++) {
      await s.playRound("below");
      await s.playRound("exact");
      if (BigInt(level) + 1n < chain.model.maxRounds) await s.appeal();
    }
    await s.finalizeDispute();
  } else if (flavor === "single" || flavor === "unchallenged") {
    if (rng.chance(1, 2)) await s.playRound(rng.pick(RESTARTING));
    await s.playRound(rng.pick(DECIDING));
    for (let step = 0; step < 6 && !s.final() && !s.res.roundOf(s.disputeId!).settled; step++) await s.playRound("all");
    await s.settleSome();
    if (s.res.roundOf(s.disputeId!).settled) await s.finalizeDispute();
  } else if (flavor === "ladder") {
    // Every level is decided, sometimes after a restart, and appealed until the last one.
    for (let step = 0; step < 8 && !s.final(); step++) {
      const level = Number(s.res.roundOf(s.disputeId!).level);
      const restart = step < 5 && rng.chance(1, 3);
      // At level 2 a plan of every juror's vote reaches the quorum more often than not.
      await s.playRound(restart ? rng.pick(RESTARTING) : rng.pick(DECIDING));
      await s.settleSome();
      const round = s.res.roundOf(s.disputeId!);
      if (!round.settled) continue;
      if (rng.chance(1, 3)) await s.badAppeal();
      if (BigInt(level) + 1n < chain.model.maxRounds && rng.chance(4, 5)) await s.appeal();
      else {
        // At the last level this is the appeal the contract has no more of.
        if (BigInt(level) + 1n === chain.model.maxRounds || rng.chance(1, 2)) await s.appeal();
        if (s.res.roundOf(s.disputeId!).settled) break;
      }
    }
    const view = s.res.roundOf(s.disputeId!);
    if (view.settled) await s.finalizeDispute();
    else await s.timeout();
  } else if (flavor === "decided timeout") {
    if (rng.chance(1, 3)) await s.playRound(rng.pick(RESTARTING));
    await s.playRound(rng.pick(["exact", "all"] as const));
    const round = s.res.roundOf(s.disputeId!);
    if (round.settled) {
      if (rng.chance(1, 4)) await s.badAppeal();
      // Leave the decided round alone, or appeal it and leave the appeal open, or let its rounds restart.
      if (rng.chance(3, 4) && (await s.appeal())) {
        const kind = rng.below(3);
        if (kind === 0) await s.playRound(rng.pick(ANY), rng.pick(["commit", "reveal"] as const));
        else {
          await s.playRound(rng.pick(RESTARTING));
          if (kind === 2) await s.playRound(rng.pick(ANY), rng.pick(["commit", "reveal", "settled"] as const));
        }
      }
    }
    await s.settleSome();
    await s.timeout();
  } else if (flavor === "undecided timeout") {
    // Rounds restart until the deadline cuts them off, so late commits are refused.
    for (let step = 0; step < 8 && !s.final() && s.now < s.times.hardDeadline - 1n; step++) {
      await s.playRound(rng.pick(RESTARTING));
      await s.settleSome();
      if (s.res.roundOf(s.disputeId!).settled) break;
    }
    await s.timeout();
  } else {
    for (let step = 0; step < 10 && !s.final() && s.now < s.times.hardDeadline; step++) {
      const round = s.res.roundOf(s.disputeId!);
      if (!round.settled) await s.playRound(rng.pick(ANY), rng.chance(1, 8) ? "reveal" : "settled");
      else if (rng.chance(1, 2)) await s.appeal();
      else await s.finalizeDispute();
      await s.settleSome();
      await s.noise(2);
      if (rng.chance(1, 12)) break;
    }
    if (!s.final()) await s.timeout();
  }
  if (!s.final()) await s.timeout();
  await s.settleAll();
}

/**
 * The two rules that look ahead to the hard deadline, at the second and one past it. A restart starts a round at the
 * time `settleRound` is called, so the test places the round where it wants it.
 */
async function aroundTheHardDeadline(s: Scenario, variant: number): Promise<void> {
  const { commitSeconds, revealSeconds, appealSeconds } = chain.model;
  const rounds = commitSeconds + revealSeconds;
  const hard = s.times.hardDeadline;
  await s.playRound("silent", "reveal");
  if (variant < 2) {
    // An appeal needs now + commit + reveal + appeal to come before the hard deadline: the last such second, or the next.
    const at = hard - rounds - appealSeconds - 1n + BigInt(variant);
    await s.act({ kind: "settleRound" }, at - rounds - appealSeconds / 2n);
    await s.playRound("exact");
    const leading = s.res.roundOf(s.disputeId!).leadingChoice!;
    const accepted = await s.act({ kind: "appeal", by: "appellantA", choice: OUTCOMES.find((o) => o !== leading)! }, at);
    count(accepted ? "appeal in the last second that leaves the margin" : "appeal refused one second later");
    if (accepted) await s.playRound("exact");
    // The appealed round's window ends a second before the hard deadline; the refused one's is long over.
    await s.finalizeDispute();
  } else {
    // A commit needs the round's reveal phase to end by the hard deadline: on it, or a second after.
    await s.act({ kind: "settleRound" }, hard - rounds + BigInt(variant - 2));
    const accepted = await s.act({ kind: "commitVote", by: "J0", choice: "NO" }, s.now + 1n);
    count(accepted ? "commit with the reveal ending at the hard deadline" : "commit refused with the reveal ending a second after it");
    await s.act({ kind: "revealVote", by: "J0" }, s.res.roundOf(s.disputeId!).commitEnd);
    await s.act({ kind: "settleRound" }, hard);
  }
}

// ---------------------------------------------------------------------------------------------------------------- tests

test("TODAYS_RESOLUTION is the Base Sepolia preset, class 0, but for the keeper reward", () => {
  const p = presets.baseSepolia;
  // The model's default pays no keeper reward; the preset escrows 100,000 micros. The resolution test takes the deployed value.
  assert.equal(TODAYS_RESOLUTION.keeperReward, 0n);
  assert.equal(p.keeperReward, "100000");
  assert.deepEqual(modelParams(p, 0), { ...TODAYS_RESOLUTION, keeperReward: 100_000n });
});

test("the resolution model agrees with BlinkResolution after every action of generated sequences", async (t) => {
  coverage.clear();
  let actions = 0;
  const indexes = REPLAY === undefined ? Array.from({ length: SCENARIOS }, (_, i) => i) : [REPLAY];
  for (const [played, index] of indexes.entries()) {
    if (played > 0 && played % SCENARIOS_PER_NODE === 0) {
      await tearDown();
      chain = await setUp();
    }
    await play(index);
  }
  for (const [key, n] of coverage) if (key.startsWith("ok ") || key.startsWith("refused ") || key === "second settlement for credit") actions += n;
  t.diagnostic(`run seed ${RUN_SEED}: ${indexes.length} scenarios, ${actions} actions`);
  t.diagnostic(show(Object.fromEntries([...coverage].sort(([a], [b]) => a.localeCompare(b)))));
  // A replay is one scenario: the floor is a property of the whole run.
  if (REPLAY !== undefined) return;
  const short = Object.entries(FLOOR).flatMap(([key, floor]) => ((coverage.get(key) ?? 0) >= floor ? [] : [`${key}: ${coverage.get(key) ?? 0} of ${floor}`]));
  assert.deepEqual(short, [], "the generator reaches the coverage floor");
});

test("the model's schedule rules agree with createMarket, open and a rejected creation challenge", async (t) => {
  const { at, who, abis } = chain;
  const max = BigInt(chain.params.maxMarketDuration![CLASS_B]!);
  const seen = new Map<string, number>();
  const note = (key: string) => void seen.set(key, (seen.get(key) ?? 0) + 1);
  for (let index = 0; index < SCHEDULE_CASES; index++) {
    const rng = new Prng(scenarioSeed(RUN_SEED, index)).fork("schedule");
    let now = (await reset()) + 10n;
    const createdAt = now;
    const openAt = createdAt + BigInt(chain.params.creationWindow[CLASS_B]!) + BigInt(chain.params.firstUseExtraWindow);
    const ruled = index % 2 === 0;
    // The room the hard deadline leaves under the duration bound: negative is over it.
    const room = index % 8 === 1 ? -1n - rng.between(0n, 1n) : rng.chance(1, 4) ? 0n : rng.between(1n, 120n);
    const times = { closeAt: openAt + 10n, proposalDeadline: openAt + 20n, hardDeadline: createdAt + max - room };
    const context = `case ${index}, run seed ${RUN_SEED}: createdAt ${createdAt}, openAt ${openAt}, hardDeadline createdAt+max-${room}`;
    const at_ = async (time: bigint) => {
      now = time;
      await chain.anvil.setNextTimestamp(now);
    };

    await at_(createdAt);
    const created = await send(chain, who.creator, at.markets, abis.markets, "createMarket", [createArgs(times, 1n, keccak256(toBytes(`schedule ${index}`)))]);
    let modelError = "accepted";
    try {
      checkDuration(createdAt, times.hardDeadline, max);
    } catch {
      modelError = "InvalidSchedule";
    }
    assert.equal(created.error ?? "accepted", modelError, `createMarket: ${context}`);
    if (created.error) {
      note("createMarket refused");
      continue;
    }
    note("createMarket accepted");
    const id = events(created.receipt, "MarketCreated")[0]!.marketId as bigint;

    if (!ruled) {
      // `open` also refuses before openAt (`CreationWindowActive`), which the model's `canOpen` leaves to its caller.
      const time = rng.pick([openAt, times.hardDeadline - 1n, times.hardDeadline, times.hardDeadline + 1n]);
      await at_(time);
      const opened = await send(chain, who.keeper, at.markets, abis.markets, "open", [id]);
      assert.equal(opened.error ?? "accepted", canOpen(time, times.hardDeadline) ? "accepted" : "MarketExpired", `open at ${time}: ${context}`);
      note(opened.error ? "open refused" : "open accepted");
      continue;
    }

    // A creation challenge that J0's vote rejects; the ruling is the block of finalizeDispute.
    await at_(index % 8 === 0 ? createdAt : createdAt + rng.between(0n, openAt - createdAt - 1n));
    const challengedAt = now;
    const challenged = await send(chain, who.challenger, at.resolution, abis.resolution, "challengeCreation", [id, 0, EVIDENCE]);
    assert.equal(challenged.error, undefined, context);
    const disputeId = events(challenged.receipt, "DisputeOpened")[0]!.disputeId as bigint;
    const salt = keccak256(toBytes("schedule salt"));
    const commitment = keccak256(encodeAbiParameters(parseAbiParameters("uint256, uint256, address, uint8, bytes32"), [disputeId, 0n, who.J0, 0, salt]));
    await at_(now + 1n);
    await must(chain, who.J0, at.resolution, abis.resolution, "commitVote", [disputeId, commitment]);
    await at_(challengedAt + chain.model.commitSeconds);
    await must(chain, who.J0, at.resolution, abis.resolution, "revealVote", [disputeId, 0, salt]);
    await at_(challengedAt + chain.model.commitSeconds + chain.model.revealSeconds);
    await must(chain, who.keeper, at.resolution, abis.resolution, "settleRound", [disputeId]);
    const earliest = challengedAt + chain.model.commitSeconds + chain.model.revealSeconds + chain.model.appealSeconds;
    // Around the last ruling that still fits under the bound, or as soon as the appeal window ends.
    const boundary = openAt + room + rng.pick([-1n, 0n, 1n]);
    await at_(index % 8 === 0 || boundary < earliest ? earliest : boundary);
    await must(chain, who.keeper, at.resolution, abis.resolution, "finalizeDispute", [disputeId]);

    const expected = rejectedCreationRuling({ openAt, ...times }, createdAt, now, max);
    const market = await read<any>(at.markets, abis.markets, "getMarket", [id]);
    const actual =
      STATE[market.state] === "CANCELLED"
        ? { kind: "cancel" }
        : { kind: STATE[market.state] === "OPEN" ? "open" : STATE[market.state], schedule: { openAt: market.openAt, closeAt: market.closeAt, proposalDeadline: market.proposalDeadline, hardDeadline: market.hardDeadline } };
    assert.equal(show(actual), show(expected), `ruling at ${now}: ${context}`);
    note(expected.kind === "cancel" ? "ruling cancels" : expected.schedule.hardDeadline === times.hardDeadline ? "ruling keeps the schedule" : "ruling shifts the schedule");
  }
  t.diagnostic(show(Object.fromEntries(seen)));
  for (const key of ["createMarket refused", "createMarket accepted", "open accepted", "open refused", "ruling cancels", "ruling keeps the schedule", "ruling shifts the schedule"])
    assert.ok((seen.get(key) ?? 0) > 0, `the cases reach: ${key}`);
});
