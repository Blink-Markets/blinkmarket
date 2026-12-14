import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  conventionsTest,
  createGraph,
  fullSuiteTriggers,
  loadRepo,
  planCheck,
  unitTestFiles,
  type Graph,
} from "../scripts/check-changed-select.mjs";
import { readDocsOnlyPattern } from "../scripts/verify-plan-areas.mjs";

// scripts/check-changed.mjs picks the typechecks, test files and gates that a change needs, so a
// local run is not the full `pnpm check` (CI runs that on every pull request). These tests pin
// the selection rules on a toy repository, then guard the real one.

const docsOnly = readDocsOnlyPattern(readFileSync(".github/workflows/ci.yml", "utf8"));

const toy = (): Graph =>
  createGraph({
    sources: {
      "packages/domain/src/index.ts": `export * from "./math.js";`,
      "packages/domain/src/math.ts": `export const one = 1;`,
      "packages/domain/src/unused.ts": `export const two = 2;`,
      "packages/schemas/src/index.ts": `export const schema = 1;`,
      "packages/client/src/index.ts": `import { schema } from "@blink/schemas"; export const c = schema;`,
      "apps/web/lib/seo.ts": `import { schema } from "@blink/schemas"; export const s = schema;`,
      "video/src/time.ts": `export const t = 1;`,
      "tests/helpers/fixture.ts": `import { one } from "@blink/domain"; export const f = one;`,
      "tests/math.test.ts": `import { f } from "./helpers/fixture.ts";`,
      "tests/client.test.ts": `import { c } from "@blink/client";`,
      "tests/lazy.test.ts": `const mod = await import("../packages/domain/src/unused.ts");`,
      "tests/docs-reader.test.ts": `import { readFileSync } from "node:fs"; readFileSync("docs/GUIDE.md", "utf8");`,
      "tests/dir-reader.test.ts": `import { readdirSync } from "node:fs"; readdirSync("packages/adapters/migrations");`,
      "tests/comment-only.test.ts": `// docs/GUIDE.md is described here but never read\nexport const x = 1;`,
      "tests/repo-conventions.test.ts": `export const lint = 1;`,
      "tests/alone.test.ts": `export const alone = 1;`,
      "tests/helpers/ignored-by-glob.ts": `export const h = 1;`,
    },
    others: ["docs/GUIDE.md", "docs/ROADMAP.md", "packages/adapters/migrations/0001_init.sql"],
    workspace: {
      "@blink/domain": "packages/domain/src/index.ts",
      "@blink/schemas": "packages/schemas/src/index.ts",
      "@blink/client": "packages/client/src/index.ts",
    },
  });

const selected = (paths: string[], graph = toy()): string[] =>
  planCheck(paths, graph, docsOnly).tests.map((entry) => entry.file);

test("a changed source file selects the tests that import it, directly or through a barrel", () => {
  const files = selected(["packages/domain/src/math.ts"]);
  assert.ok(files.includes("tests/math.test.ts"), "through a helper and the @blink/domain barrel");
  assert.ok(!files.includes("tests/client.test.ts"));
  assert.ok(!files.includes("tests/alone.test.ts"));
});

test("a workspace package resolves to its source file", () => {
  const files = selected(["packages/schemas/src/index.ts"]);
  assert.ok(files.includes("tests/client.test.ts"));
  assert.ok(!files.includes("tests/math.test.ts"));
});

test("a dynamic import with a literal path counts as an import", () => {
  assert.ok(selected(["packages/domain/src/unused.ts"]).includes("tests/lazy.test.ts"));
});

test("a test file that changed is selected, and says why", () => {
  const plan = planCheck(["tests/alone.test.ts"], toy(), docsOnly);
  const entry = plan.tests.find((candidate) => candidate.file === "tests/alone.test.ts");
  assert.deepEqual(entry?.reasons, ["the test file changed"]);
});

