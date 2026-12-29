import { participantRolesOf, roleNamesOf } from "@blink/schemas";
import { parseAbi, type Abi } from "viem";

// The slice of the protocol ABI the reference agents and the documentation use: the writes of the
// role steps in the spec, the views an agent reads before it acts and the custom errors a role
// tells apart. Each line is a signature of the live p2-alpha-1 generation: tests/client-agent-kit.test.ts
// compares every entry but the vault's with the frozen p2-alpha-1 ABI (the vault's with the
// MockYieldVault artifact). This module imports nothing from @blink/adapters. An agent that needs
// another function, event or error adds it here.
export const agentAbi = {
  registry: parseAbi([
    "event Registered(address indexed account, uint256 feePaid)",
    "event RoleJoined(address indexed account, uint8 indexed role, uint256 amount)",
    "function register()",
    "function isRegistered(address account) view returns (bool)",
    "function joinRole(uint8 role, uint256 amount)",
    "function addRoleStake(uint8 role, uint256 amount)",
    "function requestRoleExit(uint8 role)",
    "function withdrawRole(uint8 role)",
    "function hasRole(address account, uint8 role) view returns (bool)",
    "function creditOf(address account, uint8 role) view returns (uint256)",
    "function roleStake(address account, uint8 role) view returns (uint256)",
    "function limitMultiplierBps(address account, uint8 role) view returns (uint256)",
    "function bondFor(address account, uint8 role, uint256 baseBond) view returns (uint256)",
  ]),
  jurors: parseAbi([
    "event Staked(address indexed juror, uint256 amount)",
    "event RewardsClaimed(address indexed juror, uint256 amount)",
    "function stake(uint256 amount)",
    "function requestUnstake(uint256 amount)",
    "function withdrawUnstaked()",
    "function claimRewards()",
    // The reward stream, to work out what `claimRewards` would pay (BlinkJurors accrues it Synthetix style).
    "function rewards(address) view returns (uint256)",
    "function userRewardPerTokenPaid(address) view returns (uint256)",
    "function rewardPerTokenStored() view returns (uint256)",
    "function rewardRate() view returns (uint256)",
    "function lastUpdateTime() view returns (uint256)",
    "function periodFinish() view returns (uint256)",
    "function totalStaked() view returns (uint256)",
    "function stakeAt(address juror, uint256 timepoint) view returns (uint256)",
    "function slashableStake(address juror) view returns (uint256)",
    "function attackCostMicros() view returns (uint256)",
  ]),
  markets: parseAbi([
    "event TemplateRegistered(bytes32 indexed templateId, uint8 cls, bytes32 parserHash, string uri)",
    "event MarketCreated(uint256 indexed marketId, address indexed creator, bytes32 indexed specHash, string specURI, bytes32 templateId, uint8 cls, bool replay, uint64 openAt, uint64 closeAt, uint64 proposalDeadline, uint64 hardDeadline, uint64 maxPairs, uint256 creationBond)",
    "event MarketOpened(uint256 indexed marketId, uint64 openAt)",
    "event MakerDeposited(address indexed maker, uint256 amount)",
    "event QuoteFilled(uint256 indexed marketId, bytes32 indexed digest, address maker, address indexed taker, uint8 side, uint64 quantity, uint16 priceBps, uint256 takerCost, uint256 makerCost, uint256 fee)",
    "event MarketFinalized(uint256 indexed marketId, uint8 outcome)",
    "event PositionRedeemed(uint256 indexed marketId, address indexed account, uint256 yes, uint256 no, uint256 payout)",
    "function registerTemplate(uint8 cls, bytes32 parserHash, string uri) returns (bytes32 templateId)",
    "function createMarket((bytes32 templateId, bytes32 specHash, string specURI, bool replay, uint64 closeAt, uint64 proposalDeadline, uint64 hardDeadline, uint64 maxPairs) a) returns (uint256 id)",
    "function open(uint256 id)",
    "function depositMaker(uint256 amount)",
    "function withdrawMaker(uint256 amount)",
    "function makerFree(address) view returns (uint256)",
    "function makerEpoch(address) view returns (uint256)",
    "function incrementMakerEpoch()",
    "function cancelQuote((uint256 marketId, bytes32 specHash, address maker, address taker, uint8 side, uint64 quantity, uint16 priceBps, uint64 validAfter, uint64 expiresAt, uint256 nonce, uint256 epoch) q)",
    "function fillQuote((uint256 marketId, bytes32 specHash, address maker, address taker, uint8 side, uint64 quantity, uint16 priceBps, uint64 validAfter, uint64 expiresAt, uint256 nonce, uint256 epoch) q, bytes signature)",
    "function consumed(bytes32) view returns (bool)",
    "function redeem(uint256 id)",
    "function distributeFees(uint256 id)",
    "function getMarket(uint256 id) view returns ((address creator, uint8 cls, uint8 state, uint8 finalOutcome, bool replay, bool creationChallenged, bool feesDistributed, bytes32 templateId, bytes32 specHash, uint64 openAt, uint64 closeAt, uint64 proposalDeadline, uint64 hardDeadline, uint64 maxPairs, uint256 totalMintedPairs, uint256 escrowMicros, uint256 creationBond))",
    "function getPosition(uint256 id, address account) view returns (uint256 yesShares, uint256 noShares)",
    // Custom errors, so that a reverted call decodes to a name (`ContractFunctionRevertedError.data.errorName`).
    "error InvalidState()",
    "error AlreadyDistributed()",
    "error CreationWindowActive()",
    "error CreationChallengePending()",
    "function openPayoutTotal() view returns (uint256)",
    "function openPayoutByCreator(address) view returns (uint256)",
  ]),
  resolution: parseAbi([
    "event Proposed(uint256 indexed id, address indexed proposer, uint8 outcome, uint256 bond, uint256 challengeEnd, bytes32 evidenceHash, string evidenceURI)",
    "event DisputeOpened(uint256 indexed disputeId, uint256 indexed marketId, address indexed challenger, uint8 kind, uint256 bond, uint8 ground, bytes32 evidenceHash)",
    "event VoteCommitted(uint256 indexed disputeId, uint256 indexed round, address indexed juror, uint256 weight)",
    "event VoteRevealed(uint256 indexed disputeId, uint256 indexed round, address indexed juror, uint8 choice)",
    "event RoundSettled(uint256 indexed disputeId, uint256 indexed round, uint8 appealRound, uint8 choice, uint256 appealEnd)",
    "event Appealed(uint256 indexed disputeId, uint256 indexed round, uint8 appealRound, address indexed appellant, uint256 bond)",
    "event DisputeFinalized(uint256 indexed disputeId, uint8 choice)",
    "event UnchallengedFinalized(uint256 indexed id, address indexed proposer, uint8 outcome, uint256 returnedBond)",
    "event TimeoutFinalized(uint256 indexed id, uint256 returnedBond, uint256 forfeitedBonds)",
    "function propose(uint256 id, uint8 o, bytes32 evidenceHash, string evidenceURI)",
    "function challengeCreation(uint256 id, uint8 ground, bytes32 evidenceHash) returns (uint256 disputeId)",
    "function challengeResult(uint256 id, bytes32 evidenceHash) returns (uint256 disputeId)",
    "function commitVote(uint256 disputeId, bytes32 commitment)",
    "function revealVote(uint256 disputeId, uint8 choice, bytes32 salt)",
    "function settleRound(uint256 disputeId)",
    "function settleVote(uint256 disputeId, uint256 round, address juror)",
    "function appeal(uint256 disputeId)",
    "function finalizeDispute(uint256 disputeId)",
    "function finalizeUnchallenged(uint256 id)",
    "function finalizeTimeout(uint256 id)",
    "function getDispute(uint256 disputeId) view returns ((uint256 marketId, address challenger, uint256 bond, uint8 kind, uint8 ground, bytes32 evidenceHash, bool settled, bool timedOut, uint256 currentRound, uint8 appealRound, uint256 lastBond) dispute, (uint64 snapshotAt, uint256 commitEnd, uint256 revealEnd, uint256 appealEnd, uint256 committedWeight, uint256[3] revealedWeight, uint256 committers, uint256 revealers, uint256[3] revealersByChoice, uint8 leadingChoice, uint8 level, uint32 creditThreshold, bool settled, bool restarted) round)",
    "error MissingRole()",
    "error InvalidState()",
    "error DeadlineViolation()",
    "error AlreadySettled()",
    "error LosersPending()",
    "error NoMoreAppeals()",
    "error ConflictedJuror()",
    "error InsufficientCredit()",
    "error NoWeight()",
    "error InvalidVote()",
  ]),
  faucet: parseAbi([
    "event Claimed(address indexed account, uint256 busdMicros, uint256 tokenUnits)",
    "function claim()",
    "function nextClaimAt(address) view returns (uint64)",
    "error ClaimTooSoon()",
  ]),
  usd: parseAbi([
    "function approve(address spender, uint256 value) returns (bool)",
    "function balanceOf(address account) view returns (uint256)",
    "function allowance(address owner, address spender) view returns (uint256)",
  ]),
  // The collateral of a deployment with a `collateral` in its manifest is this vault's share, an ERC-20 whose
  // approve and balanceOf are `usd`'s. An agent turns the vault's asset into shares with `deposit`.
  vault: parseAbi([
    "function previewMint(uint256 shares) view returns (uint256)",
    "function deposit(uint256 assets, address receiver) returns (uint256)",
  ]),
  platformToken: parseAbi([
    "function approve(address spender, uint256 value) returns (bool)",
    "function balanceOf(address account) view returns (uint256)",
    "function allowance(address owner, address spender) view returns (uint256)",
  ]),
  anchor: parseAbi([
    "event Anchored(bytes32 indexed root, address indexed by, uint64 at)",
    "function anchor(bytes32 root)",
    "function anchoredAt(bytes32) view returns (uint64)",
    "error AlreadyAnchored()",
  ]),
} as const;

