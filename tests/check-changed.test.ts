import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { test } from "node:test";
import {
  alwaysRunTests,
  conventionsTest,
  createGraph,
  fullSuiteTriggers,
  executionOrder,
  loadRepo,
  needsArtifacts,
  planCheck,
  reachable,
  testConcurrency,
  unitTestFiles,
  type Graph,
} from "../scripts/check-changed-select.mjs";
import { readDocsOnlyPattern } from "../scripts/verify-plan-areas.mjs";
import { commandsRun, unitPartCommand } from "./helpers/ci-workflow.ts";

// scripts/check-changed.mjs picks the typechecks, test files and gates that a change needs, so a
// local run is not the full `pnpm check`. A pull request runs it with `--ci`, which keeps every
// step of `pnpm check` and selects only the test files. These tests pin the selection rules on a
// toy repository, then guard the real one.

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
  assert.deepEqual(plan.typecheck, { root: false, web: false });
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

test("the web typecheck runs only for what it compiles, and the video has none of its own", () => {
  const typecheck = (path: string) => planCheck([path], toy(), docsOnly).typecheck;
  assert.deepEqual(typecheck("apps/web/lib/seo.ts"), { root: false, web: true });
  // The repository does not install the video's dependencies, so nothing compiles it as a project.
  assert.deepEqual(typecheck("video/src/time.ts"), { root: false, web: false });
  // The schemas package is compiled by the root program and imported by the web.
  assert.deepEqual(typecheck("packages/schemas/src/index.ts"), { root: true, web: true });
  assert.deepEqual(typecheck("packages/domain/src/math.ts"), { root: true, web: false });
  assert.deepEqual(typecheck("tests/alone.test.ts"), { root: true, web: false });
  assert.deepEqual(typecheck("docs/GUIDE.md"), { root: false, web: false });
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

// One test file over a small graph: whether a change to `changed` selects it. Each case below
// pins one selection rule, so removing a rule fails the case that names it.
const picks = (
  testSource: string,
  changed: string,
  extra: Record<string, string> = {},
  others: string[] = [],
  packageScripts: Record<string, string> = {},
): boolean => {
  const graph = createGraph({ sources: { "tests/t.test.ts": testSource, ...extra }, others, packageScripts });
  return selected([changed], graph).includes("tests/t.test.ts");
};

test("a literal that is the front of a changed path selects the test, so a computed path is seen", () => {
  const dockerfile = ["infra/Dockerfile.api"];
  assert.equal(picks(`const p = "infra/Dockerfile." + service;`, "infra/Dockerfile.api", {}, dockerfile), true);
  assert.equal(picks("const p = `infra/Dockerfile.${service}`;", "infra/Dockerfile.api", {}, dockerfile), true);
  assert.equal(picks(`const p = "../infra/Dockerfile." + service;`, "infra/Dockerfile.api", {}, dockerfile), true);
  // Short fronts and fronts of another name match nothing.
  assert.equal(picks(`const p = "infra/Do" + x;`, "infra/Dockerfile.api", {}, dockerfile), false);
  assert.equal(picks(`const p = "a/bc" + x;`, "a/bcdef.sql", {}, ["a/bcdef.sql"]), false);
  assert.equal(picks(`const p = "infra/Dockerfile.x" + y;`, "infra/Dockerfile.api", {}, dockerfile), false);
  // A front with no directory part, or too short a directory and name together, is too loose.
  assert.equal(picks(`const p = "Dockerfile." + x;`, "Dockerfile.api", {}, ["Dockerfile.api"]), false);
  assert.equal(picks(`const p = "ab/cdef" + x;`, "ab/cdefgh.sql", {}, ["ab/cdefgh.sql"]), false);
  assert.equal(picks(`const p = "ab/cdefgh" + x;`, "ab/cdefgh.sql", {}, ["ab/cdefgh.sql"]), true);
  assert.equal(picks(`const p = "infra\\\\Dockerfile." + x;`, "infra/Dockerfile.api", {}, dockerfile), true);
});

test("a literal that holds a changed path inside a longer string selects the test", () => {
  assert.equal(picks(`run("cat docs/GUIDE.md | head");`, "docs/GUIDE.md", {}, ["docs/GUIDE.md"]), true);
  assert.equal(picks(`run("cat docs/OTHER.md | head");`, "docs/GUIDE.md", {}, ["docs/GUIDE.md"]), false);
});

test("a data file is named by its file name, a trailing path or its directory name", () => {
  const migration = "packages/adapters/migrations/0001_init.sql";
  assert.equal(picks(`readFileSync(join(dir, "0001_init.sql"));`, migration, {}, [migration]), true);
  assert.equal(picks(`readFileSync("migrations/0001_init.sql");`, migration, {}, [migration]), true);
  assert.equal(picks(`readdirSync(join(root, "migrations"));`, migration, {}, [migration]), true);
  assert.equal(picks(`readdirSync(join(root, "snapshots"));`, migration, {}, [migration]), false);
});

test("a source file is not selected by its bare file or directory name", () => {
  const source = "packages/domain/src/run.ts";
  assert.equal(picks(`spawn("run.ts");`, source, { [source]: "export {};" }), false);
  assert.equal(picks(`readdirSync("domain");`, source, { [source]: "export {};" }), false);
  // A script is not source here: tests name a script by file name when they spawn it.
  assert.equal(picks(`spawn("run.ts");`, "scripts/run.ts", { "scripts/run.ts": "export {};" }), true);
});

test("a bare generic directory name selects nothing, nor does a literal with a space", () => {
  assert.equal(picks(`readdirSync("src");`, "docs/src/notes.md", {}, ["docs/src/notes.md"]), false);
  assert.equal(picks(`readdirSync("tests");`, "tests/data/rows.txt", {}, ["tests/data/rows.txt"]), false);
  assert.equal(picks(`const text = "see other/GUIDE.md";`, "docs/GUIDE.md", {}, ["docs/GUIDE.md"]), false);
});

test("a literal shorter than three characters selects nothing", () => {
  assert.equal(picks(`readdirSync("ab");`, "ab/rows.sql", {}, ["ab/rows.sql"]), false);
  assert.equal(picks(`readdirSync("abc");`, "abc/rows.sql", {}, ["abc/rows.sql"]), true);
});

test("a literal is read without its leading ./ and ../ and its trailing slash", () => {
  assert.equal(picks(`readdirSync("../docs");`, "docs/GUIDE.md", {}, ["docs/GUIDE.md"]), true);
  assert.equal(picks(`readdirSync("./docs");`, "docs/GUIDE.md", {}, ["docs/GUIDE.md"]), true);
  assert.equal(picks(`readdirSync("docs/");`, "docs/GUIDE.md", {}, ["docs/GUIDE.md"]), true);
  assert.equal(picks(`readFileSync("a\\\\bc.ts");`, "a/bc.ts", { "a/bc.ts": "export {};" }), true);
  assert.equal(picks(`readFileSync("docs\\\\GUIDE.md");`, "docs/GUIDE.md", {}, ["docs/GUIDE.md"]), true);
  assert.equal(picks(`readdirSync("..\\\\docs\\\\");`, "docs/GUIDE.md", {}, ["docs/GUIDE.md"]), true);
});

test("every kind of template literal part is read", () => {
  const files = ["docs/HEAD.md", "docs/MID.md", "docs/TAIL.md", "docs/NONE.md"];
  const source = "const a = `docs/HEAD.md${x}`; const b = `${x}docs/MID.md${y}`; const c = `${x}docs/TAIL.md`; const d = `docs/NONE.md`;";
  for (const file of files) assert.equal(picks(source, file, {}, files), true, file);
});

test("a path named only in a comment is not read, and a test's own path is not a mention of itself", () => {
  assert.equal(picks(`// docs/GUIDE.md\nexport {};`, "docs/GUIDE.md", {}, ["docs/GUIDE.md"]), false);
  const own = createGraph({ sources: { "tests/t.test.ts": `const self = "tests/t.test.ts";` } });
  assert.deepEqual(planCheck(["tests/t.test.ts"], own, docsOnly).tests[0]?.reasons, ["the test file changed"]);
});

test("every kind of import, literal or not, links a test to the file it loads", () => {
  const helper = (name: string) => ({ [`tests/helpers/${name}.ts`]: "export const x = 1;" });
  const cases: Record<string, string> = {
    "static import": `import { x } from "./helpers/one.ts";`,
    "import type": `import type { x } from "./helpers/one.ts";`,
    "export from": `export { x } from "./helpers/one.ts";`,
    "dynamic import": `const m = await import("./helpers/one.ts");`,
    "require call": `declare const require: (name: string) => unknown; require("./helpers/one.ts");`,
    "import equals": `import x = require("./helpers/one.ts");`,
    "import type node": `type X = import("./helpers/one.ts").T;`,
    ".js specifier": `import { x } from "./helpers/one.js";`,
    "directory index": `import { x } from "./helpers/one";`,
  };
  for (const [label, source] of Object.entries(cases)) {
    const extra = label === "directory index" ? { "tests/helpers/one/index.ts": "export const x = 1;" } : helper("one");
    const changed = label === "directory index" ? "tests/helpers/one/index.ts" : "tests/helpers/one.ts";
    assert.equal(picks(source, changed, extra), true, label);
  }
  assert.equal(picks(`import { x } from "./helpers/one.ts";`, "tests/helpers/two.ts", { ...helper("one"), ...helper("two") }), false);
});

test("a file that an imported helper reads by path selects the test that imports the helper", () => {
  const extra = { "tests/helpers/reader.ts": `export const text = readFileSync("docs/GUIDE.md");` };
  assert.equal(picks(`import { text } from "./helpers/reader.ts";`, "docs/GUIDE.md", extra, ["docs/GUIDE.md"]), true);
  assert.equal(picks(`export {};`, "docs/GUIDE.md", extra, ["docs/GUIDE.md"]), false);
});

test("the compiled contracts are prepared for a selected test that reads them", () => {
  const reader = `readFileSync("contracts/artifacts/Market.json");`;
  const make = (source: string) =>
    createGraph({ sources: { "tests/t.test.ts": source, "tests/helpers/h.ts": reader } });
  for (const [source, expected] of [
    [reader, true],
    [`import "./helpers/h.ts";`, true],
    [`export {};`, false],
  ] as const) {
    const graph = make(source);
    const plan = planCheck(["tests/t.test.ts"], graph, docsOnly);
    assert.equal(needsArtifacts(plan, graph), expected, source);
  }
});

test("examples and scripts are compiled by the root program, apps/web is not", () => {
  const graph = createGraph({
    sources: {
      "examples/demo/run.ts": "export {};",
      "scripts/tool.ts": "export {};",
      "apps/web/src/page.ts": "export {};",
      "apps/api/src/server.ts": "export {};",
    },
  });
  const typecheck = (path: string) => planCheck([path], graph, docsOnly).typecheck;
  assert.equal(typecheck("examples/demo/run.ts").root, true);
  assert.equal(typecheck("scripts/tool.ts").root, true);
  assert.equal(typecheck("apps/api/src/server.ts").root, true);
  assert.deepEqual(typecheck("apps/web/src/page.ts"), { root: false, web: true });
});

test("a test that spawns a script is selected by what the script imports", () => {
  const script = {
    "scripts/tool.ts": `import "../packages/domain/src/tool-dep.ts";`,
    "packages/domain/src/tool-dep.ts": `import "./tool-deeper.ts";`,
    "packages/domain/src/tool-deeper.ts": "export {};",
  };
  const cases: Record<string, string> = {
    "a literal in the spawn arguments": `spawnSync(process.execPath, ["--import", "tsx", "scripts/tool.ts"]);`,
    "a literal in a resolve call": `spawnSync(process.execPath, ["--import", "tsx", resolve("scripts/tool.ts")]);`,
    "a variable that holds the path": `const script = resolve("scripts/tool.ts"); const run = () => spawnSync("node", [script]);`,
    "a path relative to the test": `execFileSync("node", [fileURLToPath(new URL("../scripts/tool.ts", import.meta.url))]);`,
    "a command string": `execSync("node --import tsx scripts/tool.ts");`,
    "a member call": `cp.spawnSync("node", ["scripts/tool.ts"]);`,
    fork: `fork("scripts/tool.ts");`,
    "a pnpm script": `spawnSync("pnpm", ["tool:run"]);`,
  };
  for (const [label, source] of Object.entries(cases)) {
    for (const changed of ["scripts/tool.ts", "packages/domain/src/tool-dep.ts", "packages/domain/src/tool-deeper.ts"]) {
      assert.equal(picks(source, changed, script, [], { "tool:run": "node --import tsx scripts/tool.ts" }), true, `${label}: ${changed}`);
    }
  }
});

test("a script path that starts with ./ is read from the test's directory", () => {
  const extra = {
    "tests/tool.ts": `import "../packages/domain/src/near.ts";`,
    "tool.ts": `import "./packages/domain/src/far.ts";`,
    "packages/domain/src/near.ts": "export {};",
    "packages/domain/src/far.ts": "export {};",
  };
  const source = `spawnSync("node", ["./tool.ts"]);`;
  assert.equal(picks(source, "packages/domain/src/near.ts", extra), true);
  assert.equal(picks(source, "packages/domain/src/far.ts", extra), false);
});

test("a script that a test only reads, or names outside its spawn call, does not select it", () => {
  const script = {
    "scripts/tool.ts": `import "../packages/domain/src/tool-dep.ts";`,
    "packages/domain/src/tool-dep.ts": "export {};",
  };
  assert.equal(picks(`readFileSync("scripts/tool.ts", "utf8");`, "packages/domain/src/tool-dep.ts", script), false);
  assert.equal(
    picks(`const text = readFileSync("scripts/tool.ts"); spawnSync("node", ["other.js"]);`, "packages/domain/src/tool-dep.ts", script),
    false,
  );
  assert.equal(picks(`spawnSync("pnpm", ["other"]);`, "packages/domain/src/tool-dep.ts", script, [], { "tool:run": "node scripts/tool.ts" }), false);
});

test("the reason for a test that spawns a script says so", () => {
  const graph = createGraph({
    sources: {
      "tests/t.test.ts": `spawnSync("node", ["scripts/tool.ts"]);`,
      "scripts/tool.ts": `import "../packages/domain/src/dep.ts";`,
      "packages/domain/src/dep.ts": "export {};",
    },
  });
  const reasons = planCheck(["packages/domain/src/dep.ts"], graph, docsOnly).tests[0]?.reasons ?? [];
  assert.ok(reasons.some((reason) => /spawned script/.test(reason)), reasons.join("\n"));
});

test("the typechecks run one after another with check:contracts first, and node --test is capped", () => {
  const order = executionOrder(
    planCheck(["contracts/src/Market.sol", "packages/schemas/src/index.ts", "video/src/time.ts"], toy(), docsOnly),
    toy(),
  );
  assert.deepEqual(order, { contractsFirst: true, typechecks: ["root", "web"] });
  assert.deepEqual(executionOrder(planCheck(["docs/GUIDE.md"], toy(), docsOnly), toy()), {
    contractsFirst: false,
    typechecks: [],
  });
  // A selected test that reads the compiled contracts also needs check:contracts first.
  const reader = createGraph({ sources: { "tests/t.test.ts": `readFileSync("contracts/artifacts/Market.json");` } });
  assert.equal(executionOrder(planCheck(["tests/t.test.ts"], reader, docsOnly), reader).contractsFirst, true);
  assert.equal(testConcurrency(1), 2);
  assert.equal(testConcurrency(4), 2);
  assert.equal(testConcurrency(8), 4);
  assert.equal(testConcurrency(64), 4);
});

test("a .mjs file with a .d.mts shim next to it is covered by the root typecheck through the shim", () => {
  const graph = createGraph({
    sources: {
      "scripts/tool.mjs": "export const tool = 1;",
      "scripts/tool.d.mts": "export const tool: number;",
      "scripts/plain.mjs": "export const plain = 1;",
    },
  });
  const typecheck = (path: string) => planCheck([path], graph, docsOnly).typecheck;
  assert.deepEqual(typecheck("scripts/tool.mjs"), { root: true, web: false });
  assert.deepEqual(typecheck("scripts/tool.d.mts"), { root: true, web: false });
  assert.deepEqual(typecheck("scripts/plain.mjs"), { root: false, web: false });
});

test("a script named inside an inline command string, with quotes or a semicolon, is spawned", () => {
  const extra = {
    "scripts/tool.ts": `import "../packages/domain/src/tool-dep.ts";`,
    "packages/domain/src/tool-dep.ts": "export {};",
  };
  const cases: Record<string, string> = {
    "a quoted import": `spawnSync(process.execPath, ["--import", "tsx", "-e", "import './scripts/tool.ts';"]);`,
    "a dynamic import": `spawnSync("node", ["-e", "await import('scripts/tool.ts')"]);`,
    "double quotes": `execSync('node --import tsx -e "import \\"scripts/tool.ts\\""');`,
    "a command in backticks": "execSync(`node --import tsx scripts/tool.ts`);",
  };
  for (const [label, source] of Object.entries(cases)) {
    assert.equal(picks(source, "packages/domain/src/tool-dep.ts", extra), true, label);
  }
  assert.equal(picks(`spawnSync("node", ["-e", "import './scripts/other.ts';"]);`, "packages/domain/src/tool-dep.ts", extra), false);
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
      // A change to the plan's own scripts runs the whole `pnpm check`, this file included.
      const plan = planCheck([edge], repo, docsOnly);
      const runs = plan.full !== null || plan.tests.some((entry) => entry.file === file);
      assert.ok(runs, `${file} should be selected when ${edge} changes`);
    }
  }
});