test("a test whose string literals name a changed path is selected", () => {
  assert.ok(selected(["docs/GUIDE.md"]).includes("tests/docs-reader.test.ts"));
  // A directory named by a literal covers the files under it, new ones included.
  assert.ok(
    selected(["packages/adapters/migrations/0002_next.sql"]).includes("tests/dir-reader.test.ts"),
  );
  assert.ok(selected(["packages/adapters/migrations/0001_init.sql"]).includes("tests/dir-reader.test.ts"));
});

test("a comment that names a path is not a read of it", () => {
  assert.ok(!selected(["docs/GUIDE.md"]).includes("tests/comment-only.test.ts"));
});

test("only files that pnpm test runs are selected, and the conventions test always runs", () => {
  const files = selected(["packages/domain/src/math.ts"]);
  assert.ok(!files.includes("tests/helpers/ignored-by-glob.ts"));
  assert.ok(files.includes(conventionsTest));
  assert.ok(selected(["docs/ROADMAP.md"]).includes(conventionsTest));
});

test("a docs-only change selects only the tests that name the docs, no typecheck and no contracts", () => {
  const plan = planCheck(["docs/GUIDE.md", "docs/ROADMAP.md"], toy(), docsOnly);
  assert.deepEqual(plan.typecheck, { root: false, web: false, video: false });
  assert.equal(plan.contracts, false);
  assert.equal(plan.full, null);
  assert.deepEqual(
    plan.tests.map((entry) => entry.file),
    ["tests/docs-reader.test.ts", conventionsTest],
  );
  assert.equal(planCheck(["docs/ROADMAP.md"], toy(), docsOnly).docsOnly, true);
  assert.equal(plan.docsOnly, false, "docs/GUIDE.md is not on the CI docs-only list");
});

test("every change to what everything depends on falls back to the full pnpm check", () => {
  for (const path of [
    "package.json",
    "apps/web/package.json",
    "packages/domain/package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "tsconfig.json",
    "tsconfig.base.json",
    ".nvmrc",
    ".npmrc",
    ".github/actions/setup/action.yml",
  ]) {
    const plan = planCheck([path, "docs/ROADMAP.md"], toy(), docsOnly);
    assert.notEqual(plan.full, null, path);
    assert.deepEqual(plan.tests, [], `${path}: the full check replaces the selection`);
  }
  for (const path of ["apps/web/tsconfig.json", "video/tsconfig.json", "packages/domain/src/math.ts"]) {
    assert.equal(planCheck([path], toy(), docsOnly).full, null, path);
  }
  assert.ok(fullSuiteTriggers.length >= 5);
});

test("the web and video typechecks run only for what they compile", () => {
  const typecheck = (path: string) => planCheck([path], toy(), docsOnly).typecheck;
  assert.deepEqual(typecheck("apps/web/lib/seo.ts"), { root: false, web: true, video: false });
  assert.deepEqual(typecheck("video/src/time.ts"), { root: false, web: false, video: true });
  // The schemas package is compiled by the root program and imported by the web.
  assert.deepEqual(typecheck("packages/schemas/src/index.ts"), { root: true, web: true, video: false });
  assert.deepEqual(typecheck("packages/domain/src/math.ts"), { root: true, web: false, video: false });
  assert.deepEqual(typecheck("tests/alone.test.ts"), { root: true, web: false, video: false });
  assert.deepEqual(typecheck("docs/GUIDE.md"), { root: false, web: false, video: false });
});

test("contracts are compiled when contracts, deployments or the ABIs change", () => {
  for (const path of [
    "contracts/src/protocol/Market.sol",
    "deployments/base-sepolia/manifest.json",
    "packages/adapters/src/protocol-abi.ts",
    "scripts/check-contracts.mjs",
  ]) {
    assert.equal(planCheck([path], toy(), docsOnly).contracts, true, path);
  }
  assert.equal(planCheck(["packages/domain/src/math.ts"], toy(), docsOnly).contracts, false);
});

test("deleting a file still selects the tests that imported it", () => {
  const graph = createGraph({
    sources: { "tests/gone.test.ts": `import "./helpers/removed.ts";` },
    others: [],
  });
  assert.ok(selected(["tests/helpers/removed.ts"], graph).includes("tests/gone.test.ts"));
});

// The real repository.

