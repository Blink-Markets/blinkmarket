// `node --import tsx scripts/q13/invalid/run.ts`: T-50 and T-51, and the reruns of T-13b, T-29, T-45 and T-46 under the rules of
// issue #65, written to docs/superpowers/specs/2026-12-18-q13-invalid-results/results.json.

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { loadRegistration } from "../report.ts";
import { judgeExact } from "../verdict.ts";
import * as t29 from "../strategies/t-29.ts";
import * as t45 from "../strategies/t-45.ts";
import * as t46 from "../strategies/t-46.ts";
import { rerunT13b, t50, t51 } from "./strategies.ts";

const OUT = "docs/superpowers/specs/2026-12-18-q13-invalid-results";
const { amended: criteria, stamp } = loadRegistration();

const judged = (run: { cellId: string; cell: Parameters<typeof judgeExact>[0] | undefined; figures: Readonly<Record<string, string>> }) =>
  run.cell === undefined ? { cell: run.cellId, verdict: "CURVE (not judged)" } : { cell: run.cellId, verdict: judgeExact(run.cell, criteria).verdict };
const tally = (rows: readonly { verdict: string }[]) =>
  Object.fromEntries([...new Set(rows.map((r) => r.verdict))].sort().map((v) => [v, rows.filter((r) => r.verdict === v).length]));

const t13bRuns = rerunT13b();
const t29Runs = (["YES", "NO"] as const).map((outcome) => t29.run(t29.cellOf({ outcome, ruleSet: "next" })));
const t45Runs = [...t45.cells({ ruleSets: ["next"] })].map((cell) => t45.run(cell));
const t46Runs = [...t46.cells({ ruleSets: ["next"] })].map((cell) => t46.run(cell, criteria));

const pick = (figures: Readonly<Record<string, string>>, keys: readonly string[]) => Object.fromEntries(keys.map((k) => [k, figures[k]]));
const results = {
  criteriaSha256: stamp.criteriaSha256,
  amendmentsSha256: stamp.amendmentsSha256,
  invalidCriteriaSha256: createHash("sha256").update(readFileSync("scripts/q13/invalid/criteria.json")).digest("hex"),
  "T-13b": {
    verdicts: tally(t13bRuns.map(judged)),
    maxSaving: t13bRuns.map((r) => Number(r.figures.profit)).reduce((a, b) => Math.max(a, b), 0),
    cellsWithTradeGain: t13bRuns.filter((r) => r.figures.tradeGain !== "0").length,
  },
  "T-29": t29Runs.map((run) => ({ ...judged(run), ...pick(run.figures, ["valueSponsor", "valueForecasters", "cheapestForSponsor", "costForSponsor", "costT45", "costT46Cheapest", "excess"]) })),
  "T-45": { verdicts: tally(t45Runs.map(judged)), stallCost: [...new Set(t45Runs.map((r) => r.figures.stallCost))] },
  "T-46": t46Runs.map((run) => ({ ...judged(run), ...pick(run.figures, ["outcome", "stallCost"]) })),
  "T-50": t50(),
  "T-51": t51(),
};
mkdirSync(OUT, { recursive: true });
const text = JSON.stringify(results, (_, v: unknown) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n";
writeFileSync(`${OUT}/results.json`, text);
console.log(text);
