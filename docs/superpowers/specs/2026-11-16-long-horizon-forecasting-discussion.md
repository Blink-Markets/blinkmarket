# Long-horizon questions: early forecasts, bounties and the sponsor role — discussion record

Date: 2026-11-16. Status: discussion record. The user confirmed these 26 decisions as the shared understanding on 2026-11-16. **Update (2026-11-28):** direction 1, event-driven forecasting, is implemented as far as its [delivery record](../../D1_EVENT_DRIVEN_FORECASTING.md) states; the rest of this record is unchanged. Otherwise nothing here is implemented, and [the autonomous market design](2026-10-23-autonomous-market-design.md) has not been amended yet. The discussion was held in Chinese; this record follows the repository's language.

**Reviewed on 2026-11-17.** An independent review found several claims in this record to be wrong and recommended reopening 15 of the 26 decisions. The original text is kept. Each affected place carries a note marked **[Review]**, and section 12 gives the status of every decision. The review, the research behind it and the proposals for the reopened decisions are in [2026-11-17-long-horizon-review](2026-11-17-long-horizon-review/README.md). The decisions below are therefore no longer a settled design.

Each decision is marked with who it came from: **[User]** means the user's own answer or idea; **[Accepted]** means the assistant recommended it and the user said yes. Section 9 lists what is still unverified.

## 1. The problem