test("the simulation tests run only when their own inputs change", () => {
  const simulations = ["tests/q13-scenarios.test.ts", "tests/q13-scenarios-picks.test.ts", "tests/q13-run-all.test.ts"];
  const domainChange = real("packages/domain/src/protocol-reducer.ts");
  const apiChange = real("apps/api/src/server.ts");
  for (const file of simulations) {
    assert.ok(!domainChange.includes(file), `${file} must not run for a domain change`);
    assert.ok(!apiChange.includes(file), `${file} must not run for an API change`);
  }
  assert.ok(real("scripts/q13/run-all.ts").includes("tests/q13-run-all.test.ts"));
  const modelChange = real("packages/mechanism-model/src/index.ts");
  for (const file of ["tests/q13-scenarios.test.ts", "tests/q13-scenarios-picks.test.ts"])
    assert.ok(modelChange.includes(file), `${file} must run for a change to the model`);
});

test("the preflight test runs when the preflight script, or code the script imports, changes", () => {
  // It imports the script's rules and spawns `pnpm deploy:preflight`, so it executes everything that script loads.
  const preflight = "tests/deploy-preflight.test.ts";
  assert.ok(real("scripts/deploy-preflight.ts").includes(preflight));
  assert.ok(real("apps/api/src/server.ts").includes(preflight));
  assert.ok(real("packages/domain/src/protocol-reducer.ts").includes(preflight));
  assert.ok(!real("apps/web/lib/seo.ts").includes(preflight), "the web app is not part of the preflight");
});

