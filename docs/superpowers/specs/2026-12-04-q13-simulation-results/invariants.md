---
criteriaSha256: a12cb3f72f94a7f436be34f8ceebca44b64e08d60f40b30a55faf256fea2bcc8
amendmentsSha256: 49c2b2ced330f0e529d1659e0406070444b14fbd417cc3f9c31ec3c86c100f7e
mode: full
seed: 1
---

# G3: the invariant run

Ran 1000000 scenarios here at the picks, seed 1, digest 36e0a3f4954ce0be, 78152200 steps; coverage floor 1000: every branch reached.

Integer-against-exact divergence classes: addEscrow:InvalidAllowance>ok = 45950; claim:NothingToClaim>ok = 15157; addEscrow:InsufficientEscrow>ok = 11763; sweep:ok>ResidueNotReady = 203.

After a divergence the exact engine stops following for the rest of that scenario, so the drift checks (integer against exact) are skipped for those scenarios: 73073 of 1000000 scenarios. The integer engine's own invariants are checked in all of them.

Step-rounding divergences (addEscrow:InvalidAllowance>ok) whose cause was verified by recomputing the exact and the floored schedule: 45950. An occurrence that fails the check is reported under another class name and fails the run.

The harness's own verdict: passes.

The recorded 10^6 run: 12637a9fcc90e444 at commit e1a25ed. This run was at the picks and the recorded one at Q13_PARAMS, so the digests are not compared.

The recorded run used Q13_PARAMS (the example generation's parameters), not the sweeps' picks. Field by field:

| Field | Q13_PARAMS | Picked | Equal |
| --- | --- | --- | --- |
| minEntryFeeWad | 200000000000000 | 100000000000000 | false |
| maxEntryFeeWad | 1000000000000000 | 200000000000000 | false |
| forecastCommitSeconds | 86400 | 3600 | false |
| forecastRevealSeconds | 86400 | 43200 | false |
| maxWindows | 24 | 24 | true |
| minAllowanceStepBps | 0 | 500 | false |
| minAllowance | 100000000000000000000 | 100000000000000000000 | true |
| maxFundingLead | 2592000 | 604800 | false |
| minEscrowAdd | 1000000000000000000 | 100000000000000000000 | false |
| minCommitDeposit | 1 | 100000000000000000 | false |

This run used the picked values: every field of the params it ran at equals the pick, so `runAtPicks` is true and the run covers the picks (the recorded run does not).
