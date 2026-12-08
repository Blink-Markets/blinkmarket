# Q13 scripted run: results tables

These are the output files of the scripted run of the Q13 attack simulation (plan Task 9, [the plan](../../plans/2026-11-27-q13-attack-simulation.md)). They are copied unchanged from the run's output directory: no file here was edited by hand. The written report that reads them is [the Q13 simulation report](../../../Q13_SIMULATION_REPORT.md) ([zh-TW](../../../Q13_SIMULATION_REPORT.zh-TW.md)); the progress record is [the Q13 progress record](../../../Q13_SIMULATION_PROGRESS.md).

## Run identity

| Item | Value |
| --- | --- |
| Mode and seed | full, seed 1 |
| Summary digest (`summary.json`, `verdicts.md`) | `78a5e71207e778ec2fe35c1c266f38d1fb08eaec1ed3a19e1c545f934432ca19` |
| Invariants digest (`invariants.md`) | `36e0a3f4954ce0be`, 1,000,000 scenarios at the picks |
| Pre-registered criteria | `criteriaSha256` `a12cb3f72f94a7f436be34f8ceebca44b64e08d60f40b30a55faf256fea2bcc8`, equal to the SHA-256 of `scripts/q13/criteria.json` |
| Registered amendments | `amendmentsSha256` `49c2b2ced330f0e529d1659e0406070444b14fbd417cc3f9c31ec3c86c100f7e`, equal to the SHA-256 of `scripts/q13/criteria-amendments.json` |
| Scripts | the scripts of this branch; not every phase ran at the commit that holds this directory (see Verification limits) |

Every results file carries both hashes (the tables as a header block, `summary.json` as two fields, `not-passing.csv` as two comment lines). A file whose hash is not the current one is refused by the `summary` phase, so all of these files were made under the same registered criteria and the same two amendments.

## Files

| File | What it holds |
| --- | --- |
| [`verdicts.md`](verdicts.md) | The verdict of each of the 27 strategies, with the expected class, the number of cells, the cells that do not pass, the time, and the disposition (a user decision or an amendment where there is one). The curve cells that do not pass. The gate G1 line. The verdict counts per strategy. Notes on the random searches. The decisions applied to the picks. |
| [`invariants.md`](invariants.md) | The gate G3 run: 10^6 random scenarios at the picked parameters, with the digest, the steps, the coverage, the divergence classes between the integer engine and the exact engine, and the parameter comparison with the earlier recorded run. |
| [`sweeps.md`](sweeps.md) | The parameter sweeps of plan section 5 (gate G4): the picks and, for each parameter, the curve the pick was read from. |
| [`sponsor-cost.md`](sponsor-cost.md) | The sponsor-cost report of plan section 6 (gate G5, C-11, OQ-18): the rain example, six scenarios in two worlds, and the cost against the number of forecasters, the edge and the entry fee. |
| [`measurements.md`](measurements.md) | The measurements for the open questions of plan section 7: OQ-14, OQ-15, OQ-16, OQ-19, OQ-20, OQ-24 and OQ-29 (OQ-18 is `sponsor-cost.md`). |
| [`not-passing.csv`](not-passing.csv) | The gate rows that do not pass, one per line (gate rows only, at most 50 per strategy; the file says how many more are only counted in `summary.json`). The curve cells that do not pass are counted in `verdicts.md`. |
| [`summary.json`](summary.json) | The machine-readable summary: strategies, gate G1, picks, decisions, measurements, sponsor, invariants, counts, seconds, digest and both hashes. |

## Phase run times

All times are wall-clock seconds from the run's logs and from `summary.json` (`seconds`). The times are not part of any digest.

| Phase | Seconds | About |
| --- | --- | --- |
| strategies | 14,112.1 | 3 h 55 min |
| sweeps | 500.7 | 8 min |
| sponsor | 430.0 | 7 min |
| invariants | 40,419.2 | 11 h 14 min |
| total | 55,462.0 | 15 h 24 min |

Notes on these times:

- The strategies figure is the sum of the 24 per-strategy times (listed in `verdicts.md`). The uninterrupted strategies run took 14,122.3 s. After that run, T-21 was run again with its corrected gate (8.1 s, replacing its first 18.1 s) and the other 23 strategies reused their checkpoints, which gives the 14,112.1 s in the summary.
- The slowest strategies are T-8 (3,595.1 s), T-39 (7,575.1 s), T-2 (1,234.3 s), T-1 (985.6 s) and T-48 (357.4 s). The other 19 together took about 365 s.
- The invariants phase of this record ran once, without an interruption, as a controller run; it is not a CI job. An earlier attempt was lost when the machine stopped (see the report).

## How to reproduce

Run from the repository root with the pinned Node (`.nvmrc`) and pnpm. Every command writes its tables into the directory given with `--out`; mode `full` and seed 1 are the defaults.

```text
node --import tsx scripts/q13/run-all.ts --out <dir> --phases strategies
node --import tsx scripts/q13/run-all.ts --out <dir> --phases sweeps
node --import tsx scripts/q13/run-all.ts --out <dir> --phases sponsor
node --import tsx scripts/q13/run-all.ts --out <dir> --phases invariants --invariants 1000000 --invariants-params picks
node --import tsx scripts/q13/run-all.ts --out <dir> --phases summary
```

- The first three phases are independent and may run in separate processes at the same time. The `summary` phase reads their files, refuses any file whose criteria hash or amendments hash is not the current one, and writes `verdicts.md`, `summary.json` and `not-passing.csv`.
- `--invariants-params picks` runs the invariant scenarios at the sweeps' picks (read from the sweeps phase file, so run the sweeps first). Without it the run uses `Q13_PARAMS`, the parameters of the earlier recorded 10^6 run.
- Add `--resume` to a run that may be interrupted. The strategies phase always writes one checkpoint per strategy and reuses every valid one on the next start (`--strategies T-48` runs only the named strategies). The invariants phase with `--resume` writes a checkpoint every 10,000 scenarios and goes on from it; the report and the digest are those of an uninterrupted run.
- `--quick` runs a reduced version of every phase for a smoke test; its numbers are not these.

## Verification limits

- The strategies and summary phases ran at the final scripts of this branch (the strategies phase reused the checkpoints of 23 strategies made earlier, and T-21 was rerun with its gate fix). The invariants phase ran from 2026-12-06 to 2026-12-07 at the picks, from the scripts of that time, and was not run again at the last commit. The sweeps, sponsor and measurements phases were run earlier (the files are dated 2026-12-04), before the resume support, the incremental invariant checker in the model and the T-21 gate fix. Those later changes are meant to change no figure (the incremental checker's digests equal the full checker's), and the files carry the same criteria and amendments hashes, but those three phases were not run again at the last commit.
- The 10^6 invariant run and the full strategies run are controller runs, not CI runs.