test("the real web sources route to their typecheck, and the video's only through the tests", () => {
  const typecheck = (path: string) => planCheck([path], repo, docsOnly).typecheck;
  assert.equal(typecheck("apps/web/lib/seo.ts").web, true);
  assert.equal(typecheck("packages/schemas/src/index.ts").web, true);
  // The root typecheck reads a video module that a unit test imports; no typecheck reads a scene.
  assert.deepEqual(typecheck("video/src/time.ts"), { root: true, web: false });
  assert.deepEqual(typecheck("video/src/scenes/Intro.tsx"), { root: false, web: false });
});

test("the four tests that run another program are selected by what that program loads", () => {
  // The review of the selector named these four; a spawn edge that stops being found would let a
  // change to the code they execute pass `check:changed` and fail only in CI.
  const spawned: [test: string, script: string][] = [
    ["tests/deploy-preflight.test.ts", "scripts/deploy-preflight.ts"],
    ["tests/video-demo-capture.test.ts", "video/scripts/demo-capture.ts"],
    ["tests/cdp-redact.test.ts", "tests/cdp/run.mjs"],
  ];
  for (const [file, script] of spawned) {
    assert.ok(repo.nodes.get(file)?.spawns.has(script), `${file} spawns ${script}`);
    const reached = reachable(repo, [file]);
    for (const loaded of reachable(repo, [script]).keys()) {
      assert.ok(reached.has(loaded), `${file} should reach ${loaded}, which ${script} loads`);
    }
  }
  // local-alpha-cleanup imports the script it runs, so it is covered by imports.
  assert.ok(real("scripts/local-alpha.ts").includes("tests/local-alpha-cleanup.test.ts"));
});

