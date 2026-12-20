// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IBlinkResolution} from "./interfaces/IBlinkResolution.sol";
import {IBlinkRegistry} from "./interfaces/IBlinkRegistry.sol";
import {IBlinkMarkets} from "./interfaces/IBlinkMarkets.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IBlinkJurors} from "./interfaces/IBlinkJurors.sol";
import {Role, MarketState, Outcome, DisputeKind, Params, GenerationAddresses} from "./BlinkTypes.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

contract BlinkResolution is IBlinkResolution, ReentrancyGuard {
    using SafeERC20 for IERC20;

    error WrongChain();
    error WrongAddress();
    error MissingRole();
    error InvalidState();
    error DeadlineViolation();
    error MissingEvidence();
    error SelfChallenge();
    error UnknownGround();
    error ConflictedJuror();
    error InsufficientCredit();
    error NoWeight();
    error InvalidChoice();
    error InvalidVote();
    error AlreadySettled();
    error LosersPending();
    error NoMoreAppeals();

    event Proposed(
        uint256 indexed id,
        address indexed proposer,
        Outcome outcome,
        uint256 bond,
        uint256 challengeEnd,
        bytes32 evidenceHash,
        string evidenceURI
    );
    event DisputeOpened(
        uint256 indexed disputeId,
        uint256 indexed marketId,
        address indexed challenger,
        DisputeKind kind,
        uint256 bond,
        uint8 ground,
        bytes32 evidenceHash,
        uint8 claim
    );
    event UnchallengedFinalized(uint256 indexed id, address indexed proposer, Outcome outcome, uint256 returnedBond);
    event TimeoutFinalized(uint256 indexed id, uint256 returnedBond, uint256 forfeitedBonds);

    struct Proposal {
        address proposer;
        Outcome outcome;
        uint256 bond;
        uint256 challengeEnd;
    }

    struct Vote {
        bytes32 commitment;
        uint256 weight;
        uint8 choice;
        bool revealed;
        bool settled;
        bool creditSettled;
    }

    // `backs` is the choice the bond stands on: an outcome in a result dispute; 0 (reject) or 1 (uphold) in a creation one.
    struct Bond {
        address poster;
        uint256 amount;
        Role role;
        uint8 backs;
        bool locked;
    }

    struct Pool {
        // shortcut: timeout pools and rounding dust stay in jurors, revisit if a recovery policy is specified.
        uint256 tokens;
        uint256 pendingLosers;
        bool coherenceCounted;
    }

    event VoteCommitted(uint256 indexed disputeId, uint256 indexed round, address indexed juror, uint256 weight);
    event VoteRevealed(uint256 indexed disputeId, uint256 indexed round, address indexed juror, uint8 choice);
    event RoundSettled(uint256 indexed disputeId, uint256 indexed round, uint8 appealRound, uint8 choice, uint256 appealEnd);
    event Appealed(
        uint256 indexed disputeId,
        uint256 indexed round,
        uint8 appealRound,
        address indexed appellant,
        uint256 bond,
        uint8 choice
    );
    event VoteSettled(uint256 indexed disputeId, uint256 indexed round, address indexed juror, uint256 slash, uint256 reward);
    event DisputeFinalized(uint256 indexed disputeId, uint8 choice);

    uint256 public constant UNIT = 1_000_000;
    uint256 private constant BPS = 10_000;
    IBlinkRegistry public immutable registry;
    IBlinkMarkets public immutable markets;
    IBlinkJurors public immutable jurors;
    IERC20 public immutable collateral;

    mapping(uint256 => Proposal) internal _proposals;
    mapping(uint256 => Dispute) internal _disputes;
    mapping(uint256 => uint256) internal _marketDispute;
    mapping(uint256 => address) public bountyWinner;
    /// @dev Set when the hard deadline ended the market INVALID with nothing decided: no proposal, or no decided round.
    mapping(uint256 => bool) public undecided;
    mapping(uint256 => mapping(uint256 => Round)) internal _rounds;
    mapping(uint256 => mapping(uint256 => mapping(address => Vote))) internal _votes;
    mapping(uint256 => mapping(uint8 => Pool)) internal _pools;
    mapping(uint256 => Bond[]) internal _bonds;
    mapping(uint256 => mapping(address => bool)) internal _appellants;
    // The latest round of a dispute that settled with a leading choice, as its index + 1; 0 while none has.
    mapping(uint256 => uint256) internal _decidedRound;
    uint256 internal _nextDisputeId = 1;

    constructor(GenerationAddresses memory a) {
        if (block.chainid != 84532) revert WrongChain();
        if (
            a.resolution != address(this) || a.registry == address(0) || a.markets == address(0)
                || a.jurors == address(0) || a.collateral == address(0)
        ) revert WrongAddress();
        registry = IBlinkRegistry(a.registry);
        markets = IBlinkMarkets(a.markets);
        jurors = IBlinkJurors(a.jurors);
        collateral = IERC20(a.collateral);
    }

    function propose(uint256 id, Outcome o, bytes32 evidenceHash, string calldata evidenceURI) external nonReentrant {
        if (!registry.hasRole(msg.sender, Role.PROPOSER)) revert MissingRole();
        IBlinkMarkets.Market memory m = markets.getMarket(id);
        if (m.state != MarketState.OPEN || _proposals[id].proposer != address(0)) revert InvalidState();
        if (block.timestamp < m.closeAt || block.timestamp >= m.proposalDeadline) revert DeadlineViolation();
        if (evidenceHash == bytes32(0) || bytes(evidenceURI).length == 0) revert MissingEvidence();

        Params memory p = registry.params();
        uint256 bond = registry.bondFor(msg.sender, Role.PROPOSER, markets.maxPayout(id) * p.proposerBondBps / BPS);
        uint256 window = p.resultChallengeWindow[uint256(m.cls)];
        uint256 minimum = p.minResultChallengeWindow[uint256(m.cls)];
        uint256 reduction = registry.creditOf(msg.sender, Role.PROPOSER) * p.challengeWindowStepSeconds;
        window = reduction >= window - minimum ? minimum : window - reduction;
        uint256 challengeEnd = block.timestamp + window;
        _proposals[id] = Proposal(msg.sender, o, bond, challengeEnd);
        registry.lockRole(msg.sender, Role.PROPOSER);
        collateral.safeTransferFrom(msg.sender, address(this), bond);
        markets.setProposed(id);
        emit Proposed(id, msg.sender, o, bond, challengeEnd, evidenceHash, evidenceURI);
    }

    /// @param claim the outcome the challenger says is right; it must differ from the proposed one.
    function challengeResult(uint256 id, Outcome claim, bytes32 evidenceHash)
        external
        nonReentrant
        returns (uint256 disputeId)
    {
        if (!registry.hasRole(msg.sender, Role.CHALLENGER)) revert MissingRole();
        IBlinkMarkets.Market memory m = markets.getMarket(id);
        if (m.state != MarketState.PROPOSED || _marketDispute[id] != 0) revert InvalidState();
        Proposal storage proposal = _proposals[id];
        if (msg.sender == proposal.proposer) revert SelfChallenge();
        if (block.timestamp >= proposal.challengeEnd || block.timestamp >= m.hardDeadline) revert DeadlineViolation();
        if (claim == proposal.outcome) revert InvalidChoice();
        disputeId = _openDispute(id, DisputeKind.RESULT, 0, evidenceHash, uint8(claim));
        markets.setDisputed(id);
    }

    function challengeCreation(uint256 id, uint8 ground, bytes32 evidenceHash)
        external
        nonReentrant
        returns (uint256 disputeId)
    {
        if (!registry.hasRole(msg.sender, Role.CHALLENGER)) revert MissingRole();
        if (ground >= 3) revert UnknownGround();
        IBlinkMarkets.Market memory m = markets.getMarket(id);
        if (m.state != MarketState.PENDING || m.creationChallenged || _marketDispute[id] != 0) revert InvalidState();
        if (msg.sender == m.creator) revert SelfChallenge();
        if (block.timestamp >= m.openAt || block.timestamp >= m.hardDeadline) revert DeadlineViolation();
        disputeId = _openDispute(id, DisputeKind.CREATION, ground, evidenceHash, 1);
        markets.markCreationChallenged(id);
    }

    function _openDispute(uint256 id, DisputeKind kind, uint8 ground, bytes32 evidenceHash, uint8 claim)
        internal
        returns (uint256 disputeId)
    {
        if (evidenceHash == bytes32(0)) revert MissingEvidence();
        Params memory p = registry.params();
        uint256 bond = registry.bondFor(msg.sender, Role.CHALLENGER, markets.maxPayout(id) * p.challengeBondBps / BPS);
        disputeId = _nextDisputeId++;
        Dispute storage d = _disputes[disputeId];
        d.marketId = id;
        d.challenger = msg.sender;
        d.bond = bond;
        d.kind = kind;
        d.ground = ground;
        d.evidenceHash = evidenceHash;
        d.lastBond = bond;
        if (kind == DisputeKind.RESULT) {
            Proposal storage proposal = _proposals[id];
            _bonds[disputeId].push(Bond(proposal.proposer, proposal.bond, Role.PROPOSER, uint8(proposal.outcome), true));
        } else {
            _bonds[disputeId].push(Bond(markets.getMarket(id).creator, 0, Role.CREATOR, 0, false));
        }
        _bonds[disputeId].push(Bond(msg.sender, bond, Role.CHALLENGER, claim, true));
        bool gateLifted = _startRound(disputeId, p);
        _marketDispute[id] = disputeId;
        registry.lockRole(msg.sender, Role.CHALLENGER);
        collateral.safeTransferFrom(msg.sender, address(this), bond);
        emit DisputeOpened(disputeId, id, msg.sender, kind, bond, ground, evidenceHash, claim);
        if (gateLifted) emit CreditGateLifted(disputeId, 0, 0);
    }

    function finalizeUnchallenged(uint256 id) external nonReentrant {
        IBlinkMarkets.Market memory m = markets.getMarket(id);
        Proposal storage proposal = _proposals[id];
        if (m.state != MarketState.PROPOSED || proposal.proposer == address(0) || _marketDispute[id] != 0) {
            revert InvalidState();
        }
        if (block.timestamp < proposal.challengeEnd) revert DeadlineViolation();
        _finalizeProposal(id);
    }

    /// @dev A proposal nobody challenged stands, whenever it is finalized: the hard deadline does not undo it.
    function _finalizeProposal(uint256 id) internal {
        Proposal storage proposal = _proposals[id];
        uint256 bond = _returnProposalBond(id);
        // One party that created and proposed the same market earns the creator credit only, and only for fees others paid.
        if (proposal.proposer != markets.getMarket(id).creator) {
            uint256 basis = markets.creditBasis(id);
            if (basis != 0) registry.reportGain(proposal.proposer, Role.PROPOSER, basis);
        }
        markets.finalize(id, proposal.outcome, msg.sender);
        emit UnchallengedFinalized(id, proposal.proposer, proposal.outcome, bond);
    }

    /// @dev From the hard deadline anyone can end the market. An open dispute with a decided round ends on that
    /// round's choice: an appeal still open at the deadline does not undo the result it appealed against. Its bond
    /// is forfeited with the losing side, unless its rounds restarted: then it was never judged and its bond is
    /// returned. A proposal nobody challenged ends the market on its outcome, as `finalizeUnchallenged` would: its
    /// challenge window always ends before the hard deadline (`createMarket` requires the gap to exceed it). A decided
    /// round that rejected a creation challenge gives the market its trading time back, as `finalizeDispute` would: it
    /// reopens on the shifted schedule, or is cancelled with no room under the duration bound. Every other unfinished
    /// market ends INVALID.
    function finalizeTimeout(uint256 id) external nonReentrant {
        IBlinkMarkets.Market memory m = markets.getMarket(id);
        if (m.state == MarketState.FINAL || m.state == MarketState.CANCELLED) revert InvalidState();
        if (block.timestamp < m.hardDeadline) revert DeadlineViolation();
        uint256 returnedBond;
        uint256 disputeId = _marketDispute[id];
        if (disputeId != 0 && !_disputes[disputeId].settled) {
            uint256 decided = _decidedRound[disputeId];
            if (decided == 0) {
                returnedBond = _returnDisputeBonds(disputeId);
            } else {
                // `decided` is an index + 1: a current round beyond it means a round of the latest appeal restarted.
                if (_disputes[disputeId].currentRound > decided) returnedBond = _returnLatestAppealBond(disputeId);
                // The ruling decides what the market is now (FINAL, CANCELLED or reopened); nothing is left to end.
                _finalizeDecided(disputeId, _rounds[disputeId][decided - 1].leadingChoice);
                return;
            }
        } else if (_proposals[id].proposer != address(0)) {
            _finalizeProposal(id);
            return;
        }
        undecided[id] = true;
        markets.finalize(id, Outcome.INVALID, msg.sender);
        // forfeitedBonds is kept for the event ABI and is always zero.
        emit TimeoutFinalized(id, returnedBond, 0);
    }

    /// @dev No round decided the dispute, so no side was judged and every bond is returned.
    function _returnDisputeBonds(uint256 disputeId) internal returns (uint256 returned) {
        Dispute storage d = _disputes[disputeId];
        d.settled = true;
        d.timedOut = true;
        d.bond = 0;
        _proposals[d.marketId].bond = 0;
        Bond[] storage bonds = _bonds[disputeId];
        // At most two initial sides plus maxRounds - 1 appellants (maxRounds <= 4).
        for (uint256 i; i < bonds.length; ++i) {
            Bond storage b = bonds[i];
            if (b.locked) registry.unlockRole(b.poster, b.role);
            uint256 amount = b.amount;
            b.amount = 0;
            returned += amount;
            collateral.safeTransfer(b.poster, amount);
        }
    }

    /// @dev Removed before the decided round settles the other bonds, so its poster is not judged on it.
    function _returnLatestAppealBond(uint256 disputeId) internal returns (uint256 amount) {
        Bond[] storage bonds = _bonds[disputeId];
        Bond memory b = bonds[bonds.length - 1];
        bonds.pop();
        registry.unlockRole(b.poster, b.role);
        amount = b.amount;
        collateral.safeTransfer(b.poster, amount);
    }

    function _returnProposalBond(uint256 id) internal returns (uint256 bond) {
        Proposal storage proposal = _proposals[id];
        bond = proposal.bond;
        proposal.bond = 0;
        registry.unlockRole(proposal.proposer, Role.PROPOSER);
        collateral.safeTransfer(proposal.proposer, bond);
    }

    function proposerOf(uint256 id) external view returns (address) {
        return _proposals[id].proposer;
    }

    function proposedOutcome(uint256 id) external view returns (Outcome) {
        return _proposals[id].outcome;
    }

    /// @return gateLifted whether the R-1 fallback dropped the round's credit gate; the caller emits `CreditGateLifted`
    /// after the event that creates the round, so an indexer has the round when it folds the event.
    function _startRound(uint256 disputeId, Params memory p) internal returns (bool gateLifted) {
        Dispute storage d = _disputes[disputeId];
        Round storage r = _rounds[disputeId][d.currentRound];
        r.snapshotAt = uint64(block.timestamp - 1);
        r.commitEnd = block.timestamp + p.commitSeconds;
        r.revealEnd = r.commitEnd + p.revealSeconds;
        r.appealEnd = r.revealEnd + p.appealSeconds;
        r.level = d.appealRound;
        uint32 threshold = markets.finalizedCount() >= p.phaseInFinalizedMarkets ? p.roundCreditThreshold[r.level] : 0;
        // The snapshot is a second before this block, so the stake it reads is final. Committed weight cannot exceed the
        // eligible stake: when that is below the level-0 quorum of all the stake, a credited round could never decide, so
        // it runs without the gate instead (O-25).
        if (
            threshold != 0
                && jurors.eligibleStakeAt(r.level, r.snapshotAt) * BPS < jurors.totalStakeAt(r.snapshotAt) * p.quorumBps[0]
        ) {
            threshold = 0;
            gateLifted = true;
        }
        r.creditThreshold = threshold;
    }

    function _activeDispute(uint256 disputeId) internal view returns (Dispute storage d) {
        d = _disputes[disputeId];
        if (d.challenger == address(0) || d.settled) revert InvalidState();
        if (block.timestamp >= markets.getMarket(d.marketId).hardDeadline) revert DeadlineViolation();
    }

    function commitVote(uint256 disputeId, bytes32 commitment) external nonReentrant {
        Dispute storage d = _activeDispute(disputeId);
        Round storage r = _rounds[disputeId][d.currentRound];
        if (r.settled || block.timestamp >= r.commitEnd) revert DeadlineViolation();
        IBlinkMarkets.Market memory m = markets.getMarket(d.marketId);
        // A late restart can open a round that the hard deadline cuts off before its reveal window ends. A juror
        // must not be slashed for a reveal it had no time to make.
        if (r.revealEnd > m.hardDeadline) revert DeadlineViolation();
        if (msg.sender == m.creator || msg.sender == _proposals[d.marketId].proposer
            || msg.sender == d.challenger || _appellants[disputeId][msg.sender]) revert ConflictedJuror();
        (uint256 yes, uint256 no) = markets.getPosition(d.marketId, msg.sender);
        if (yes != 0 || no != 0) revert ConflictedJuror();
        // A round with a credit threshold admits the jurors that were eligible at its snapshot, which are the jurors its
        // quorum counts, and whose credit still meets the threshold now.
        if (registry.creditOf(msg.sender, Role.JUROR) < r.creditThreshold
            || (r.creditThreshold != 0 && !jurors.eligibleAt(msg.sender, r.level, r.snapshotAt))) {
            revert InsufficientCredit();
        }
        Vote storage v = _votes[disputeId][d.currentRound][msg.sender];
        if (v.weight != 0 || commitment == bytes32(0)) revert InvalidVote();
        uint256 weight = Math.min(jurors.stakeAt(msg.sender, r.snapshotAt), jurors.slashableStake(msg.sender));
        if (weight == 0) revert NoWeight();
        v.commitment = commitment;
        v.weight = weight;
        r.committedWeight += weight;
        ++r.committers;
        jurors.lockVote(msg.sender);
        emit VoteCommitted(disputeId, d.currentRound, msg.sender, weight);
    }

    function revealVote(uint256 disputeId, uint8 choice, bytes32 salt) external {
        Dispute storage d = _activeDispute(disputeId);
        Round storage r = _rounds[disputeId][d.currentRound];
        if (r.settled || block.timestamp < r.commitEnd || block.timestamp >= r.revealEnd) revert DeadlineViolation();
        if (choice > _lastChoice(d.kind)) revert InvalidChoice();
        Vote storage v = _votes[disputeId][d.currentRound][msg.sender];
        if (v.weight == 0 || v.revealed
            || v.commitment != keccak256(abi.encode(disputeId, d.currentRound, msg.sender, choice, salt))) {
            revert InvalidVote();
        }
        v.revealed = true;
        v.choice = choice;
        r.revealedWeight[choice] += v.weight;
        ++r.revealers;
        ++r.revealersByChoice[choice];
        emit VoteRevealed(disputeId, d.currentRound, msg.sender, choice);
    }

    function settleRound(uint256 disputeId) external {
        Dispute storage d = _activeDispute(disputeId);
        Round storage r = _rounds[disputeId][d.currentRound];
        if (r.settled) revert AlreadySettled();
        if (block.timestamp < r.revealEnd) revert DeadlineViolation();
        Params memory p = registry.params();
        (uint8 choice, bool majority) = _majorityChoice(r);
        r.settled = true;
        _pools[disputeId][r.level].pendingLosers += r.committers - r.revealers;
        if (r.committedWeight < _quorum(r, p) || !majority) {
            r.restarted = true;
            ++d.currentRound;
            bool gateLifted = _startRound(disputeId, p);
            emit RoundRestarted(disputeId, d.currentRound, d.appealRound, _rounds[disputeId][d.currentRound].snapshotAt);
            if (gateLifted) emit CreditGateLifted(disputeId, d.currentRound, d.appealRound);
        } else {
            r.leadingChoice = choice;
            _decidedRound[disputeId] = d.currentRound + 1;
            emit RoundSettled(disputeId, d.currentRound, d.appealRound, choice, r.appealEnd);
        }
    }

    /// @dev A choice leads only with more than half of the revealed weight. A plurality, a tie and a round with no reveal
    /// decide nothing: with honest votes split between two answers, a plurality would let a little over a third win.
    function _majorityChoice(Round storage r) internal view returns (uint8 choice, bool majority) {
        uint256 total = r.revealedWeight[0] + r.revealedWeight[1] + r.revealedWeight[2];
        for (uint8 i; i < 3; ++i) {
            if (2 * r.revealedWeight[i] > total) return (i, true);
        }
    }

    function _lastChoice(DisputeKind kind) internal pure returns (uint8) {
        return kind == DisputeKind.CREATION ? 1 : uint8(Outcome.INVALID);
    }

    /// @dev A round without a credit threshold takes its quorum on all the stake at the snapshot. A round with one admits
    /// only the jurors eligible at the snapshot, so it takes `quorumBps` of their stake instead, but never less than the
    /// level-0 quorum of all the stake: no round is decided by less stake than the one that carries a level-0 round.
    function _quorum(Round storage r, Params memory p) internal view returns (uint256) {
        uint256 total = jurors.totalStakeAt(r.snapshotAt);
        if (r.creditThreshold == 0) return total * p.quorumBps[r.level] / BPS;
        return Math.max(
            jurors.eligibleStakeAt(r.level, r.snapshotAt) * p.quorumBps[r.level] / BPS, total * p.quorumBps[0] / BPS
        );
    }

    /// @param choice the answer the appellant backs; it must differ from the leading choice of the round appealed.
    function appeal(uint256 disputeId, uint8 choice) external nonReentrant {
        Dispute storage d = _activeDispute(disputeId);
        Round storage r = _rounds[disputeId][d.currentRound];
        if (!r.settled || r.restarted) revert InvalidState();
        if (block.timestamp >= r.appealEnd) revert DeadlineViolation();
        Params memory p = registry.params();
        if (d.appealRound + 1 >= p.maxRounds) revert NoMoreAppeals();
        // appealSeconds is the margin for settleRound: a new round that cannot be settled before the hard deadline
        // would leave the appealed result standing and forfeit the appellant's bond.
        if (block.timestamp + p.commitSeconds + p.revealSeconds + p.appealSeconds
            >= markets.getMarket(d.marketId).hardDeadline) {
            revert DeadlineViolation();
        }
        if (choice > _lastChoice(d.kind) || choice == r.leadingChoice) revert InvalidChoice();
        Role role = d.kind == DisputeKind.CREATION
            ? (choice == 0 ? Role.CREATOR : Role.CHALLENGER)
            : (choice == uint8(_proposals[d.marketId].outcome) ? Role.PROPOSER : Role.CHALLENGER);
        bool existingPoster;
        Bond[] storage bonds = _bonds[disputeId];
        for (uint256 i; i < bonds.length; ++i) {
            if (bonds[i].poster == msg.sender) {
                if (bonds[i].backs != choice) revert SelfChallenge();
                role = bonds[i].role;
                existingPoster = true;
            }
        }
        if (!existingPoster && !registry.hasRole(msg.sender, role)) revert MissingRole();
        // A voter cannot become an appellant in the round they just voted in.
        if (_votes[disputeId][d.currentRound][msg.sender].weight != 0) revert ConflictedJuror();
        uint256 bond = d.lastBond * 2;
        d.lastBond = bond;
        _bonds[disputeId].push(Bond(msg.sender, bond, role, choice, true));
        _appellants[disputeId][msg.sender] = true;
        registry.lockRole(msg.sender, role);
        collateral.safeTransferFrom(msg.sender, address(this), bond);
        ++d.appealRound;
        ++d.currentRound;
        bool gateLifted = _startRound(disputeId, p);
        emit Appealed(disputeId, d.currentRound, d.appealRound, msg.sender, bond, choice);
        if (gateLifted) emit CreditGateLifted(disputeId, d.currentRound, d.appealRound);
    }

    function finalizeDispute(uint256 disputeId) external nonReentrant {
        Dispute storage d = _activeDispute(disputeId);
        Round storage r = _rounds[disputeId][d.currentRound];
        if (!r.settled || r.restarted) revert InvalidState();
        if (block.timestamp < r.appealEnd) revert DeadlineViolation();
        _finalizeDecided(disputeId, r.leadingChoice);
    }

    /// @dev Settles the bonds on a decided round's choice and applies it to the market, which is then FINAL, CANCELLED,
    /// or OPEN again (a rejected creation challenge that fit the duration bound).
    function _finalizeDecided(uint256 disputeId, uint8 choice) internal {
        Dispute storage d = _disputes[disputeId];
        d.settled = true;
        d.bond = 0;
        _proposals[d.marketId].bond = 0;
        _settleBonds(disputeId, choice);
        if (d.kind == DisputeKind.RESULT) {
            bountyWinner[d.marketId] = _firstBacker(disputeId, choice);
            markets.finalize(d.marketId, Outcome(choice), msg.sender);
        } else {
            markets.resolveCreation(d.marketId, choice == 1, d.challenger, msg.sender);
            // A rejected creation challenge must not block a later result challenge.
            delete _marketDispute[d.marketId];
        }
        emit DisputeFinalized(disputeId, choice);
    }

    /// @dev The first bond that backed the final answer: the proposer's when the proposal stands, else the challenger's
    /// when it claimed that answer, else the first appellant's that did; none when nobody backed it.
    function _firstBacker(uint256 disputeId, uint8 choice) internal view returns (address) {
        Bond[] storage bonds = _bonds[disputeId];
        for (uint256 i; i < bonds.length; ++i) {
            if (bonds[i].backs == choice) return bonds[i].poster;
        }
        return address(0);
    }

    /// @dev A bond that backs the final choice wins. The challenger's opening bond is returned, and judged neither way,
    /// when the proposal was overturned to an answer it did not claim: it was right that the proposal was wrong. Every
    /// other bond is lost, and the winners share the lost bonds less the juror cut; with no winner they go to the treasury.
    function _settleBonds(uint256 disputeId, uint8 choice) internal {
        Dispute storage d = _disputes[disputeId];
        Bond[] storage bonds = _bonds[disputeId];
        // The opening bonds are at 0 (proposer) and 1 (challenger); 0 marks no returned bond.
        uint256 returned = d.kind == DisputeKind.RESULT && bonds[0].backs != choice && bonds[1].backs != choice ? 1 : 0;
        uint256 winningBonds;
        uint256 losingBonds;
        uint256 cut;
        bool anyWinner;
        uint256 cutBps = registry.params().jurorBondCutBps;
        for (uint256 i; i < bonds.length; ++i) {
            if (bonds[i].backs == choice) {
                winningBonds += bonds[i].amount;
                anyWinner = true;
            } else if (i == 0 || i != returned) {
                losingBonds += bonds[i].amount;
                cut += bonds[i].amount * cutBps / BPS;
            }
        }
        uint256 prizes = losingBonds - cut;
        uint256 paidPrizes;
        uint256 remainingWinners = winningBonds;
        uint256 payout = markets.maxPayout(d.marketId);
        for (uint256 i; i < bonds.length; ++i) {
            Bond storage b = bonds[i];
            uint256 amount = b.amount;
            b.amount = 0;
            if (b.locked) registry.unlockRole(b.poster, b.role);
            if (returned != 0 && i == returned) {
                collateral.safeTransfer(b.poster, amount);
                continue;
            }
            bool first = true;
            // Credit and role slashes apply once per party/role, even after repeated appeals. A returned bond does not
            // count: the same address's lost appeal bond still makes it a loser.
            for (uint256 j; j < i; ++j) {
                if ((returned == 0 || j != returned) && bonds[j].poster == b.poster && bonds[j].role == b.role) {
                    first = false;
                }
            }
            if (b.backs == choice) {
                if (first) registry.reportGain(b.poster, b.role, payout);
                uint256 prize;
                if (winningBonds == 0) {
                    prize = prizes; // the creator's winning bond remains in markets
                } else if (amount != 0) {
                    remainingWinners -= amount;
                    prize = remainingWinners == 0 ? prizes - paidPrizes : Math.mulDiv(prizes, amount, winningBonds);
                }
                paidPrizes += prize;
                collateral.safeTransfer(b.poster, amount + prize);
            } else if (first) {
                registry.reportLoss(b.poster, b.role, payout);
                registry.slashRole(b.poster, b.role);
            }
        }
        if (!anyWinner && prizes != 0) collateral.safeTransfer(registry.addresses().treasury, prizes);
        _notifyJurors(cut);
    }

    function _notifyJurors(uint256 amount) internal {
        if (amount == 0) return;
        collateral.safeTransfer(address(jurors), amount);
        jurors.notifyReward(amount);
    }

    function settleVote(uint256 disputeId, uint256 round, address juror) external nonReentrant {
        Dispute storage d = _disputes[disputeId];
        Round storage r = _rounds[disputeId][round];
        Vote storage v = _votes[disputeId][round][juror];
        // A settled dispute has an unsettled round only when the hard deadline cut that round off.
        if (v.weight == 0 || (!r.settled && !d.settled)) revert InvalidState();
        uint256 decided = _decidedRound[disputeId];
        // An appeal level with no decided round has no coherent winners to pay a slash to. While the dispute is
        // open it can still get one, so its votes wait.
        bool undecidedLevel = decided != 0 && r.level > _rounds[disputeId][decided - 1].level;
        if (undecidedLevel && !d.settled) revert InvalidState();
        // The decided round is the final one. After a timeout, later rounds can follow it.
        bool finalRound = d.settled && !d.timedOut && round + 1 == decided;
        if (v.settled) {
            if (!finalRound || v.creditSettled) revert AlreadySettled();
            _settleCredit(d, r, v, juror);
            emit VoteSettled(disputeId, round, juror, 0, 0);
            return;
        }
        uint256 slashed;
        uint256 reward;
        if (r.settled && !d.timedOut && !undecidedLevel) {
            Pool storage pool = _pools[disputeId][r.level];
            // Read only once the dispute is settled, which implies a decided round.
            uint8 finalChoice = d.settled ? _rounds[disputeId][decided - 1].leadingChoice : 0;
            if (v.revealed && !r.restarted) {
                if (!d.settled) revert InvalidState();
                // Each level has one decisive round; count its incoherent revealers only once the choice is final.
                if (!pool.coherenceCounted) {
                    pool.pendingLosers += r.revealers - r.revealersByChoice[finalChoice];
                    pool.coherenceCounted = true;
                }
            }
            bool loser = !v.revealed || (!r.restarted && v.choice != finalChoice);
            if (loser) {
                Params memory p = registry.params();
                uint256 before = jurors.undistributedSlashed();
                jurors.slash(juror, v.weight * (v.revealed ? p.incoherentSlashBps : p.nonRevealSlashBps) / BPS, address(jurors));
                slashed = jurors.undistributedSlashed() - before;
                pool.tokens += slashed;
                --pool.pendingLosers;
            } else if (!r.restarted) {
                if (pool.pendingLosers != 0) revert LosersPending();
                reward = Math.mulDiv(pool.tokens, v.weight, r.revealedWeight[finalChoice]);
                jurors.reward(juror, reward);
            }
        } else if (!v.revealed) {
            // The hard deadline came first: either no round decided the dispute, this round was still open, or its
            // appeal level never decided. A revealed vote is then not judged. A vote committed and never revealed is
            // slashed to the treasury, because no pool of coherent winners exists for it.
            Params memory p = registry.params();
            uint256 before = jurors.slashableStake(juror);
            jurors.slash(juror, v.weight * p.nonRevealSlashBps / BPS, registry.addresses().treasury);
            slashed = before - jurors.slashableStake(juror);
        }
        v.settled = true;
        jurors.unlockVote(juror);
        if (finalRound) _settleCredit(d, r, v, juror);
        emit VoteSettled(disputeId, round, juror, slashed, reward);
    }

    function _settleCredit(Dispute storage d, Round storage r, Vote storage v, address juror) internal {
        v.creditSettled = true;
        uint256 payout = markets.maxPayout(d.marketId);
        if (v.revealed && v.choice == r.leadingChoice) registry.reportGain(juror, Role.JUROR, payout);
        else registry.reportLoss(juror, Role.JUROR, payout);
    }

    function getDispute(uint256 disputeId) external view returns (Dispute memory dispute, Round memory round) {
        dispute = _disputes[disputeId];
        round = _rounds[disputeId][dispute.currentRound];
    }
}
