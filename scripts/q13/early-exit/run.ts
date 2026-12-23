// `node --import tsx scripts/q13/early-exit/run.ts`: the six attacks under early exit, written to
// docs/superpowers/specs/2026-12-23-q13-early-exit-results/results.json.

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { t13bWithExit, t29WithExit, t2WithExit, t50WithExit, t52, t53 } from "./strategies.ts";

const OUT = "docs/superpowers/specs/2026-12-23-q13-early-exit-results";
const results = {
  criteriaSha256: createHash("sha256").update(readFileSync("scripts/q13/early-exit/criteria.json")).digest("hex"),
  "T-2": t2WithExit(),
  "T-13b": t13bWithExit(),
  "T-29": t29WithExit(),
  "T-50": t50WithExit(),
  "T-52": t52(),
  "T-53": t53(),
};
mkdirSync(OUT, { recursive: true });
const text = JSON.stringify(results, null, 2) + "\n";
writeFileSync(`${OUT}/results.json`, text);
console.log(text);
