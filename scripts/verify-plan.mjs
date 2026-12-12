import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { planFor, readDocsOnlyPattern } from "./verify-plan-areas.mjs";

// Prints the verification commands a change must run, from the paths it touches.
//   node scripts/verify-plan.mjs                  paths changed against origin/main (or main),
//                                                 plus staged, unstaged and untracked files
//   node scripts/verify-plan.mjs --base <ref>     compare against <ref> instead
//   node scripts/verify-plan.mjs --files a b c    use these paths and skip git

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8" })
    .split("\n")
    .filter((line) => line !== "");
}

function refExists(ref) {
  try {
    execFileSync("git", ["rev-parse", "--verify", "--quiet", ref], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function changedPaths(base) {
  const ref = base ?? (refExists("origin/main") ? "origin/main" : "main");
  return [
    ...new Set([
      ...git("diff", "--name-only", "--no-renames", `${ref}...HEAD`),
      ...git("diff", "--name-only", "--no-renames", "--cached"),
      ...git("diff", "--name-only", "--no-renames"),
      ...git("ls-files", "--others", "--exclude-standard"),
    ]),
  ].sort();
}

const args = process.argv.slice(2);
let paths;
if (args[0] === "--files") {
  paths = args.slice(1);
} else if (args[0] === "--base" && args[1] !== undefined && args.length === 2) {
  paths = changedPaths(args[1]);
} else if (args.length === 0) {
  paths = changedPaths(undefined);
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
if (paths.length > 0) {
  console.log("Commands to run, in order:");
  for (const step of plan.steps) {
    const note = step.note === "" ? "" : `; ${step.note}`;
    console.log(`  ${step.command}`);
    console.log(`      ${step.areas.join("; ")} (CI job: ${step.ciJob}${note})`);
  }
}
