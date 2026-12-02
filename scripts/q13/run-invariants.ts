// `pnpm q13:invariants -- --scenarios N --seed S [--first I] [--no-exact] [--keccak]`: the random scenarios of plan
// section 2.6 with every invariant checked after every step, on the integer engine and (unless --no-exact) in lockstep
// on the exact engine. Exits with 1 on a violation, a harness failure, or a coverage branch below the floor.

import { pathToFileURL } from "node:url";
import { runInvariantScenarios, ScenarioFailure, type RunReport } from "./scenarios.ts";

export interface Arguments {
  scenarios: number;
  seed: bigint;
  first: number;
  exact: boolean;
  keccak: boolean;
}

export function parseArguments(argv: readonly string[]): Arguments {
  const out: Arguments = { scenarios: 10_000, seed: 1n, first: 0, exact: true, keccak: false };
  const list = [...argv];
  const value = (flag: string): string => {
    const next = list.shift();
    if (next === undefined || next.startsWith("--")) throw new Error(`${flag} needs a value`);
    return next;
  };
  const count = (flag: string, text: string): number => {
    if (!/^\d+$/.test(text)) throw new Error(`${flag} must be a non-negative integer, got ${text}`);
    return Number(text);
  };
  for (;;) {
    const flag = list.shift();
    if (flag === undefined) break;
    if (flag === "--") continue;
    if (flag === "--scenarios") out.scenarios = count("--scenarios", value(flag));
    else if (flag === "--first") out.first = count("--first", value(flag));
    else if (flag === "--seed") {
      const text = value(flag);
      if (!/^(0x[0-9a-fA-F]+|\d+)$/.test(text)) throw new Error(`--seed must be an integer, got ${text}`);
      out.seed = BigInt(text);
    } else if (flag === "--no-exact") out.exact = false;
    else if (flag === "--keccak") out.keccak = true;
    else throw new Error(`unknown argument ${flag}`);
  }
  return out;
}

function lines(report: RunReport, seconds: number): string[] {
  const out: string[] = [];
  out.push(`scenarios ${report.scenarios} (from index ${report.first}), seed ${report.seed}, digest ${report.digest}`);
  out.push(`steps ${report.steps} in ${seconds.toFixed(1)} s: ${Math.round(report.steps / Math.max(seconds, 1e-9))} steps per second (integer steps; the exact engine runs the same steps)`);
  out.push(`coverage floor ${report.floor}: ${report.belowFloor.length === 0 ? "every branch reached" : `BELOW FLOOR: ${report.belowFloor.join(", ")}`}`);
  out.push(...Object.entries(report.coverage).map(([branch, n]) => `  ${branch.padEnd(22)} ${n}`));
  out.push(`invariant evaluations: ${Object.entries(report.invariants).map(([id, n]) => `${id}=${n}`).join(" ")}`);
  out.push(`shadow checks ${report.shadow.checks}, seen by the checker ${report.shadow.seenByChecker}`);
  out.push(`solvency guard fired ${report.solvencyGuard} times`);
  out.push(`strategy reverts: ${Object.entries(report.reverts).sort().map(([name, n]) => `${name}=${n}`).join(" ")}`);
  out.push(`integer-exact divergences: ${report.divergence.scenarios} scenarios; ${Object.entries(report.divergence.classes).sort().map(([k, n]) => `${k}=${n}`).join(" ") || "none"}`);
  const d = report.drift;
  out.push(`trajectory drift: ${d.scenarios} scenarios compared, ${d.skipped} skipped; largest account drift ${d.maxAccountDrift} base units against a bound of ${d.maxAccountBound} (worst ratio ${d.maxRatio.toFixed(4)}); baseline drift ${d.maxBaselineDrift} against ${d.maxBaselineBound}; allowance drift ${d.allowanceDrift}`);
  return out;
}

function main(): number {
  let args: Arguments;
  try {
    args = parseArguments(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
  const started = performance.now();
  try {
    const report = runInvariantScenarios({ scenarios: args.scenarios, seed: args.seed, first: args.first, exact: args.exact, keccak: args.keccak });
    const seconds = (performance.now() - started) / 1000;
    for (const line of lines(report, seconds)) console.log(line);
    return report.belowFloor.length === 0 ? 0 : 1;
  } catch (error) {
    console.error(error instanceof ScenarioFailure ? error.message : error);
    return 1;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main();
