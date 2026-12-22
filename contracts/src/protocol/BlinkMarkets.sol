// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IBlinkMarkets} from "./interfaces/IBlinkMarkets.sol";
import {IBlinkRegistry} from "./interfaces/IBlinkRegistry.sol";
import {IBlinkJurors} from "./interfaces/IBlinkJurors.sol";
import {IBlinkResolution} from "./interfaces/IBlinkResolution.sol";
import {Role, QuestionClass, MarketState, Outcome, Params, GenerationAddresses} from "./BlinkTypes.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";

contract BlinkMarkets is EIP712, ReentrancyGuard {
    using SafeERC20 for IERC20;

    error WrongChain();
    error InvalidCollateral();
    error WrongAddress();
    error UnauthorizedCaller();
    error MissingParser();
    error MissingRole();
    error TemplateNotFound();
    error MarketNotFound();
    error InvalidSpec();
    error DuplicateSpec();
    error InvalidSchedule();
    error MarketExpired();
    error InvalidCap();
    error ReplayNotAllowed();
    error InsufficientCredit();
    error CreatorLimitExceeded();
    error SecurityBoundExceeded();
    error CreationWindowActive();
    error CreationChallengePending();
    error InvalidState();
    error InvalidAddress();
    error MarketNotOpen();
    error MarketClosed();
    error InvalidTaker();
    error InvalidSide();
    error InvalidQuantity();
    error InvalidPrice();
    error CapExceeded();
    error InvalidQuoteTime();
    error EpochMismatch();
    error QuoteAlreadyConsumed();
    error QuoteAlreadyCancelled();
    error InvalidSignature();
    error InsufficientMakerBalance();
    error InvalidAmount();
    error AlreadyDistributed();
    error NoPosition();
    error InvalidAction();
    error CostTooLow();

    event TemplateRegistered(bytes32 indexed templateId, QuestionClass cls, bytes32 parserHash, string uri);
    event MarketCreated(
        uint256 indexed marketId,
        address indexed creator,
        bytes32 indexed specHash,
        string specURI,
        bytes32 templateId,
        QuestionClass cls,
        bool replay,
        uint64 openAt,
        uint64 closeAt,
        uint64 proposalDeadline,
        uint64 hardDeadline,
        uint64 maxPairs,
        uint256 creationBond
    );
    // The schedule is the one in force once the market opens; a rejected creation challenge may have shifted it.
    event MarketOpened(uint256 indexed marketId, uint64 openAt, uint64 closeAt, uint64 proposalDeadline, uint64 hardDeadline);
    event MarketCancelled(uint256 indexed marketId);
    event CreationChallenged(uint256 indexed marketId);
    event CreationResolved(uint256 indexed marketId, bool upheld, address indexed challenger, uint256 bond, uint256 jurorCut);
    event MarketProposed(uint256 indexed marketId);
    event MarketDisputed(uint256 indexed marketId);
    event MarketFinalized(uint256 indexed marketId, Outcome outcome);
    event KeeperRewarded(uint256 indexed marketId, address indexed keeper, uint256 amount);
    event FeesDistributed(uint256 indexed marketId, uint256 amount, address indexed keeper, uint256 keeperTip);
    event PositionRedeemed(uint256 indexed marketId, address indexed account, uint256 yes, uint256 no, uint256 payout);
    event MakerDeposited(address indexed maker, uint256 amount);
    event MakerWithdrawn(address indexed maker, uint256 amount);
    event QuoteCancelled(bytes32 indexed digest);
    event MakerEpochIncremented(address indexed maker, uint256 epoch);
    event MakerFeeCharged(uint256 indexed marketId, address indexed maker, uint256 fee);
    event QuoteFilled(
        uint256 indexed marketId,
        bytes32 indexed digest,
        address maker,
        address indexed taker,
        uint8 side,
        uint64 quantity,
        uint16 priceBps,
        uint256 takerCost,
        uint256 makerCost,
        uint256 fee
    );
    // refundOnly is the part of the seller's cost that did not move; it stays the seller's and pays on INVALID.
    event PositionSold(
        uint256 indexed marketId,
        bytes32 indexed digest,
        address maker,
        address indexed seller,
        uint8 side,
        uint64 quantity,
        uint16 priceBps,
        uint256 proceeds,
        uint256 costMoved,
        uint256 refundOnly,
        uint256 fee
    );
    // Follows the event of the fill that made the pairs.
    event PositionMerged(
        uint256 indexed marketId,
        address indexed account,
        uint256 pairs,
        uint256 released,
        uint256 deferred,
        uint256 refundOnly
    );

    struct Template {
        QuestionClass cls;
        bool exists;
        bool reviewed;
    }

    struct Position {
        uint256 yes;
        uint256 no;
        uint256 cost; // what the open shares pay on INVALID; fees are not in it
        uint256 refundOnly; // paid on INVALID only: what a sale or a merge left of the cost
        uint256 deferred; // paid on YES or NO only: what merged pairs were worth above their cost
    }

    uint256 public immutable UNIT;
    uint8 private constant ACTION_OPEN = 0;
    uint8 private constant ACTION_SELL = 1;
    bytes32 public constant QUOTE_TYPEHASH = keccak256(
        "Quote(uint256 marketId,bytes32 specHash,address maker,address taker,uint8 side,uint64 quantity,uint16 priceBps,uint64 validAfter,uint64 expiresAt,uint256 nonce,uint256 epoch,uint8 action,uint256 minCost)"
    );
    // The fee floor (Params.minTakerFee) and the maker fee (Params.makerFeeShareBps) are issue #28 item 11. The floor
    // makes every opening fill cost real money, so faking volume is not free at a 1 bps price; a sale pays the floor, or its
    // whole price if that is less. The per-taker share cap
    // (maxTakerShares) is a sizing limit, not a security limit: one party can use more addresses.
    // Credit is sized by fees paid by others, not by maxPayout (issue #28 item 5): a market earns the credit of
    // fees * CREDIT_FEE_MULTIPLE of payout, capped at its maxPayout. A market that fills completely at a 50% price pays
    // 0.75% of its maxPayout in fees, so it earns its full credit; earning it takes fees of at least 0.5% of maxPayout.
    uint256 public constant CREDIT_FEE_MULTIPLE = 200;
    IBlinkRegistry public immutable registry;
    IBlinkJurors public immutable jurors;
    IERC20 public immutable collateral;
    address public immutable resolution;
    uint256 public nextMarketId = 1;
    uint256 public openPayoutTotal;
    uint256 private _finalizedCount;
    mapping(address => uint256) public openPayoutByCreator;
    mapping(bytes32 => bool) public usedSpecHashes;
    mapping(bytes32 => Template) private templates;
    mapping(uint256 => IBlinkMarkets.Market) internal markets;
    mapping(uint256 => string) private specURIs;
    mapping(address => uint256) public makerFree;
    mapping(address => uint256) public makerEpoch;
    mapping(bytes32 => bool) public consumed;
    mapping(bytes32 => bool) public cancelled;
    mapping(uint256 => uint256) public feePool;
    mapping(uint256 => uint256) public feesPaidTotal; // never reset: the basis for credit
    mapping(uint256 => mapping(address => uint256)) public feesPaidBy;
    mapping(uint256 => mapping(address => Position)) private positions;

    modifier onlyResolution() {
        if (msg.sender != resolution) revert UnauthorizedCaller();
        _;
    }

    constructor(GenerationAddresses memory a) EIP712("Blink RFQ", "0.3") {
        if (block.chainid != 84532) revert WrongChain();
        if (
            a.markets != address(this) || a.registry == address(0) || a.jurors == address(0)
                || a.resolution == address(0) || a.collateral == address(0)
        ) revert WrongAddress();
        registry = IBlinkRegistry(a.registry);
        jurors = IBlinkJurors(a.jurors);
        collateral = IERC20(a.collateral);
        resolution = a.resolution;
        uint8 decimals = IERC20Metadata(a.collateral).decimals();
        if (decimals < 4 || decimals > 18) revert InvalidCollateral();
        UNIT = 10 ** decimals;
    }

    function registerTemplate(QuestionClass cls, bytes32 parserHash, string calldata uri)
        external returns (bytes32 templateId)
    {
        if (cls == QuestionClass.A_COMPUTABLE && parserHash == bytes32(0)) revert MissingParser();
        templateId = keccak256(abi.encode(cls, parserHash, uri));
        if (templates[templateId].exists) return templateId;
        templates[templateId] = Template(cls, true, false);
        emit TemplateRegistered(templateId, cls, parserHash, uri);
    }

    function createMarket(IBlinkMarkets.CreateArgs calldata a) external nonReentrant returns (uint256 id) {
        if (!registry.hasRole(msg.sender, Role.CREATOR)) revert MissingRole();
        Template storage t = templates[a.templateId];
        if (!t.exists) revert TemplateNotFound();
        if (a.specHash == bytes32(0) || bytes(a.specURI).length == 0) revert InvalidSpec();
        bytes32 specKey = keccak256(abi.encode(msg.sender, a.specHash));
        if (usedSpecHashes[specKey]) revert DuplicateSpec();
        Params memory p = registry.params();
        if (a.replay && !p.replayAllowed) revert ReplayNotAllowed();
        uint64 openAt = uint64(block.timestamp) + p.creationWindow[uint256(t.cls)] + (t.reviewed ? 0 : p.firstUseExtraWindow);
        if (
            !(openAt < a.closeAt && a.closeAt < a.proposalDeadline && a.proposalDeadline < a.hardDeadline)
                || a.hardDeadline - a.proposalDeadline <= uint256(p.resultChallengeWindow[uint256(t.cls)])
                    + uint256(p.maxRounds) * (uint256(p.commitSeconds) + p.revealSeconds + p.appealSeconds)
                || a.hardDeadline - block.timestamp > p.maxMarketDuration[uint256(t.cls)]
        ) revert InvalidSchedule();
        if (a.maxPairs == 0 || a.maxPairs > p.maxMarketPairs) revert InvalidCap();
        if (t.cls == QuestionClass.C_JUDGMENT && !registry.meetsThreshold(msg.sender, Role.CREATOR, p.classCCreditThreshold)) {
            revert InsufficientCredit();
        }
        uint256 payout = uint256(a.maxPairs) * UNIT;
        uint256 exposure = openPayoutByCreator[msg.sender] + payout;
        uint256 limit = registry.roleStake(msg.sender, Role.CREATOR)
            * registry.limitMultiplierBps(msg.sender, Role.CREATOR) * p.creatorExposureMultiple / 10_000;
        if (exposure > limit) revert CreatorLimitExceeded();
        if ((openPayoutTotal + payout) * p.securityMultipleBps > jurors.attackCostMicros() * 10_000) {
            revert SecurityBoundExceeded();
        }
        uint256 bond = registry.bondFor(msg.sender, Role.CREATOR, payout * p.creationBondBps / 10_000);
        id = nextMarketId++;
        usedSpecHashes[specKey] = true;
        IBlinkMarkets.Market storage m = markets[id];
        m.creator = msg.sender;
        m.cls = t.cls;
        m.state = MarketState.PENDING;
        m.replay = a.replay;
        m.templateId = a.templateId;
        m.specHash = a.specHash;
        specURIs[id] = a.specURI;
        m.openAt = openAt;
        m.closeAt = a.closeAt;
        m.proposalDeadline = a.proposalDeadline;
        m.hardDeadline = a.hardDeadline;
        m.maxPairs = a.maxPairs;
        m.createdAt = uint64(block.timestamp);
        m.creationBond = bond;
        openPayoutByCreator[msg.sender] = exposure;
        openPayoutTotal += payout;
        registry.lockRole(msg.sender, Role.CREATOR);
        collateral.safeTransferFrom(msg.sender, address(this), bond + p.keeperReward);
        emit MarketCreated(id, msg.sender, a.specHash, a.specURI, a.templateId, t.cls, a.replay, openAt,
            a.closeAt, a.proposalDeadline, a.hardDeadline, a.maxPairs, bond);
    }

    function _market(uint256 id) internal view returns (IBlinkMarkets.Market storage m) {
        if (id == 0 || id >= nextMarketId) revert MarketNotFound();
        m = markets[id];
    }

    function getMarket(uint256 id) external view returns (IBlinkMarkets.Market memory) { return _market(id); }

    function specURI(uint256 id) external view returns (string memory) {
        _market(id);
        return specURIs[id];
    }

    function maxPayout(uint256 id) public view returns (uint256) { return uint256(_market(id).maxPairs) * UNIT; }

    function finalizedCount() public view virtual returns (uint256) { return _finalizedCount; }

    /// @notice Fees of this market paid by addresses other than its creator and its proposer.
    function outsideFees(uint256 id) public view returns (uint256) {
        IBlinkMarkets.Market storage m = _market(id);
        address proposer = IBlinkResolution(resolution).proposerOf(id);
        uint256 fees = feesPaidTotal[id] - feesPaidBy[id][m.creator];
        if (proposer != address(0) && proposer != m.creator) fees -= feesPaidBy[id][proposer];
        return fees;
    }

    /// @notice The payout amount that credit is sized on: zero for a market nobody else paid fees in, and never
    /// more than maxPayout.
    function creditBasis(uint256 id) public view returns (uint256) {
        return Math.min(maxPayout(id), outsideFees(id) * CREDIT_FEE_MULTIPLE);
    }

    function depositMaker(uint256 amount) external nonReentrant {
        if (!registry.hasRole(msg.sender, Role.MAKER)) revert MissingRole();
        if (amount == 0) revert InvalidAmount();
        collateral.safeTransferFrom(msg.sender, address(this), amount);
        makerFree[msg.sender] += amount;
        emit MakerDeposited(msg.sender, amount);
    }

    // Free collateral remains withdrawable after role exit; filled pairs already hold both sides in escrow.
    function withdrawMaker(uint256 amount) external nonReentrant {
        if (amount == 0) revert InvalidAmount();
        if (amount > makerFree[msg.sender]) revert InsufficientMakerBalance();
        makerFree[msg.sender] -= amount;
        collateral.safeTransfer(msg.sender, amount);
        emit MakerWithdrawn(msg.sender, amount);
    }

    function hashQuote(IBlinkMarkets.Quote calldata q) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(QUOTE_TYPEHASH, q)));
    }

    // One entry for both actions: the taker of an opening quote buys shares, and the taker of a sale gives shares to the maker.
    function fillQuote(IBlinkMarkets.Quote calldata q, bytes calldata signature) external nonReentrant {
        IBlinkMarkets.Market storage m = _market(q.marketId);
        if (m.state != MarketState.OPEN || block.timestamp < m.openAt) revert MarketNotOpen();
        if (block.timestamp >= m.closeAt) revert MarketClosed();
        if (q.taker != msg.sender || q.taker == q.maker) revert InvalidTaker();
        if (q.action > ACTION_SELL || (q.action == ACTION_OPEN && q.minCost != 0)) revert InvalidAction();
        // A seller needs its shares and no role.
        if (!registry.hasRole(q.maker, Role.MAKER)
            || (q.action == ACTION_OPEN && !registry.hasRole(msg.sender, Role.TRADER))) revert MissingRole();
        if (q.specHash != m.specHash) revert InvalidSpec();
        if (q.side > 1) revert InvalidSide();
        Params memory p = registry.params();
        if (q.quantity == 0 || (q.action == ACTION_OPEN && q.quantity > p.maxFillShares)) revert InvalidQuantity();
        if (q.priceBps == 0 || q.priceBps >= 10_000) revert InvalidPrice();
        if (
            !(q.validAfter <= block.timestamp && block.timestamp < q.expiresAt && q.expiresAt <= m.closeAt)
                || q.expiresAt - q.validAfter > 60
        ) revert InvalidQuoteTime();
        if (q.epoch != makerEpoch[q.maker]) revert EpochMismatch();
        bytes32 digest = hashQuote(q);
        if (consumed[digest]) revert QuoteAlreadyConsumed();
        if (cancelled[digest]) revert QuoteAlreadyCancelled();
        if (!SignatureChecker.isValidSignatureNowCalldata(q.maker, digest, signature)) revert InvalidSignature();
        consumed[digest] = true;
        if (q.action == ACTION_OPEN) _buy(m, q, digest, p);
        else _sell(m, q, digest, p);
    }

    function _buy(IBlinkMarkets.Market storage m, IBlinkMarkets.Quote calldata q, bytes32 digest, Params memory p) private {
        uint256 notional = uint256(q.quantity) * UNIT;
        uint256 takerCost = uint256(q.quantity) * q.priceBps * (UNIT / 10_000);
        uint256 makerCost = notional - takerCost;
        uint256 fee = Math.max(takerCost * p.feeBps / 10_000, p.minTakerFee);
        uint256 makerFee = notional * p.feeBps * p.makerFeeShareBps / 100_000_000;
        if (makerFee != 0) emit MakerFeeCharged(q.marketId, q.maker, makerFee);
        emit QuoteFilled(q.marketId, digest, q.maker, msg.sender, q.side, q.quantity, q.priceBps, takerCost, makerCost, fee);
        m.escrowMicros += notional;
        m.totalMintedPairs += q.quantity;
        uint256 takerReleased = _addShares(m, q.marketId, msg.sender, q.side, q.quantity, takerCost);
        uint256 makerReleased = _addShares(m, q.marketId, q.maker, 1 - q.side, q.quantity, makerCost);
        // The caps look at the state after the merges, so a fill that closes positions makes room and does not take it.
        Position storage t = positions[q.marketId][msg.sender];
        if (m.escrowMicros > uint256(m.maxPairs) * UNIT || t.yes + t.no > p.maxTakerShares) revert CapExceeded();
        _payFromMaker(q.maker, makerCost + makerFee, makerReleased);
        _bookFee(q.marketId, msg.sender, fee);
        _bookFee(q.marketId, q.maker, makerFee);
        collateral.safeTransferFrom(msg.sender, address(this), takerCost + fee);
        if (takerReleased != 0) collateral.safeTransfer(msg.sender, takerReleased);
    }

    // The cost that moves with the shares is capped by the price, so buying cheap shares cannot buy a large refund on
    // INVALID. What does not move stays with the seller and pays on INVALID only.
    function _sell(IBlinkMarkets.Market storage m, IBlinkMarkets.Quote calldata q, bytes32 digest, Params memory p) private {
        Position storage s = positions[q.marketId][msg.sender];
        uint256 held = q.side == 0 ? s.yes : s.no;
        if (held < q.quantity) revert NoPosition();
        uint256 proceeds = uint256(q.quantity) * q.priceBps * (UNIT / 10_000);
        uint256 cost = s.cost * q.quantity / held;
        uint256 costMoved = Math.min(cost, proceeds);
        if (costMoved < q.minCost) revert CostTooLow();
        uint256 fee = Math.min(p.minTakerFee, proceeds);
        if (q.side == 0) s.yes -= q.quantity;
        else s.no -= q.quantity;
        s.cost -= cost;
        s.refundOnly += cost - costMoved;
        emit PositionSold(
            q.marketId, digest, q.maker, msg.sender, q.side, q.quantity, q.priceBps, proceeds, costMoved, cost - costMoved, fee
        );
        _payFromMaker(q.maker, proceeds, _addShares(m, q.marketId, q.maker, q.side, q.quantity, costMoved));
        _bookFee(q.marketId, msg.sender, fee);
        if (proceeds != fee) collateral.safeTransfer(msg.sender, proceeds - fee);
    }

    // The free balance covers the whole amount before the maker's own merge adds to it.
    function _payFromMaker(address maker, uint256 amount, uint256 released) private {
        uint256 free = makerFree[maker];
        if (free < amount) revert InsufficientMakerBalance();
        makerFree[maker] = free - amount + released;
    }

    function _bookFee(uint256 id, address payer, uint256 fee) private {
        feePool[id] += fee;
        feesPaidTotal[id] += fee;
        feesPaidBy[id][payer] += fee;
    }

    // Adds shares at a cost and burns the YES and NO pairs this makes, so an account holds one side only. A pair releases
    // its cost, up to its value of one UNIT: a cheaper pair's rest waits for YES or NO, a dearer pair's for INVALID.
    // Parts of a cost are rounded down and the rest stays with the open shares, so nothing is lost.
    function _addShares(
        IBlinkMarkets.Market storage m, uint256 id, address account, uint8 side, uint256 quantity, uint256 cost
    ) private returns (uint256 released) {
        Position storage a = positions[id][account];
        uint256 opposite = side == 0 ? a.no : a.yes;
        uint256 pairs = Math.min(opposite, quantity);
        if (pairs != 0) {
            uint256 oldCost = a.cost * pairs / opposite;
            uint256 newCost = cost * pairs / quantity;
            uint256 value = pairs * UNIT;
            released = Math.min(oldCost + newCost, value);
            uint256 refundOnly = oldCost + newCost - released;
            a.cost -= oldCost;
            a.refundOnly += refundOnly;
            a.deferred += value - released;
            if (side == 0) a.no = opposite - pairs;
            else a.yes = opposite - pairs;
            m.totalMintedPairs -= pairs;
            m.escrowMicros -= released;
            emit PositionMerged(id, account, pairs, released, value - released, refundOnly);
            quantity -= pairs;
            cost -= newCost;
        }
        if (side == 0) a.yes += quantity;
        else a.no += quantity;
        a.cost += cost;
    }

    function cancelQuote(IBlinkMarkets.Quote calldata q) external {
        if (q.maker != msg.sender) revert InvalidTaker();
        bytes32 digest = hashQuote(q);
        if (consumed[digest]) revert QuoteAlreadyConsumed();
        if (!cancelled[digest]) {
            cancelled[digest] = true;
            emit QuoteCancelled(digest);
        }
    }

    function incrementMakerEpoch() external {
        emit MakerEpochIncremented(msg.sender, ++makerEpoch[msg.sender]);
    }

    function getPosition(uint256 id, address account) external view returns (uint256 yesShares, uint256 noShares) {
        _market(id);
        Position storage p = positions[id][account];
        return (p.yes, p.no);
    }

    function positionCost(uint256 id, address account) external view returns (uint256) {
        _market(id);
        Position storage a = positions[id][account];
        return a.cost + a.refundOnly;
    }

    function positionClaims(uint256 id, address account) external view returns (uint256 refundOnly, uint256 deferred) {
        _market(id);
        Position storage a = positions[id][account];
        return (a.refundOnly, a.deferred);
    }

    function hasInterest(uint256 id, address account) external view returns (bool) {
        _market(id);
        return _hasInterest(positions[id][account]);
    }

    function _hasInterest(Position memory a) private pure returns (bool) {
        return a.yes | a.no | a.cost | a.refundOnly | a.deferred != 0;
    }

    function open(uint256 id) external {
        IBlinkMarkets.Market storage m = _market(id);
        if (m.state != MarketState.PENDING) revert InvalidState();
        if (m.creationChallenged) revert CreationChallengePending();
        if (block.timestamp < m.openAt) revert CreationWindowActive();
        if (block.timestamp >= m.hardDeadline) revert MarketExpired();
        m.state = MarketState.OPEN;
        emit MarketOpened(id, m.openAt, m.closeAt, m.proposalDeadline, m.hardDeadline);
    }

    function markCreationChallenged(uint256 id) external onlyResolution {
        IBlinkMarkets.Market storage m = _market(id);
        if (m.state != MarketState.PENDING || m.creationChallenged) revert InvalidState();
        m.creationChallenged = true;
        emit CreationChallenged(id);
    }

    function resolveCreation(uint256 id, bool upheld, address challenger, address keeper)
        external
        onlyResolution
        nonReentrant
    {
        IBlinkMarkets.Market storage m = _market(id);
        if (m.state != MarketState.PENDING || !m.creationChallenged) revert InvalidState();
        m.creationChallenged = false;
        uint256 bond;
        uint256 cut;
        Params memory p = registry.params();
        if (upheld) {
            if (challenger == address(0)) revert InvalidAddress();
            bond = _cancel(m, id);
            cut = bond * p.jurorBondCutBps / 10_000;
            collateral.safeTransfer(challenger, bond - cut);
            if (cut != 0) {
                collateral.safeTransfer(address(jurors), cut);
                jurors.notifyReward(cut);
            }
            _payKeeper(id, keeper, p.keeperReward);
        } else {
            // The market lost its trading time to the dispute: it gets that time back, within the duration bound.
            uint256 lost = block.timestamp > m.openAt ? block.timestamp - m.openAt : 0;
            if (lost != 0 && m.hardDeadline + lost > uint256(m.createdAt) + p.maxMarketDuration[uint256(m.cls)]) {
                // No room to shift: cancel, with no credit loss. Resolution has already handed the creator the
                // challenger's bond net of the juror cut; the creation bond comes back from here. This call ends the
                // market, so it takes the keeper reward: no later call could.
                uint256 creationBond = _cancel(m, id);
                collateral.safeTransfer(m.creator, creationBond);
                _payKeeper(id, keeper, p.keeperReward);
                emit MarketCancelled(id);
            } else {
                m.state = MarketState.OPEN;
                if (lost != 0) {
                    m.openAt = uint64(block.timestamp);
                    m.closeAt += uint64(lost);
                    m.proposalDeadline += uint64(lost);
                    m.hardDeadline += uint64(lost);
                }
                emit MarketOpened(id, m.openAt, m.closeAt, m.proposalDeadline, m.hardDeadline);
            }
        }
        emit CreationResolved(id, upheld, challenger, bond, cut);
    }

    // Cancels a pending market: releases its capacity and the creator's role lock, and returns the creation bond
    // it held for the caller to pay out. No credit is reported.
    function _cancel(IBlinkMarkets.Market storage m, uint256 id) private returns (uint256 bond) {
        m.state = MarketState.CANCELLED;
        uint256 payout = maxPayout(id);
        openPayoutTotal -= payout;
        openPayoutByCreator[m.creator] -= payout;
        bond = m.creationBond;
        m.creationBond = 0;
        registry.unlockRole(m.creator, Role.CREATOR);
    }

    function setProposed(uint256 id) external onlyResolution {
        IBlinkMarkets.Market storage m = _market(id);
        if (m.state != MarketState.OPEN) revert InvalidState();
        m.state = MarketState.PROPOSED;
        emit MarketProposed(id);
    }

    function setDisputed(uint256 id) external onlyResolution {
        IBlinkMarkets.Market storage m = _market(id);
        if (m.state != MarketState.PROPOSED) revert InvalidState();
        m.state = MarketState.DISPUTED;
        emit MarketDisputed(id);
    }

    function finalize(uint256 id, Outcome outcome, address keeper) external onlyResolution nonReentrant {
        IBlinkMarkets.Market storage m = _market(id);
        if (m.state == MarketState.FINAL || m.state == MarketState.CANCELLED) revert InvalidState();
        m.state = MarketState.FINAL;
        m.finalOutcome = outcome;
        uint256 payout = maxPayout(id);
        openPayoutTotal -= payout;
        openPayoutByCreator[m.creator] -= payout;
        // Credit and phase-in count only markets whose outside fees buy at least one credit point (a basis of one
        // creditUnit): a self-dealt, untraded or dust-traded market counts for neither.
        uint256 basis = creditBasis(id);
        Params memory p = registry.params();
        if (basis >= p.creditUnit) ++_finalizedCount;
        uint256 bond = m.creationBond;
        m.creationBond = 0;
        if (outcome == Outcome.INVALID) registry.reportLoss(m.creator, Role.CREATOR, payout);
        else {
            // a template is reviewed once a market on it resolved to a real answer, not when one merely opened
            templates[m.templateId].reviewed = true;
            if (basis != 0) registry.reportGain(m.creator, Role.CREATOR, basis);
        }
        registry.unlockRole(m.creator, Role.CREATOR);
        collateral.safeTransfer(m.creator, bond);
        _payKeeper(id, keeper, p.keeperReward);
        emit MarketFinalized(id, outcome);
    }

    /// @dev The creator escrowed `keeperReward` at creation. Params never change within a generation, so the amount is
    /// the same now. A market ends once (FINAL or CANCELLED), so the escrow is paid once. A rejected creation challenge
    /// that reopens the market pays nothing: the escrow stays for the call that ends it. The caller passes the amount
    /// from the Params it already holds, so one call reads them once.
    function _payKeeper(uint256 id, address keeper, uint256 reward) private {
        if (reward == 0) return;
        collateral.safeTransfer(keeper, reward);
        emit KeeperRewarded(id, keeper, reward);
    }

    function distributeFees(uint256 id) external nonReentrant {
        IBlinkMarkets.Market storage m = _market(id);
        if (m.state != MarketState.FINAL) revert InvalidState();
        if (m.feesDistributed) revert AlreadyDistributed();
        m.feesDistributed = true;
        uint256 pool = feePool[id];
        feePool[id] = 0;
        Params memory p = registry.params();
        uint256 creatorShare = pool * p.creatorShareBps / 10_000;
        uint256 resolutionShare = pool * p.resolutionShareBps / 10_000;
        uint256 jurorShare = pool * p.jurorShareBps / 10_000;
        uint256 bountyShare = pool * p.bountyShareBps / 10_000;
        // All share-rounding dust belongs to the treasury (R32).
        uint256 treasuryShare = pool - creatorShare - resolutionShare - jurorShare - bountyShare;
        uint256 tip = resolutionShare * p.keeperTipBps / 10_000;
        resolutionShare -= tip;
        IBlinkResolution resolver = IBlinkResolution(resolution);
        address proposer = resolver.proposerOf(id);
        bool invalid = m.finalOutcome == Outcome.INVALID;
        // An INVALID market that nothing decided pays nobody for a result, even when its proposal said INVALID.
        bool proposalWon =
            proposer != address(0) && m.finalOutcome == resolver.proposedOutcome(id) && !resolver.undecided(id);
        // Resolution records the first bond that backed the final answer; it is the proposer's when the proposal stood,
        // and only an overturn earns this bounty. What an INVALID market pays to nobody goes to the treasury, so the
        // jurors gain nothing extra from it.
        address winner = resolver.bountyWinner(id);
        if (invalid) treasuryShare += creatorShare;
        else if (creatorShare != 0) collateral.safeTransfer(m.creator, creatorShare);
        if (proposalWon) {
            if (resolutionShare != 0) collateral.safeTransfer(proposer, resolutionShare);
        } else if (invalid) treasuryShare += resolutionShare;
        else jurorShare += resolutionShare;
        if (winner != address(0) && !proposalWon) {
            if (bountyShare != 0) collateral.safeTransfer(winner, bountyShare);
        } else if (invalid) treasuryShare += bountyShare;
        else jurorShare += bountyShare;
        if (treasuryShare != 0) collateral.safeTransfer(registry.addresses().treasury, treasuryShare);
        if (tip != 0) collateral.safeTransfer(msg.sender, tip);
        if (jurorShare != 0) {
            collateral.safeTransfer(address(jurors), jurorShare);
            jurors.notifyReward(jurorShare);
        }
        emit FeesDistributed(id, pool, msg.sender, tip);
    }

    function redeem(uint256 id) external nonReentrant {
        IBlinkMarkets.Market storage m = _market(id);
        if (m.state != MarketState.FINAL) revert InvalidState();
        Position memory p = positions[id][msg.sender];
        if (!_hasInterest(p)) revert NoPosition();
        delete positions[id][msg.sender];
        uint256 payout = m.finalOutcome == Outcome.YES
            ? p.yes * UNIT + p.deferred
            : m.finalOutcome == Outcome.NO ? p.no * UNIT + p.deferred : p.cost + p.refundOnly;
        m.escrowMicros -= payout;
        if (payout != 0) collateral.safeTransfer(msg.sender, payout);
        emit PositionRedeemed(id, msg.sender, p.yes, p.no, payout);
    }
}
