import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { changedLines, checks, matchingChecks } from "./reliability-checks.mjs";
import { changedPaths } from "./verify-plan-areas.mjs";

// Prints the reliability checks a change triggers (scripts/reliability-checks.mjs), for the author
// before the pull request and for the reviewer. It reads the same change as verify-plan.mjs: the
// commits since the merge base, plus staged, unstaged and untracked files.
//   node scripts/review-checks.mjs                 against origin/main (or main)
//   node scripts/review-checks.mjs --base <ref>    against <ref>
//   node scripts/review-checks.mjs --all           the whole list
//   --cwd <dir>                                    read the repository at <dir>

const args = process.argv.slice(2);
let base;
let all = false;
let cwd = fileURLToPath(new URL("..", import.meta.url));
for (let index = 0; index < args.length; index += 1) {
  const arg = args[index];
  if (arg === "--all") all = true;
  else if (arg === "--base" && args[index + 1] !== undefined) base = args[++index];
  else if (arg === "--cwd" && args[index + 1] !== undefined) cwd = args[++index];
  else {
    console.error("usage: review-checks.mjs [--base <ref>] [--all] [--cwd <dir>]");
    process.exit(2);
  }
}

function git(...gitArgs) {
  return execFileSync("git", gitArgs, {
    cwd,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function print(check, why) {
  console.log(`\n[${check.id}] ${check.title}`);
  for (const line of why) console.log(`  Triggered by: ${line}`);
  console.log(`  Check: ${check.check}`);
  console.log(`  From: ${check.sources.map((source) => `${source.ref} (${source.note})`).join("; ")}`);
}

if (all) {
  console.log(`Reliability checks: ${checks.length}`);
  for (const check of checks) print(check, []);
  process.exit(0);
}

let changes;
try {
  const paths = changedPaths(base, cwd);
  const ref = base ?? (refExists("origin/main") ? "origin/main" : "main");
  const mergeBase = git("merge-base", ref, "HEAD").trim();
  // The working tree against the merge base: committed, staged and unstaged edits in one diff.
  // The prefix and colour options undo any setting of the person's git that changes the format.
  const lines = changedLines(
    git(
      "-c", "core.quotePath=false", "diff", "--no-renames", "--no-ext-diff", "--no-color",
      "--src-prefix=a/", "--dst-prefix=b/", "-U0", mergeBase,
    ),
  );
  // Only an untracked file is new as a whole. A tracked path with no diff lines changed its mode
  // or is binary.
  const untracked = new Set(git("ls-files", "-z", "--others", "--exclude-standard").split("\0"));
  changes = paths.map((path) => ({ path, lines: lines.get(path) ?? (untracked.has(path) ? wholeFile(path) : []) }));
} catch (error) {
  const detail = String(error.stderr ?? error.message).trim().split("\n")[0];
  console.error(`The change could not be read against ${base ?? "origin/main or main"}: ${detail.replace(/\.$/, "")}. Pass --base <ref>.`);
  process.exit(2);
}

function refExists(ref) {
  try {
    git("rev-parse", "--verify", "--quiet", ref);
    return true;
  } catch {
    return false;
  }
}

function wholeFile(path) {
  try {
    const text = readFileSync(join(cwd, path), "utf8");
    return text.includes("\0") ? [] : text.split("\n");
  } catch {
    return [];
  }
}

const matches = matchingChecks(changes);
console.log(`Changed paths: ${changes.length}`);
if (matches.length === 0) {
  console.log("No reliability check is triggered by this change.");
} else {
  console.log(`Reliability checks triggered: ${matches.length} of ${checks.length}. Answer each in the pull request, with its evidence.`);
  for (const match of matches) {
    const shown = match.paths.slice(0, 3).join(", ") + (match.paths.length > 3 ? `, and ${match.paths.length - 3} more` : "");
    print(match.check, [shown + (match.line === undefined ? "" : ` (changed line: ${match.line.slice(0, 100)})`)]);
  }
}
