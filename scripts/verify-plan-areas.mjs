import { parse } from "yaml";

// The verification table: which commands a change must run, by the paths it touches. It mirrors
// the jobs of .github/workflows/ci.yml; tests/verify-plan.test.ts fails when the two drift apart.
// `perPush` is false for the rows CI does not run on every pull request.

/** Prerequisite of every code change; CI runs it in the `check` job. */
const everyChange = {
  id: "check",
  name: "Every change",
  paths: [/^/],
  commands: ["pnpm check"],
  ciJob: "check",
  perPush: true,
  note: "",
};

// Workflow, manifest and lockfile edits can change what every per-push job does.
const everyJob = [
  /^\.github\/(workflows|actions)\//,
  /^(package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|tsconfig\.json)$/,
];

export const areas = [
  everyChange,
  {
    id: "web",
    name: "Web app, or a shared package the web consumes",
    paths: [
      /^apps\/web\//,
      /^packages\/schemas\//,
      /^tests\/browser\//,
      /^scripts\/(check-pages-export|serve-pages|site-inputs)\.mjs$/,
      ...everyJob,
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
      ...everyJob,
    ],
    commands: ["pnpm build:services", "pnpm test:service-build"],
    ciJob: "check",
    perPush: true,
    note: "",
  },
  {
    id: "q13",
    name: "Mechanism model or the Q13 harness",
    paths: [/^packages\/mechanism-model\//, /^scripts\/q13\//, ...everyJob],
    commands: ["pnpm q13:invariants -- --scenarios 10000 --seed 1"],
    ciJob: "q13-invariants",
    perPush: true,
    note: "about 5 minutes",
  },
  {
    id: "contracts",
    name: "Contracts, or code that talks to the chain",
    paths: [
      /^contracts\//,
      /^deployments\//,
      /^apps\/indexer\//,
      /^packages\/client\//,
      /^packages\/adapters\/src\/(protocol-|rfq-|signature-|deployment-|tx-|stale-protocol)/,
      /^packages\/application\/src\/(chain-indexer|rfq-relay|tx-tracking)/,
      /^examples\//,
      /^tests\/anvil\//,
      /^scripts\/(deploy-|check-contracts|foundry|register-deployment|verify-deployment|rebuild-chain-index)/,
      ...everyJob,
    ],
    commands: [
      "pnpm test:contracts",
      "pnpm test:anvil",
      "pnpm test:contracts:seeds",
    ],
    ciJob: "contracts",
    perPush: true,
    note: "",
  },
  {
    id: "postgres",
    name: "Migrations, or code that runs against PostgreSQL, and backup and restore",
    paths: [
      /^packages\/(adapters|runtime)\//,
      /^packages\/application\/src\/(alert|worker-runtime)/,
      /^apps\/worker\//,
      /^tests\/postgres\//,
      /^tests\/alpha\/restore-drill\.test\.ts$/,
      /^scripts\/(migrate|restore-prepare|restore-drill)\.ts$/,
      ...everyJob,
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
      /^packages\/(application|runtime|adapters)\//,
      /^tests\/alpha\/local-alpha\.test\.ts$/,
      /^scripts\/(local-alpha|alpha-serve)\.ts$/,
      /^scripts\/alpha\//,
      ...everyJob,
    ],
    commands: ["pnpm alpha:local"],
    ciJob: "alpha-local",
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
    ],
    commands: ["node --import tsx --test tests/alpha/autonomous.test.ts"],
    ciJob: "autonomous (nightly, not per push)",
    perPush: false,
    note: "nightly in CI, not per push; about 18 minutes; needs TEST_POSTGRES_ADMIN_URL",
  },
  {
    id: "images",
    name: "Container images or Compose files",
    paths: [/^infra\//, /^tests\/images\.test\.mjs$/, /^scripts\/images-smoke\.ts$/],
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
  const workflow = parse(ciYaml);
  const steps = workflow.jobs?.changes?.steps ?? [];
  const script = steps.find((step) => step.id === "diff")?.run ?? "";
  const match = /ignored='([^']+)'/.exec(script);
  if (match === null) {
    throw new Error("ci.yml: the changes job no longer assigns ignored='...'");
  }
  return new RegExp(match[1]);
}

/**
 * Commands to run for `paths`: deduplicated, in table order. When every path is on the CI
 * docs-only list, `skipCheck` is true and there are no steps.
 */
export function planFor(paths, docsOnly) {
  if (paths.length > 0 && paths.every((path) => docsOnly.test(path))) {
    return { skipCheck: true, steps: [] };
  }
  const steps = [];
  for (const area of areas) {
    if (!paths.some((path) => area.paths.some((pattern) => pattern.test(path)))) continue;
    for (const command of area.commands) {
      const existing = steps.find((step) => step.command === command);
      if (existing === undefined) {
        steps.push({ command, areas: [area.name], ciJob: area.ciJob, note: area.note });
      } else {
        existing.areas.push(area.name);
      }
    }
  }
  return { skipCheck: false, steps };
}
