import { execFileSync } from "node:child_process";

// The verification table: which commands a change must run, by the paths it touches. The pull
// request workflow takes its jobs from it (scripts/ci-plan.mjs), and `pnpm verify:plan` prints it;
// tests/verify-plan.test.ts fails when the workflow and the table drift apart.
// `perPush` is false for the rows CI does not run on every pull request.
// This file imports only Node: the plan runs in a job that installs nothing.

/** Prerequisite of every code change. A full CI run splits it between `check` and `unit-tests`. */
const everyChange = {
  id: "check",
  name: "Every change",
  paths: [/^/],
  commands: ["pnpm check"],
  ciJob: "check, unit-tests",
  perPush: true,
  note: "",
  always: true,
  skippableForDocsOnly: true,
};

/**
 * The repository-rule lints. They police the documentation files themselves, so they run for
 * every change, docs-only ones included, in the `conventions` job that CI never skips.
 */
const conventions = {
  id: "conventions",
  name: "Every change (repository-rule lints)",
  paths: [/^/],
  commands: ["node --import tsx --test tests/repo-conventions.test.ts"],
  ciJob: "conventions",
  perPush: true,
  note: "also part of pnpm check; CI runs it even when pnpm check is skipped",
  always: true,
  skippableForDocsOnly: false,
};

// A change to one of these can change what every job does, or how the plan itself decides, so it
// runs everything in full.
const fullRunPaths = [
  /^\.github\/(workflows|actions)\//,
  /(^|\/)package\.json$/,
  /^(pnpm-lock\.yaml|pnpm-workspace\.yaml)$/,
  /^tsconfig[^/]*\.json$/,
  // Runtime pins, and the line-ending rules that decide the bytes of every checkout.
  /^\.(nvmrc|npmrc|gitattributes)$/,
  /^scripts\/(ci-plan|verify-plan|check-changed)[^/]*$/,
];

// Paths that need no job beyond the two every change runs. A path that is neither here nor in a row
// below is unknown, and an unknown path runs everything in full.
const checkOnlyPaths = [
  /^docs\//,
  // The unit tests and the files that sit next to them: `pnpm test` runs them.
  /^tests\/[^/]+$/,
  /^video\//,
  /^fixtures\//,
  /^\.claude\//,
  /^\.superpowers\//,
  /^[^/]+\.md$/,
  /^LICENSE$/,
  /^\.coderabbit\.yaml$/,
  /^\.github\/(ISSUE_TEMPLATE\/|CODEOWNERS$|pull_request_template\.md$)/,
  /^scripts\/(check-boundaries\.mjs|review-checks\.mjs|reliability-checks\.[^/]*|generate-openapi\.ts)$/,
  /^scripts\/(ops-status\.ts|validate-manifest\.ts|video-docker\.sh)$/,
];