// The current contract source differs from p2-alpha-1 in these resolution entries: a result
// challenge and an appeal name the answer they back (0 YES, 1 NO, 2 INVALID), and the events carry it.
const currentResolution = parseAbi([
  "event DisputeOpened(uint256 indexed disputeId, uint256 indexed marketId, address indexed challenger, uint8 kind, uint256 bond, uint8 ground, bytes32 evidenceHash, uint8 claim)",
  "event Appealed(uint256 indexed disputeId, uint256 indexed round, uint8 appealRound, address indexed appellant, uint256 bond, uint8 choice)",
  "function challengeResult(uint256 id, uint8 claim, bytes32 evidenceHash) returns (uint256 disputeId)",
  "function appeal(uint256 disputeId, uint8 choice)",
  "error InvalidChoice()",
]);
// keccak256 of the p2-alpha-1 BlinkResolution JSON ABI, as its manifest records it.
const P2_ALPHA_1_RESOLUTION =
  "0xababaf21042111812347a572e80b79f8ce8cce01f4905bc93291457382f57f7e";
type AbiPins = { contracts: Partial<Record<string, { abiHash: string }>> };

/** The rules a deployment's contracts apply; only the current ones can propose and vote INVALID. */
export function resolutionRulesOf(
  deployment: AbiPins,
): "p2-alpha-1" | "current" {
  return deployment.contracts.BlinkResolution?.abiHash.toLowerCase() ===
    P2_ALPHA_1_RESOLUTION
    ? "p2-alpha-1"
    : "current";
}