const root = resolve(".");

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

test("a base ref that does not exist gives a message and the full check, not a stack trace", () => {
  const output = run("--dry-run", "--base", "no-such-ref-for-check-changed");
  assert.match(output, /Running the full pnpm check: the changed paths could not be read/);
  assert.match(output, /no-such-ref-for-check-changed/);
  assert.doesNotMatch(output, /\n\s+at /);
});

test("the command works from any directory inside the repository", () => {
  for (const cwd of [join(root, "scripts"), join(root, "tests", "helpers")]) {
    const output = execFileSync(
      "node",
      [join(root, "scripts", "check-changed.mjs"), "--dry-run", "--files", "docs/ROADMAP.md"],
      { cwd, encoding: "utf8" },
    );
    assert.match(output, /tests\/repo-conventions\.test\.ts/, cwd);
  }
});

test("the Checks line lists check:contracts whenever the run order starts with it", () => {
  // A plain domain change selects tests that read the compiled contracts, so it needs them too.
  for (const path of ["packages/domain/src/protocol-reducer.ts", "contracts/src/protocol/BlinkMarkets.sol", "docs/ROADMAP.md"]) {
    const output = run("--dry-run", "--files", path);
    const checks = /^Checks: (.*)$/m.exec(output)?.[1] ?? "";
    const first = /check:contracts first/.test(output);
    assert.equal(checks.includes("check:contracts"), first, `${path}\n${output}`);
  }
  assert.match(run("--dry-run", "--files", "packages/domain/src/protocol-reducer.ts"), /^Checks: .*check:contracts/m);
});