export const areas = [
  everyChange,
  conventions,
  {
    id: "web",
    name: "Web app, or a shared package the web consumes",
    paths: [
      /^apps\/web\//,
      /^packages\/schemas\//,
      /^tests\/browser\//,
      // apps/web/scripts/copy-deployments.ts publishes these; the template and env.example stay out.
      /^deployments\/.*\.manifest\.json$/,
      /^scripts\/(check-pages-export|serve-pages|site-inputs)\.mjs$/,
    ],
    commands: [
      "pnpm build",
      "pnpm test:browsers",
      "pnpm build:pages && node scripts/check-pages-export.mjs",
    ],
    ciJob: "check, browsers",
    perPush: true,
    note: "",
  },
  {
    id: "services",
    name: "API, worker or indexer, or a package they bundle",
    paths: [
      /^apps\/(api|worker|indexer)\//,
      /^packages\/(adapters|application|client|domain|ports|runtime|schemas)\//,
      /^scripts\/(build-services\.mjs|migrate\.ts|register-deployment\.ts|rebuild-chain-index\.ts|restore-prepare\.ts)$/,
      /^tests\/service-build\.test\.mjs$/,
    ],
    commands: ["pnpm build:services", "pnpm test:service-build"],
    ciJob: "check",
    perPush: true,
    note: "",
  },
  {
    id: "q13",
    name: "Mechanism model or the Q13 harness",
    paths: [/^packages\/mechanism-model\//, /^scripts\/q13\//],
    commands: ["pnpm q13:invariants -- --scenarios 10000 --seed 1"],
    ciJob: "q13-invariants",
    perPush: true,
    note: "about 5 minutes",
  },
  {
    // Forge compiles contracts/ and reads nothing else of the repository (its tests have no file
    // access; the libraries come with the lockfile, which runs everything).
    id: "solidity",
    name: "Solidity sources and Foundry tests",
    paths: [/^contracts\//, /^scripts\/foundry\.mjs$/],
    commands: ["pnpm test:contracts", "pnpm test:contracts:seeds"],
    ciJob: "contracts",
    perPush: true,
    note: "",
  },
  {
    id: "contracts",
    name: "Contracts, or code that talks to the chain",
    paths: [
      /^contracts\//,
      /^deployments\//,
      // The Anvil suites run the whole platform: the agents, the API, the worker and the indexer
      // (scripts/alpha), and the PGlite database with its migrations.
      /^packages\/(adapters|application|client|domain|ports|runtime|schemas)\//,
      /^apps\/(api|indexer|worker)\//,
      /^examples\//,
      /^tests\/(anvil|helpers)\//,
      /^scripts\/(deploy-|check-contracts|foundry|register-deployment|verify-deployment|rebuild-chain-index)/,
      /^scripts\/(alpha-serve\.ts$|alpha\/)/,
      // The resolution differential compares the contracts with the mechanism model, on scenarios
      // drawn from the Q13 harness's generator.
      /^packages\/mechanism-model\/src\//,
      /^scripts\/q13\/prng\.ts$/,
    ],
    commands: ["pnpm test:anvil"],
    ciJob: "anvil",
    perPush: true,
    note: "",
  },
  {
    id: "postgres",
    name: "Migrations, or code that runs against PostgreSQL, and backup and restore",
    paths: [
      // The suites import the application, domain and port code and the API server directly.
      // The suites also read the shared parameter presets from the schemas package.
      /^packages\/(adapters|application|domain|ports|runtime|schemas)\//,
      /^apps\/(api|worker|indexer)\//,
      /^tests\/(postgres|helpers)\//,
      /^tests\/alpha\/restore-drill\.test\.ts$/,
      /^scripts\/(migrate|restore-prepare|restore-drill)\.ts$/,
      /^scripts\/check-contracts\.mjs$/,
    ],
    commands: ["pnpm test:postgres", "pnpm drill:restore:test"],
    ciJob: "postgres",
    perPush: true,
    note: "needs TEST_POSTGRES_ADMIN_URL",
  },
  {
    id: "alpha-local",
    name: "Flows across the API, worker and indexer",
    paths: [
      /^apps\/(api|worker|indexer)\//,
      /^packages\/(adapters|application|client|domain|ports|runtime|schemas)\//,
      /^tests\/helpers\//,
      // The suite deploys the compiled contracts, so a Solidity source change reaches it, and it
      // compiles the mock contract wallet itself (tests/helpers/contract-wallet.ts).
      /^contracts\/src\/.*\.sol$/,
      /^contracts\/test\/protocol\/MockErc1271Wallet\.sol$/,
      /^scripts\/(check-contracts|foundry)\.mjs$/,
      /^tests\/alpha\/local-alpha\.test\.ts$/,
      /^scripts\/(local-alpha|alpha-serve)\.ts$/,
      /^scripts\/alpha\//,
    ],
    commands: ["pnpm alpha:local"],
    ciJob: "alpha-local",
    perPush: true,
    note: "needs TEST_POSTGRES_ADMIN_URL",
  },
  {
    // The website against the real local stack: what the test imports, what it builds (the site,
    // with the published manifests) and what it deploys (the compiled contracts).
    id: "web-live",
    name: "The website against the real local stack",
    paths: [
      /^apps\/(web|api|worker|indexer)\//,
      /^packages\/(adapters|application|client|domain|ports|runtime|schemas)\//,
      /^deployments\/.*\.manifest\.json$/,
      /^contracts\/src\/.*\.sol$/,
      /^scripts\/(check-contracts|foundry)\.mjs$/,
      /^scripts\/local-alpha\.ts$/,
      /^scripts\/alpha\//,
      // The walk that the deployed site gets, taken here before the merge.
      /^tests\/(alpha\/web-live|site-walk)\//,
      /^tests\/helpers\//,
    ],
    commands: ["pnpm test:browsers:live"],
    ciJob: "web-live",
    perPush: true,
    note: "needs TEST_POSTGRES_ADMIN_URL",
  },
  {
    id: "autonomous",
    name: "Reference agents, or the full market lifecycle",
    paths: [
      /^examples\//,
      /^packages\/(application|client)\//,
      /^apps\/worker\//,
      /^tests\/alpha\/autonomous\.test\.ts$/,
      /^scripts\/(alpha-autonomous\.ts|alpha\/)/,
      /^\.github\/workflows\/autonomous\.yml$/,
    ],
    commands: ["node --import tsx --test tests/alpha/autonomous.test.ts"],
    ciJob: "autonomous (nightly, not per push)",
    perPush: false,
    note: "nightly in CI, not per push; about 18 minutes; needs TEST_POSTGRES_ADMIN_URL",
  },
  {
    // It reads what is deployed, so it cannot judge a change before the merge; the web-live row can.
    id: "site-walk",
    name: "The walk of the deployed site",
    paths: [/^tests\/site-walk\//],
    commands: ["pnpm walk:site"],
    ciJob: "walk (pages.yml, after a deploy)",
    perPush: false,
    note: "reads the deployed site and API, about a minute; after the merge, the walk of the next deploy",
  },
  {
    id: "images",
    name: "Container images or Compose files",
    paths: [/^infra\//, /^\.dockerignore$/, /^tests\/images\.test\.mjs$/, /^scripts\/images-smoke\.ts$/],
    commands: ["pnpm test:images", "pnpm images:smoke"],
    ciJob: "none",
    perPush: false,
    note: "no CI job: run it on a host with Docker, or report the change as unverified",
  },
];

/**
 * The regex of the paths CI treats as documentation-only, read from the `changes` job of
 * ci.yml (the `ignored='...'` assignment in its script), so it is never copied here.
 */
export function readDocsOnlyPattern(ciYaml) {
  const match = /^\s*ignored='([^']+)'\s*$/m.exec(ciYaml);
  if (match === null) {
    throw new Error("ci.yml: the changes job no longer assigns ignored='...'");
  }
  return new RegExp(match[1]);
}

const matches = (patterns, path) => patterns.some((pattern) => pattern.test(path));

/** Whether some row or the check-only list says what `path` needs. */
const isKnown = (path) =>
  matches(checkOnlyPaths, path) || areas.some((area) => !area.always && matches(area.paths, path));

/**
 * What to run for `paths`. `steps` holds the commands, deduplicated, in table order. `areas` holds
 * the ids of the rows that apply. `full` is true when everything runs in full: a path on the full
 * run list, or one nothing here knows (`unknown`). When every path is on the CI docs-only list,
 * `skipCheck` is true and the steps are only the rows that CI never skips.
 */
export function planFor(paths, docsOnly) {
  const skipCheck = paths.length > 0 && paths.every((path) => docsOnly.test(path));
  const unknown = skipCheck ? [] : paths.filter((path) => !matches(fullRunPaths, path) && !isKnown(path));
  const full = !skipCheck && (unknown.length > 0 || paths.some((path) => matches(fullRunPaths, path)));
  const applies = [];
  const steps = [];
  for (const area of areas) {
    if (skipCheck && !(area.always && !area.skippableForDocsOnly)) continue;
    if (!(full && area.perPush) && !paths.some((path) => matches(area.paths, path))) continue;
    applies.push(area.id);
    for (const command of area.commands) {
      const existing = steps.find((step) => step.command === command);
      if (existing === undefined) {
        steps.push({ command, areas: [area.name], ciJob: area.ciJob, note: area.note });
      } else {
        existing.areas.push(area.name);
      }
    }
  }
  return { skipCheck, full, unknown, areas: applies, steps };
}

// `-z` keeps non-ASCII names literal: without it git C-quotes them ("apps/web/app/\344\270\255.tsx").
function git(cwd, ...args) {
  // stderr is piped, not inherited: a failure reaches the caller as the error's `stderr`, and the
  // caller words the message (a missing base ref is not a raw `fatal:` block).
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  })
    .split("\0")
    .filter((line) => line !== "");
}

function refExists(ref, cwd) {
  try {
    execFileSync("git", ["rev-parse", "--verify", "--quiet", ref], { cwd, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/**
 * The paths this change touches against `base` (default origin/main, else main): committed,
 * staged, unstaged and untracked ones. Shared by verify-plan.mjs and check-changed.mjs. `cwd` is
 * the repository to read (default: the current directory).
 */
export function changedPaths(base, cwd = undefined) {
  const ref = base ?? (refExists("origin/main", cwd) ? "origin/main" : "main");
  return [
    ...new Set([
      ...git(cwd, "diff", "-z", "--name-only", "--no-renames", `${ref}...HEAD`),
      ...git(cwd, "diff", "-z", "--name-only", "--no-renames", "--cached"),
      ...git(cwd, "diff", "-z", "--name-only", "--no-renames"),
      ...git(cwd, "ls-files", "-z", "--others", "--exclude-standard"),
    ]),
  ].sort();
}