/** The number of the role that forecasts: FORECASTER on p2-alpha-1, else TRADER, which also fills quotes. */
export const forecastRoleIdOf = (deployment: AbiPins): number =>
  roleNamesOf(resolutionRulesOf(deployment)).indexOf(participantRolesOf(resolutionRulesOf(deployment)).forecast);

/** The BlinkResolution ABI of one deployment. */
export function resolutionAbiFor(deployment: AbiPins): Abi {
  return resolutionRulesOf(deployment) === "p2-alpha-1" ? agentAbi.resolution : withCurrent(agentAbi.resolution, currentResolution);
}

// What the current BlinkMarkets has in place of, or next to, the p2-alpha-1 entries: a quote names its action and a
// least cost, a position can be sold to a maker, and YES and NO in one account merge.
const QUOTE = "(uint256 marketId, bytes32 specHash, address maker, address taker, uint8 side, uint64 quantity, uint16 priceBps, uint64 validAfter, uint64 expiresAt, uint256 nonce, uint256 epoch, uint8 action, uint256 minCost) q";
const currentMarkets: Abi = parseAbi([
  `function cancelQuote(${QUOTE})`,
  `function fillQuote(${QUOTE}, bytes signature)`,
  "function hasInterest(uint256 id, address account) view returns (bool)",
  "function positionClaims(uint256 id, address account) view returns (uint256 refundOnly, uint256 deferred)",
  "function positionCost(uint256 id, address account) view returns (uint256)",
  "event PositionMerged(uint256 indexed marketId, address indexed account, uint256 pairs, uint256 released, uint256 deferred, uint256 refundOnly)",
  "event PositionSold(uint256 indexed marketId, bytes32 indexed digest, address maker, address indexed seller, uint8 side, uint64 quantity, uint16 priceBps, uint256 proceeds, uint256 costMoved, uint256 refundOnly, uint256 fee)",
]);

/** The BlinkMarkets ABI of one deployment. The entries that no generation changed are in `agentAbi.markets`. */
export function marketsAbiFor(deployment: AbiPins): Abi {
  return resolutionRulesOf(deployment) === "p2-alpha-1" ? agentAbi.markets : withCurrent(agentAbi.markets, currentMarkets);
}

function withCurrent(live: Abi, current: Abi): Abi {
  const name = (item: Abi[number]) => ("name" in item ? item.name : "");
  const replaced = new Set(current.map(name));
  return [...live.filter((i) => !replaced.has(name(i))), ...current];
}