test("an unreadable base ref prints the reason once, with no raw git error on stderr", () => {
  const result = spawnSync("node", ["scripts/check-changed.mjs", "--dry-run", "--base", "no-such-ref-for-check-changed"], {
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "", "git's own stderr stays out of the way");
  assert.match(result.stdout, /could not be read against no-such-ref-for-check-changed: .*no-such-ref-for-check-changed/);
  assert.match(result.stdout, /Running the full pnpm check: the changed paths could not be read/);
});

test("the command prints its run order and the node --test concurrency cap", () => {
  const output = run("--dry-run", "--files", "packages/schemas/src/index.ts");
  assert.match(output, /Run order: .*one after another/);
  const cap = /node --test concurrency (\d+)/.exec(output);
  assert.ok(cap !== null && Number(cap[1]) >= 2 && Number(cap[1]) <= 4, output);
});

test("the command rejects unknown flags", () => {
  assert.throws(() => run("--bogus"), /status 2|Command failed/);
});

test("a change to the workflows, the pins or the plan itself falls back to the full pnpm check", () => {
  for (const path of [
    ".github/workflows/ci.yml",
    ".gitattributes",
    "scripts/ci-plan.mjs",
    "scripts/verify-plan-areas.mjs",
    "scripts/check-changed-select.mjs",
  ]) {
    assert.notEqual(planCheck([path], toy(), docsOnly).full, null, path);
  }
});

// The tests that hold a blocking rule, by what they judge or are made of. A selection that leaves
// one out would let the change it should refuse, or a change to the rule itself, pass.
test("a change to a check, or to what a check reads, is never judged by a selection that leaves it out", () => {
  const judges: Record<string, string[]> = {
    "eslint.config.mjs": ["tests/eslint.test.ts"],
    "scripts/check-lint.ts": ["tests/eslint.test.ts"],
    "scripts/check-eslint-rules.mjs": ["tests/eslint.test.ts"],
    "scripts/check-test-hygiene.ts": ["tests/repo-conventions.test.ts", "tests/eslint.test.ts"],
    "scripts/check-doc-paths.ts": ["tests/repo-conventions.test.ts"],
    "scripts/check-english.ts": ["tests/repo-conventions.test.ts", "tests/pr-description.test.ts"],
    "scripts/check-observe.ts": [
      "tests/repo-conventions.test.ts",
      "tests/api-error-reference.test.ts",
      "tests/eslint.test.ts",
      "tests/workflow-lint.test.ts",
    ],
    "scripts/check-pr-description.ts": ["tests/pr-description.test.ts"],
    "scripts/check-workflows.ts": ["tests/workflow-lint.test.ts"],
    ".github/pull_request_template.md": ["tests/repo-conventions.test.ts"],
    "infra/Dockerfile.api": ["tests/toolchain.test.ts"],
    "scripts/video-docker.sh": ["tests/toolchain.test.ts"],
    "apps/web/content/docs/errors.md": ["tests/api-error-reference.test.ts"],
    "apps/api/src/server.ts": ["tests/api-error-reference.test.ts"],
    "packages/application/src/identity.ts": ["tests/api-error-reference.test.ts"],
    "packages/runtime/src/index.ts": ["tests/api-error-reference.test.ts"],
    "packages/schemas/src/index.ts": ["tests/api-error-reference.test.ts"],
  };
  const graph = loadRepo(".");
  for (const [path, tests] of Object.entries(judges)) {
    assert.ok(graph.exists.has(path) || graph.nodes.has(path), `${path} no longer exists`);
    const plan = planCheck([path], graph, docsOnly);
    const chosen = plan.tests.map((entry) => entry.file);
    for (const file of tests) assert.ok(plan.full !== null || chosen.includes(file), `${path} would not run ${file}`);
  }
});

// `--ci` is what a pull request runs: the steps of `pnpm check`, with only the unit tests selected.
test("--ci keeps every step of pnpm check and selects the tests", () => {
  const output = run("--dry-run", "--ci", "--files", "docs/ROADMAP.md");
  assert.match(output, /^Checks: typecheck root, typecheck web, lint, check:contracts, check:boundaries$/m);
  assert.match(output, /^Tests: \d+ of \d+ files/m);
  assert.match(output, /Run order: .*one after another.*node --test concurrency default/);
});

test("--ci runs the full pnpm check when the diff is empty, where a local run has nothing to do", () => {
  assert.match(run("--dry-run", "--ci", "--files"), /Running the full pnpm check: no changed path/);
  assert.match(run("--dry-run", "--files"), /Nothing changed/);
});

// The compiled artifacts are generated and ignored by git, so no literal leads from a test that
// reads them to the Solidity they are compiled from. Pull requests #78, #84 and #109 changed a
// contract and failed only in protocol-abi.test.ts, which the selection had left out.
test("a contract source change selects the tests that read the compiled artifacts", () => {
  const graph = createGraph({
    sources: {
      "tests/abi.test.ts": `readFileSync("contracts/artifacts/Market.json");`,
      "tests/via-helper.test.ts": `import "./helpers/h.ts";`,
      "tests/helpers/h.ts": `export const dir = new URL("../../contracts/artifacts/", import.meta.url);`,
      "tests/other.test.ts": `export {};`,
    },
    others: ["contracts/src/protocol/Market.sol"],
  });
  for (const changed of ["contracts/src/protocol/Market.sol", "contracts/src/protocol/Deleted.sol", "scripts/check-contracts.mjs"]) {
    const files = selected([changed], graph);
    assert.ok(files.includes("tests/abi.test.ts"), changed);
    assert.ok(files.includes("tests/via-helper.test.ts"), changed);
    assert.ok(!files.includes("tests/other.test.ts"), changed);
  }
  assert.ok(!selected(["contracts/test/Market.t.sol"], graph).includes("tests/abi.test.ts"));
  for (const path of ["contracts/src/protocol/BlinkJurors.sol", "contracts/src/protocol/BlinkMarkets.sol"]) {
    assert.ok(real(path).includes("tests/protocol-abi.test.ts"), path);
  }
});

test("a test that loads a module through a computed specifier reaches what that module imports", () => {
  const graph = createGraph({
    sources: {
      "tests/load.test.ts": `const load = (p: string) => import(pathToFileURL(resolve(p)).href);\nawait load("apps/web/lib/view.ts");`,
      "tests/reads.test.ts": `readFileSync("apps/web/lib/view.ts", "utf8");`,
      "apps/web/lib/view.ts": `import "./dep.ts";`,
      "apps/web/lib/dep.ts": "export {};",
    },
  });
  const changed = selected(["apps/web/lib/dep.ts"], graph);
  assert.ok(changed.includes("tests/load.test.ts"));
  assert.ok(!changed.includes("tests/reads.test.ts"), "reading a file's text runs nothing of it");
});

test("a JSON file is found by its directory, as other data files are", () => {
  const graph = createGraph({
    sources: {
      "tests/db.test.ts": `import "../packages/adapters/src/db.ts";`,
      "packages/adapters/src/db.ts": `export const dir = new URL("../migrations", import.meta.url);`,
    },
    others: ["packages/adapters/migrations/checksums.json"],
  });
  assert.ok(selected(["packages/adapters/migrations/checksums.json"], graph).includes("tests/db.test.ts"));
});

test("a change to the browser suite runs the test that holds the parts of the browsers job to the whole suite", () => {
  const parts = "tests/ci-workflow.test.ts";
  for (const path of ["tests/browser/playwright.config.ts", "tests/browser/home.spec.ts", "tests/browser/helpers.ts", "tests/browser/new.spec.ts"]) {
    assert.ok(real(path).includes(parts), path);
  }
  assert.ok(!real("packages/domain/src/protocol-reducer.ts").includes(parts), "a change that adds and removes no browser test");
});

// Traced while running: these read the tree by listing directories, walking every tracked file
// or reading files named only at run time, so no import or literal says which changes matter.
test("the tests whose inputs the graph cannot see run for every change that could reach them", () => {
  const graph = loadRepo(".");
  const chosen = (path: string) => planCheck([path], graph, docsOnly).tests;
  for (const entry of alwaysRunTests) {
    assert.ok(graph.exists.has(entry.file), `${entry.file} exists`);
    const triggers = ["scripts/new-tool.ts", "eslint.config.mjs", "tests/browser/playwright.config.ts"];
    const path = entry.when === undefined ? "packages/notifications/src/index.ts" : triggers.find((name) => entry.when!.test(name))!;
    const found = chosen(path).find((test) => test.file === entry.file);
    assert.ok(found?.reasons.includes(`always runs, ${entry.reason}`), entry.file);
  }
  assert.deepEqual(
    alwaysRunTests.map((entry) => entry.file).sort(),
    [
      "tests/check-changed.test.ts",
      "tests/ci-workflow.test.ts",
      "tests/deploy-preflight.test.ts",
      "tests/eslint.test.ts",
      "tests/mechanism-model-isolation.test.ts",
      "tests/repo-conventions.test.ts",
      "tests/verify-plan.test.ts",
    ],
  );
  // Documentation alone skips the check job in CI, so only the repository rules run for it.
  assert.deepEqual(chosen("docs/ROADMAP.md").filter((test) => test.reasons.some((r) => r.startsWith("always runs"))).map((test) => test.file), [
    "tests/repo-conventions.test.ts",
  ]);
});

// The dry runs above print the plan and run nothing. These run `--ci`, the gate of a selected pull
// request, in a throwaway repository: the real command and selector, with every step a stub that
// records that it ran and fails when FAIL_STEP names it.
const gateSteps = ["check:contracts", "typecheck root", "typecheck web", "lint", "check:boundaries", "tests"];

const recordStep = (name: string) =>
  `require("node:fs").appendFileSync(process.env.STEP_LOG, ${name} + "\\n");\n` +
  `if (process.env.FAIL_STEP === ${name}) process.exit(1);\n`;

type Gate = (failStep: string, ...args: string[]) => { status: number | null; stdout: string; ran: string[] };

/** `gate` is the command as a pull request runs it, with `--ci`; `local` is the same without it. */
/** `lintPrints` is added to the lint's stub. */
function inGateRepo(body: (gate: Gate, local: Gate) => void, lintPrints = ""): void {
  const dir = mkdtempSync(join(tmpdir(), "check-changed-gate-"));
  try {
    const write = (path: string, content: string, mode = 0o644) => {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), content, { mode });
    };
    for (const path of [
      "scripts/check-changed.mjs",
      "scripts/check-changed-select.mjs",
      "scripts/verify-plan-areas.mjs",
      ".github/workflows/ci.yml",
    ]) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      copyFileSync(path, join(dir, path));
    }
    write("package.json", '{ "type": "module" }\n');
    write(".gitignore", "node_modules/\nbin/\n");
    for (const name of ["check:contracts", "check:boundaries"]) {
      const script = `scripts/${name.replace(":", "-")}.mjs`;
      write(script, `import { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);\n${recordStep(JSON.stringify(name))}`);
    }
    write(
      "node_modules/typescript/bin/tsc",
      `const at = process.argv.indexOf("-p");\n` +
        `const name = "typecheck " + (at === -1 ? "root" : process.argv[at + 1].replace("apps/", ""));\n` +
        recordStep("name"),
    );
    write(
      "scripts/check-lint.ts",
      `import { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);\n${recordStep('"lint"')}${lintPrints}`,
    );
    // The selector parses with the real compiler; only its command line is a stub.
    const typescript = createRequire(import.meta.url).resolve("typescript");
    write("node_modules/typescript/index.js", `module.exports = require(${JSON.stringify(typescript)});\n`);
    symlinkSync(realpathSync("node_modules/tsx"), join(dir, "node_modules/tsx"), "junction");
    write(
      "tests/step.test.ts",
      `import { appendFileSync } from "node:fs";\nimport { test } from "node:test";\n` +
        `test("step", () => {\n  appendFileSync(process.env["STEP_LOG"]!, "tests\\n");\n` +
        `  if (process.env["FAIL_STEP"] === "tests") throw new Error("failing on purpose");\n});\n`,
    );
    // The full fallback runs `pnpm check`.
    write("bin/pnpm", '#!/bin/sh\necho "pnpm $*" >> "$STEP_LOG"\n[ "$FAIL_STEP" != "pnpm $*" ]\n', 0o755);
    execFileSync("git", ["init", "-q"], { cwd: dir });

    const run = (flags: string[]): Gate => (failStep, ...args) => {
      const log = join(dir, "bin", "steps.log");
      writeFileSync(log, "");
      // Inside a test run, `node --test` would skip the files it is given and pass.
      const { NODE_TEST_CONTEXT: _, ...env } = process.env;
      const result = spawnSync(process.execPath, ["scripts/check-changed.mjs", ...flags, ...args], {
        cwd: dir,
        env: { ...env, PATH: `${join(dir, "bin")}${delimiter}${env["PATH"]}`, STEP_LOG: log, FAIL_STEP: failStep },
        encoding: "utf8",
      });
      return { status: result.status, stdout: result.stdout, ran: readFileSync(log, "utf8").split("\n").filter(Boolean) };
    };
    body(run(["--ci"]), run([]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("--ci runs every step, one after another, and passes when they all do", () => {
  inGateRepo((gate) => {
    const run = gate("", "--files", "tests/step.test.ts");
    assert.equal(run.status, 0, run.stdout);
    assert.deepEqual(run.ran, gateSteps, run.stdout);
    assert.match(run.stdout, /^check:changed passed/m);
  });
});

test("--ci fails when any one of its steps fails", () => {
  inGateRepo((gate) => {
    for (const step of gateSteps) {
      const run = gate(step, "--files", "tests/step.test.ts");
      assert.equal(run.status, 1, `${step}\n${run.stdout}`);
      // Without the compiled contracts nothing after them is worth running.
      assert.deepEqual(run.ran, step === "check:contracts" ? [step] : gateSteps, `${step}\n${run.stdout}`);
      const label = step === "tests" ? "tests (1 files)" : step;
      assert.ok(run.stdout.includes(`check:changed FAILED (${label})`), `${step}\n${run.stdout}`);
    }
  });
});

test("--ci falls back to pnpm check and fails when that fails", () => {
  inGateRepo((gate) => {
    const fallbacks = [["--files", "package.json"], ["--files"], ["--base", "refs/remotes/origin/"]];
    for (const args of fallbacks) {
      for (const [failStep, status] of [["", 0], ["pnpm check", 1]] as const) {
        const run = gate(failStep, ...args);
        assert.equal(run.status, status, `${args.join(" ")}\n${run.stdout}`);
        assert.deepEqual(run.ran, ["pnpm check"], `${args.join(" ")}\n${run.stdout}`);
      }
    }
  });
});

// The lint is type-aware: making a function of a package async breaks tests that no change under
// tests/ touched. So it runs whatever changed, locally too.
test("the lint runs, and can fail the run, whatever the change touches", () => {
  inGateRepo((gate, local) => {
    for (const [mode, run] of [["--ci", gate], ["local", local]] as const) {
      for (const changed of ["packages/domain/src/math.ts", "docs/notes.md", "tests/step.test.ts"]) {
        const passed = run("", "--files", changed);
        assert.equal(passed.status, 0, `${mode} ${changed}\n${passed.stdout}`);
        assert.ok(passed.ran.includes("lint"), `${mode} ${changed}\n${passed.stdout}`);
        const failed = run("lint", "--files", changed);
        assert.equal(failed.status, 1, `${mode} ${changed}\n${failed.stdout}`);
        assert.match(failed.stdout, /check:changed FAILED \(lint\)/, `${mode} ${changed}`);
      }
    }
    // Locally the other steps run next to the tests; among themselves they keep the order of check.
    const { ran } = local("", "--files", "tests/step.test.ts");
    assert.deepEqual(ran.filter((step) => step !== "tests"), ["typecheck root", "lint", "check:boundaries"]);
  });
  assert.match(run("--dry-run", "--files", "docs/ROADMAP.md"), /^Checks: lint, (check:contracts, )?check:boundaries$/m);
});

// scripts/check-lint.ts reports an observing rule and passes, so the verdict alone would hide it.
test("a local run shows what the lint only observes", () => {
  inGateRepo((_gate, local) => {
    const run = local("", "--files", "tests/step.test.ts");
    assert.equal(run.status, 0, run.stdout);
    assert.match(run.stdout, /^ok {3}lint .*\nOBSERVE lint \(would fail when enforced\): a rule\n {4}tests\/a\.test\.ts:1: why$/m);
  }, 'console.log("OBSERVE lint (would fail when enforced): a rule\\n    tests/a.test.ts:1: why");\n');
});

// `--ci` lists its steps itself, so a step added to `pnpm check` would run on the push to main and
// on no selected pull request. This holds the two lists together: the commands of `check`, through
// the package scripts they call, against the steps a real `--ci` run takes.
const ciStepFor: Record<string, string> = {
  "tsc --noEmit": "typecheck root",
  "pnpm --filter @blink/web typecheck > tsc --noEmit": "typecheck web",
  "node scripts/check-contracts.mjs": "check:contracts",
  "node scripts/check-boundaries.mjs": "check:boundaries",
  "node --import tsx scripts/check-lint.ts": "lint",
  // The unit tests, which the selection replaces.
  "node --import tsx --test tests/*.test.ts": "tests",
};

/** The commands a package script ends up running, each with the step of `script` it came from. */
function commandsOf(script: string): { step: string; command: string }[] {
  const scriptsOf = (path: string): Record<string, string> =>
    (JSON.parse(readFileSync(path, "utf8")) as { scripts: Record<string, string> }).scripts;
  const root = scriptsOf("package.json");
  const expand = (command: string): string[] => {
    const own = /^pnpm ([\w:-]+)$/.exec(command)?.[1];
    if (own !== undefined && root[own] !== undefined) return root[own].split("&&").flatMap((part) => expand(part.trim()));
    if (command === "pnpm --filter @blink/web typecheck") {
      return scriptsOf("apps/web/package.json")["typecheck"]!.split("&&").map((part) => `${command} > ${part.trim()}`);
    }
    return [command];
  };
  return script.split("&&").flatMap((step) => expand(step.trim()).map((command) => ({ step: step.trim(), command })));
}

/** Why `--ci` misses a part of the `check` script, one line for each command it does not run. */
const notRunByCi = (check: string, ran: string[]): string[] =>
  commandsOf(check)
    .filter(({ command }) => !ran.includes(ciStepFor[command] ?? ""))
    .map(
      ({ step, command }) =>
        `pnpm check runs "${step}" (${command}), which check:changed --ci does not: a selected pull request ` +
        "would skip it. Add it to scripts/check-changed.mjs, and name it in ciStepFor in this test.",
    );

test("--ci runs every step of pnpm check, the unit tests as a selection", () => {
  const { scripts } = JSON.parse(readFileSync("package.json", "utf8")) as { scripts: Record<string, string> };
  inGateRepo((gate) => {
    const { ran } = gate("", "--files", "tests/step.test.ts");
    assert.deepEqual(notRunByCi(scripts["check"]!, ran), []);
    // A step that check gains and --ci lacks is named.
    const missed = notRunByCi(`${scripts["check"]} && pnpm test:anvil`, ran);
    assert.equal(missed.length, 1);
    assert.match(missed[0]!, /^pnpm check runs "pnpm test:anvil"/);
  });
});

// A full CI run does not call `pnpm check`: the `check` job runs its steps without the tests, and
// the unit-tests job runs those in parts (tests/ci-workflow.test.ts holds the parts to the suite).
// A step added to `pnpm check` would then run on a developer's machine and in no full run.

/** The commands of a full run, as the commands of package scripts they end up running. */
function fullRunCommands(): string[] {
  // The compile is repeated in the parts as a prerequisite; every other command runs in one job.
  const jobs = commandsRun({}).filter((entry) => entry.job === "check" || entry.job === "unit-tests");
  return jobs
    .filter((entry) => !(entry.job === "unit-tests" && entry.command === "pnpm check:contracts"))
    .flatMap((entry) => {
      // A part is the `test` script with node's shard option, run through pnpm.
      const command = entry.command === unitPartCommand ? entry.command.replace(/^pnpm exec | --test-shard="\$PART\/\$PARTS"/g, "") : entry.command;
      return commandsOf(command).map((expanded) => expanded.command);
    });
}

/** Why a full run misses or repeats a part of the `check` script, one line for each command. */
const notRunOnce = (check: string, ran: string[]): string[] =>
  commandsOf(check).flatMap(({ step, command }) => {
    const times = ran.filter((entry) => entry === command).length;
    return times === 1
      ? []
      : [`pnpm check runs "${step}" (${command}), which a full CI run runs ${times} times. Change the steps in ci.yml.`];
  });

test("a full CI run runs every step of pnpm check, each once", () => {
  const { scripts } = JSON.parse(readFileSync("package.json", "utf8")) as { scripts: Record<string, string> };
  const ran = fullRunCommands();
  assert.deepEqual(notRunOnce(scripts["check"]!, ran), []);
  // A step that check gains and the workflow lacks is named, and so is one that runs twice.
  const missed = notRunOnce(`${scripts["check"]} && pnpm test:anvil`, ran);
  assert.equal(missed.length, 1);
  assert.match(missed[0]!, /^pnpm check runs "pnpm test:anvil".* 0 times/);
  assert.match(notRunOnce("pnpm lint", [...ran, ...ran])[0]!, / 2 times/);
});
