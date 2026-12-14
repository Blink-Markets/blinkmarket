import { spawn } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { loadRepo, needsArtifacts, planCheck, unitTestFiles } from "./check-changed-select.mjs";
import { changedPaths, readDocsOnlyPattern } from "./verify-plan-areas.mjs";

// The local check: verifies the changed scope, not the whole repository. CI runs the full
// `pnpm check` on every pull request (ci-ok is the merge gate), so locally this is enough.
//   node scripts/check-changed.mjs                  paths changed against origin/main (or main),
//                                                   plus staged, unstaged and untracked files
//   node scripts/check-changed.mjs --base <ref>     compare against <ref> instead
//   node scripts/check-changed.mjs --files a b c    use these paths and skip git
//   node scripts/check-changed.mjs --explain        also say why each test file was chosen
//   node scripts/check-changed.mjs --dry-run        print the plan, run nothing
//   node scripts/check-changed.mjs --all            run the full `pnpm check`
// It falls back to the full `pnpm check` when a change touches what everything depends on
// (manifests, lockfile, TypeScript configuration, runtime pins) or the import graph cannot be built.

const usage = "usage: check-changed.mjs [--base <ref> | --files <path>...] [--explain] [--dry-run] [--all]";
const args = process.argv.slice(2);
const options = { explain: false, dryRun: false, all: false, base: undefined, files: undefined };
for (let index = 0; index < args.length; index += 1) {
  const arg = args[index];
  if (arg === "--explain") options.explain = true;
  else if (arg === "--dry-run") options.dryRun = true;
  else if (arg === "--all") options.all = true;
  else if (arg === "--base" && args[index + 1] !== undefined && options.files === undefined) {
    options.base = args[(index += 1)];
  } else if (arg === "--files" && options.base === undefined) {
    options.files = [];
    while (args[index + 1] !== undefined && !args[index + 1].startsWith("--")) {
      options.files.push(args[(index += 1)]);
    }
  } else {
    console.error(usage);
    process.exit(2);
  }
}

const started = Date.now();
const seconds = (ms) => `${(ms / 1000).toFixed(1)}s`;
const paths = options.files ?? changedPaths(options.base);

function execute(label, command, commandArgs, { inherit = false } = {}) {
  const begin = Date.now();
  return new Promise((resolve) => {
    const child = spawn(command, commandArgs, { stdio: inherit ? "inherit" : ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout?.on("data", (chunk) => (output += chunk));
    child.stderr?.on("data", (chunk) => (output += chunk));
    child.on("error", (error) => resolve({ label, ok: false, ms: Date.now() - begin, output: String(error) }));
    child.on("close", (code) => resolve({ label, ok: code === 0, ms: Date.now() - begin, output }));
  });
}

function report(result, summarize) {
  console.log(`${result.ok ? "ok  " : "FAIL"} ${result.label} (${seconds(result.ms)})`);
  if (!result.ok) console.log(result.output.trimEnd());
  else if (summarize) {
    const lines = result.output
      .split("\n")
      .filter((line) => /^(# |ℹ )(tests|pass|fail|skipped|duration_ms)\b/.test(line));
    for (const line of lines) console.log(`       ${line}`);
  }
}

async function runFull(reason) {
  console.log(`Running the full pnpm check: ${reason}.`);
  if (options.dryRun) return 0;
  const result = await execute("pnpm check", "pnpm", ["check"], { inherit: true });
  console.log(`${result.ok ? "ok  " : "FAIL"} pnpm check (${seconds(Date.now() - started)})`);
  return result.ok ? 0 : 1;
}

console.log(`Changed paths: ${paths.length}`);
if (options.all) process.exit(await runFull("--all"));
if (paths.length === 0) {
  console.log("Nothing changed, so nothing to verify.");
  process.exit(0);
}

let graph;
let plan;
try {
  graph = loadRepo();
  const docsOnly = readDocsOnlyPattern(readFileSync(".github/workflows/ci.yml", "utf8"));
  plan = planCheck(paths, graph, docsOnly);
} catch (error) {
  process.exit(await runFull(`the import graph could not be built (${error.message})`));
}
if (plan.full !== null) process.exit(await runFull(plan.full));

const total = unitTestFiles(graph).length;
const steps = [
  ...Object.entries(plan.typecheck).filter(([, needed]) => needed).map(([name]) => `typecheck ${name}`),
  ...(plan.contracts ? ["check:contracts"] : []),
  "check:boundaries",
];
console.log(`Checks: ${steps.join(", ")}`);
console.log(`Tests: ${plan.tests.length} of ${total} files${plan.docsOnly ? " (docs-only change)" : ""}`);
for (const entry of plan.tests) {
  console.log(`  ${entry.file}`);
  if (options.explain) {
    for (const reason of entry.reasons.slice(0, 4)) console.log(`      ${reason}`);
    if (entry.reasons.length > 4) console.log(`      ... and ${entry.reasons.length - 4} more`);
  }
}
if (options.dryRun) process.exit(0);

const cache = "node_modules/.cache/blink-check";
mkdirSync(cache, { recursive: true });
const tsc = (name, project) =>
  execute(`typecheck ${name}`, process.execPath, [
    "node_modules/typescript/bin/tsc",
    "--noEmit",
    "--incremental",
    "--tsBuildInfoFile",
    `${cache}/${name}.tsbuildinfo`,
    ...(project === undefined ? [] : ["-p", project]),
  ]);

const jobs = [];
if (plan.typecheck.root) jobs.push(tsc("root"));
if (plan.typecheck.web) jobs.push(tsc("web", "apps/web"));
if (plan.typecheck.video) jobs.push(tsc("video", "video"));
jobs.push(execute("check:boundaries", process.execPath, ["scripts/check-boundaries.mjs"]));
// The tests that read compiled contracts need the artifacts; the script skips solc when its stamp is current.
const testChain = async () => {
  const results = [];
  if (plan.contracts || needsArtifacts(plan, graph)) {
    results.push(await execute("check:contracts", process.execPath, ["scripts/check-contracts.mjs"]));
    if (!results[0].ok) return results;
  }
  results.push(
    await execute(
      `tests (${plan.tests.length} files)`,
      process.execPath,
      ["--import", "tsx", "--test", ...plan.tests.map((entry) => entry.file)],
    ),
  );
  return results;
};
jobs.push(testChain());

const finished = (await Promise.all(jobs)).flat();
console.log("");
for (const result of finished) report(result, result.label.startsWith("tests"));
const failed = finished.filter((result) => !result.ok);
console.log(
  `\n${failed.length === 0 ? "check:changed passed" : `check:changed FAILED (${failed.map((r) => r.label).join(", ")})`} in ${seconds(Date.now() - started)}.` +
    " CI runs the full pnpm check on the pull request.",
);
process.exit(failed.length === 0 ? 0 : 1);