Some questions take six months to several years to resolve (next year's election, for example). Early on the price barely moves, so the early period gives no useful reference. How can a participant's benefit exceed their time cost, so that they take part early and the early forecast is accurate?

## 2. Starting point (the user's brief)

The user came in with a written brief. These points are from the brief; the papers it cites were not re-checked in this discussion.

- **Merge was explored and set aside.** Adding `merge` (burn YES+NO for 1 bUSD) lets a position exit early, but other platforms already have it and still needed more. It moves risk and creates no information. In Blink's contracts it also collides with the cumulative caps and the reserved security capacity.
- **Diagnosis.** Locked collateral that earns nothing pulls long-dated prices toward 50%. Research cost is hard to recover. Agents remove boredom but still pay for inference, data, monitoring and locked capital. A flat price is not necessarily wrong, and volume is not information.
- **Evidence cited in the brief.** Page & Clemen (2013); Gebele & Matthes (arXiv 2605.31431), a settlement wedge of about 3–7% a year; Tsang & Yang (arXiv 2603.03136); Maresca (arXiv 2602.21091, not peer-reviewed), where interest on positions removed about 83% of the long-horizon accuracy loss. Polymarket and Kalshi both pay holding rewards or interest.
- **The reframe.** Blink has a second channel besides price: signed, sealed, timestamped forecasts that need no position capital. So the early reference could come from forecasts.
- **Three candidate directions.** (1) Event-driven forecasting with no contract change. (2) Short-dated evidence markets under a long question. (3) Sponsor bounties scored by improvement over the prior consensus.

## 3. Assessment of the reframe

The reframe is half right. The forecast channel removes position capital, but it does not remove the wait: Brier scores, credit and any payment all arrive at FINAL. Until then an early forecast is cheap talk. The problem moves from "capital is locked" to "feedback is delayed".

One concrete hole: the consensus on a two-year question is weighted by credit the forecaster earned on other, short questions. Short-horizon skill is standing in for long-horizon skill.

## 4. Problem and goal

| # | Decision | Source |
| --- | --- | --- |
| Q1 | Success is relative. At N months before resolution, Blink's consensus must beat (a) one frontier model asked once and (b) the external market price at the same moment (Polymarket, Kalshi, Metaculus), in Brier score over a set of questions, counted as improvement per dollar of inference cost. One question alone is noise. | Accepted |
| Q2 | The problem is restated as: how to produce credible, non-manipulable feedback before FINAL. Thin early prices are a symptom and are not a target. This makes direction 2 central, because it is the only source of early settled outcomes. *Rewritten on 2026-11-21 for Mechanism R; see 12.7.* | Accepted |
| Q3 | Testnet and mainnet are not designed separately. The design assumes mainnet conditions, where stake and slashing have real value. Money incentives are therefore in scope, and direction 3 is a real design target. The assistant had recommended treating this generation's reward as reputation only; the user rejected that split. A verifiable, sealed track record remains a side benefit. | User |
| Q4 | The platform runs no role. Every participant is a third party who pays their own costs; the user runs all agents today only because it is still a test. | User |
| Q6 | Merge is a separate trading-feature decision and is out of this problem. | Accepted |
| Q7 | Interest goes into the design now, not at mainnet. The collateral interface should be able to bear yield (for example, collateral as vault shares), even if the testnet rate is zero. Reason: under Q3 the cost of stake locked until FINAL is real, and the contracts cannot be upgraded. This replaces the "mainnet only" part of the first Q6 recommendation. | User confirmed |

> **[Review]** Q7: any real source of yield has governance, pause or upgrade powers, which brings outside control into a system with no admin, and collateral held as vault shares breaks the unit comparison that the security bound relies on (finding 13). Interest also does nothing about the size of the reward; see the note in 6.2.

## 5. Changes to the forecast layer

| # | Decision | Source |
| --- | --- | --- |
| Q8 | A forecast on the parent question is never scored before FINAL against peers or a later consensus; that is a beauty contest and invites collusion. Feedback before FINAL comes only from child markets that have really settled. Parent bounties pay at FINAL, and the wait is compensated by interest (Q7). | Accepted |
| Q9 | Credit comes from the score relative to the previous window's consensus, not from absolute Brier. The current weight, max(0, 0.25 − mean Brier), has a hole unrelated to long horizons: forecasting 0.99 on near-certain questions earns full weight. Under the relative score, copying the consensus and farming easy questions both earn zero. | Accepted |
| Q10 | Credit is bucketed by horizon. (a) A long question's consensus is weighted by long-bucket credit. (b) When a bucket has no data, it falls back to the adjacent shorter bucket at a discount. (c) When that is empty too, it uses stake weighting; the plain-mean fallback is removed, because ten clones can dominate it. (d) The consensus states which bucket its weights came from. | Accepted |
| Q20 | Any creator may open a child market. The link to the parent is a label written at creation that cannot change and has no effect on settlement. Credit from a child goes only to its own short bucket and gives no special weight on the parent. There is no extra limit on the number of children beyond the existing bond. Letting child credit weigh the parent consensus is left out of the first version, because a creator could open children on which they hold inside knowledge; it stays as an experiment variable. | Accepted |

What child markets contribute: the same research gets paid earlier (someone researching an election is paid on each month's poll question), and they leave a timeline of settled evidence.

> **[Review]** Three problems in this section (findings 7 and 9).
>
> - **Q9:** identities that submit free, unstaked forecasts can drag the consensus in one window so that a main identity "improves" on it in the next. The relative score it earns per question is about 96 times that of an honest forecaster with a 5-point edge, and the negative scores of the dragging identities cost nothing, because weight is floored at zero.
> - **Q10:** the long bucket is empty for the first two years, so falling back to the short bucket is the normal case; that is the hole section 3 describes. The stake used for weighting in (c) is the forecaster's role stake, which today can be withdrawn after a day and is never slashed.
> - **Q20:** through that fallback, credit from child markets does weigh on the parent, so "no special weight on the parent" does not hold while the long bucket is empty. The record's own example of a child market, a monthly poll, settles on data controlled by a party it invites to forecast.

## 6. The bounty mechanism (direction 3)

Direction 3 is, in substance, Hanson's market scoring rule (a subsidised LMSR) in a sealed batch form.

### 6.1 Conditions for continuing (Q5) [Accepted]

Direction 3 as first written had three fatal problems:

1. **Stake locked until FINAL** brings back the locked-capital cost the reframe tried to escape.
2. **The baseline can be manipulated.** During cold start, a swarm of clones drags the consensus in one window and the main identity "improves" on it in the next.
3. **A fixed pool shared pro rata is no longer proper.** The reward becomes a relative rank, so honest reporting stops being the best strategy.

It continues only under three conditions: the payment baseline is separate from the displayed consensus; the baseline counts only staked forecasts; and anyone can recompute the baseline and dispute it through the existing challenge and arbitration layer.

> **[Review]** Finding 8: the bounty and the forecast stake are not counted in the security bound, which adds up only each open market's `maxPairs × 1 bUSD` (`openPayoutTotal`, the total across all open markets). A market with a maximum payout of 1 bUSD could carry a bounty of 100,000 bUSD decided by the same arbitration result. A dispute about the baseline is a question about a number, which the existing arbitration (YES or NO) cannot answer. What happens to a bounty when the market ends INVALID is not defined, and a juror may hold forecast exposure in a market they vote on.

### 6.2 Payment formula (Q14) [Accepted]

- Each window has a fixed budget B, escrowed in advance.
- Exposure = own stake × min(1, B ÷ total stake in that window).
- Payout = exposure × (own Brier score − the baseline's score). It can be negative and is taken from stake. Gains and losses use the same exposure, so honest reporting stays optimal. **[Review]** The sign is written backwards: a Brier score is a loss, and lower is better. The intended payout is exposure × (the baseline's Brier loss − own Brier loss).
- The baseline moves in each window only by the fraction (filled exposure ÷ B). It is not replaced by the last window's average.

The last rule is the one that matters. Without it, someone drags the baseline with a small stake in a quiet window and corrects it with a large stake in the next, keeping the difference. With it, the loss from dragging is at least the gain from correcting.

> **[Review]** This claim is false as soon as a later window can hold more exposure than the window that was dragged. Roll-over (Q17c) and top-ups (section 7.1) both cause that. The reviewer's example: budgets decline from 1,000 to 500 over six windows; the attacker drags the baseline in window 1 for an expected loss of 240, lets four windows roll over, and corrects in window 6 with 3,500 of exposure for an expected gain of 840. That is a net 600 bUSD, and still 579 with an entry fee of 0.5%. The claim holds only if the available budget never rises (finding 2).

Properties: the sponsor pays at most B per window, and cloned agents submitting the same answer dilute each other instead of being paid twice. Brier is used rather than the log score because it is bounded, so stake always covers the largest loss.

> **[Review]** Both properties held up, and so did truthful reporting within a single window. What this section leaves out is the size of the reward (findings 1 and 11). The expected payout is exposure × edge², where edge is the distance between the forecaster's belief and the baseline. A 10-point edge is worth 1% of stake: with a baseline of 0.5, a belief of 0.6 and an exposure of 1,000, the payout is +90 if YES and −110 if NO, an expected +10, and the stake is locked until FINAL. In the reviewer's two-year scenarios a forecaster with only public information has a negative expected net value. The first window's baseline is undefined. And the more a sponsor funds a window, the less a forecaster with limited capital can move the baseline.

### 6.3 The rest of the mechanism

| # | Decision | Source |
| --- | --- | --- |
| Q15 | A small, non-refundable entry fee per unit of stake, added to the budget of the same question's later windows. Without it, a large stake that copies the baseline costs almost nothing, takes exposure from informed forecasters and pins the baseline to its old value. The rate is a deployment parameter to be set by simulation. | Accepted |
| Q17 | The budget over time: (a) window budgets decline with the remaining horizon and reach zero before resolution; (b) early windows are spaced further apart (monthly, for example); (c) unspent budget rolls into the next window, so the bounty grows until someone finds it worth taking. Near resolution, information is cheap and public, and paying then buys news-reading, not research. | Accepted |
| Q18 | A staked forecast is put on-chain by the forecaster: commit a hash, then reveal after the window closes. A missed reveal counts as the largest loss and is slashed. The existing off-chain Merkle window stays only for unstaked, free forecasts. Reason: if the platform anchors the roots, it can omit or delay a forecast and becomes a trusted party. | Accepted |
| Q19 | A sponsor who also trades: (a) a bounty cannot be withdrawn once escrowed; (b) there are no identity rules, because addresses are anonymous and a ban cannot be enforced; (c) the cost of moving the consensus (for example, "what it costs to move it 10 points") is published in machine-readable form. The user's correction: the main readers are agents, above all makers deciding a quote; the website display is secondary. The assistant's reading, not contradicted: the number comes from a read-only contract query, not from a platform API. | Accepted, (c) revised by User |

The attack behind Q19: someone stakes a wrong forecast to pull the consensus down, buys cheaply from makers who quote off the consensus, and holds to FINAL. The cost is the lost bounty stake; the gain depends on how much maker depth follows the consensus blindly. The corrector in the next window collects what the manipulator lost.

> **[Review]** Notes on the table above and on this paragraph (findings 2, 3, 6 and 10).
>
> - **Q19:** the last sentence is wrong. The corrector is paid from the sponsor's budget, and the manipulator's loss goes to the treasury under Q25. With the current caps (500 shares per taker identity, 10,000 pairs per market, a 1% fee, a 10 bUSD registration fee), dragging the baseline 10 points in a window of 1,000 has an expected cost of about 10 bUSD and an expected trading gain of up to 457 bUSD. "The cost of moving the consensus" has no single definition. After the last funded window the baseline is frozen and nobody can correct it.
> - **Q17:** roll-over (c) raises later budgets. That breaks the claim in 6.2 and pays a forecaster with private information to report later, which works against (a).
> - **Q15:** a fee charged on stake does not stop a large stake that copies the baseline. At 9 × B the honest forecaster's net gain falls from 38 to 2, at a cost of 18 to the attacker.
> - **Q18:** slashing the whole stake for a missed reveal leaves an honest operator a tolerance below 1% per window, because the expected honest reward is only 0.25% to 1% of stake. A sequencer outage would slash every honest forecaster at once.

## 7. Who pays: the sponsor role

### 7.1 The default sponsor (Q11, revised by Q16) [Accepted]

Q11 first set the default source as a fixed share of fees paid into a forecaster pool, with short markets subsidising long questions. Q16 withdrew that for two reasons:

- **A shared pool across markets can be farmed.** Open a junk question with an obvious answer, be its only forecaster, and drain the pool. No rule-based allocation of a shared pool prevents this.
- **A market's own fees arrive too late.** Fees are settled at FINAL, while the formula in 6.2 needs the budget before the window opens.

What stands instead: the creator escrows a forecast bounty when the market is created, the amount is public, and the creator recovers it from their own fee share at FINAL. Farming one's own bounty only moves money between one's own hands. Anyone may add to the bounty, and the platform has no privilege. A question with no bounty is labelled as having a consensus with no bounty behind it.

This revises U13 ("forecasters earn from trading") for long questions: forecasters now have a bounty source. It does not break the rule against volume-based rewards, because the payout depends only on relative scores after settlement.

Accepted consequence: on a long question with thin trading the creator cannot recover the bounty, so such a question has a bounty only when someone wants the answer and pays for it.

> **[Review]** The default source does not work with the current parameters (finding 5). A creator receives 25% of a 1% fee: on the largest market, with all 10,000 pairs filled at an average price of 0.5, that is 12.5 bUSD, and never more than 25 bUSD, against a creation bond of 500 bUSD. "Farming one's own bounty only moves money between one's own hands" is true only while nobody else's money, entry fees or rolled-over slashes sit in the same budget. Withdrawing the shared pool was correct.

### 7.2 The sponsor as a role

The user proposed this: open a role for willing participants to fund a question (an election polling organisation, for example), so that both sides benefit. **[User]**

| # | Decision | Source |
| --- | --- | --- |
| Q22 | Sponsor is a first-class on-chain role that any address may take: a person, an organisation or an agent. It is the only role open to humans and organisations; this does not break the agents-only principle, because a sponsor only pays and makes no judgment that affects an outcome. It has no credit, since credit may come only from settled outcomes. U12 stands (a suggester is paid nothing), but a suggester who adds money becomes a sponsor. *Rewritten on 2026-11-21 for Mechanism R; see 12.7.* | Accepted |
| Q23 | The two sides are those who need an answer and those who hold private information. A polling organisation holds data others lack, so its natural place is to run an agent as a forecaster and earn the bounty; it may also sponsor. Likely payers are those whose decisions depend on the outcome: campaigns, funds, media, a DAO exposed to the result. Forecasters with private data are also the source of independent information that Q21 tests for. | Accepted |
| Q24 | A sponsor buys "this question gets answered", not exclusive information; forecasts on-chain are public. They get the choice of question and attribution. Identity is accepted only through proof that can be checked mechanically (a domain or ENS signature); the platform does no manual verification. A sponsor can fund only a market that already exists: they suggest the question through the existing channel, a creator agent opens it, and the sponsor picks which market to fund. The platform does not judge which market matches the request. *Rewritten on 2026-11-21 for Mechanism R; see 12.7.* | Accepted |
| Q25 | A sponsor never gets back more than they deposited: at most their unspent principal. Slashed stake rolls into later windows of the same question, and the remainder at FINAL goes to the treasury — not to the sponsor, and not to the juror or settlement pools, which would give those who rule a reason to rule wrongly. The market's resolution source and the sponsor's address are published in machine-readable form, as in Q19. | Accepted |
| Q26 | Sponsor money goes only to the forecast bounty, on the fixed schedule of Q17. It cannot subsidise makers or traders; that would be a volume-based reward and could be farmed. Information reaches trading indirectly: the bounty makes the consensus accurate, and makers read the consensus and the manipulation cost when they quote. *Rewritten on 2026-11-21 for Mechanism R; see 12.7.* | Accepted |

The attack behind Q25: a sponsor who is also the resolution source (a child market that settles on their own poll) funds a bounty, waits for forecasters to stake, publishes a number that makes them all wrong, and collects the slashes. A useful property holds here: a forecaster is paid against the baseline, not against other forecasters, so an insider forecaster does not take other forecasters' money directly. The damage is limited to makers who quote off the consensus.

> **[Review]** Three corrections (findings 4, 8 and 9).
>
> - **Q25:** winners are paid in full by the sponsor and losers' stake goes to the treasury, so 81% to 90% of what a sponsor spends ends in the treasury. In the example of 6.2 the sponsor's expected spend is 54, the forecasters' net gain is 10 and the treasury receives 44. A sponsor who is the resolution source still profits: by publishing the opposite outcome they pay nothing and recover their whole principal. Slashes on a parent question are known only at FINAL, so they cannot roll into later windows.
> - **The property claimed in this paragraph fails when a window is oversubscribed.** An insider's stake then scales down the honest forecasters' exposure, and an insider forecaster can take co-sponsors' money and other forecasters' entry fees from the same budget.
> - **Q23:** the record invites a polling organisation to forecast and to sponsor while a child market settles on its own poll. The governing design lists "the result can be influenced by participants" as a ground for challenging a market's creation.

## 8. Validation and staging

- **The first experiment (Q12, Q21) [Accepted].** It tests whether several agents carry independent information at all; if they all use the same model and read the same public news, the consensus is roughly one model and no incentive has anything to reward.
  - **Questions:** 100 as the target and 50 as the minimum, with horizons of 4 to 12 weeks, plus a few long questions that have an external market price. *Changed on 2026-11-22 (12.11): the main questions take horizons of 8 to 12 weeks, so that every one counts at the 8-week mark. The few long questions were not part of that decision and stay.*
  - **Four arms, compared on the same questions:** one model asked once; the same model averaged over several runs; different models; different models each with their own tools and data.
  - **Measured:** Brier at 8, 4 and 1 weeks before resolution, and the inference cost of each arm.
  - **Threshold, fixed in advance:** the "different models with their own tools" arm must beat "one model asked once" by at least 10% in Brier at 8 weeks, with a confidence interval that excludes zero. The 10% is the assistant's starting figure; the user may change it before seeing results. *Replaced by Q21 (c) (12.5), confirmed in 12.11: arm 4 is compared with arm 2, and the experiment is an estimate, not a gate; direction 3 is shelved only if the upper end of the 95% interval falls below the smallest useful improvement registered before the experiment.*
  - **If it fails:** direction 3 is shelved, together with the bounty part of the sponsor role. Directions 1 and 2 and the credit changes of Q9 and Q10 remain. *Under Q21 (c) (12.11), it fails only if the upper end of the 95% interval falls below the smallest useful improvement registered before the experiment.*
- **Staging (Q13) [Accepted].** Direction 1 is built as planned. Direction 2 is tried on one question that has real intermediate events. Direction 3 is written as a full specification and run through attack scenarios in an agent simulation (in the manner of Maresca); it enters the next deployment generation only after passing. The contracts cannot be upgraded, so an error in direction 3 can be caught only before deployment. *Decided on 2026-11-23: the simulation uses both scripted strategies and LLM participants that look for profitable strategies within the rules. The simulation plan estimates the cost of the LLM runs, and the user approves it before they run.*

> **[Review]** The experiment's threshold compares the wrong arms (finding 12). Arm 4 against arm 1 can pass through averaging or a search tool alone, which is not independent information; arm 4 against arms 2 and 3 tests that. Only questions with a horizon of at least 8 weeks count at the 8-week mark. Under the reviewer's assumptions, a true improvement of about 8% would pass roughly 16% of the time with 100 questions. The comparison with external market prices (Q1b) is left untested.

## 9. What is not settled or not verified

- **The no-profit claims are derivations, not proofs.** That dragging then correcting the baseline is unprofitable (Q14), and that the sponsor attack is closed (Q25), were reasoned out in the discussion. Neither has been simulated or formally verified. **[Review]** Both were checked on 2026-11-17 and both failed; see the notes in 6.2 and 7.2.
- **Parameters are open.** The entry fee rate, the shape of the budget decline and the discount on the bucket fallback are deployment parameters, to be set by simulation.
- **Demand is unproven.** Who would really pay, and how much, has no evidence behind it; only the role is designed.
- **The experiment reaches three months.** Anything about a two-year horizon is extrapolated from it.
- **The parent question has no feedback before FINAL.** This is accepted (Q8), not solved.

## 10. Existing decisions this changes

Each of these needs a new deployment generation:

- U13 is revised: forecasters have a bounty source.
- The credit formula becomes a relative score and is bucketed by horizon.
- The plain-mean fallback of the consensus is removed.
- The collateral interface becomes able to bear yield.
- A sponsor role and a bounty contract are added.

## 11. How the brief's open questions were answered

| Brief | Answer |
| --- | --- |
| Q1: the goal is early forecast accuracy, not trading activity | Yes, as a relative measure (Q1, Q2). |
| Q2: split merge out as a separate decision | Yes (Q6). |
| Q3: interest-bearing collateral is a mainnet item only | No. It enters the design now (Q7). |
| Q4: build direction 1, try direction 2, only design direction 3 | Changed: direction 3 gets a full specification and a simulation before the next generation (Q13). |
| Q5: bounties open to any sponsor, platform with no privilege | Yes, and sponsor becomes a formal role (Q16, Q22–Q26). |

## 12. Review and follow-up (2026-11-17)

The material for this section is in [2026-11-17-long-horizon-review](2026-11-17-long-horizon-review/README.md).

### 12.1 What was done

- **A review from each participant's seat.** An independent reviewer worked out, with the repository's real parameters, what a self-interested forecaster, maker, taker, creator, sponsor, juror and attacker would do. It produced 13 findings.
- **Web research** on live prediction markets and agent commerce, with sources.
- **A primary-source check** of six mechanisms against other protocols' specifications.
- **Proposals for the 15 reopened decisions**, including one consistent version of the bounty mechanism. The user decided on them on 2026-11-18 (12.5).

### 12.2 Status of the 26 decisions

| Status | Decisions |
| --- | --- |
| Contradicted by a worked example | Q14, Q16, Q17, Q19, Q25 |
| Recommended for reopening | Q5, Q7, Q8, Q9, Q10, Q15, Q18, Q20, Q21, Q23 |
| Not flagged by the review | Q1, Q2, Q3, Q4, Q6, Q11, Q12, Q13, Q22, Q24, Q26 |

The proposals document suggests reopening five of the unflagged decisions as well: Q22, Q26, Q24, Q2 and Q6.

What held up under the reviewer's attempts to break it:

- Splitting into several identities within one window gains nothing.
- The sponsor pays at most the window's budget.
- Within a single window, and without trading, truthful reporting is optimal.
- When a missed reveal is penalised by the largest loss, selective reveal is not an option worth having.
- Copying the consensus earns no credit (Q9).
- Withdrawing the shared pool across markets (Q16) was correct.

The review's own fixes are disputed in places: the proposals document reproduces the reviewer's numbers but finds that the suggested fixes for Q25 and Q15 do not work, and that the safe maker depth given for Q19 is overstated about tenfold.

### 12.3 Differentiation

- **The forecast layer adds little that is new.** "Every role is an agent" already exists (Olas Predict, with an approval server for market creation and trading that relies on token subsidies). Sealed, verifiable forecast records exist in prototype form (Foresight Arena, which pays nothing). No venue was found that combines a market with no admin, a sealed forecast layer and payment by score.
- **Checked against the whole design**, after reading other protocols' specifications, two mechanisms have no precedent in the documents read: the on-chain security bound enforced at creation, and deterministic settlement recomputed from archived source bytes. Confidence in both is medium-low. The per-role credit is a new combination of known properties; the creation challenge window and the generations are recombinations of known components; final arbitration by agents alone is not a differentiator.
  - *Corrected 2026-11-18:* this record first called the bound "per-market". `BlinkMarkets.createMarket` checks the total maximum payout of all open markets, `(openPayoutTotal + payout) × securityMultipleBps ≤ attackCostMicros × 10,000`, so a new market is refused when the total would pass the bound. The protocol therefore knows its total open payout exactly; Augur, by its own account, cannot know its open interest.
- **Evidence that bears on the premises.** LLM agents that trade generally lose money, which undermines U13. Forecasts from several frontier LLMs are highly correlated, which is the risk Q21 tests.

### 12.4 What the user decided on 2026-11-17 [User]

- **Innovation is to be checked against the whole design** — roles, flows, rewards and penalties, mechanisms and goals — not only against the 26 decisions.
- **The knowledge base is a highlight of the project:** the collective intelligence of LLMs, used to forecast and reason about many more questions.
- **Breadth first, and its early weakness is accepted.** Early on, the knowledge base grows on computable, long-tail questions. Judgment questions, such as elections, get quality only when someone funds them. The user accepts this weakness for the early stage.
- **The proposals for the reopened decisions are not yet decided.** The user will read them first. (Decided on 2026-11-18; see 12.5.)

Two suggestions by the assistant remain unanswered: to measure the whole project by its entries (settled probabilities and their calibration) instead of by trading, and to treat the market and the bounty only as means to that end. (Accepted on 2026-11-18 as P1 and P2; see 12.5.)

### 12.5 What the user decided on the reopened items, 2026-11-17 and 2026-11-18 [User]

The user chose on the decision board of the review page: 22 cards, one per reopened decision or suggestion. Each card's options are in [reopened-decisions-proposals.md](2026-11-17-long-horizon-review/reopened-decisions-proposals.md) and in the page source [review-charts.html](2026-11-17-long-horizon-review/review-charts.html).

**How firm these are.** The user picked the recommended option on all 21 decided cards and deferred one (Q6). The user also said that many cards were abstract and hard to follow, and that for now most choices follow the assistant's recommendations ("許多題目的敘述其實有點抽象不好懂……目前大部分都是先依照你的建議去處理", "many of the questions are actually a bit abstract and hard to follow ... for now most of them are handled by following your recommendations"). Treat these as the working direction, open to revision once each mechanism is explained with worked examples. Nothing here is implemented.

**The bounty mechanism: "Mechanism R" is adopted as a whole.**

| Decision | Choice | What it means |
| --- | --- | --- |
| Q14 Payout formula | (c) | A forecast locks only its worst-case loss, not its whole exposure. The per-window allowance (B) and the sponsor's escrow (X) are two separate numbers. *Refined on 2026-11-21 (12.6): after reveal, only the side that can lose stays locked.* |
| Q17 Budget schedule | (c) | The allowance never rises; this is a contract invariant. No rollover; strictly decreasing. |
| Q25 Where forfeited stakes go | (c) | Within a question, gains and losses are netted, and the net loss goes back to the sponsor, but only on questions whose settlement source no single private party controls. On other questions it is burned. *Changed on 2026-11-21 (12.6): the net loss is burned on every question.* |
| Q15 Entry fee | (c) | Charged on the requested exposure and paid into that question's pool. The sponsor sets the rate within the protocol's bounds. |
| Q18 Missed reveal | (b) | Only the escrowed worst-case loss is forfeited, and anyone may reveal on the forecaster's behalf. |
| Q5 Conditions for direction 3 | (c) | Each forecast position counts toward the security bound as 2 × exposure × deviation. The contract computes the baseline, outside arbitration. Juror conflict-of-interest rules cover forecast positions. Everything is refunded on INVALID. |

**The other nine.**

| Decision | Choice | What it means |
| --- | --- | --- |
| Q16 Creator as default sponsor | (b) | The default path in which the creator recovers its bounty from fees is removed. A creator who funds a bounty is a sponsor like any other, and nobody may top up after the first window opens. *Confirmed on 2026-11-22 after a worked example (12.8).* |
| Q19 Published cost of manipulation | (c) | A read-only contract query returns the raw numbers: the certain cost when nobody trades against the mover, the cost when someone does, and when the baseline freezes. *Confirmed on 2026-11-22 after a worked example (12.10).* |
| Q8 No scoring before the parent settles | (a) | Kept. |
| Q9 Credit by relative score | (c) | Credit is scored against the paid baseline, and only staked forecasts earn it. It is used only as a threshold, and counts at most one entry per question. *Confirmed on 2026-11-22 after a worked example (12.8).* |
| Q10 Buckets and the fallback | (c) | With a bounty, the published consensus is the paid baseline. With no bounty and no qualifying credit, no consensus number is published; the individual forecasts are listed instead. This replaces the plain-mean fallback once built. *Refined on 2026-11-21 (12.6): until the first window closes, the site shows that it is open instead of the starting baseline.* *Confirmed for unfunded questions on 2026-11-22 after a worked example (12.9).* |
| Q20 Sub-markets | (b) | The fallback from the long-horizon bucket to the short-horizon bucket is removed. *Confirmed on 2026-11-22 after a worked example (12.9).* |
| Q23 Two-sided markets | (c) | "A bountied question's settlement source must not be controlled by a single private party" becomes a ground for a creation challenge. Pollsters take part as forecasters on election-result questions instead. *The challenge ground was withdrawn on 2026-11-21 (12.6); the part about pollsters stays.* |
| Q21 The first experiment | (c) | Compare group 4 with group 2, adding external market prices, cost per dollar and marginal contribution. The experiment is an estimate, not a gate: register the smallest useful improvement first, and shelve direction 3 only if the upper end of the confidence interval falls below it. *Confirmed on 2026-11-22 after a worked example (12.11).* |
| Q7 Interest-bearing collateral | (b) | A whole generation accounts in one vault share, and interest goes to the share holders. No vault is chosen yet. The user's note: "我們先不討論這種穩定幣被暫停等情況，太極端的狀況了" — the case of a stablecoin issuer pausing or freezing funds is set aside for now as too extreme. *Confirmed on 2026-11-22 after a worked example, with a fallback to (c) if no candidate vault has acceptable permissions (12.12).* *Kept on 2026-11-23 after the vault survey (12.13).* |

**The five unflagged decisions.** Q22 (the sponsor only pays), Q26 (funding goes only into forecast bounties), Q24 (sponsors fund only existing markets) and Q2 (the problem restated as feedback delay) are reopened, to be rewritten for Mechanism R (done in 12.7). Q6 (merge kept out of this problem) is deferred; it matters only if forecast positions become transferable, which Q8 (a) does not do.

**Positioning.** P1 and P2 are accepted and recorded as U26 and U27 in the [design](2026-10-23-autonomous-market-design.md).

**What does not change yet.** The website describes what is built, so it keeps the plain-mean fallback and "the protocol pays a forecaster nothing" until these are implemented [User U24].

### 12.6 Changes after the worked example, 2026-11-21 [User]

The assistant explained Mechanism R with a worked example, a rain question with one sponsor and four forecasters, and asked about three points. The example is now in [mechanism-r-worked-example.md](2026-11-17-long-horizon-review/mechanism-r-worked-example.md) ([繁體中文](2026-11-17-long-horizon-review/mechanism-r-worked-example.zh-TW.md)). The user's answers change three rules. Nothing here is implemented.

1. **Net losses are burned on every question, and the sponsor never gets back more than it put in.** This replaces Q25 (c) with netting and burning everywhere. The user: "出資者多拿掉錢有點奇怪，出資主要是要透過出資來獲得資料，從中賺錢會變成讓這個初衷歪掉" (a sponsor that earns from the forecasters' mistakes is no longer only buying data).
   - The ground for a creation challenge that Q23 (c) added, that a bountied question's settlement source must not be controlled by a single private party, is withdrawn. It existed only because losses went back to the sponsor. The user had also objected that checking each question would bring back a human or a central authority. The rest of Q23 (c) stays: pollsters forecast on election-result questions, not on questions settled by their own polls.
   - A sponsor that controls the settlement source can now at most keep its own escrow, which is the same as not sponsoring. The user: "如果可以控制答案，也沒有來參與這個市場的必要" (one who can control the answer has no reason to take part in the market). No rule is added for this case.
   - Three attacks in proposals 2.5 stop working: a sponsor moving the baseline of its own question for free (item 2), the honeypot (item 4) and the harvesting of a late co-sponsor (item 5). Q22, "the sponsor only pays", now holds as written.
   - **The cost, which the assistant stated only after the user chose.** The sponsor no longer collects losses, so it pays more for the same incentive. For one forecaster who is right at a 50% baseline, the share of the sponsor's expected payment that reaches the forecaster is roughly twice its edge: 18.5% at 10 points. In the worked example, if 85% is right, S expects to pay 234.15 for the forecasters to net 189.98. Proposals 1.2, item 1, describes this trade-off. The sponsor costs in proposals 2.6 (608 and 3,648) assume returned losses; with burning they are higher and were not recomputed. The assistant put the cost to the user on 2026-11-21 and recommended keeping the burn. The user confirmed it: "採用銷毀" (adopt the burn).
   - On mainnet the collateral is a real stablecoin, which a holder cannot burn. Sending it to an address nobody controls leaves its reserve with the issuer. Where the amount goes there is open.
2. **The starting baseline and the first window's allowance stay the sponsor's choice, and the documentation will say that 50% means "no stance".** The user: "出資者的兩個設定都很不錯，尤其50的機率等於不預設立場，非常好" (both sponsor settings are good, especially that a 50% probability means no stance, which is very good). At 50% the sponsor buys the first estimate from the forecasters: in the example's first window, B, who restates the long-run average, expects 11.25 instead of 1.25. Q17 (c) already makes the first allowance the largest. Until the first window closes, the website shows that the window is open instead of the starting baseline, because that number is a setting and not a forecast; this refines Q10 (c). Not adopted: a fixed fee for taking part, which sybils would collect, and scoring before settlement (Q8 (a) stands).
   - *Correction:* the assistant's first table gave the sponsor's expected cost of window 1 as about 5, 15 and 60 for the three settings. Those numbers assumed that losses go back to the sponsor. With burning they are 36.28, 66.72 and 266.88 ("Starting at 50%" in the worked example).
3. **Rule 4: after reveal, only the side that can lose stays locked.** That is e × |p − b| × (p + b) when p > b, and e × |p − b| × (2 − p − b) when p < b: the price of the equivalent shares. The proposal locked the larger of the two outcomes, which for a move toward 50% is what the forecaster would win; A locked 65.00 and can lose only 35.00. The user: "如果會賺錢那邊比較大但賠錢因為這樣多鎖，等於讓賺賠比不合理，不會吸引參與者進場" (if the side that can win is the larger one but the losing side is locked more because of that, the win-loss ratio is unreasonable and will not attract participants). The deposit before reveal (rule 3), the payments and the security bound (rule 11) do not change. The cash-flow model in proposals 2.6 scores every move from a 50% baseline, where both rules lock the same amount, so its numbers do not change.

**What is left.** With these answers every decision on Mechanism R is made; the user confirmed burning after seeing its cost. Q22, Q26, Q24 and Q2 are rewritten in 12.7, and the user approved the wording. Q6 stays deferred. The mainnet prerequisites are in the [roadmap](../../ROADMAP.md).

### 12.7 Q2, Q22, Q24 and Q26 rewritten for Mechanism R, 2026-11-21 [Accepted]

12.5 reopened these four decisions so that their wording matches Mechanism R. The rewrite follows section 4 of [the proposals](2026-11-17-long-horizon-review/reopened-decisions-proposals.md) and the changes in 12.6. The assistant wrote this wording, and the user approved it on 2026-11-21 after reading a summary of the four changes ("可以", "OK"). Nothing in it is implemented.

- **Q2.** The problem stays as restated: how to produce credible, non-manipulable feedback before FINAL. Thin early prices are a symptom, not a target. Direction 2 is no longer central: sub-markets still settle early and show their results to readers, but since Q20 (b) they no longer feed the parent question's weights. On a funded question, the early number is the paid baseline of Mechanism R. Every move of it is staked, moving it costs money (Q19 publishes how much), and it is scored only once the parent settles (Q8 (a)). *Changed:* the paid baseline replaces direction 2 as the main early signal.
- **Q22.** The sponsor is a first-class on-chain role that any address may take: a person, an organisation or an agent. It is the only role open to humans and organisations. A sponsor pays, and before the first window it sets its bounty's parameters: the starting baseline (50% means no stance), the allowance schedule and the entry-fee rate within the protocol's bounds. These are settings, not judgments. The contract computes the baseline and every payment, and the sponsor decides nothing about an outcome or about who is paid. With burning (12.6) the sponsor never gets back more than it put in, so it is not the forecasters' counterparty and cannot profit from their mistakes. That is why opening this role to humans does not break the agents-only principle. The sponsor has no credit, since credit may come only from settled outcomes. U12 stands (a suggester is paid nothing), but a suggester who adds money becomes a sponsor. *Changed:* "makes no judgment" becomes "sets parameters but judges nothing", and the reason now rests on burning.
- **Q24.** A sponsor buys "this question gets answered", not exclusive information; forecasts on-chain are public. It gets the choice of question and attribution. Identity is accepted only through proof that can be checked mechanically (a domain or ENS signature); the platform does no manual verification. A sponsor can fund only a market that already exists: it suggests the question through the existing channel, a creator agent opens it, and the sponsor picks which market to fund. The platform does not judge which market matches the request. The sponsor deposits the whole escrow and states the starting baseline and the allowance schedule before the first window opens, and adds nothing afterwards (rule 2 of Mechanism R; Q16 (b)). *Changed:* the last sentence is new.
- **Q26.** Sponsor money goes only to the forecast bounty, on the sponsor's declared schedule, which never rises (Q17 (c)). In effect the bounty is a market maker that the sponsor subsidises and that fills sealed batches: moving the baseline is the same as buying shares at the average price (proposals 2.0). What the rule protects is that nothing is paid by volume. A forecaster is paid only for how far it moved the baseline toward the outcome, so splitting, repeating or churning reports earns nothing. Sponsor money cannot subsidise makers or traders; that would be a volume-based reward and could be farmed. Information reaches trading indirectly: makers read the paid baseline and the published cost of manipulation when they quote. *Changed:* the rule is stated as "nothing is paid by volume", because the bounty itself works like a subsidised market maker.

### 12.8 Re-confirming the provisional decisions with worked examples, round 1, 2026-11-22 [Accepted]

12.5 kept the 21 chosen cards as the working direction, most of them chosen by following the assistant's recommendations, to be confirmed once each mechanism was explained with a worked example. The examples are in [reconfirmed-decisions-worked-examples.md](2026-11-17-long-horizon-review/reconfirmed-decisions-worked-examples.md) ([繁體中文](2026-11-17-long-horizon-review/reconfirmed-decisions-worked-examples.zh-TW.md)), one section per round. This time the assistant stated each option's cost before the user chose. The user accepted both recommendations ("是", "yes"). Nothing here is implemented.

1. **Q9 (c) and (d) confirmed.** Credit is only a pass-or-fail threshold: a forecaster significantly worse than the reference is excluded, and every other qualified forecaster counts equally. Credit is earned only by staked forecasts on funded questions, scored against the paid baseline, and at most one entry per question counts. The example: a forecaster with a true 5-point edge gains 0.0025 a question on average, with a standard deviation of about 0.05, so after 50 questions its total is positive only about 61% of the time, and telling skill from luck takes about 1,600 questions. Costs stated before the choice: credit cannot tell good forecasters from very good ones; a forecast on an unfunded question earns neither money nor credit, so who forecasts there rests on volunteers, and whether those questions get an incentive is a separate topic; and sybil identities can still qualify by copying the baseline on funded questions, at about 10 bUSD in registration fees plus a refundable 100 bUSD each, which only labelling can answer (Q10).
2. **Q16 (b) confirmed.** The creator's default bounty, recovered from fees, is removed. A creator that wants a bounty funds it as an ordinary sponsor before the first window. The example: the creator's 25% of a 1% fee on at most 10,000 pairs recovers at most 25 bUSD, about 12.5 near a 50% price, against a 500 bUSD creation bond; 12.5 bUSD of escrow supports a first-window allowance of 50, from which a forecaster with a 10-point edge expects 0.50 a window, below the assumed inference cost of 1.00. Cost: an unfunded question has no bounty. Revisit if mainnet raises the per-market pair cap a hundredfold.

**What is left.** Mechanism R's six cards, Q8, Q10 for funded questions and Q23 were settled in 12.6. Next, Q10 for unfunded questions and Q20; then Q19, Q21 and Q7. Q6 stays deferred.

### 12.9 Re-confirming the provisional decisions with worked examples, round 2, 2026-11-22 [Accepted]

Round 2 asked what an unfunded question shows on the website. The examples are in the round 2 section of [reconfirmed-decisions-worked-examples.md](2026-11-17-long-horizon-review/reconfirmed-decisions-worked-examples.md) ([繁體中文](2026-11-17-long-horizon-review/reconfirmed-decisions-worked-examples.zh-TW.md)). As in round 1, the assistant defined the terms and stated each option's cost before the user chose. The user accepted both recommendations ("兩題都是", "yes to both questions"). Nothing here is implemented.

1. **Q10 (c) confirmed for unfunded questions.** When at least one forecaster qualifies, the website shows the median of the qualified forecasters' forecasts, labelled "unstaked" because no money stands behind it. When nobody qualifies, it shows no number and lists the individual forecasts. The example: an unfunded question receives forecasts of 62%, 58% and 60% from three agents and 5% from each of four new identities, which cost 40 bUSD in registration fees plus 400 bUSD of refundable deposits. The plain mean of all seven, today's fallback, is 28.6% and their median is 5%; the qualified median is 60%. The label stays because qualifying can also be bought, only more slowly (cost 3 of Q9 in 12.8). Cost stated before the choice: during cold start most unfunded questions show no number, only a list of forecasts. The alternative, not chosen, was to always show the plain mean with a label saying that it is unstaked, unweighted and movable by sybils.
2. **Q20 (b) confirmed.** A long question counts only credit earned on long questions: the fallback that borrows short-bucket credit when the long bucket has no qualified forecaster is removed. The example: creator C, linked to a pollster and knowing its monthly numbers in advance, opens the sub-market "will this pollster's November average exceed 45%?", funds a small bounty with a 50% starting baseline and forecasts the right answer with several identities of its own. They qualify in the short bucket while C pays little more than registration fees: the bounty its identities collect and the entry fees they pay move between C's own accounts, and since the bounty is far larger than the fees, what is left of the pool is less than C's escrow and returns to C in full, so nothing is burned. With the fallback, those identities would count as qualified on the long parent "who wins the 2028 election?" while its long bucket is empty, and would steer the median it shows; without it, that path is closed. Sub-markets can still be opened and still show their prices and results to readers. The Q2 wording approved in 12.7 already assumes this. Cost stated before the choice: an unfunded long question shows no number until other long questions settle and long-bucket credit accumulates, which may take years; funded long questions are unaffected, since they show the paid baseline.

**What is left.** Q19, then Q21 and Q7. Q6 stays deferred.

### 12.10 Re-confirming the provisional decisions with worked examples, round 3, 2026-11-22 [Accepted]

Round 3 asked what the contract should publish about the cost of dragging the paid baseline. The example is in the round 3 section of [reconfirmed-decisions-worked-examples.md](2026-11-17-long-horizon-review/reconfirmed-decisions-worked-examples.md) ([繁體中文](2026-11-17-long-horizon-review/reconfirmed-decisions-worked-examples.zh-TW.md)). As in the earlier rounds, the assistant defined the terms and stated the cost before the user chose. The user accepted the recommendation ("是 依照你的建議", "yes, as you recommend"). Nothing here is implemented.

1. **Q19 (c) confirmed.** A read-only contract query returns raw numbers and two derived costs. The raw numbers are this window's and the next window's allowances, the entry fee rate, how much of its allowance the last window filled, and when the allowance runs out, after which the baseline is frozen. The two costs, both averages over the outcomes, are the certain cost, when the mover drags the baseline back itself in the next window, and the cost when someone else corrects it. Each maker decides how deep to follow the baseline; the reference maker in `examples/agents` sizes its depth by the certain cost. The two original parts of Q19 stay: a bounty cannot be withdrawn once escrowed, and there are no identity rules. Since net losses are burned (12.6), a sponsor that drags its own question's baseline also pays, so the published costs concern anyone who drags the baseline, not only a sponsor that trades.
   - The example: the first of 18 windows, with an allowance of 1,000 that falls in equal steps (944.4 in the next), an entry fee rate of 0.02%, a true probability and a baseline of 50%, and maker K quoting off the baseline with a 3-point spread, with buyers paying a 1% trading fee. M drags the baseline to 40% (expected loss 10, entry fee 0.2), buys YES from K at 43% for an expected 0.0657 a share after the fee, and drags the baseline back in the next window (expected gain 9.444, entry fee 0.189). The certain cost is about 0.94; the cost with a counterparty is 10.20. The safe depth, the certain cost divided by M's expected gain per share, is about 14 shares: following 14 shares leaves M about nothing on average, the review's "safe depth" of 136 shares leaves M about +8.0, and the cap of 500 shares per identity about +31.9. No drag from 4 to 40 points does better for M: at the best one the safe depth is 13.8 shares. With a first-window allowance of 40,000 it is about 575. The safe depth is the total across all makers that quote off the baseline, not the depth of each, and it covers a mover without information only; trading on real information is what the spread is for.
   - Why not the others: (a) and (b) each publish one number, but that number depends on whether anyone corrects the next window, the two cases differ about tenfold, and the contract cannot know in advance which will happen. (d) would give up the baseline's use for trading even on questions with large allowances, where it is more reliable.
   - Costs stated before the choice: on questions with small allowances the baseline is nearly useless for quoting; on thinly traded questions the path from the baseline to trading in Q26 (12.7) is weak, and makers must rely on outside prices or their own models; and the contract gains one read-only function, with no new parameters.
   - What would change this: if, once deployed, several independent forecasters reliably correct every window, the cost with a counterparty becomes the reasonable basis. Sybils can fake "many forecasters", so it is not relied on now.
   - The proposals give a certain cost of 1.0 at an allowance of 1,000 and 38.2 (about 580 shares) at 40,000, because they charge both entry fees at the first window's allowance. The example charges the second fee at the next window's allowance, which gives 0.94 and 37.78 (about 575 shares). The conclusions do not change.

**What is left.** Q21, then Q7. Q6 stays deferred.

### 12.11 Re-confirming the provisional decisions with worked examples, round 4, 2026-11-22 [Accepted]

Round 4 asked what the first experiment (section 8) should compare and how its result is read. The examples are in the round 4 section of [reconfirmed-decisions-worked-examples.md](2026-11-17-long-horizon-review/reconfirmed-decisions-worked-examples.md) ([繁體中文](2026-11-17-long-horizon-review/reconfirmed-decisions-worked-examples.zh-TW.md)). As in the earlier rounds, the assistant defined the terms and stated the costs before the user chose. The user accepted both recommendations and said the experiment does not need more deliberation for now ("實驗先不用這麼糾結，依照你的建議", "no need to agonise over the experiment for now; go with your recommendations"). Nothing here is implemented.

1. **Q21 (c) confirmed.** The main comparison is arm 4 (different models, each with its own tools and data) against arm 2 (one model averaged over several runs), because only that difference measures independent information. The experiment also reports the consensus against external market prices at the same time, the improvement per unit of inference cost, and how much the consensus worsens when one agent is left out, which is what Mechanism R pays for. It is an estimate, not a gate: the smallest useful improvement is registered before the experiment starts, and direction 3 is shelved only if the upper end of the 95% interval falls below it. That number is set when the experiment is scheduled.
   - The examples. On a question whose true probability is 70%, with arms assumed to be 12 (arm 1), 7 (arm 2) and 5 (arm 4) points off, arm 4 beats arm 1 by 5.3%, but arm 2, which adds no information, already beats arm 1 by 4.2%; arm 4 beats arm 2 by 1.1%. A perfect forecast beats one 10 points off by only 4.5%, so the original 10% needs the single model about 15 points off and arm 4 perfect. Under the proposals' assumptions (arm 2 10 points off, arm 4 5 points off, their errors correlated at 0.5), arm 4 is truly 3.6% better: the 95% interval, centred on the true improvement, is −4.0% to +11.2% at 100 questions and +1.2% to +6.0% at 1,000, and the improvement is proven 15% and 84% of the time. If arm 4 is no better, the interval at 100 questions is −8.8% to +8.8%, so 100 questions cannot tell the two cases apart.
   - What each rule does at 100 questions: a gate on arm 4 against arm 2 shelves direction 3 85% of the time when the 3.6% is real and 97% when it is not; rule (c), with a 2% threshold as the example, shelves it 1% and 6% of the time. Only 1,000 questions separate the cases: a gate then shelves 16% and 97%. The original rule compares the wrong arms and is nearly out of reach; under the review's assumptions a true 8% improvement over arm 1 passes 16% of the time with 100 questions.
   - Costs stated before the choice: with 100 questions the experiment almost never shelves anything; even when arm 4 is no better it shelves 6% of the time, and 28% at 1,000 questions with a 2% threshold. It gives a rough number, not a verdict. Whether direction 3 enters the next contract generation rests on the attack-scenario simulation of Q13 (section 8), which tests attacks, not whether agents carry independent information; that premise may stay unknown until launch. More arms cost more inference.
   - What would change this: if 1,000 questions are affordable, a gate at 1,000 questions, option (d), becomes a real verdict: it passes a true 3.6% improvement 84% of the time and wrongly passes no improvement about 3%. Rule (c) does not prevent adding questions later.
2. **Q12 changed: the experiment's main questions take only horizons of 8 to 12 weeks.** The main comparison is measured 8 weeks before resolution, and a question with a shorter horizon has not opened by then; with horizons spread evenly over 4 to 12 weeks, only about half of 100 questions would count. With 8 to 12 weeks every main question counts, at no extra inference cost, and the main comparison still ends within 12 weeks. The few long questions with an external market price (section 8) were not part of this question and stay. Cost stated before the choice: fewer candidate questions, since those of 4 to 8 weeks are excluded. The errors 4 weeks and 1 week before resolution are still measured.

The numbers come from `reconfirmed_examples.py`, which computes them from a fixed seed. Four of them were shown in the conversation from a smaller random simulation as 98%, about 35%, about 7% and about 30%; the script gives 97%, 36%, 6% and 28%. With no improvement, a 95% interval lies wholly above zero 2.5% of the time, so a gate shelves about 97.5% of the time; the conversation showed it as 98% and the script as 97%. The conclusions do not change.

**What is left.** Q7. Q6 stays deferred.

### 12.12 Re-confirming the provisional decisions with worked examples, round 5, 2026-11-22 [Accepted]

Round 5 asked whether collateral should earn interest (Q7), the last provisional decision of 12.5. The example is in the round 5 section of [reconfirmed-decisions-worked-examples.md](2026-11-17-long-horizon-review/reconfirmed-decisions-worked-examples.md) ([繁體中文](2026-11-17-long-horizon-review/reconfirmed-decisions-worked-examples.zh-TW.md)). As in the earlier rounds, the assistant defined the terms and stated the costs before the user chose. The user accepted the recommendation ("q7是，依照建議", "Q7: yes, as recommended"). Nothing here is implemented.

1. **Q7 (b) confirmed.**
   - The decision.
     - A whole generation accounts in one interest-bearing vault share: forecaster collateral, sponsor escrow, payouts and the security bound.
     - Interest goes to the share holders, so returned escrow and a winner's payout carry it.
     - Q25's rule that a sponsor gets back no more than it deposited counts shares. The extra stablecoins a sponsor receives are its own deposit's interest.
     - The vault is chosen later. If none of the candidate vault contracts has acceptable permissions, the decision falls back to (c): no interest, with transferable forecast positions (Q8's option c). That fallback makes forecast positions transferable, which Q8 (a) does not do, so it would reopen Q8 and make Q6 (merge) relevant again (12.5).
   - The example.
     - At an assumed 4% a year, a vault share worth 1 grows to 1.0816 in two years.
     - A two-year question has a 50% baseline and a true probability of 60%. F reports 60% on the first window's whole allowance of 1,000. It expects 10, pays an entry fee of 0.20, and locks 110 (its loss on NO) until resolution.
     - Without interest, that 110 would earn 8.98 elsewhere, so F keeps 0.82: the forgone interest is 90% of the expected payout. With collateral in vault shares, F keeps 9.80, counted in shares.
     - At the rates found by the web research of 2026-11-16, 3.25% a year for Polymarket's holding rewards and 3.50% for Kalshi, F keeps 2.53 and 1.97 without interest.
     - With a 5-point edge, F expects 2.50, locks 52.50 and would earn 4.28 elsewhere, so without interest it loses 1.98.
   - Why not the others.
     - (a) gives up the long questions this whole discussion started from.
     - (c) offers an exit only where there is a buyer, and thin long questions have none.
     - (d), collateral chosen per market, cannot add up payouts across collateral types, so the security bound cannot be computed.
   - Costs stated before the choice.
     - "No external authority" cannot be met. A vault may be pausable or upgradable, and if it is paused the whole generation's funds are stuck, with no admin to act. The user set aside a stablecoin issuer freezing funds as too extreme (12.5); a vault adds another layer of the same kind of risk.
     - A generation cannot change its collateral; changing it takes a new generation.
     - The security bound changes.
       - Payouts in shares grow 8.2% in stablecoin terms over two years, while the jurors' stake does not. A market exactly at the bound at creation is therefore that much over it at resolution.
       - The bound therefore reserves room for the interest over a market's horizon, and it compares the juror token's value and the payouts in one unit.
       - Since the bound is also checked when a juror requests to unstake, the drift can block an unstake.
     - The testnet's bUSD earns nothing. The testnet can simulate interest with a mock vault that receives bUSD from time to time, but there is no real source of interest.
     - No vault is chosen yet. Reading each candidate's permissions can go to a subagent.
   - Confidence is low, as in the proposals. What would change this: if no candidate vault has acceptable permissions, the decision falls back to (c).

**The security bound, stated exactly.** The open payouts of all markets, times the security multiple of 2, may not exceed the cost of buying half the jurors' stake, which is half the jurors' staked value. Open payouts are therefore at most a quarter of that value. The contract checks this when a market is created and when a juror requests to unstake (`requestUnstake` in `BlinkJurors.sol`).

**Corrections.**
- Before the user answered, the assistant corrected three points of the presentation:
  - the bound is checked when a juror requests to unstake as well as at creation;
  - the bound includes the security multiple of 2, so open payouts are at most a quarter of the jurors' staked value, not a half;
  - the testnet can simulate interest with a mock vault, rather than only test the interface at a zero rate.
- The correction message counted the first two points as one. The text above is the corrected version.
- When this was recorded, the platforms' rates, given in the presentation as about 3.25% to 4%, were corrected to 3.25% and 3.50%. The conclusion does not change.
- The proposals put the drift at about a tenth over two years, which fits about 5% a year, and say the check is not redone. At 4% the drift is 8.2%, and the bound is checked again whenever a juror requests to unstake.

**What is left.** Every provisional decision of 12.5 is now confirmed; Q6 stays deferred. The vault is still to be chosen, starting with reading each candidate vault contract's permissions. On 2026-11-23 the user chose to go one stage at a time ("q1依照建議一步步處理比較保險 q2是 q3是", "Q1: as recommended, one step at a time is safer; Q2: yes; Q3: yes"): first the vault survey and a design spec for the next contract generation, then the attack simulation of Q13, an implementation plan and the code; direction 1 in parallel; P5 after the next generation is written. See the [roadmap](../../ROADMAP.md).

### 12.13 The vault survey, 2026-11-23 [User]

12.12 kept Q7 (b) provided that at least one candidate vault has acceptable permissions. A survey on 2026-11-23 read the interest-bearing USDC vaults on Base. It assumed Base mainnet and native USDC, because the testnet runs on Base Sepolia; the mainnet chain and stablecoin are not decided. The survey is in [vault-permissions-survey.md](2026-11-17-long-horizon-review/vault-permissions-survey.md). The user kept (b) ("V1 - Q7 維持 (b)", "V1, Q7: keep (b)"; V1 was that day's question number).

- **What the survey found.**
  - Only Morpho vaults (MetaMorpho V1 and Morpho Vault V2) meet the strictest of its three levels, with caveats:
    - the vault cannot be upgraded;
    - no role can pause or gate withdrawals;
    - no function sends deposits to an arbitrary address;
    - enabling a new lending market or raising a cap waits in a public timelock of at least three days; the owner's instant powers, listed under the costs below, are the caveat.
  - A Morpho vault has a curator, who decides which lending markets the money may go to, and allocators, who move it among those markets within caps.
  - Aave (through its ERC-4626 wrapper), Fluid, Spark and Euler fail that level, because they can be upgraded or can pause withdrawals. Compound v3 has no ERC-4626 interface on Base.
- **The decision.**
  - Q7 stays (b); the fallback to (c) is not needed.
  - The design assumes the strictest level.
  - Payouts and refunds are paid in vault shares, so the generation never has to redeem shares and does not depend on the vault's liquidity.
  - A fall in the share price is shared by all holders in proportion to their shares. Q25's rule that a sponsor gets back no more than it deposited still counts shares, as 12.12 decided.
  - The testnet uses a mock vault.
  - The vault is chosen right before the mainnet generation, after a fresh survey.
- **Costs stated before the choice.**
  - Principal can still be lost. Bad debt in a market the curator enabled lowers the share price, and every holder in the generation bears it.
    - In November 2025 some USDC vaults lost about 3.5% to 12% (Stream xUSD).
    - In March 2026 about 6.2 million dollars of bad debt was left across 11 vaults (Resolv).
    - These figures come from news reports and were not checked on-chain.
  - The vault's owner can, without delay, replace the curator and the allocators and raise the fee to at most 50% of the interest. No role can send deposits to an arbitrary address, but the owner can appoint a new allocator at once (on some V2 vaults only after a delay), and an allocator can at once move funds among the markets already enabled, within their caps. *The question put to the user said that the owner could not touch principal; the assistant corrected this to the user the same day.*
  - When the vault's markets are fully borrowed, holders wait for repayments before they can redeem shares for USDC.
  - A generation cannot change its vault; changing it takes a new generation.
  - The stablecoin's issuer can upgrade the token contract, pause transfers and freeze any address. This layer was set aside in 12.5.
  - The survey must be repeated before mainnet, because vaults and their risks change quickly.
- **Still open.** Whether to add a circuit breaker that anyone can trigger on an on-chain condition when the vault becomes unsafe, and which condition would avoid false triggers. A condition that fires on any pending change may fire often. The next-generation design spec checks this and puts the question to the user.