const repo = loadRepo();
const real = (path: string): string[] => selected([path], repo);

test("every test file that pnpm test runs is reachable by the selector", () => {
  const tests = unitTestFiles(repo);
  const onDisk = execFileSync("git", ["ls-files", "tests/*.test.ts"], { encoding: "utf8" })
    .split("\n")
    .filter((path) => path !== "" && !path.slice("tests/".length).includes("/"));
  assert.ok(tests.length >= onDisk.length, "the graph holds every tests/*.test.ts file");
  for (const file of onDisk) assert.ok(tests.includes(file), `${file} is missing from the graph`);
  for (const file of tests) {
    assert.ok(real(file).includes(file), `${file} is not selected when it changes`);
  }
});

test("every relative import in the repository resolves, so the graph has no hidden gaps", () => {
  const missing: string[] = [];
  for (const [file, node] of repo.nodes) {
    for (const edge of node.edges) {
      // Generated or installed files (Next.js route types, node_modules) are not tracked.
      if (/(^|\/)(node_modules|\.next)\//.test(edge)) continue;
      if (!repo.exists.has(edge)) missing.push(`${file} -> ${edge}`);
    }
  }
  assert.deepEqual(missing, []);
});

test("a test is selected when a file it imports changes", () => {
  for (const file of unitTestFiles(repo)) {
    const imported = [...(repo.nodes.get(file)?.edges ?? [])].filter((edge) => repo.nodes.has(edge));
    for (const edge of imported.slice(0, 2)) {
      assert.ok(real(edge).includes(file), `${file} should be selected when ${edge} changes`);
    }
  }
});

test("the simulation and preflight tests run only when their own inputs change", () => {
  const slow = [
    "tests/q13-scenarios.test.ts",
    "tests/q13-run-all.test.ts",
    "tests/deploy-preflight.test.ts",
  ];
  const domainChange = real("packages/domain/src/protocol-reducer.ts");
  const apiChange = real("apps/api/src/server.ts");
  for (const file of slow) {
    assert.ok(!domainChange.includes(file), `${file} must not run for a domain change`);
  }
  // The preflight test reads the API server source by path, so an API change does select it.
  for (const file of slow.filter((entry) => entry.includes("q13"))) {
    assert.ok(!apiChange.includes(file), `${file} must not run for an API change`);
  }
  assert.ok(real("scripts/q13/run-all.ts").includes("tests/q13-run-all.test.ts"));
  assert.ok(real("packages/mechanism-model/src/index.ts").includes("tests/q13-scenarios.test.ts"));
  assert.ok(real("scripts/deploy-preflight.ts").includes("tests/deploy-preflight.test.ts"));
});

test("the real web and video sources route to their own typechecks", () => {
  const typecheck = (path: string) => planCheck([path], repo, docsOnly).typecheck;
  assert.equal(typecheck("apps/web/lib/seo.ts").web, true);
  assert.equal(typecheck("video/src/time.ts").video, true);
  assert.equal(typecheck("packages/schemas/src/index.ts").web, true);
  assert.equal(typecheck("packages/domain/src/protocol-reducer.ts").video, false);
});

function run(...args: string[]): string {
  return execFileSync("node", ["scripts/check-changed.mjs", ...args], { encoding: "utf8" });
}

test("the command prints the chosen tests and, with --explain, the reasons", () => {
  const plain = run("--dry-run", "--files", "docs/ROADMAP.md");
  assert.match(plain, /tests\/repo-conventions\.test\.ts/);
  assert.doesNotMatch(plain, /always runs/);
  const explained = run("--dry-run", "--explain", "--files", "docs/ROADMAP.md");
  assert.match(explained, /always runs, as the CI conventions job does/);
  assert.match(run("--dry-run", "--files", "package.json"), /Running the full pnpm check: a package manifest changed/);
  assert.match(run("--dry-run", "--all"), /Running the full pnpm check: --all/);
  assert.match(run("--dry-run", "--files"), /Nothing changed/);
});

test("the command rejects unknown flags", () => {
  assert.throws(() => run("--bogus"), /status 2|Command failed/);
});
