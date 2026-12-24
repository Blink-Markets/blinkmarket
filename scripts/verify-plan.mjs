import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { changedPaths, planFor, readDocsOnlyPattern } from "./verify-plan-areas.mjs";

// Prints the verification commands a change must run, from the paths it touches: what a pull
// request runs for them (scripts/ci-plan.mjs takes the same table). Locally the `pnpm check` row is
// `pnpm check:changed`, unless the change runs everything in full.
//   node scripts/verify-plan.mjs                  paths changed against origin/main (or main),
//                                                 plus staged, unstaged and untracked files
//   node scripts/verify-plan.mjs --base <ref>     compare against <ref> instead
//   node scripts/verify-plan.mjs --files a b c    use these paths and skip git

// Git paths and ci.yml are read relative to the repository root, so run from there.
process.chdir(fileURLToPath(new URL("..", import.meta.url)));

const args = process.argv.slice(2);
let paths;
if (args[0] === "--files") {
  paths = args.slice(1);
} else if ((args[0] === "--base" && args[1] !== undefined && args.length === 2) || args.length === 0) {
  const base = args[1];
  try {
    paths = changedPaths(base);
  } catch (error) {
    const detail = String(error.stderr ?? error.message).trim().split("\n")[0];
    console.error(`The changed paths could not be read against ${base ?? "origin/main or main"}: ${detail.replace(/\.$/, "")}. Pass --base <ref>.`);
    process.exit(2);
  }
} else {
  console.error("usage: verify-plan.mjs [--base <ref> | --files <path>...]");
  process.exit(2);
}

const docsOnly = readDocsOnlyPattern(readFileSync(".github/workflows/ci.yml", "utf8"));
const plan = planFor(paths, docsOnly);

console.log(`Changed paths: ${paths.length}`);
if (paths.length === 0) {
  console.log("Nothing changed, so nothing to verify.");
} else if (plan.skipCheck) {
  console.log(
    "Every changed path is on the docs-only list of the changes job in .github/workflows/ci.yml,\n" +
      "so CI skips its gated jobs for this change and `pnpm check` may be skipped.\n" +
      "Report the skip and that reason. The lints below still run, in CI and here.",
  );
}
if (plan.full) {
  const why =
    plan.unknown.length > 0
      ? `the table does not know ${plan.unknown[0]}`
      : "the workflow, the pins, the manifests, the lockfile or the plan changed";
  console.log(`Uncertain change (${why}), so every job runs in full, in CI and here.`);
}
if (paths.length > 0) {
  console.log("Commands to run, in order:");
  for (const step of plan.steps) {
    const check = step.command === "pnpm check";
    const note = check
      ? plan.full
        ? "; CI runs the full pnpm check, its unit tests in parts"
        : "; CI runs pnpm check:changed --ci --base <default branch>: every step of pnpm check, lint included, with the selected tests"
      : step.note === ""
        ? ""
        : `; ${step.note}`;
    console.log(`  ${check && !plan.full ? "pnpm check:changed" : step.command}`);
    // The unit-tests parts run only in a full run.
    const job = check && !plan.full ? "check" : step.ciJob;
    console.log(`      ${step.areas.join("; ")} (CI job: ${job}${note})`);
  }
}
